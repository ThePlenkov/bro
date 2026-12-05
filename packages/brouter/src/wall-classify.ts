/**
 * The wall classifier — turn-end failure text to a typed verdict.
 *
 * ACP-agent walls never surface as HTTP 429s to bro: the wall arrives as
 * turn-failure prose inside the session ("Free usage limit reached"). This
 * is the detection layer the migration brain consults first. Pure: zero IO,
 * zero clock reads — the text in, the verdict out (spec bro-5gl6g.2).
 *
 * Conservative by contract: ambiguous text is not a wall. A false positive
 * migrates a healthy session; a false negative only costs the failure the
 * client would have seen anyway.
 */
import type { HealthReason } from '@broject/core';

export type WallVerdict =
  | { wall: false }
  | { wall: true; reason: HealthReason; retryAfterMs: number | null };

const QUOTA =
  /free usage limit|usage limit (has been )?reached|quota (exhausted|exceeded)|insufficient.?quota/i;
const RATE_LIMIT = /rate.?limit|too many requests|\b429\b/i;
const RETRY_AFTER = /retry after (\d+)\s*(second|minute|sec|min)/i;

/** Classify turn-failure text. The reason follows the ledger vocabulary;
 *  a wall whose family the text does not name is rate-limited — the
 *  shorter-window default, matching the ledger's own fallback. */
export function classifyWall(text: string): WallVerdict {
  if (!text) return { wall: false };
  const quota = QUOTA.test(text);
  const rate = RATE_LIMIT.test(text);
  if (!quota && !rate) return { wall: false };
  const retry = RETRY_AFTER.exec(text);
  const retryAfterMs = retry
    ? Number(retry[1]) * (retry[2].toLowerCase().startsWith('min') ? 60_000 : 1_000)
    : null;
  return { wall: true, reason: quota ? 'quota' : 'rate-limited', retryAfterMs };
}
