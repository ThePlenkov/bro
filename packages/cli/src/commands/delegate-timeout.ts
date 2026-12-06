/** Shared `--wait` deadline bounds for fleet delegation. Kept separate
 *  from the delegate command graph so config parsers can reuse them
 *  without importing provider/spawn machinery. */
export const DEFAULT_TIMEOUT_SEC = 120;

/** 24h — beyond that a "sync ask" isn't one, and the deadline math
 *  approaches the runtime timer ceiling (~24.8d). */
export const MAX_TIMEOUT_SEC = 86_400;

/** The shared positive, finite, bounded `--wait` deadline shape. */
export function isDelegateTimeoutSec(sec: unknown): sec is number {
  if (typeof sec !== 'number') return false;
  if (!Number.isFinite(sec)) return false;
  if (sec <= 0) return false;
  return sec <= MAX_TIMEOUT_SEC;
}
