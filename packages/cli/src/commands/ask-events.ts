/**
 * ask-events — events recording for `bro ask` and the askers plane.
 *
 * Every fan-out run emits:
 *  - one `ask.fanout` event: run id as key, selection and planSource
 *    as payload (no prompts, no answers).
 *  - one `ask.step` event per asker result: asker name as key, run id
 *    as cause, ok/error presence metadata, and an answer digest by default.
 *
 * Internal search results must never leak into event sinks. By default
 * (`fullAnswers` = false), the payload carries `{ length, sha256, prefix }`
 * (first 256 characters) rather than the raw answer. When `fullAnswers` = true,
 * the full answer string rides the event.
 *
 * Fail-open by contract: any failure resolving the facade or publishing
 * must never fail the ask run.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  facade,
  loadConfig,
  type EventsFacade,
  type EventInput,
  type EventPublishResult,
} from '@broject/core';
import { bounded } from '../planes/helpers.ts';

export interface AnswerDigestObject {
  length: number;
  sha256: string;
  prefix: string;
}

export type AnswerDigest = string | AnswerDigestObject;

/** Compute the answer digest or return full text based on `fullAnswers` policy. */
export function answerDigest(answer: string, full: boolean): AnswerDigest {
  if (full) {
    return answer;
  }
  const hash = createHash('sha256').update(answer).digest('hex');
  return {
    length: answer.length,
    sha256: hash,
    prefix: answer.slice(0, 256),
  };
}

export interface AskEventsDeps {
  events?: EventsFacade;
  env?: Record<string, string | undefined>;
  fullAnswers?: boolean;
  timeoutMs?: number;
}

export interface AskRunInfo {
  selection: string[];
  planSource?: string;
}

export interface AskStepResult {
  asker: string;
  answer?: string;
  error?: string;
}

const DEFAULT_PUBLISH_TIMEOUT_MS = 2_000;

function resolveEventsFacade(dir: string, deps?: AskEventsDeps): EventsFacade | undefined {
  if (deps?.events !== undefined) {
    return deps.events;
  }
  try {
    const prefer = loadConfig(dir).connectors;
    return facade('events', { dir }, prefer === undefined ? {} : { prefer });
  } catch {
    return undefined;
  }
}

/** Publish fan-out and step events for an ask run. Fail-open and bounded. */
export async function publishAskEvents(
  dir: string,
  run: AskRunInfo,
  results: Record<string, AskStepResult>,
  deps?: AskEventsDeps
): Promise<void> {
  try {
    const events = resolveEventsFacade(dir, deps);
    if (events === undefined) {
      return;
    }

    const env = deps?.env ?? process.env;
    const source =
      env.BRO_AGENT_ID !== undefined && env.BRO_AGENT_ID !== '' ? env.BRO_AGENT_ID : 'cli';

    const full = deps?.fullAnswers ?? loadConfig(dir).ask.events.fullAnswers;
    const timeout = deps?.timeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS;

    const runId = randomUUID();

    const publishBounded = async (event: EventInput): Promise<EventPublishResult> => {
      return await bounded(events.publish(event), timeout, {
        published: false,
        reason: 'publish-timeout',
      });
    };

    // 1. One ask.fanout event per run
    const fanoutEvent: EventInput = {
      topic: 'notify',
      kind: 'ask.fanout',
      key: runId,
      source,
      payload: {
        selection: run.selection,
        ...(run.planSource !== undefined ? { planSource: run.planSource } : {}),
      },
    };
    await publishBounded(fanoutEvent);

    // 2. One ask.step event per asker result
    for (const [key, res] of Object.entries(results)) {
      const stepPayload: Record<string, unknown> = {
        asker: res.asker ?? key,
        ok: res.error === undefined,
      };
      if (res.answer !== undefined) {
        stepPayload.digest = answerDigest(res.answer, full);
      }
      if (res.error !== undefined) {
        stepPayload.error = res.error;
      }

      const stepEvent: EventInput = {
        topic: 'notify',
        kind: 'ask.step',
        key: res.asker ?? key,
        cause: runId,
        source,
        payload: stepPayload,
      };
      await publishBounded(stepEvent);
    }
  } catch {
    // Fail-open: any unexpected error in event publishing must not fail the ask run.
  }
}
