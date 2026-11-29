/**
 * The router's health read-model — one verdict per served model: can it
 * serve right now, and if not, why and until when.
 *
 * The model is the shared contract between the router's store (which
 * RECORDS the facts: the wall it saw, the sessions it holds) and the
 * route table (which CONSUMES the verdicts: a walled model is skipped,
 * with the reason attached).
 *
 * The key is the honest id — `<provider>/<model>` — the same spelling the
 * catalog speaks. A lane without a model keys as the bare provider.
 */
export type HealthReason = 'rate-limited' | 'quota' | 'session-cap' | 'lane-busy';

export type HealthStatus = 'unknown' | 'healthy' | 'degraded' | 'down';

/** One model's verdict. `unknown` is absent evidence, not proven healthy:
 * callers may fail open for it, but must keep that distinction observable. */
export interface HealthVerdict {
  /** evidence state; absent on older caller-created snapshots only */
  status?: HealthStatus;
  /** can this (provider, model) serve right now */
  available: boolean;
  /** why not — absent when it can */
  reason?: HealthReason;
  /** when the wall lifts (epoch ms) */
  until?: number;
  /** the situation in words — the CLI prints this, the model never reads it */
  detail?: string;
  /** the sessions the router holds open — a fact the caller weighs
   *  against its OWN cap; the ledger does not know the cap */
  openSessions?: number;
  /** requests served in the current router window */
  requests?: number;
  /** tokens served in the current router window */
  tokens?: number;
}

/** provider/model → verdict. The snapshot is a point-in-time read. */
export type HealthSnapshot = Record<string, HealthVerdict>;

/** Classify an entry, including the explicit fail-open answer for no data. */
export function healthStatus(verdict: HealthVerdict | undefined): HealthStatus {
  if (verdict?.status !== undefined) return verdict.status;
  if (verdict === undefined) return 'unknown';
  return verdict.available ? 'healthy' : 'down';
}

/** The honest id the snapshot is keyed by — `<provider>/<model>`, or the
 *  bare provider for a lane that serves no model of its own. */
export function healthKey(provider: string, model?: string): string {
  return model === undefined || model === '' ? provider : `${provider}/${model}`;
}
