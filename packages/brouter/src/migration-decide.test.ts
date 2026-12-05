import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideMigration, type MigrationInput } from './migration-decide.ts';

const POLICY = {
  auto: true,
  maxWaitMs: 300_000,
  chains: { opencode: ['claude', 'pi'] },
};

function input(extra: Partial<MigrationInput>): MigrationInput {
  return {
    retryAfterMs: null,
    survivingLanes: [],
    policy: POLICY,
    provider: 'opencode',
    remainingBudgetMs: 600_000,
    ...extra,
  };
}

test('auto off — the brain is inert, the failure passes through', () => {
  const v = decideMigration(
    input({ policy: { ...POLICY, auto: false }, survivingLanes: ['claude'] })
  );
  assert.equal(v.action, 'fail');
});

test('a short known wall is waited out — migration is the expensive path', () => {
  const v = decideMigration(input({ retryAfterMs: 60_000, survivingLanes: ['claude'] }));
  assert.equal(v.action, 'wait');
  if (v.action === 'wait') assert.equal(v.waitMs, 60_000);
});

test('a wait longer than the remaining prompt budget falls to migrate', () => {
  const v = decideMigration(
    input({ retryAfterMs: 120_000, remainingBudgetMs: 30_000, survivingLanes: ['claude'] })
  );
  assert.equal(v.action, 'migrate');
  if (v.action === 'migrate') assert.equal(v.lane, 'claude');
});

test('unknown or long window with surviving lanes migrates to the first', () => {
  const v = decideMigration(input({ retryAfterMs: null, survivingLanes: ['claude', 'pi'] }));
  assert.equal(v.action, 'migrate');
  if (v.action === 'migrate') assert.equal(v.lane, 'claude');
  const w = decideMigration(input({ retryAfterMs: 3_600_000, survivingLanes: ['pi'] }));
  assert.equal(w.action, 'migrate');
  if (w.action === 'migrate') assert.equal(w.lane, 'pi');
});

test('nothing survives: wait when the window is short and known, fail when it is not', () => {
  const short = decideMigration(input({ retryAfterMs: 60_000, survivingLanes: [] }));
  assert.equal(short.action, 'wait');
  const long = decideMigration(input({ retryAfterMs: 3_600_000, survivingLanes: [] }));
  assert.equal(long.action, 'fail');
  const unknown = decideMigration(input({ retryAfterMs: null, survivingLanes: [] }));
  assert.equal(unknown.action, 'fail');
});

test('no survivors: a window beyond maxWaitMs but inside the budget is still waited — wait-vs-fail, not wait-vs-migrate', () => {
  // maxWaitMs arbitrates wait-vs-MIGRATE; with migration impossible the
  // tradeoff shifts to wait-vs-fail and the budget is the only bound
  const v = decideMigration(input({ retryAfterMs: 400_000, survivingLanes: [] }));
  assert.equal(v.action, 'wait');
  if (v.action === 'wait') assert.equal(v.waitMs, 400_000);
});

test('fallback wait respects the remaining prompt budget — a wait the turn cannot outlive fails', () => {
  const v = decideMigration(
    input({ retryAfterMs: 120_000, remainingBudgetMs: 30_000, survivingLanes: [] })
  );
  assert.equal(v.action, 'fail');
});

test('a wait beyond maxWaitMs migrates instead — the operator bound rules', () => {
  const v = decideMigration(input({ retryAfterMs: 400_000, survivingLanes: ['pi'] }));
  assert.equal(v.action, 'migrate');
});

test('every verdict carries its reason — decisions are auditable', () => {
  for (const inp of [
    input({ policy: { ...POLICY, auto: false } }),
    input({ retryAfterMs: 60_000 }),
    input({ survivingLanes: ['claude'] }),
    input({ survivingLanes: [] }),
  ]) {
    const v = decideMigration(inp);
    assert.equal(typeof v.reason, 'string');
    assert.ok(v.reason.length > 0);
  }
});
