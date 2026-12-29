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
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SPEND_LEDGER_MAX_ROWS, spendLedgerTruncated } from '@broject/core';

export type BudgetPeriodKind = 'daily' | 'weekly' | 'monthly';

/** Every period kind, in the order every period list is emitted in. */
export const BUDGET_PERIODS: readonly BudgetPeriodKind[] = ['daily', 'weekly', 'monthly'];

/** Where the budget numbers come from — the config's own declaration. */
export interface BudgetSource {
  kind: 'gateway' | 'ledger';
  /** the spend ledger's JSONL path — the ledger source only */
  path?: string;
  /** the period's USD cap — required by the ledger source */
  capUsd?: number;
  /** per-provider caps — an entry may be over while the total is not */
  providerCapsUsd?: Record<string, number>;
  /** the period this source prices — monthly when omitted */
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
  /** Aggregate-only gateway replies have no per-provider spend signal. */
  scope?: 'aggregate' | 'provider';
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

/** The daily period containing `now` — the UTC calendar day. */
export function dailyPeriod(now: number): BudgetPeriod {
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return { start, end: start + DAY_MS };
}

/** The weekly period containing `now` — the ISO week, Monday 00:00 UTC
 *  inclusive to the next Monday exclusive; it may cross a month. */
export function weeklyPeriod(now: number): BudgetPeriod {
  const day = dailyPeriod(now).start;
  const sinceMonday = (new Date(day).getUTCDay() + 6) % 7;
  const start = day - sinceMonday * DAY_MS;
  return { start, end: start + 7 * DAY_MS };
}

const PERIOD_WINDOWS: Record<BudgetPeriodKind, (now: number) => BudgetPeriod> = {
  daily: dailyPeriod,
  weekly: weeklyPeriod,
  monthly: monthlyPeriod,
};

/** The window of one period kind containing `now`. */
export function periodWindow(kind: BudgetPeriodKind, now: number): BudgetPeriod {
  const window = at(PERIOD_WINDOWS, kind);
  if (window === undefined) throw new Error(`unknown budget period kind: ${String(kind)}`);
  return window(now);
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

interface QuotaAmount {
  spentUsd: number;
  capUsd: number;
}
interface Quota extends QuotaAmount {
  scope: NonNullable<BudgetOk['scope']>;
  byProvider: Record<string, number>;
  providerCapsUsd: Record<string, number>;
}

function quotaAmount(raw: unknown): QuotaAmount | undefined {
  if (!isRecord(raw)) return undefined;
  const { spent, cap } = raw;
  return finiteNonNegative(spent) && finiteNonNegative(cap)
    ? { spentUsd: spent, capUsd: cap }
    : undefined;
}

/** The gateway quota — aggregate or provider rows. */
function gatewayQuota(): Quota | BudgetUnknown {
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
  const amount = quotaAmount(parsed);
  if (amount !== undefined) {
    return { ...amount, scope: 'aggregate', byProvider: {}, providerCapsUsd: {} };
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
function perProviderQuota(providers: Record<string, unknown>): Quota | BudgetUnknown {
  const rows = new Map<string, QuotaAmount>();
  for (const [name, entry] of Object.entries(providers)) {
    const row = quotaAmount(entry);
    if (row === undefined)
      return unknown(`BROUTER_BUDGET_QUOTA_JSON.providers.${name} needs spent + cap`);
    rows.set(name, row);
  }
  if (rows.size === 0) {
    return unknown('BROUTER_BUDGET_QUOTA_JSON.providers is empty — no quota rows');
  }
  const byProvider = Object.fromEntries([...rows].map(([name, row]) => [name, row.spentUsd]));
  const providerCapsUsd = Object.fromEntries([...rows].map(([name, row]) => [name, row.capUsd]));
  const spentUsd = finiteSum(Object.values(byProvider));
  const capUsd = finiteSum(Object.values(providerCapsUsd));
  if (spentUsd === undefined || capUsd === undefined) {
    return unknown('BROUTER_BUDGET_QUOTA_JSON provider totals do not sum to finite numbers');
  }
  return {
    scope: 'provider',
    spentUsd,
    capUsd,
    byProvider,
    providerCapsUsd,
  };
}

function finiteSum(values: readonly number[]): number | undefined {
  let sum = 0;
  for (const value of values) {
    sum += value;
    if (!Number.isFinite(sum)) return undefined;
  }
  return sum;
}

/** One parsed ledger row that carries a cost. Rows without a usable
 *  `costUsd` are not skipped silently: they are collected with their
 *  timestamp, because a spend row that parses unpriced understates the
 *  total for whatever period it falls in. */
interface LedgerRow {
  ts: number;
  provider: string;
  costUsd: number;
}

type LedgerLine =
  | { kind: 'skip' }
  | { kind: 'unpriced'; ts?: number; provider?: string }
  | { kind: 'priced'; row: LedgerRow };

function ledgerTimestamp(row: Record<string, unknown>): number | undefined {
  if (typeof row.ts !== 'string') return undefined;
  const ts = Date.parse(row.ts);
  return Number.isFinite(ts) ? ts : undefined;
}

function unpricedLine(ts: number | undefined, provider?: string): LedgerLine {
  return ts === undefined && provider === undefined
    ? { kind: 'unpriced' }
    : ts === undefined
      ? { kind: 'unpriced', provider }
      : { kind: 'unpriced', ts, ...(provider === undefined ? {} : { provider }) };
}

/** One JSONL line, classified once: a torn line is skipped, a parsed row
 *  without a usable price/timestamp is evidence of undercounted spend, and
 *  a complete row joins the period arithmetic. */
function ledgerLine(line: string): LedgerLine {
  if (line.trim() === '') return { kind: 'skip' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'skip' }; // a torn line costs its own row, never the snapshot
  }
  if (!isRecord(parsed)) return unpricedLine(undefined);
  const ts = ledgerTimestamp(parsed);
  // an empty-string provider is no attribution: it cannot be told apart
  // from a missing field, so it keeps the conservative shadow
  const provider =
    typeof parsed.provider === 'string' && parsed.provider !== '' ? parsed.provider : undefined;
  if (!finiteNonNegative(parsed.costUsd)) return unpricedLine(ts, provider);
  if (ts === undefined) return unpricedLine(undefined, provider);
  return {
    kind: 'priced',
    row: {
      ts,
      provider: typeof parsed.provider === 'string' ? parsed.provider : '',
      costUsd: parsed.costUsd,
    },
  };
}

function ledgerRows(text: string): {
  rows: LedgerRow[];
  unpriced: Array<{ ts?: number; provider?: string }>;
} {
  const rows: LedgerRow[] = [];
  const unpriced: Array<{ ts?: number; provider?: string }> = [];
  for (const line of text.split('\n')) {
    const item = ledgerLine(line);
    if (item.kind === 'priced') rows.push(item.row);
    if (item.kind === 'unpriced')
      unpriced.push({
        ...(item.ts === undefined ? {} : { ts: item.ts }),
        ...(item.provider === undefined ? {} : { provider: item.provider }),
      });
  }
  return { rows, unpriced };
}

interface LedgerScan {
  path: string;
  resolved: string;
  period: BudgetPeriod;
  rows: LedgerRow[];
  unpriced: Array<{ ts?: number; provider?: string }>;
  /** whether the file hit the row cap — computed once per scan, never
   *  re-read per window (the single-scan contract) */
  truncated: boolean;
}

function scanLedger(path: string, period: BudgetPeriod): LedgerScan | BudgetUnknown {
  const resolved = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the path is the operator's configured ledger/formula, read-only
    const parsed = ledgerRows(readFileSync(resolved, 'utf8'));
    const truncated = spendLedgerTruncated(resolved);
    return { path, resolved, period, truncated, ...parsed };
  } catch (err) {
    return unknown(
      `spend ledger ${path} is unreadable — ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** An unpriced row shadows the requested provider when it carries no
 *  parseable provider (it could belong to anyone) or carries the
 *  requested provider's own name; another provider's row is their
 *  problem, not this snapshot's. */
function attributableTo(row: { provider?: string }, requested: string | undefined): boolean {
  return requested === undefined || row.provider === undefined || row.provider === requested;
}

function ledgerProblem(scan: LedgerScan, provider?: string): BudgetUnknown | undefined {
  if (scan.truncated) {
    return unknown(
      `spend ledger ${scan.path} is at its ${SPEND_LEDGER_MAX_ROWS}-row capacity — older spend rows are gone and the period total understates real spend`
    );
  }
  // only unpriced rows that could fall inside the period shadow the
  // snapshot — an old month's costless row says nothing about this one,
  // and a row attributable to ANOTHER provider says nothing about the
  // requested one; an unpriced row with no parseable provider could
  // belong to anyone and keeps its shadow
  const count = scan.unpriced.filter(
    r =>
      (r.ts === undefined || (r.ts >= scan.period.start && r.ts < scan.period.end)) &&
      attributableTo(r, provider)
  ).length;
  if (count === 0) return undefined;
  return unknown(
    `spend ledger ${scan.path} holds ${count} row(s) without a usable costUsd — the period total understates spend`
  );
}

function periodSpend(scan: LedgerScan) {
  const byProvider: Record<string, number> = {};
  let spentUsd = 0;
  for (const row of scan.rows) {
    if (row.ts < scan.period.start || row.ts >= scan.period.end) continue;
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

/** The ledger spend inside the period, per provider. */
function ledgerSpend(
  path: string,
  period: BudgetPeriod
): { spentUsd: number; byProvider: Record<string, number> } | BudgetUnknown {
  const scan = scanLedger(path, period);
  if ('state' in scan) return scan;
  const problem = ledgerProblem(scan);
  if (problem !== undefined) return problem;
  const spend = periodSpend(scan);
  const amount = finiteWindowAmount(scan, spend.spentUsd);
  return typeof amount === 'number' ? spend : amount;
}

/** One requested window's spend: either the finite total or the reason
 *  that total cannot be trusted. Keeping the outcome per window lets one
 *  shadowed period leave the others usable. */
export type LedgerWindowSpend = Partial<Record<BudgetPeriodKind, number | BudgetUnknown>>;

function finiteWindowAmount(scan: LedgerScan, amount: number): number | BudgetUnknown {
  return Number.isFinite(amount)
    ? amount
    : unknown(`spend ledger ${scan.path} rows in the period do not sum to a finite total`);
}

function windowAmount(scan: LedgerScan, provider?: string): number | BudgetUnknown {
  const spend = periodSpend(scan);
  const amount = provider === undefined ? spend.spentUsd : (at(spend.byProvider, provider) ?? 0);
  return finiteWindowAmount(scan, amount);
}

function defineWindow(
  out: LedgerWindowSpend,
  kind: BudgetPeriodKind,
  amount: number | BudgetUnknown
): void {
  Object.defineProperty(out, kind, {
    value: amount,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** The ledger spend inside each requested window — optionally one
 *  provider's. One scan over the windows' union; an unpriced row shadows
 *  only the window it could fall in, and only the provider it is
 *  attributable to: an unpriced row carrying another provider's name says
 *  nothing about the requested provider's spend, while a row with no
 *  parseable provider could belong to anyone and still shadows. A
 *  shadowed window carries its own `unknown`; completed windows keep
 *  their totals. */
export function ledgerWindowSpend(
  path: string,
  kinds: readonly BudgetPeriodKind[],
  now: number,
  provider?: string
): LedgerWindowSpend | BudgetUnknown {
  if (kinds.length === 0) return {};
  const windows = kinds.map(kind => ({ kind, period: periodWindow(kind, now) }));
  const union: BudgetPeriod = {
    start: Math.min(...windows.map(w => w.period.start)),
    end: Math.max(...windows.map(w => w.period.end)),
  };
  const scan = scanLedger(path, union);
  if ('state' in scan) return scan;
  const out: LedgerWindowSpend = {};
  for (const { kind, period } of windows) {
    const windowScan = { ...scan, period };
    const problem = ledgerProblem(windowScan, provider);
    defineWindow(out, kind, problem ?? windowAmount(windowScan, provider));
  }
  return out;
}

/** Read the configured source at `now` — `unknown` on any gap, never a
 *  guessed zero. The source's own `period` picks the window (monthly by
 *  default); a daily or weekly source is priced against ITS window, not
 *  the calendar month. */
export function budgetSnapshot(source: BudgetSource, now: number): BudgetSnapshot {
  const period = periodWindow(source.period ?? 'monthly', now);
  const base = source.kind === 'gateway' ? gatewayQuota() : ledgerSource(source, period);
  if ('state' in base) {
    return base;
  }
  const remainingUsd = Math.max(base.capUsd - base.spentUsd, 0);
  return {
    state: 'ok',
    source: source.kind,
    scope: base.scope,
    period,
    spentUsd: base.spentUsd,
    capUsd: base.capUsd,
    remainingUsd,
    daysLeft: Math.max((period.end - now) / DAY_MS, 0),
    burnPerDayUsd: burnPerDay(base.spentUsd, period, now),
    byProvider: base.byProvider,
    // Keep configured caps as facts even when the source has no spend
    // signal against which to evaluate them.
    providerCapsUsd: { ...base.providerCapsUsd, ...providerCaps(source.providerCapsUsd) },
  };
}

/** The ledger source's numbers — the cap is configuration, the spend is
 *  the file's period rows. */
function ledgerSource(source: BudgetSource, period: BudgetPeriod): Quota | BudgetUnknown {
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
    scope: 'provider',
    spentUsd: spend.spentUsd,
    capUsd: source.capUsd,
    byProvider: spend.byProvider,
    providerCapsUsd: providerCaps(source.providerCapsUsd),
  };
}

/** Whether one provider is over its cap — the provider's own cap when
 *  declared, else the period's total. An unknown snapshot is never
 *  over: the filter's own contract handles the unknown. */
function quotaFor({
  snapshot,
  provider,
}: {
  snapshot: BudgetOk;
  provider: string;
}): QuotaAmount & { provider?: string } {
  const capUsd = at(snapshot.providerCapsUsd, provider);
  const spend = at(snapshot.byProvider, provider);
  const providerSpend = snapshot.source === 'ledger' ? (spend ?? 0) : spend;
  return snapshot.scope !== 'aggregate' && capUsd !== undefined && providerSpend !== undefined
    ? { spentUsd: providerSpend, capUsd, provider }
    : { spentUsd: snapshot.spentUsd, capUsd: snapshot.capUsd };
}

export function overBudget(snapshot: BudgetSnapshot, provider: string): boolean {
  if (snapshot.state !== 'ok') return false;
  const { spentUsd, capUsd } = quotaFor({ snapshot, provider });
  return spentUsd >= capUsd;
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
  const quota = quotaFor({ snapshot, provider });
  if (quota.spentUsd < quota.capUsd) {
    return { pass: true };
  }
  const scope = quota.provider === undefined ? '' : `${quota.provider} `;
  return {
    pass: false,
    reason: `over budget — ${scope}$${quota.spentUsd.toFixed(2)} of $${quota.capUsd.toFixed(2)} spent`,
  };
}
