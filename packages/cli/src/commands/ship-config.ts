/** `ship` config section (specs/BRO-21-ship.spec.md §CLI surface) — a
 *  separate module so plugins.ts registers the schema without importing
 *  the command's dependency tree (same pattern as watch-config.ts).
 *
 *  S1 reads `evidence.timeoutMin` only; `prePush`, `maxSlices`,
 *  `evidence.probes` and `delegate` arrive with the slices that read
 *  them — the closed schema names them as typos until then. */
import { js, type ConfigSection } from '@broject/core';

export interface ShipConfig {
  evidence: {
    /** Minutes the evidence stage waits on pending/unreported required
     *  checks before the verdict settles as `unverifiable`. */
    timeoutMin: number;
  };
}

/** Default wait budget — a CI pipeline's usual post-merge run fits. */
export const DEFAULT_EVIDENCE_TIMEOUT_MIN = 30;

/** One day — a longer wait is a stuck host, not a slow one. */
export const MAX_EVIDENCE_TIMEOUT_MIN = 1440;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** [0, MAX] — NaN and ±Infinity fall outside both bounds. */
const inBudget = (n: number): boolean =>
  Number.isInteger(n) && n >= 0 && n <= MAX_EVIDENCE_TIMEOUT_MIN;

function timeoutMin(raw: unknown): number {
  if (raw === undefined) return DEFAULT_EVIDENCE_TIMEOUT_MIN;
  if (typeof raw !== 'number' || !inBudget(raw)) {
    // invalid input fails loud — applySections names the key and falls
    // back to the defaults instead of silently waiting a wrong budget
    throw new Error(
      `ship.evidence.timeoutMin must be an integer in [0, ${MAX_EVIDENCE_TIMEOUT_MIN}], got ${JSON.stringify(raw)}`
    );
  }
  return raw;
}

/** bro.config.json `ship` section. */
export const shipSection: ConfigSection<ShipConfig> = raw => {
  const obj = isObj(raw) ? raw : {};
  const evidence = isObj(obj.evidence) ? obj.evidence : {};
  return { evidence: { timeoutMin: timeoutMin(evidence.timeoutMin) } };
};

shipSection.jsonSchema = js.obj({
  evidence: js.obj({
    timeoutMin: { type: 'integer', minimum: 0, maximum: MAX_EVIDENCE_TIMEOUT_MIN },
  }),
});
