import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import {
  BUDGET_PERIODS,
  type BudgetOk,
  type BudgetUnknown,
  budgetFilter,
  budgetSnapshot,
  dailyPeriod,
  ledgerWindowSpend,
  monthlyPeriod,
  overBudget,
  periodWindow,
  weeklyPeriod,
} from './spawn-budget.ts';
import { scratchDir } from './test-fixtures.ts';

const scratch = scratchDir('brouter-budget-');

function writeLedger(rows: unknown[]): string {
  const path = join(scratch, `window-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n'));
  return path;
}

function windowValue(result: object, kind: string): unknown {
  return Object.hasOwn(result, kind) ? Reflect.get(result, kind) : undefined;
}

function assertWindowUnknown(result: object, kind: string): void {
  const value = windowValue(result, kind);
  assert.ok(typeof value === 'object' && value !== null, `${kind} carries an outcome`);
  assert.equal((value as BudgetUnknown).state, 'unknown');
}

// 2026-12-16T00:00:00Z — mid-month, so daysLeft is a clean fraction
const MID_MONTH = Date.UTC(2026, 11, 16, 0, 0, 0);

beforeEach(() => {
  delete process.env['BROUTER_BUDGET_QUOTA_JSON'];
});

describe('the monthly period', () => {
  test('prices the UTC calendar month containing now', () => {
    const p = monthlyPeriod(MID_MONTH);
    assert.equal(p.start, Date.UTC(2026, 11, 1));
    assert.equal(p.end, Date.UTC(2027, 0, 1));
  });
});

describe('the gateway source', () => {
  test('known spend → remaining, days left and burn per day', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: 30, cap: 120 });
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    assert.equal(snap.state, 'ok');
    if (snap.state !== 'ok') return;
    assert.equal(snap.spentUsd, 30);
    assert.equal(snap.capUsd, 120);
    assert.equal(snap.remainingUsd, 90);
    // 16 days left (Dec 16 → Jan 1)
    assert.equal(snap.daysLeft, 16);
    // 15 elapsed days (Dec 1 → Dec 16) → 2 USD/day
    assert.equal(snap.burnPerDayUsd, 2);
    assert.equal(snap.source, 'gateway');
  });

  test('overBudget names the provider cap when one is declared', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({
      providers: {
        jev: { spent: 9, cap: 10 },
        kilo: { spent: 5, cap: 40 },
      },
    });
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    assert.equal(snap.state, 'ok');
    assert.equal(overBudget(snap, 'jev'), false, '9 < 10 is not over');
    assert.equal(overBudget(snap, 'kilo'), false);
  });

  test('a provider at its cap is over', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({
      providers: { jev: { spent: 10, cap: 10 }, kilo: { spent: 1, cap: 40 } },
    });
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    assert.equal(overBudget(snap, 'jev'), true);
  });

  test('aggregate exhaustion cannot be bypassed by a configured provider cap', () => {
    for (const cap of [0, 10]) {
      process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: cap, cap });
      const snap = budgetSnapshot({ kind: 'gateway', providerCapsUsd: { kilo: 100 } }, MID_MONTH);
      assert.deepEqual(budgetFilter(snap, 'kilo'), {
        pass: false,
        reason: `over budget — $${cap.toFixed(2)} of $${cap.toFixed(2)} spent`,
      });
    }
  });

  test('provider totals overflowing the finite number range are unknown, never Infinity', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({
      providers: {
        'provider-a': { spent: Number.MAX_VALUE, cap: Number.MAX_VALUE },
        'provider-b': { spent: Number.MAX_VALUE, cap: Number.MAX_VALUE },
      },
    });
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    assert.equal(snap.state, 'unknown');
    if (snap.state !== 'unknown') return;
    assert.match(snap.reason, /finite numbers/);
  });

  test('provider overrides compare real provider spend and empty maps are unknown', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({
      providers: { kilo: { spent: 4, cap: 20 } },
    });
    const source = { kind: 'gateway' as const, providerCapsUsd: { kilo: 4, absent: 0 } };
    const snap = budgetSnapshot(source, MID_MONTH);
    assert.deepEqual(budgetFilter(snap, 'kilo'), {
      pass: false,
      reason: 'over budget — kilo $4.00 of $4.00 spent',
    });
    assert.deepEqual(budgetFilter(snap, 'absent'), { pass: true });
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = '{"providers":{}}';
    assert.equal(budgetSnapshot(source, MID_MONTH).state, 'unknown');
  });
});

describe('the ledger source', () => {
  function ledgerFile(rows: unknown[]): string {
    const path = join(scratch, `spend-${Math.random().toString(36).slice(2)}.jsonl`);
    writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n'));
    return path;
  }

  function ledgerSnapshot(rows: unknown[]) {
    return budgetSnapshot({ kind: 'ledger', path: ledgerFile(rows), capUsd: 10 }, MID_MONTH);
  }

  function expectLedgerOk(rows: unknown[]): BudgetOk {
    const snap = ledgerSnapshot(rows);
    if (snap.state !== 'ok') assert.fail(`expected an ok ledger, got ${snap.state}`);
    return snap;
  }

  function expectLedgerUnknown(rows: unknown[]): BudgetUnknown {
    const snap = ledgerSnapshot(rows);
    if (snap.state !== 'unknown') assert.fail('expected an unknown ledger');
    return snap;
  }

  test('sums the period rows and reads the configured cap', () => {
    const snap = expectLedgerOk([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      { ts: '2026-12-10T10:00:00Z', bead: 'b2', provider: 'kilo', costUsd: 1 },
      // previous month — outside the period
      { ts: '2026-11-30T10:00:00Z', bead: 'b3', provider: 'jev', costUsd: 99 },
    ]);
    assert.equal(snap.spentUsd, 4);
    assert.equal(snap.remainingUsd, 6);
    assert.deepEqual(snap.byProvider, { jev: 3, kilo: 1 });
  });

  test('an unpriced row makes the spend unknown — it may represent lost spend', () => {
    const snap = expectLedgerUnknown([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      // a spend row that parses without a usable cost understates the total
      { ts: '2026-12-11T10:00:00Z', bead: 'b4', provider: 'jev' },
    ]);
    assert.match(snap.reason, /without a usable costUsd/);
  });

  test('an unpriced row outside the period does not shadow the current spend', () => {
    const snap = expectLedgerOk([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      // last month's costless row says nothing about this period's spend
      { ts: '2026-11-20T10:00:00Z', bead: 'b0', provider: 'jev' },
    ]);
    assert.equal(snap.spentUsd, 3);
  });

  test('a ledger at its row capacity reads as unknown — older rows are gone', () => {
    const snap = expectLedgerUnknown(
      Array.from({ length: 10_000 }, () => ({
        ts: '2026-12-10T10:00:00Z',
        provider: 'kilo',
        costUsd: 0.01,
      }))
    );
    assert.match(snap.reason, /capacity/);
  });

  test('a missing path is unknown, not an empty spend', () => {
    const snap = budgetSnapshot(
      { kind: 'ledger', path: join(scratch, 'never-written.jsonl'), capUsd: 10 },
      MID_MONTH
    );
    assert.equal(snap.state, 'unknown');
    if (snap.state !== 'unknown') return;
    assert.match(snap.reason, /unreadable/);
  });

  test('a missing cap is unknown — the filter cannot price it', () => {
    const path = ledgerFile([]);
    const snap = budgetSnapshot({ kind: 'ledger', path }, MID_MONTH);
    assert.equal(snap.state, 'unknown');
  });

  test('a home-relative ledger path is resolved before reading', t => {
    const home = process.env['HOME'];
    process.env['HOME'] = scratch;
    t.after(() => {
      if (home === undefined) delete process.env['HOME'];
      else process.env['HOME'] = home;
    });
    const path = ledgerFile([{ ts: '2026-12-10T10:00:00Z', provider: 'kilo', costUsd: 2 }]);
    const snapshot = budgetSnapshot(
      { kind: 'ledger', path: `~/${path.slice(scratch.length + 1)}`, capUsd: 10 },
      MID_MONTH
    );
    assert.ok(snapshot.state === 'ok');
    assert.equal(snapshot.spentUsd, 2);
  });
});

describe('the unknown degradation', () => {
  test('no source at all answers unknown with a reason', () => {
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    assert.equal(snap.state, 'unknown');
    if (snap.state !== 'unknown') return;
    assert.match(snap.reason, /BROUTER_BUDGET_QUOTA_JSON/);
  });

  test('the filter passes an unknown budget with the reason "budget unknown"', () => {
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    const verdict = budgetFilter(snap, 'jev');
    assert.equal(verdict.pass, true);
    assert.equal(verdict.reason, 'budget unknown');
  });

  test('an over-budget provider is rejected with an arithmetic reason', () => {
    process.env['BROUTER_BUDGET_QUOTA_JSON'] = JSON.stringify({ spent: 50, cap: 50 });
    const snap = budgetSnapshot({ kind: 'gateway' }, MID_MONTH);
    const verdict = budgetFilter(snap, 'jev');
    assert.equal(verdict.pass, false);
    assert.match(verdict.reason ?? '', /over budget/);
  });
});

describe('period windows', () => {
  const now = Date.parse('2026-12-28T15:00:00Z'); // a Monday
  test('daily is the UTC calendar day', () => {
    assert.deepEqual(dailyPeriod(now), {
      start: Date.parse('2026-12-28T00:00:00Z'),
      end: Date.parse('2026-12-29T00:00:00Z'),
    });
  });
  test('weekly is the ISO week and may cross a month boundary', () => {
    assert.deepEqual(weeklyPeriod(Date.parse('2027-01-03T23:00:00Z')), {
      start: Date.parse('2026-12-28T00:00:00Z'),
      end: Date.parse('2027-01-04T00:00:00Z'),
    });
  });
  test('periodWindow monthly equals monthlyPeriod', () => {
    assert.deepEqual(periodWindow('monthly', now), monthlyPeriod(now));
  });
});

describe('ledgerWindowSpend', () => {
  test('sums each window, optionally per provider', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-25T09:00:00Z', provider: 'provider-a', costUsd: 3 },
      { ts: '2026-12-02T09:00:00Z', provider: 'provider-b', costUsd: 5 },
    ]);
    const now = Date.parse('2026-12-28T15:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now), {
      daily: 2,
      weekly: 2,
      monthly: 10,
    });
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now, 'provider-a'), {
      daily: 2,
      weekly: 2,
      monthly: 5,
    });
  });
  test('a January row counts toward the crossing week, not December', () => {
    const path = writeLedger([
      { ts: '2027-01-02T09:00:00Z', provider: 'provider-a', costUsd: 4 },
      { ts: '2027-01-02T10:00:00Z', provider: 'provider-a' }, // unpriced, outside December
    ]);
    const now = Date.parse('2026-12-31T12:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, ['monthly'], now), { monthly: 0 });
    const weekly = ledgerWindowSpend(path, ['weekly'], Date.parse('2027-01-03T12:00:00Z'));
    assertWindowUnknown(weekly, 'weekly'); // unpriced row inside the week
  });
  test('priced-only crossing week: weekly counts the January row, December monthly does not', () => {
    const path = writeLedger([{ ts: '2027-01-02T09:00:00Z', provider: 'provider-a', costUsd: 4 }]);
    // the week of 2026-12-28 (Mon) .. 2027-01-04 (Mon, exclusive), asked from a December day
    const now = Date.parse('2026-12-30T12:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, ['weekly', 'monthly'], now), {
      weekly: 4,
      monthly: 0,
    });
  });
  test('window bounds are start-inclusive and end-exclusive', () => {
    const path = writeLedger([
      { ts: '2026-12-01T00:00:00Z', provider: 'provider-a', costUsd: 0.5 }, // month start
      { ts: '2026-12-28T00:00:00Z', provider: 'provider-a', costUsd: 1 }, // day + week start
      { ts: '2026-12-29T00:00:00Z', provider: 'provider-a', costUsd: 2 }, // day end
      { ts: '2027-01-01T00:00:00Z', provider: 'provider-a', costUsd: 8 }, // month end
      { ts: '2027-01-04T00:00:00Z', provider: 'provider-a', costUsd: 16 }, // week end
    ]);
    const now = Date.parse('2026-12-28T15:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, BUDGET_PERIODS, now), {
      daily: 1,
      weekly: 11,
      monthly: 3.5,
    });
  });
  test('an empty kinds list answers an empty map, never Infinity windows', () => {
    const path = writeLedger([{ ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 }]);
    assert.deepEqual(ledgerWindowSpend(path, [], Date.parse('2026-12-28T15:00:00Z')), {});
  });
  test("an unpriced row of another provider does not shadow the requested one's read", () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-28T10:00:00Z', provider: 'provider-b' }, // unpriced — provider-b's problem
    ]);
    const now = Date.parse('2026-12-28T15:00:00Z');
    assert.deepEqual(ledgerWindowSpend(path, ['daily'], now, 'provider-a'), { daily: 2 });
    // the aggregate read has no provider to blame: the unpriced row still shadows it
    assertWindowUnknown(ledgerWindowSpend(path, ['daily'], now), 'daily');
  });
  test('an unpriced row with no parseable provider shadows every provider', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-28T10:00:00Z' }, // unpriced, unattributable — could be anyone's
    ]);
    const r = ledgerWindowSpend(path, ['daily'], Date.parse('2026-12-28T15:00:00Z'), 'provider-a');
    assertWindowUnknown(r, 'daily');
  });
  test('an unpriced row with an empty-string provider is unattributable too', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-28T10:00:00Z', provider: '' }, // parses, names nothing
    ]);
    const r = ledgerWindowSpend(path, ['daily'], Date.parse('2026-12-28T15:00:00Z'), 'provider-a');
    assertWindowUnknown(r, 'daily');
  });
  test("one shadowed window keeps the other windows' completed totals", () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2027-01-02T10:00:00Z', provider: 'provider-a' }, // inside the crossing week only
    ]);
    const result = ledgerWindowSpend(
      path,
      ['weekly', 'monthly'],
      Date.parse('2026-12-30T12:00:00Z'),
      'provider-a'
    );
    assertWindowUnknown(result, 'weekly');
    assert.equal(windowValue(result, 'monthly'), 2);
  });
  test('a spend sum overflowing the finite number range is unknown, never Infinity', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: Number.MAX_VALUE },
      { ts: '2026-12-28T10:00:00Z', provider: 'provider-a', costUsd: Number.MAX_VALUE },
    ]);
    const result = ledgerWindowSpend(path, ['daily'], Date.parse('2026-12-28T15:00:00Z'));
    assertWindowUnknown(result, 'daily');
    const value = windowValue(result, 'daily');
    assert.ok(typeof value === 'object' && value !== null);
    assert.match((value as BudgetUnknown).reason, /finite total/);
  });
  test('budgetSnapshot prices a daily source against its own window, not the month', () => {
    const path = writeLedger([
      { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
      { ts: '2026-12-01T09:00:00Z', provider: 'provider-a', costUsd: 8 },
    ]);
    const snap = budgetSnapshot(
      { kind: 'ledger', path, capUsd: 5, period: 'daily' },
      Date.parse('2026-12-28T15:00:00Z')
    );
    assert.ok(snap.state === 'ok');
    assert.equal(snap.spentUsd, 2); // today's rows only — the month's 10 never enter
    assert.equal(snap.period.start, Date.parse('2026-12-28T00:00:00Z'));
    assert.equal(snap.period.end, Date.parse('2026-12-29T00:00:00Z'));
  });
});
