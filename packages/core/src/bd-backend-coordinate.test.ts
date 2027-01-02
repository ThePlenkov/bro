import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createBdBackend, type BdBackendImplementations } from './bd-backend.ts';
import type { Actor, ImplResult } from './work-envelope.ts';

const actor: Actor = { kind: 'agent', id: 'coordinate-test' };
const other: Actor = { kind: 'agent', id: 'recovery-worker' };

type Backend = BdBackendImplementations;

interface ClockBox {
  now: number;
}

interface CoordinateFixture {
  backend: Backend;
  clock: ClockBox;
}

function unwrap<T>(result: ImplResult<T> | Promise<ImplResult<T>>): T {
  if (result instanceof Promise) throw new Error('bd backend unexpectedly returned a promise');
  if (result.status === 'error') throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function failure<T>(result: ImplResult<T> | Promise<ImplResult<T>>): { code: string } {
  if (result instanceof Promise) throw new Error('bd backend unexpectedly returned a promise');
  assert.equal(result.status, 'error');
  return result.error;
}

function coordinateStore(t: TestContext): CoordinateFixture {
  const root = mkdtempSync(join(tmpdir(), 'bro-bd-coordinate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { now: Date.parse('2026-01-01T00:00:00.000Z') };
  return {
    clock,
    backend: createBdBackend({
      beadsDir: join(root, '.beads'),
      now: () => new Date(clock.now),
    }),
  };
}

function createLaneStateResult(backend: Backend, idempotencyKey: string, position = 1) {
  return backend.coordinateCommand({
    op: 'state.create',
    dimension: 'merge',
    key: 'create-lane',
    value: { position },
    actor,
    idempotencyKey,
  });
}

function createLaneState(backend: Backend, idempotencyKey: string, position = 1) {
  return unwrap(createLaneStateResult(backend, idempotencyKey, position));
}

function putLaneState(backend: Backend, position: number, baseRevision?: string) {
  return backend.coordinateCommand({
    op: 'state.put',
    dimension: 'merge',
    key: 'create-lane',
    value: { position },
    ...(baseRevision === undefined ? {} : { baseRevision }),
    actor,
  });
}

function deleteLaneState(backend: Backend, baseRevision: string) {
  return backend.coordinateCommand({
    op: 'state.delete',
    dimension: 'merge',
    key: 'create-lane',
    baseRevision,
    actor,
  });
}

test('state.create is create-if-absent with exact-input idempotent replay', t => {
  const { backend } = coordinateStore(t);
  const input = {
    op: 'state.create' as const,
    dimension: 'merge',
    key: 'create-lane',
    value: { position: 1 },
    actor,
    idempotencyKey: 'state-create-lane',
  };
  assert.equal(unwrap(backend.coordinateCommand(input)).revision, '1');
  assert.equal(unwrap(backend.coordinateCommand(input)).revision, '1');
  const idempotency = failure(backend.coordinateCommand({ ...input, value: { position: 99 } }));
  assert.equal(idempotency.code, 'conflict.idempotency');
  const exists = failure(createLaneStateResult(backend, 'state-create-lane-again'));
  assert.equal(exists.code, 'conflict.exists');
});

test('state.delete is revision-guarded and tombstones fence stale revisions', t => {
  const { backend } = coordinateStore(t);
  assert.equal(createLaneState(backend, 'state-create-delete').revision, '1');
  assert.equal(unwrap(putLaneState(backend, 2, '1')).revision, '2');
  assert.equal(failure(deleteLaneState(backend, '1')).code, 'conflict.revision');
  assert.equal(unwrap(deleteLaneState(backend, '2')).revision, '3');
  const missing = failure(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.equal(missing.code, 'not_found');
  assert.equal(failure(deleteLaneState(backend, '2')).code, 'not_found');
  assert.equal(createLaneState(backend, 'state-create-after-delete').revision, '4');
  assert.equal(failure(putLaneState(backend, 3, '1')).code, 'conflict.revision');
});

test('state.put resurrection advances tombstone revisions and delete writes audit', t => {
  const { backend } = coordinateStore(t);
  assert.equal(createLaneState(backend, 'state-create-resurrect').revision, '1');
  assert.equal(unwrap(deleteLaneState(backend, '1')).revision, '2');
  assert.equal(unwrap(putLaneState(backend, 6)).revision, '3');
  const revived = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.deepEqual(revived, { value: { position: 6 }, revision: '3' });
  const audit = unwrap(
    backend.auditQuery({
      op: 'history',
      objectKind: 'state',
      objectId: '["merge","create-lane"]',
      limit: 10,
    })
  ).items;
  assert.deepEqual(
    audit.map(event => event.action),
    ['coordinate.state.create', 'coordinate.state.delete', 'coordinate.state.put']
  );
});

function acquireLease(backend: Backend, key: string, ttlMs = 1_000, owner = actor) {
  return unwrap(backend.coordinateCommand({ op: 'lease.acquire', key, ttlMs, actor: owner }));
}

test('lease inspection reports expiry without exposing raw fencing tokens', t => {
  const { backend, clock } = coordinateStore(t);
  assert.equal(acquireLease(backend, 'lane-lock').token, '1');
  clock.now += 2_000;
  const missing = failure(
    backend.coordinateCommand({ op: 'leases.get', key: 'missing-lease', actor })
  );
  assert.equal(missing.code, 'not_found');
  const inspected = unwrap(
    backend.coordinateCommand({ op: 'leases.get', key: 'lane-lock', actor })
  );
  assert.equal(inspected.liveness, 'expired');
  assert.equal(inspected.fencingToken.redacted, true);
  assert.equal(inspected.fencingToken.scheme, 'decimal-monotonic');
  assert.equal(Object.hasOwn(inspected.fencingToken, 'sha256'), false);
  assert.equal(Object.hasOwn(inspected, 'token'), false);
  assert.equal(Object.hasOwn(inspected, 'released'), false);
  unwrap(
    backend.coordinateCommand({ op: 'merge.acquire', lane: 'lane-lock', ttlMs: 1_000, actor })
  );
  const listed = unwrap(backend.coordinateCommand({ op: 'leases.list', actor }));
  assert.equal(listed.leases.filter(row => row.key === 'lane-lock').length, 1);
  assert.ok(listed.leases.every(row => !Object.hasOwn(row, 'token')));
  assert.ok(listed.leases.every(row => !Object.hasOwn(row, 'lane')));
  const invalid = failure(backend.coordinateCommand({ op: 'leases.list', actor, limit: 0 }));
  assert.equal(invalid.code, 'invalid');
});

test('lease enumeration pages liveness across reclaim and release', t => {
  const { backend, clock } = coordinateStore(t);
  acquireLease(backend, 'lane-lock');
  clock.now += 2_000;
  const reclaimed = unwrap(
    backend.coordinateCommand({
      op: 'lease.reclaim',
      key: 'lane-lock',
      ttlMs: 10_000,
      evidence: 'clock advanced past expiry',
      actor: other,
    })
  );
  assert.equal(reclaimed.token, '2');
  acquireLease(backend, 'page-a', 10_000);
  acquireLease(backend, 'page-b', 10_000);
  const first = unwrap(backend.coordinateCommand({ op: 'leases.list', actor, limit: 2 }));
  assert.deepEqual(
    first.leases.map(row => row.key),
    ['lane-lock', 'page-a']
  );
  assert.equal(first.nextCursor, 'page-a');
  const second = unwrap(
    backend.coordinateCommand({ op: 'leases.list', actor, limit: 2, cursor: first.nextCursor })
  );
  assert.deepEqual(
    second.leases.map(row => row.key),
    ['page-b']
  );
  assert.equal(second.nextCursor, undefined);
  unwrap(
    backend.coordinateCommand({ op: 'lease.release', key: 'lane-lock', token: '2', actor: other })
  );
  const released = unwrap(backend.coordinateCommand({ op: 'leases.get', key: 'lane-lock', actor }));
  assert.equal(released.liveness, 'released');
});
