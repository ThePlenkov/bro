/**
 * The spawn budget snapshot — the hard FACT a spawn decision filters on.
 *
 * Arithmetic is code, never the model: a period (operator-declared,
 * monthly by default), the spend already in it, and the cap the
 * operator set. Two sources feed the same shape (design §4):
 *
 * - `gateway` — the gateway's quota read, env `BROUTER_BUDGET_QUOTA_JSON`
 *   (`{"spent":1,"cap":2}`, per-provider keyed variant accepted).
 * - `ledger` — the local spend ledger (JSONL rows carrying `costUsd`),
 *   path from config; the cap is the source's own `capUsd`.
 *
 * A missing or unreadable source answers `unknown`, never zero: the
 * spawn filter degrades to pass-through and the journal records that
 * explicitly. Fail-open is the spawn layer's rule.
 */
import { readFileSync } from 'node:fs';

export type BudgetPeriodKind = 'monthly';

/** Where the budget numbers come from — the config's own declaration. */
export interface BudgetSource {
  kind: 'gateway' | 'ledger';
  /** the spend ledger's JSONL path — the ledger source only */
  path?: string;
  /** the period's USD cap — required by the ledger source */
  capUsd?: number;
  /** per-provider caps — an entry may be over while the total is not */
  providerCapsUsd?: Record<string, number>;
  /** the period — monthly is the only v1 period */
  period?: BudgetPeriodKind;
}

/** The period a snapshot prices — start inclusive, end exclusive. */
export interface BudgetPeriod {
  start: number;
  end: number;
}

/** A snapshot that could be read — the numbers the filter compares. */
export interface BudgetOk {
  state: 'ok';
  source: BudgetSource['kind'];
  period: BudgetPeriod;
  spentUsd: number;
  capUsd: number;
  remainingUsd: number;
  /** fractional days from `now` to the period's end (never negative) */
  daysLeft: number;
  /** the period's spend rate so far, USD/day */
  burnPerDayUsd: number;
  /** the period's spend per provider — the per-provider cap's input */
  byProvider: Record<string, number>;
  providerCapsUsd: Record<string, number>;
}

/** A snapshot that could not be read — an honest unknown, never zero. */
export interface BudgetUnknown {
  state: 'unknown';
  reason: string;
}

export type BudgetSnapshot = BudgetOk | BudgetUnknown;

const DAY_MS = 86_400_000;

/** The monthly period containing `now` — UTC calendar months. */
export function monthlyPeriod(now: number): BudgetPeriod {
  const d = new Date(now);
  return {
    start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
    end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
  };
}

function periodOf(now: number): BudgetPeriod {
  // monthly is the only v1 period (design §4); every spelling prices the
  // same calendar month until a second period lands
  return monthlyPeriod(now);
}

/** The unit rate — elapsed days floor at one, so the period's first
 *  day projects that day's own rate instead of dividing by zero. */
function burnPerDay(spentUsd: number, period: BudgetPeriod, now: number): number {
  const elapsedDays = Math.max((now - period.start) / DAY_MS, 1);
  return spentUsd / elapsedDays;
}

function unknown(reason: string): BudgetUnknown {
  return { state: 'unknown', reason };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An own-key read off a string-keyed map — the one place a computed key
 *  touches an object, so every caller avoids the raw index sink and a
 *  '__proto__' key cannot read the prototype chain. */
function at<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? Reflect.get(map, key) : undefined;
}

const finiteNonNegative = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Per-provider caps off the source — non-finite or negative entries
 *  never reach the arithmetic. */
function providerCaps(raw: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, cap] of Object.entries(raw ?? {})) {
    if (finiteNonNegative(cap)) {
      Object.defineProperty(out, name, {
        value: cap,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** The gateway quota — `{spent, cap}`, or `{providers: {name: {spent,
 *  cap}}}` for a per-provider read. Missing/invalid JSON is unknown. */
function gatewayQuota():
  | {
      spentUsd: number;
      capUsd: number;
      byProvider: Record<string, number>;
      providerCapsUsd: Record<string, number>;
    }
  | BudgetUnknown {
  const raw = process.env['BROUTER_BUDGET_QUOTA_JSON'];
  if (raw === undefined || raw.trim() === '') {
    return unknown('BROUTER_BUDGET_QUOTA_JSON is not set');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unknown('BROUTER_BUDGET_QUOTA_JSON is not valid JSON');
  }
  if (!isRecord(parsed)) {
    return unknown('BROUTER_BUDGET_QUOTA_JSON is not an object');
  }
  if (finiteNonNegative(parsed.spent) && finiteNonNegative(parsed.cap)) {
    return { spentUsd: parsed.spent, capUsd: parsed.cap, byProvider: {}, providerCapsUsd: {} };
  }
  if (isRecord(parsed.providers)) {
    return perProviderQuota(parsed.providers);
  }
  return unknown('BROUTER_BUDGET_QUOTA_JSON needs finite spent + cap');
}

/** The per-provider quota shape — every row needs finite spent + cap; the
 *  aggregate is the sum. An empty providers map carries NO quota data:
 *  treating it as a zero cap would reject every candidate, the opposite
 *  of unknown. */
function perProviderQuota(
  providers: Record<string, unknown>
):
  | {
      spentUsd: number;
      capUsd: number;
      byProvider: Record<string, number>;
      providerCapsUsd: Record<string, number>;
    }
  | BudgetUnknown {
  const byProvider: Record<string, number> = {};
  const providerCapsUsd: Record<string, number> = {};
  for (const [name, entry] of Object.entries(providers)) {
    const row = quotaRow(name, entry);
    if ('state' in row) return row;
    Object.defineProperty(byProvider, name, {
      value: row.spent,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(providerCapsUsd, name, {
      value: row.cap,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const spends = Object.values(byProvider);
  if (spends.length === 0) {
    return unknown('BROUTER_BUDGET_QUOTA_JSON.providers is empty — no quota rows');
  }
  return {
    spentUsd: spends.reduce((sum, v) => sum + v, 0),
    capUsd: Object.values(providerCapsUsd).reduce((sum, v) => sum + v, 0),
    byProvider,
    providerCapsUsd,
  };
}

/** One provider's quota row — finite spent + cap, or the unknown naming
 *  the offending row. */
function quotaRow(name: string, entry: unknown): { spent: number; cap: number } | BudgetUnknown {
  if (!isRecord(entry) || !finiteNonNegative(entry.spent) || !finiteNonNegative(entry.cap)) {
    return unknown(`BROUTER_BUDGET_QUOTA_JSON.providers.${name} needs spent + cap`);
  }
  return { spent: entry.spent, cap: entry.cap };
}

/** One parsed ledger row that carries a cost — rows without `costUsd`
 *  are honest unknowns and contribute nothing. */
interface LedgerRow {
  ts: number;
  provider: string;
  costUsd: number;
}

function ledgerRows(text: string): LedgerRow[] {
  const rows: LedgerRow[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // a torn line costs its own row, never the snapshot
    }
    if (!isRecord(parsed) || !finiteNonNegative(parsed.costUsd)) {
      continue;
    }
    const ts = typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : Number.NaN;
    if (!Number.isFinite(ts)) {
      continue;
    }
    rows.push({
      ts,
      provider: typeof parsed.provider === 'string' ? parsed.provider : '',
      costUsd: parsed.costUsd,
    });
  }
  return rows;
}

/** The ledger spend inside the period, per provider. */
function ledgerSpend(
  path: string,
  period: BudgetPeriod
): { spentUsd: number; byProvider: Record<string, number> } | BudgetUnknown {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the path is the operator's configured ledger/formula, read-only
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return unknown(
      `spend ledger ${path} is unreadable — ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const byProvider: Record<string, number> = {};
  let spentUsd = 0;
  for (const row of ledgerRows(text)) {
    if (row.ts < period.start || row.ts >= period.end) {
      continue;
    }
    spentUsd += row.costUsd;
    const prior = at(byProvider, row.provider) ?? 0;
    Object.defineProperty(byProvider, row.provider, {
      value: prior + row.costUsd,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { spentUsd, byProvider };
}

/** Read the configured source at `now` — `unknown` on any gap, never a
 *  guessed zero. */
export function budgetSnapshot(source: BudgetSource, now: number): BudgetSnapshot {
  const period = periodOf(now);
  const base = source.kind === 'gateway' ? gatewayQuota() : ledgerSource(source, period);
  if ('state' in base) {
    return base;
  }
  const remainingUsd = Math.max(base.capUsd - base.spentUsd, 0);
  return {
    state: 'ok',
    source: source.kind,
    period,
    spentUsd: base.spentUsd,
    capUsd: base.capUsd,
    remainingUsd,
    daysLeft: Math.max((period.end - now) / DAY_MS, 0),
    burnPerDayUsd: burnPerDay(base.spentUsd, period, now),
    byProvider: base.byProvider,
    // the operator's configured caps are the policy layer — they merge
    // over whatever the source itself reported, per provider, for both
    // source kinds alike (a gateway's aggregate data never silences them)
    providerCapsUsd: { ...base.providerCapsUsd, ...providerCaps(source.providerCapsUsd) },
  };
}

/** The ledger source's numbers — the cap is configuration, the spend is
 *  the file's period rows. */
function ledgerSource(
  source: BudgetSource,
  period: BudgetPeriod
):
  | {
      spentUsd: number;
      capUsd: number;
      byProvider: Record<string, number>;
      providerCapsUsd: Record<string, number>;
    }
  | BudgetUnknown {
  const path = source.path;
  if (path === undefined || path.trim() === '') {
    return unknown('ledger budget source has no path');
  }
  if (!finiteNonNegative(source.capUsd)) {
    return unknown('ledger budget source has no finite capUsd');
  }
  const spend = ledgerSpend(path, period);
  if ('state' in spend) {
    return spend;
  }
  return {
    spentUsd: spend.spentUsd,
    capUsd: source.capUsd,
    byProvider: spend.byProvider,
    providerCapsUsd: providerCaps(source.providerCapsUsd),
  };
}

/** Whether one provider is over its cap — the provider's own cap when
 *  declared, else the period's total. An unknown snapshot is never
 *  over: the filter's own contract handles the unknown. */
export function overBudget(snapshot: BudgetSnapshot, provider: string): boolean {
  if (snapshot.state !== 'ok') {
    return false;
  }
  const cap = at(snapshot.providerCapsUsd, provider);
  if (cap !== undefined) {
    return (at(snapshot.byProvider, provider) ?? 0) >= cap;
  }
  return snapshot.spentUsd >= snapshot.capUsd;
}

/** The budget filter's verdict — unknown passes WITH its reason (the
 *  journal records the degradation, the spawn proceeds). */
export function budgetFilter(
  snapshot: BudgetSnapshot,
  provider: string
): { pass: boolean; reason?: string } {
  if (snapshot.state === 'unknown') {
    return { pass: true, reason: 'budget unknown' };
  }
  if (!overBudget(snapshot, provider)) {
    return { pass: true };
  }
  // the reason names the numbers that actually fired — the provider's own
  // spend against its own cap when a per-provider cap binds, the period
  // aggregate only when no provider cap exists
  const providerCap = at(snapshot.providerCapsUsd, provider);
  if (providerCap !== undefined) {
    const providerSpent = at(snapshot.byProvider, provider) ?? 0;
    return {
      pass: false,
      reason: `over budget — ${provider} $${providerSpent.toFixed(2)} of $${providerCap.toFixed(2)} spent`,
    };
  }
  return {
    pass: false,
    reason: `over budget — $${snapshot.spentUsd.toFixed(2)} of $${snapshot.capUsd.toFixed(2)} spent`,
  };
}
