/**
 * The `openai-compat` provider binding — any OpenAI-compatible chat
 * endpoint (POST {baseUrl}/v1/chat/completions — the wire mounts /v1
 * on the host root and keeps an already-versioned base) as a raw
 * prose call
 * (spec: specs/bro-ribc.1.md). The wire answer is free text; turning
 * it into typed judgments is the consumer's prompt-and-parse problem
 * (the judge's prose adapter lives in @broject/judge) — this binding
 * owns protocol knowledge only: endpoint, auth env, model, retry
 * contract.
 */
import { isEnvName, JudgeUnavailable, recordSpend } from '@broject/core';
import {
  apiVersionedBase,
  mapUsage,
  objOr,
  postJson,
  runKeyCommand,
  type HttpResult,
  rateLimitSignal,
} from './http.ts';
import type { ProviderChat, ProviderChatResult } from './registry.ts';
import type { ApiTarget, ProviderWireOpts } from './systemone.ts';

/** The openai-compat wire needs baseUrl — the api kind's host root. */
type OpenAiCompatEntry = ApiTarget & { baseUrl: string };

/** The runtime key — an EMPTY string is no key: the request carried
 *  none, and an empty Bearer would go out as a malformed credential
 *  instead of the configured one. */
function runtimeKey(entry: ApiTarget): string | undefined {
  return entry.apiKey === undefined || entry.apiKey === '' ? undefined : entry.apiKey;
}

/** Auth headers from the entry — the runtime key wins (it was handed to
 *  THIS call on purpose), then the secret-store command, then the
 *  configured env var; a non-NAME apiKeyEnv is a config bug (throws,
 *  never echoed); a missing var is fail-open, and its message names the
 *  config FIELD, never the value — an all-caps pasted key passes
 *  isEnvName and would echo the secret verbatim. */
function authHeaders(
  entry: OpenAiCompatEntry,
  keyField: string,
  deadline: number
): Record<string, string> {
  const runtime = runtimeKey(entry);
  if (runtime !== undefined) {
    return { authorization: `Bearer ${runtime}` };
  }
  if (entry.apiKeyCommand !== undefined) {
    return { authorization: `Bearer ${runKeyCommand(entry.apiKeyCommand, keyField, deadline)}` };
  }
  if (entry.apiKeyEnv === undefined) {
    return {};
  }
  if (!isEnvName(entry.apiKeyEnv)) {
    throw new Error(`${keyField} is not a valid environment variable name`);
  }
  const key = process.env[entry.apiKeyEnv];
  if (!key) {
    throw new JudgeUnavailable(
      `the env var named by ${keyField} is not set — export it for the provider`
    );
  }
  return { authorization: `Bearer ${key}` };
}

/** chat-completions error contract → throw. 400/404 are caller bugs;
 *  everything else (incl. 401/403 — an unprovisioned endpoint is
 *  "unavailable", not a gate input) is JudgeUnavailable. */
function throwForStatus(res: HttpResult): never {
  const err = objOr(res.body).error;
  const errObj = objOr(err);
  const msg = typeof errObj.message === 'string' ? errObj.message : `HTTP ${res.status}`;
  if (res.status === 400 || res.status === 404) {
    throw new Error(`openai-compat provider rejected the request — ${msg}`);
  }
  throw new JudgeUnavailable(`openai-compat provider unavailable — ${msg}`);
}

/** choices[0] — content plus the wire's finish reason when it carries
 *  one. A missing/typed-wrong content is "no verdict", not a gate input. */
function replyChoice(body: unknown): { content: string; finishReason?: string } {
  const choices = objOr(body).choices;
  const first = Array.isArray(choices) && choices.length > 0 ? choices[0] : undefined;
  const choice = objOr(first);
  const content = objOr(choice.message).content;
  if (typeof content !== 'string') {
    throw new JudgeUnavailable('openai-compat provider returned no message content');
  }
  const finish = choice.finish_reason;
  return {
    content,
    ...(typeof finish === 'string' && finish !== '' ? { finishReason: finish } : {}),
  };
}

function recordUsage(usage: ProviderChatResult['usage'], model: string, provider: string): void {
  const bead = process.env.BRO_BEAD_ID;
  if (usage === undefined || bead === undefined || bead === '') return;
  // telemetry never fails the call — a ledger write/validation error
  // must not kill a valid provider response
  try {
    recordSpend({
      ts: new Date().toISOString(),
      bead,
      provider,
      model,
      ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
      ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    });
  } catch {
    // ledger unavailable or row rejected — spend recording is advisory
  }
}

/** The raw prose call surface for an `openai-compat` entry — prompt
 *  in, content+model+usage out, over the shared deadline. */
export function openaiCompatChat(
  entry: OpenAiCompatEntry,
  opts: ProviderWireOpts = {}
): ProviderChat {
  const keyField = opts.keyField ?? 'apiKeyEnv';
  const model = opts.model ?? entry.model;
  // the api entry's baseUrl is the HOST root — the openai wire mounts
  // /v1 on it, unless the author already versioned the path
  const endpoint = `${apiVersionedBase(entry.baseUrl)}/chat/completions`;
  return async (prompt, deadline): Promise<ProviderChatResult> => {
    const res = await postJson(
      endpoint,
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        ...(opts.responseFormat === 'text' ? {} : { response_format: { type: 'json_object' } }),
        temperature: 0,
      },
      authHeaders(entry, keyField, deadline),
      deadline,
      s => s === 429 || s >= 500,
      opts.fetch
    );
    if (res.status !== 200) {
      await recordRateLimit(res, opts, model);
      throwForStatus(res);
    }
    const body = objOr(res.body);
    const usage = mapUsage(body, 'prompt_tokens');
    const responseModel = typeof body.model === 'string' ? body.model : model;
    recordUsage(usage, responseModel, opts.provider ?? 'openai-compat');
    return {
      ...replyChoice(body),
      model: responseModel,
      usage,
    };
  };
}

async function recordRateLimit(
  res: HttpResult,
  opts: ProviderWireOpts,
  model: string
): Promise<void> {
  const provider = opts.provider ?? 'openai-compat';
  const signal = rateLimitSignal(res, provider, model);
  if (signal !== undefined) await opts.onRateLimit?.(signal);
}
