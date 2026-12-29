import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scratchDir } from './test-fixtures.ts';

const scratch = scratchDir('brouter-spawn-spend-');
process.env['XDG_STATE_HOME'] = join(scratch, 'state');
process.env['XDG_CONFIG_HOME'] = join(scratch, 'config');

const { providerSpendSnapshot } = await import('./spawn-spend.ts');

function writeLedger(rows: unknown[]): string {
  const path = join(scratch, `spend-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n'));
  return path;
}

const now = Date.parse('2026-12-28T15:00:00Z');

test('ledger source: own rows, declared periods only, in BUDGET_PERIODS order', () => {
  const path = writeLedger([
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
    { ts: '2026-12-02T09:00:00Z', provider: 'provider-a', costUsd: 3 },
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-b', costUsd: 50 },
  ]);
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'ledger', path, caps: { monthly: 20, daily: 2 } },
    now
  );
  assert.equal(snap.state, 'ok');
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => [p.period, p.spentUsd, p.capUsd]), [
    ['daily', 2, 2],
    ['monthly', 5, 20],
  ]);
});

test('ledger source: one unknown window leaves completed windows usable and explicit', () => {
  const path = writeLedger([
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 },
    { ts: '2027-01-02T10:00:00Z', provider: 'provider-a' }, // shadows the crossing week only
  ]);
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'ledger', path, caps: { weekly: 10, monthly: 20 } },
    Date.parse('2026-12-30T12:00:00Z')
  );
  assert.equal(snap.state, 'ok');
  if (snap.state !== 'ok') return;
  assert.deepEqual(
    snap.periods.map(p => [p.period, p.spentUsd, p.capUsd]),
    [['monthly', 2, 20]]
  );
  assert.deepEqual(
    snap.unknownPeriods.map(p => p.period),
    ['weekly']
  );
  assert.match(snap.unknownPeriods[0]?.reason ?? '', /without a usable costUsd/);
});

test('ledger source: an overflowing spend sum is unknown, never an empty ok snapshot', () => {
  const path = writeLedger([
    { ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: Number.MAX_VALUE },
    { ts: '2026-12-28T10:00:00Z', provider: 'provider-a', costUsd: Number.MAX_VALUE },
  ]);
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'ledger', path, caps: { daily: 10 } },
    now
  );
  assert.equal(snap.state, 'unknown');
  if (snap.state !== 'unknown') return;
  assert.match(snap.reason, /finite total/);
});

test('ledger source without caps is unknown', () => {
  const path = writeLedger([{ ts: '2026-12-28T09:00:00Z', provider: 'provider-a', costUsd: 2 }]);
  assert.deepEqual(providerSpendSnapshot('provider-a', { source: 'ledger', path }, now), {
    state: 'unknown',
    reason: 'providers.provider-a.spend declares no caps',
  });
});

test('gateway source: config caps win, JSON caps fill, capless periods drop', () => {
  process.env['TEST_SPEND_A'] = JSON.stringify({
    daily: { spent: 1 },
    weekly: { spent: 4, cap: 10 },
    monthly: { spent: 7 },
  });
  const snap = providerSpendSnapshot(
    'provider-a',
    { source: 'gateway', env: 'TEST_SPEND_A', caps: { daily: 3 } },
    now
  );
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => [p.period, p.spentUsd, p.capUsd]), [
    ['daily', 1, 3],
    ['weekly', 4, 10],
  ]);
});

test('gateway source: legacy {spent,cap} is monthly', () => {
  process.env['TEST_SPEND_A'] = '{"spent":1,"cap":2}';
  const snap = providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now);
  assert.deepEqual(snap.state === 'ok' && snap.periods.map(p => p.period), ['monthly']);
});

test('half-shaped or missing reads are unknown, never a zero cap', () => {
  process.env['TEST_SPEND_A'] = '{"daily":{"spent":-1,"cap":5},"weekly":{"spent":3}}';
  assert.equal(
    providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now).state,
    'unknown'
  );
  delete process.env['TEST_SPEND_A'];
  assert.deepEqual(
    providerSpendSnapshot('provider-a', { source: 'gateway', env: 'TEST_SPEND_A' }, now),
    {
      state: 'unknown',
      reason: 'TEST_SPEND_A is not set',
    }
  );
  assert.deepEqual(providerSpendSnapshot('provider-a', { source: 'gateway' }, now), {
    state: 'unknown',
    reason: 'providers.provider-a.spend gateway source names no env',
  });
});
