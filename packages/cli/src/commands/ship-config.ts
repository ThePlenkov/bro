/** `ship` config section (specs/BRO-21-ship.spec.md §CLI surface) — a
 *  separate module so plugins.ts registers the schema without importing
 *  the command's dependency tree (same pattern as watch-config.ts).
 *
 *  S1 reads `evidence.timeoutMin`, S6 `prePush`; `delegate` pins the
 *  spec-author turn. `maxSlices` arrives with the slice that reads it —
 *  the closed schema names it as a typo until then. */
import { type ConfigSection, js } from '@broject/core';
import { isDelegateTimeoutSec, MAX_TIMEOUT_SEC } from './delegate-timeout.ts';

export interface ShipConfig {
  evidence: {
    /** Minutes the evidence stage waits on pending/unreported required
     *  checks before the verdict settles as `unverifiable`. */
    timeoutMin: number;
  };
  /** Push guards (§Push guards, slice S6) — ordered commands run in the
   *  slice worktree before every push; a red one opens a fix round. A
   *  command carrying `--no-verify` is refused. */
  prePush: string[];
  /** spec-author's pooled delegate pin — provider required when model
   *  is pinned; absent keeps fleet.routing's default lane. */
  delegate: {
    provider?: string;
    model?: string;
    /** spec-author's synchronous delegate wait budget in seconds. */
    timeoutSec?: number;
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

/** A token that skips git hooks — refused in a guard (the pipeline's
 *  runPushGuards refuses it again at run time). */
const BYPASS = '--no-verify';

/** One guard command — a non-empty string without the bypass flag. */
function guardCommand(cmd: unknown, i: number): string {
  if (typeof cmd !== 'string' || cmd.trim() === '') {
    throw new Error(`ship.prePush[${i}] must be a non-empty command string`);
  }
  if (cmd.split(/\s+/).includes(BYPASS)) {
    throw new Error(`ship.prePush[${i}] ${JSON.stringify(cmd)} bypasses hooks — forbidden`);
  }
  return cmd.trim();
}

function prePush(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('ship.prePush must be an array of commands');
  return raw.map((cmd: unknown, i: number) => guardCommand(cmd, i));
}

function delegateString(raw: unknown, key: 'provider' | 'model'): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`ship.delegate.${key} must be a non-empty string`);
  }
  return raw.trim();
}

function delegateTimeout(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (!isDelegateTimeoutSec(raw)) {
    throw new Error(
      `ship.delegate.timeoutSec must be a number in (0, ${MAX_TIMEOUT_SEC}] seconds, got ${JSON.stringify(raw)}`
    );
  }
  return raw;
}

/** Drop absent optional pins without a branch per key. */
const compactDefined = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Partial<T>;

function delegate(raw: unknown): ShipConfig['delegate'] {
  if (raw === undefined) return {};
  if (!isObj(raw)) throw new Error('ship.delegate must be an object');
  const pin = {
    provider: delegateString(raw.provider, 'provider'),
    model: delegateString(raw.model, 'model'),
    timeoutSec: delegateTimeout(raw.timeoutSec),
  };
  if (pin.model !== undefined && pin.provider === undefined) {
    throw new Error('ship.delegate.model requires ship.delegate.provider');
  }
  return compactDefined(pin);
}

/** A bad delegate pin must not poison the guards beside it: applySections
 *  falls back to schema(undefined) for a throwing section, so a section-level
 *  throw here would silently erase every configured prePush guard. Report the
 *  bad subkey and default only that subkey; malformed prePush itself still
 *  throws (a guard typo must never degrade to an unguarded push). */
function delegateOrDefault(raw: unknown): ShipConfig['delegate'] {
  try {
    return delegate(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`warning: bro.config "ship.delegate" invalid (${msg}) — using default`);
    return {};
  }
}

/** bro.config.json `ship` section. */
export const shipSection: ConfigSection<ShipConfig> = raw => {
  const obj = isObj(raw) ? raw : {};
  const evidence = isObj(obj.evidence) ? obj.evidence : {};
  return {
    evidence: { timeoutMin: timeoutMin(evidence.timeoutMin) },
    prePush: prePush(obj.prePush),
    delegate: delegateOrDefault(obj.delegate),
  };
};

shipSection.jsonSchema = js.obj({
  prePush: { type: 'array', items: { type: 'string', minLength: 1 } },
  delegate: {
    anyOf: [
      js.obj(
        {
          provider: { type: 'string', minLength: 1 },
          model: { type: 'string', minLength: 1 },
          timeoutSec: { type: 'number', exclusiveMinimum: 0, maximum: MAX_TIMEOUT_SEC },
        },
        { required: ['provider'] }
      ),
      // no model without its provider — this variant is the no-model shape
      js.obj({
        provider: { type: 'string', minLength: 1 },
        timeoutSec: { type: 'number', exclusiveMinimum: 0, maximum: MAX_TIMEOUT_SEC },
      }),
    ],
  },
  evidence: js.obj({
    timeoutMin: { type: 'integer', minimum: 0, maximum: MAX_EVIDENCE_TIMEOUT_MIN },
  }),
});
