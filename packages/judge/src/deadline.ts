/**
 * The shared-deadline seam for judge backends (spec:
 * specs/sessions/bro-f4ot.2-judge.md). `judge.timeoutMs` bounds the
 * WHOLE chained decide() — primary, retries, and escalation included.
 * Backends built in-package accept the run's absolute deadline
 * (epoch ms) via `decideWithin`; a foreign JudgeFacade without it is
 * raced against the same clock.
 */

import type { DecideResult, JudgeFacade, JudgeQuestion } from '@broject/core';
import { JudgeUnavailable } from '@broject/core';
import { remaining } from '@broject/providers';

/** Internal deadline seam — backends built by this package accept the
 *  run's absolute deadline (epoch ms) so `judge.timeoutMs` bounds the
 *  whole chained call: primary, retries, and escalation included. A
 *  foreign JudgeFacade without it is raced against the same clock. */
export interface DeadlineJudge extends JudgeFacade {
  decideWithin(
    state: unknown,
    questions: Record<string, JudgeQuestion>,
    deadline: number
  ): Promise<DecideResult>;
}

export function isDeadlineJudge(f: JudgeFacade): f is DeadlineJudge {
  return typeof (f as DeadlineJudge).decideWithin === 'function';
}

/** The payload granule the timeout budget scales in — one
 *  `judge.timeoutMs` per granule of serialized decide input. */
export const TIMEOUT_SCALE_GRANULE_BYTES = 4096;

/** The scaling cap — a pathological payload still bounds the call. */
export const TIMEOUT_SCALE_CAP = 8;

/** The decide payload's serialized size — best effort: a circular or
 *  unserializable input reads as zero (the base budget), never a
 *  crash inside the budget arithmetic. */
const payloadBytes = (state: unknown, questions: unknown): number => {
  try {
    // the granule is serialized-wire bytes — JS string length counts
    // UTF-16 code units and underbudgets non-ASCII payloads
    return Buffer.byteLength(JSON.stringify({ state, questions }), 'utf8');
  } catch {
    return 0;
  }
};

/** `judge.timeoutMs` scaled to the decide payload (bro-l42lx.11).
 *  A reasoning backend's latency grows with the prompt it must read —
 *  a fixed small budget turned every large spec-stage settle into a
 *  spurious timeout (empirically minutes on free lanes against a
 *  multi-KB spec draft, while the same backend answers a trivial
 *  question in under a second). The budget scales linearly, one
 *  timeoutMs per payload granule, capped at TIMEOUT_SCALE_CAP times
 *  the base so the call stays bounded either way. */
export function judgeBudgetMs(timeoutMs: number, state: unknown, questions: unknown): number {
  const granules = Math.ceil(payloadBytes(state, questions) / TIMEOUT_SCALE_GRANULE_BYTES);
  const scale = Math.min(Math.max(granules, 1), TIMEOUT_SCALE_CAP);
  return timeoutMs * scale;
}

/** The decide()/decideWithin() pair every in-package backend returns —
 *  `judge.timeoutMs` is the whole-call budget, scaled to the payload
 *  ({@link judgeBudgetMs}); a spent deadline fails open before any
 *  fetch. */
export function deadlineJudge(
  timeoutMs: number,
  decideWithin: DeadlineJudge['decideWithin']
): DeadlineJudge {
  return {
    decide: (state, questions) =>
      decideWithin(state, questions, Date.now() + judgeBudgetMs(timeoutMs, state, questions)),
    decideWithin: (state, questions, deadline) => {
      if (remaining(deadline) <= 0) {
        return Promise.reject(new JudgeUnavailable('judge budget spent'));
      }
      return decideWithin(state, questions, deadline);
    },
  };
}

/** Node's maximum one-shot timer delay — larger values clamp to 1ms,
 *  so a long judge budget must re-arm instead of passing through. */
export const NODE_MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Arm the deadline timer in platform-sized chunks. The Promise
 *  rejects only once Date.now() reaches the deadline; intermediate
 *  expirations just re-arm the remaining budget. */
function deadlineRejection(deadline: number, assign: (t: ReturnType<typeof setTimeout>) => void) {
  return new Promise<never>((_, reject) => {
    const arm = (): void => {
      const left = deadline - Date.now();
      if (!Number.isFinite(left)) {
        reject(new JudgeUnavailable('judge deadline is not finite'));
        return;
      }
      if (left <= 0) {
        reject(new JudgeUnavailable('judge backend timed out'));
        return;
      }
      assign(setTimeout(arm, Math.min(left, NODE_MAX_TIMER_DELAY_MS)));
    };
    arm();
  });
}

/** decide() against the shared deadline — native when the backend
 *  speaks decideWithin, raced otherwise (the foreign call may outlive
 *  its welcome in the background; the chain still returns on time). */
export async function callWithin(
  backend: JudgeFacade,
  state: unknown,
  questions: Record<string, JudgeQuestion>,
  deadline: number
): Promise<DecideResult> {
  if (isDeadlineJudge(backend)) {
    return backend.decideWithin(state, questions, deadline);
  }
  const left = deadline - Date.now();
  if (left <= 0) {
    throw new JudgeUnavailable('judge budget spent');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      backend.decide(state, questions),
      deadlineRejection(deadline, t => {
        timer = t;
      }),
    ]);
  } finally {
    // an armed timer pinning the process after the race settled is a
    // resource leak, not patience
    clearTimeout(timer);
  }
}
