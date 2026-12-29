/**
 * ask-events — events recording for `bro ask` and the askers plane.
 *
 * Every fan-out run emits:
 *  - one `ask.fanout` event: run id as key, selection and planSource
 *    as payload (no prompts, no answers).
 *  - one `ask.step` event per step: run id + original step id as key,
 *    run id as cause and asker name in the payload.
 *
 * Internal search results must never leak into event sinks. By default
 * (`fullAnswers` = false), the payload carries only `{ length, sha256 }`.
 * The opt-in covers answer text, never prompts or failure diagnostics.
 *
 * Fail-open by contract: any failure resolving the facade or publishing
 * must never fail the ask run.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { AskErrorInfo, AskPlanResult, AskStepResult } from '@broject/ask';
import {
  facade,
  loadConfig,
  type BroConfig,
  type EventsFacade,
  type EventInput,
  type EventPublishResult,
} from '@broject/core';

export interface AnswerDigestObject {
  length: number;
  sha256: string;
}

export type AnswerDigest = string | AnswerDigestObject;

/** Compute the answer digest or return full text based on `fullAnswers` policy. */
export function answerDigest(answer: string, full: boolean): AnswerDigest {
  if (full) {
    return answer;
  }
  return {
    length: answer.length,
    sha256: createHash('sha256').update(answer).digest('hex'),
  };
}

export interface AskEventsDeps {
  config?: Pick<BroConfig, 'ask' | 'connectors'>;
  events?: EventsFacade;
  env?: Record<string, string | undefined>;
  fullAnswers?: boolean;
  timeoutMs?: number;
}

export interface AskRunInfo {
  selection: string[];
  planSource?: string;
}

const DEFAULT_PUBLISH_TIMEOUT_MS = 2_000;

/** Project individual fields: a structurally compatible object may also
 * contain raw diagnostics that must never reach an event sink. */
function eventError(info?: AskErrorInfo): AskErrorInfo {
  const error: AskErrorInfo = { errorClass: info?.errorClass ?? 'Transport' };
  if (info?.exitCode !== undefined) error.exitCode = info.exitCode;
  if (info?.signal !== undefined) error.signal = info.signal;
  if (info?.httpStatus !== undefined) error.httpStatus = info.httpStatus;
  return error;
}

function stepPayload(step: AskStepResult, full: boolean) {
  if (step.error !== undefined) {
    return { asker: step.asker, ok: false, error: eventError(step.errorInfo) };
  }
  return {
    asker: step.asker,
    ok: true,
    ...(step.answer === undefined ? {} : { digest: answerDigest(step.answer, full) }),
  };
}

function askEvents(
  run: AskRunInfo,
  steps: AskStepResult[],
  source: string,
  full: boolean
): EventInput[] {
  const runId = randomUUID();
  const fanout: EventInput = {
    topic: 'notify',
    kind: 'ask.fanout',
    key: runId,
    source,
    payload: {
      selection: run.selection,
      ...(run.planSource === undefined ? {} : { planSource: run.planSource }),
    },
  };
  const results = steps.map(step => ({
    topic: 'notify',
    kind: 'ask.step',
    key: `${runId}:${step.id}`,
    cause: runId,
    source,
    payload: stepPayload(step, full),
  }));
  return [fanout, ...results];
}

/** One budget, including the fanout. The per-event capture in
 * `publishOne` also isolates a connector that throws synchronously
 * before returning its promise. */
function publishBatch(
  events: EventsFacade,
  batch: EventInput[],
  timeoutMs: number
): Promise<boolean> {
  const deadline = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    deadline.resolve(false);
  }, timeoutMs);
  const pending = batch.map(event => publishOne(events, event, timeoutMs));
  return Promise.race([Promise.allSettled(pending), deadline.promise])
    .then(
      results =>
        results !== false && results.every(r => r.status === 'fulfilled' && r.value.published)
    )
    .finally(() => {
      clearTimeout(timer);
    });
}

/** One event publish with its rejection captured locally — a failed
 * publish is the batch verdict (`published: false`), never an unhandled
 * rejection racing the deadline. */
async function publishOne(
  events: EventsFacade,
  event: EventInput,
  timeoutMs: number
): Promise<EventPublishResult> {
  try {
    return await Promise.resolve().then(() => {
      return events.publish(event, { timeoutMs });
    });
  } catch (error) {
    return { published: false, reason: publishFailureReason(error) };
  }
}

function publishFailureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Publish fan-out and step events for an ask run. Fail-open and bounded. */
export async function publishAskEvents(
  dir: string,
  run: AskRunInfo,
  results: AskPlanResult['asks'],
  deps: AskEventsDeps = {}
): Promise<void> {
  try {
    const config = deps.config ?? loadConfig(dir);
    const events = deps.events ?? facade('events', { dir }, { prefer: config.connectors });
    const source = (deps.env ?? process.env).BRO_AGENT_ID || 'cli';
    const full = deps.fullAnswers ?? config.ask.events.fullAnswers;
    const batch = askEvents(run, Object.values(results), source, full);
    if (await publishBatch(events, batch, deps.timeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS)) return;
  } catch {
    // Never include a connector exception or its payload in the warning.
  }
  console.error('warning: ask: not all events could be published');
}
