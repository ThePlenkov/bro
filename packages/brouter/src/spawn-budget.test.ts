import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { budgetFilter, budgetSnapshot, monthlyPeriod, overBudget } from './spawn-budget.ts';

const scratch = mkdtempSync(join(tmpdir(), 'brouter-budget-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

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

  test('sums the period rows and reads the configured cap', () => {
    const path = ledgerFile([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      { ts: '2026-12-10T10:00:00Z', bead: 'b2', provider: 'kilo', costUsd: 1 },
      // previous month — outside the period
      { ts: '2026-11-30T10:00:00Z', bead: 'b3', provider: 'jev', costUsd: 99 },
    ]);
    const snap = budgetSnapshot({ kind: 'ledger', path, capUsd: 10 }, MID_MONTH);
    assert.equal(snap.state, 'ok');
    if (snap.state !== 'ok') return;
    assert.equal(snap.spentUsd, 4);
    assert.equal(snap.remainingUsd, 6);
    assert.deepEqual(snap.byProvider, { jev: 3, kilo: 1 });
  });

  test('an unpriced row makes the spend unknown — it may represent lost spend', () => {
    const path = ledgerFile([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      // a spend row that parses without a usable cost understates the total
      { ts: '2026-12-11T10:00:00Z', bead: 'b4', provider: 'jev' },
    ]);
    const snap = budgetSnapshot({ kind: 'ledger', path, capUsd: 10 }, MID_MONTH);
    assert.equal(snap.state, 'unknown');
    if (snap.state !== 'unknown') return;
    assert.match(snap.reason, /without a usable costUsd/);
  });

  test('an unpriced row outside the period does not shadow the current spend', () => {
    const path = ledgerFile([
      { ts: '2026-12-02T10:00:00Z', bead: 'b1', provider: 'jev', costUsd: 3 },
      // last month's costless row says nothing about this period's spend
      { ts: '2026-11-20T10:00:00Z', bead: 'b0', provider: 'jev' },
    ]);
    const snap = budgetSnapshot({ kind: 'ledger', path, capUsd: 10 }, MID_MONTH);
    assert.equal(snap.state, 'ok');
    if (snap.state !== 'ok') return;
    assert.equal(snap.spentUsd, 3);
  });

  test('a ledger at its row capacity reads as unknown — older rows are gone', () => {
    const path = ledgerFile(
      Array.from({ length: 10_000 }, () => ({
        ts: '2026-12-10T10:00:00Z',
        provider: 'kilo',
        costUsd: 0.01,
      }))
    );
    const snap = budgetSnapshot({ kind: 'ledger', path, capUsd: 10 }, MID_MONTH);
    assert.equal(snap.state, 'unknown');
    if (snap.state !== 'unknown') return;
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
