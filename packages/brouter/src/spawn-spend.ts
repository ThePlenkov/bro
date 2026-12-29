/**
 * Per-provider spend snapshots — each provider entry declares its own
 * spend source and caps, and every declared period (day/week/month)
 * stacks: a provider is spendable only while every period is under its
 * cap (design §4). Arithmetic is code; the snapshot is the fact.
 *
 * - `ledger` — the local spend ledger, only rows whose `provider` is the
 *   entry's name, only the periods `caps` declares.
 * - `gateway` — an env var holding JSON `{ "<period>": { "spent": n,
 *   "cap"?: n } }`, or the legacy `{ "spent": n, "cap": n }` (monthly).
 *   A declared config cap wins over the JSON cap.
 *
 * A period without a cap from either side, or with a non-finite or
 * negative number, is dropped — never read as a zero cap that rejects
 * every candidate. A ledger window whose rows cannot be priced is named
 * in `unknownPeriods` while the other windows keep their totals. No
 * usable periods left answers `unknown`: the filter passes through and
 * the journal records why.
 */
import {
  BUDGET_PERIODS,
  type BudgetPeriod,
  type BudgetPeriodKind,
  type BudgetUnknown,
  ledgerWindowSpend,
  periodWindow,
} from './spawn-budget.ts';

export interface PeriodCaps {
  daily?: number;
  weekly?: number;
  monthly?: number;
}

export interface ProviderSpendSource {
  source: 'gateway' | 'ledger';
  /** the env var holding the gateway's spend JSON — gateway only */
  env?: string;
  /** the spend ledger's JSONL path — ledger only */
  path?: string;
  caps?: PeriodCaps;
}

export interface PeriodSpend {
  period: BudgetPeriodKind;
  window: BudgetPeriod;
  spentUsd: number;
  capUsd: number;
}

export interface PeriodSpendUnknown {
  period: BudgetPeriodKind;
  window: BudgetPeriod;
  reason: string;
}

export type SpendSnapshot =
  | {
      state: 'ok';
      source: 'gateway' | 'ledger';
      periods: PeriodSpend[];
      /** ledger windows that could not be priced; completed windows stay usable */
      unknownPeriods: PeriodSpendUnknown[];
    }
  | { state: 'unknown'; reason: string };

/** One period's raw read before the cap is settled. */
interface RawAmount {
  spent: unknown;
  cap: unknown;
}
type RawAmounts = Map<BudgetPeriodKind, RawAmount>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const finiteNonNegative = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** An own-key read off a plain object — the one place a computed key
 *  touches an object, so '__proto__' cannot read the prototype chain. */
function own(map: object | undefined, key: string): unknown {
  return map !== undefined && Object.hasOwn(map, key) ? Reflect.get(map, key) : undefined;
}

function unknown(reason: string): BudgetUnknown {
  return { state: 'unknown', reason };
}

function isBudgetUnknown(value: unknown): value is BudgetUnknown {
  return isRecord(value) && value.state === 'unknown' && typeof value.reason === 'string';
}

/** The config cap for a period when declared, else the source's own. */
function settledCap(caps: PeriodCaps | undefined, period: BudgetPeriodKind, fallback: unknown) {
  const declared = own(caps, period);
  return declared === undefined ? fallback : declared;
}

/** Every period with a finite spend and cap, in BUDGET_PERIODS order. */
function settledPeriods(raw: RawAmounts, caps: PeriodCaps | undefined, now: number) {
  const periods: PeriodSpend[] = [];
  for (const period of BUDGET_PERIODS) {
    const amount = raw.get(period);
    if (amount === undefined) continue;
    const capUsd = settledCap(caps, period, amount.cap);
    if (!finiteNonNegative(amount.spent) || !finiteNonNegative(capUsd)) continue;
    periods.push({
      period,
      window: periodWindow(period, now),
      spentUsd: amount.spent,
      capUsd,
    });
  }
  return periods;
}

/** The gateway JSON's per-period amounts — the legacy flat shape is the
 *  monthly period. */
function gatewayAmounts(parsed: Record<string, unknown>): RawAmounts {
  if ('spent' in parsed) return new Map([['monthly', { spent: parsed.spent, cap: parsed.cap }]]);
  const raw: RawAmounts = new Map();
  for (const period of BUDGET_PERIODS) {
    const entry = own(parsed, period);
    if (isRecord(entry)) raw.set(period, { spent: entry.spent, cap: entry.cap });
  }
  return raw;
}

function readGatewayJson(
  env: string
): { state: 'read'; json: Record<string, unknown> } | BudgetUnknown {
  const text = own(process.env, env);
  if (typeof text !== 'string' || text.trim() === '') return unknown(`${env} is not set`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unknown(`${env} is not valid JSON`);
  }
  return isRecord(parsed) ? { state: 'read', json: parsed } : unknown(`${env} is not an object`);
}

/** The one spend-read context — source declaration, provider identity,
 *  and the clock reading travel together instead of as loose primitives. */
interface SnapshotQuery {
  provider: string;
  src: ProviderSpendSource;
  now: number;
}

function gatewaySnapshot({ provider, src, now }: SnapshotQuery): SpendSnapshot {
  const env = src.env;
  if (env === undefined || env.trim() === '') {
    return unknown(`providers.${provider}.spend gateway source names no env`);
  }
  const read = readGatewayJson(env);
  if (read.state === 'unknown') return read;
  const periods = settledPeriods(gatewayAmounts(read.json), src.caps, now);
  if (periods.length === 0) {
    return unknown(`${env} carries no period with a finite spent and cap`);
  }
  return { state: 'ok', source: 'gateway', periods, unknownPeriods: [] };
}

/** Split the ledger's per-window outcomes into priceable amounts and the
 *  windows that stay explicitly unknown. */
function ledgerAmounts(
  spend: Partial<Record<BudgetPeriodKind, unknown>>,
  kinds: readonly BudgetPeriodKind[],
  now: number
): { raw: RawAmounts; unknownPeriods: PeriodSpendUnknown[] } {
  const raw: RawAmounts = new Map();
  const unknownPeriods: PeriodSpendUnknown[] = [];
  for (const period of kinds) {
    const amount = own(spend, period);
    if (isBudgetUnknown(amount)) {
      unknownPeriods.push({ period, window: periodWindow(period, now), reason: amount.reason });
    } else {
      raw.set(period, { spent: amount, cap: undefined });
    }
  }
  return { raw, unknownPeriods };
}

function ledgerSnapshot({ provider, src, now }: SnapshotQuery): SpendSnapshot {
  const path = src.path;
  if (path === undefined || path.trim() === '') {
    return unknown(`providers.${provider}.spend ledger source names no path`);
  }
  const kinds = BUDGET_PERIODS.filter(period => finiteNonNegative(own(src.caps, period)));
  if (kinds.length === 0) return unknown(`providers.${provider}.spend declares no caps`);
  const spend = ledgerWindowSpend(path, kinds, now, provider);
  if ('state' in spend) return spend;
  const { raw, unknownPeriods } = ledgerAmounts(spend, kinds, now);
  const periods = settledPeriods(raw, src.caps, now);
  if (periods.length === 0) {
    return unknown(
      unknownPeriods[0]?.reason ?? `providers.${provider}.spend has no usable period totals`
    );
  }
  return { state: 'ok', source: 'ledger', periods, unknownPeriods };
}

const SNAPSHOTS: Record<ProviderSpendSource['source'], (query: SnapshotQuery) => SpendSnapshot> = {
  gateway: gatewaySnapshot,
  ledger: ledgerSnapshot,
};

/** One provider's spend per declared period at `now` — `unknown` on any
 *  gap, never a guessed zero. */
export function providerSpendSnapshot(
  provider: string,
  src: ProviderSpendSource,
  now: number
): SpendSnapshot {
  const snapshot = Object.hasOwn(SNAPSHOTS, src.source) ? SNAPSHOTS[src.source] : undefined;
  return snapshot === undefined
    ? unknown(`providers.${provider}.spend names an unknown source`)
    : snapshot({ provider, src, now });
}
