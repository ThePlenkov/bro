import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCoordinateClaimsFacade } from './coordinate-claims.ts';
import { createCoordinateFacade } from './coordinate-runtime.ts';
import { claimsFacade } from './claims-store.ts';
import { ledgerFacade } from './ledger-store.ts';
import { createEmptyLock, writeBroLockAtomic } from './bro-lock.ts';
import { BD_BACKEND_PLUGIN_REF } from './bd-backend.ts';
import { testGit } from './testkit.ts';
import type { ClaimFacade } from './claims.ts';
import type { CommandResult } from './work-envelope.ts';

interface ClaimsFixture {
  root: string;
  claims: ClaimFacade;
}

function realClaims(t: TestContext): ClaimsFixture {
  const root = mkdtempSync(join(tmpdir(), 'bro-coordinate-claims-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Lease/state coordination is file-backed beneath the store root; no bd
  // issue-database initialization is part of the claims migration contract.
  return { root, claims: createCoordinateClaimsFacade({ beadsDir: join(root, '.beads') }) };
}

test('coordinate facade envelopes carry implementation provenance', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bro-coordinate-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const facade = createCoordinateFacade({ beadsDir: join(root, '.beads') });
  const result = await facade.command({ op: 'capabilities' });
  assert.equal(result.status, 'ok');
  assert.equal(result.provenance.implementation, '@broject/bd-backend');
  assert.equal(result.provenance.backend, 'bd');
  assert.equal(typeof result.provenance.latencyMs, 'number');
});

function commandValue<T>(result: CommandResult<T>): T {
  if (result.status === 'error') throw new Error(result.error.message);
  return result.value;
}

function lockedCoordinate(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bro-coordinate-locked-primitives-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  testGit(['init', '-q'], { cwd: root });
  mkdirSync(join(root, '.bro'), { recursive: true });
  const lock = createEmptyLock('test');
  lock.slots['coordinate.command'] = {
    mode: 'single',
    active: [BD_BACKEND_PLUGIN_REF],
    disabled: [],
  };
  writeBroLockAtomic(join(root, '.bro', 'bro.lock'), lock);
  return {
    facade: createCoordinateFacade({ cwd: root, beadsDir: join(root, 'store') }),
    actor: { kind: 'agent' as const, id: 'locked-test' },
  };
}

test('the locked reference coordinate implementation executes evolution primitives', t => {
  const { facade, actor } = lockedCoordinate(t);

  const lease = commandValue(
    facade.commandSync({ op: 'lease.acquire', key: 'locked-lease', ttlMs: 10_000, actor })
  );
  assert.equal(lease.token, '1');
  const inspected = commandValue(
    facade.commandSync({ op: 'leases.get', key: 'locked-lease', actor })
  );
  assert.equal(inspected.liveness, 'active');
  assert.equal(Object.hasOwn(inspected, 'token'), false);
  const listed = commandValue(facade.commandSync({ op: 'leases.list', actor }));
  assert.deepEqual(
    listed.leases.map(row => row.key),
    ['locked-lease']
  );

  const created = commandValue(
    facade.commandSync({
      op: 'state.create',
      dimension: 'locked',
      key: 'state',
      value: { ready: true },
      actor,
      idempotencyKey: 'locked-state-create',
    })
  );
  assert.equal(created.revision, '1');
  const deleted = commandValue(
    facade.commandSync({
      op: 'state.delete',
      dimension: 'locked',
      key: 'state',
      baseRevision: created.revision,
      actor,
    })
  );
  assert.equal(deleted.revision, '2');
});

test('locked external coordinate implementations and malformed locks fail loudly', t => {
  const root = mkdtempSync(join(tmpdir(), 'bro-coordinate-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  testGit(['init', '-q'], { cwd: root });
  mkdirSync(join(root, '.bro'), { recursive: true });
  writeFileSync(join(root, '.bro', 'bro.lock'), '{');
  assert.throws(
    () => createCoordinateFacade({ cwd: root, beadsDir: join(root, 'store') }),
    /invalid bro\.lock/
  );

  const lock = createEmptyLock('test');
  lock.slots['coordinate.command'] = {
    mode: 'single',
    active: ['@example/external'],
    disabled: [],
  };
  writeBroLockAtomic(join(root, '.bro', 'bro.lock'), lock);
  assert.throws(
    () => createCoordinateFacade({ cwd: root, beadsDir: join(root, 'store') }),
    /cannot load external work-facade plugins/
  );
});

test('resource claims use coordinate leases/state across acquire, list, release', async t => {
  const fixture = realClaims(t);
  const session = { host: 'test', sid: 's1' };
  assert.deepEqual(await fixture.claims.claim('worktree:/tmp/resource', session), { ok: true });
  const rows = await fixture.claims.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.resource, 'worktree:/tmp/resource');
  assert.equal(rows[0]?.host, 'test');
  assert.equal(rows[0]?.sid, 's1');
  assert.equal(rows[0]?.exclusive, false);
  assert.equal(typeof rows[0]?.leaseUntil, 'number');
  await fixture.claims.release('worktree:/tmp/resource', session);
  assert.deepEqual(await fixture.claims.list(), []);
});

test('session project fallback is stored and explicit project wins', async t => {
  const fixture = realClaims(t);
  const claims = createCoordinateClaimsFacade({
    beadsDir: join(fixture.root, '.beads'),
    projectForSession: async () => 'project-from-session',
  });
  const session = { host: 'test', sid: 'projected' };
  assert.deepEqual(await claims.claim('worktree:/tmp/projected', session), { ok: true });
  assert.equal((await claims.list({ project: 'project-from-session' })).length, 1);
  assert.deepEqual(
    await claims.claim('worktree:/tmp/explicit', session, { project: 'explicit-project' }),
    { ok: true }
  );
  assert.equal((await claims.list({ project: 'explicit-project' })).length, 1);
});

test('the production composition reads the session-row project fallback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bro-coordinate-claims-production-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_STATE_HOME: join(root, 'state'), BRO_HOOK_SPOOL: '0' };
  const session = { host: 'test', sid: 'ledger-projected' };
  await ledgerFacade({ env }).registerSession?.({ ...session, project: 'ledger-project' });
  const claims = claimsFacade({ env });
  assert.deepEqual(await claims.claim('worktree:/tmp/ledger-projected', session), { ok: true });
  assert.equal((await claims.list({ project: 'ledger-project' })).length, 1);
});

test('separate facade instances share the machine-scoped claim rows', async t => {
  const fixture = realClaims(t);
  const peer = createCoordinateClaimsFacade({ beadsDir: join(fixture.root, '.beads') });
  const session = { host: 'test', sid: 'machine-scope' };
  assert.deepEqual(await fixture.claims.claim('path:machine-scope', session), { ok: true });
  const rows = await peer.list({ resource: 'path:machine-scope' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.sid, 'machine-scope');
});

test('exclusive claims conflict, shared claims coexist, and same-session claims renew', async t => {
  const fixture = realClaims(t);
  const first = { host: 'test', sid: 's1' };
  const second = { host: 'test', sid: 's2' };
  assert.deepEqual(await fixture.claims.claim('role:orchestrator@p1', first), { ok: true });
  const refused = await fixture.claims.claim('role:orchestrator@p1', second);
  assert.equal(refused.ok, false);
  assert.equal(refused.conflict?.sid, 's1');

  assert.deepEqual(await fixture.claims.claim('worktree:/tmp/shared', first), { ok: true });
  assert.deepEqual(await fixture.claims.claim('worktree:/tmp/shared', second), { ok: true });
  assert.equal((await fixture.claims.list({ resource: 'worktree:' })).length, 2);

  const before = (await fixture.claims.list({ resource: 'worktree:' })).find(
    row => row.sid === 's1'
  );
  assert.deepEqual(await fixture.claims.claim('worktree:/tmp/shared', first), { ok: true });
  const after = (await fixture.claims.list({ resource: 'worktree:' })).find(
    row => row.sid === 's1'
  );
  assert.equal((await fixture.claims.list({ resource: 'worktree:' })).length, 2);
  assert.equal(after?.claimedAt, before?.claimedAt);
});

test('a live holder pid survives TTL expiry while a dead pid is swept', async t => {
  let clock = 1_000;
  const fixture = realClaims(t);
  const claims = createCoordinateClaimsFacade({
    beadsDir: join(fixture.root, '.beads'),
    now: () => clock,
    pidAliveFn: pid => pid === 22,
  });
  const session = { host: 'test', sid: 'pid-liveness' };
  await claims.claim('pr:dead', session, { ttlMs: 10, pid: 11 });
  await claims.claim('pr:live', session, { ttlMs: 10, pid: 22 });
  clock += 20;
  assert.deepEqual(
    (await claims.list({ resource: 'pr:' })).map(row => row.resource),
    ['pr:live']
  );
});

test('a restarted session recovers its dead-pid row lease', async t => {
  let deadPid = 0;
  const fixture = realClaims(t);
  const claims = createCoordinateClaimsFacade({
    beadsDir: join(fixture.root, '.beads'),
    pidAliveFn: pid => pid !== deadPid,
  });
  const session = { host: 'test', sid: 'restartable' };
  assert.deepEqual(await claims.claim('role:restart@p1', session, { pid: 44 }), { ok: true });
  deadPid = 44;
  assert.deepEqual(await claims.claim('role:restart@p1', session, { pid: 45 }), { ok: true });
  assert.equal((await claims.list({ resource: 'role:restart@p1' })).length, 1);
});

test('an ended holder session releases a pid-less no-expiry role claim', async t => {
  let state = 'live';
  const fixture = realClaims(t);
  const claims = createCoordinateClaimsFacade({
    beadsDir: join(fixture.root, '.beads'),
    sessionFor: async () => ({ state, lastSeen: 1_000 }),
    bootTimeMs: () => 0,
  });
  const holder = { host: 'test', sid: 'ended-holder' };
  assert.deepEqual(await claims.claim('role:ended@p1', holder, { ttlMs: 0 }), { ok: true });
  state = 'ended';
  assert.deepEqual(await claims.claim('role:ended@p1', { host: 'test', sid: 'successor' }), {
    ok: true,
  });
});

test('racing exclusive claims have exactly one winner', async t => {
  const fixture = realClaims(t);
  const first = { host: 'test', sid: 'race-1' };
  const second = { host: 'test', sid: 'race-2' };
  const results = await Promise.all([
    fixture.claims.claim('role:race@p1', first),
    fixture.claims.claim('role:race@p1', second),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => !result.ok).length, 1);
});

test('racing same-session claims renew rather than self-conflicting', async t => {
  const fixture = realClaims(t);
  const session = { host: 'test', sid: 'same-race' };
  const results = await Promise.all([
    fixture.claims.claim('worktree:/tmp/same-race', session),
    fixture.claims.claim('worktree:/tmp/same-race', session),
  ]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  assert.equal((await fixture.claims.list()).length, 1);
});
