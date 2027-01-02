import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCoordinateClaimsFacade } from './coordinate-claims.ts';
import { createCoordinateFacade } from './coordinate-runtime.ts';
import type { ClaimFacade } from './claims.ts';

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
