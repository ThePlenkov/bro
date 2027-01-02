import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  root: string;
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
    root,
    clock,
    backend: createBdBackend({
      beadsDir: join(root, '.beads'),
      now: () => new Date(clock.now),
    }),
  };
}

interface LaneCreateRequest {
  backend: Backend;
  idempotencyKey: string;
  position?: number;
}

function createLaneStateResult(request: LaneCreateRequest) {
  const position = request.position ?? 1;
  return request.backend.coordinateCommand({
    op: 'state.create',
    dimension: 'merge',
    key: 'create-lane',
    value: { position },
    actor,
    idempotencyKey: request.idempotencyKey,
  });
}

function createLaneState(request: LaneCreateRequest) {
  return unwrap(createLaneStateResult(request));
}

interface LanePutRequest {
  backend: Backend;
  position: number;
  baseRevision?: string;
}

function putLaneState(request: LanePutRequest) {
  return request.backend.coordinateCommand({
    op: 'state.put',
    dimension: 'merge',
    key: 'create-lane',
    value: { position: request.position },
    ...(request.baseRevision === undefined ? {} : { baseRevision: request.baseRevision }),
    actor,
  });
}

interface LaneDeleteRequest {
  backend: Backend;
  baseRevision: string;
}

function deleteLaneState(request: LaneDeleteRequest) {
  return request.backend.coordinateCommand({
    op: 'state.delete',
    dimension: 'merge',
    key: 'create-lane',
    baseRevision: request.baseRevision,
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
  const exists = failure(
    createLaneStateResult({ backend, idempotencyKey: 'state-create-lane-again' })
  );
  assert.equal(exists.code, 'conflict.exists');
});

test('state.delete is revision-guarded and tombstones fence stale revisions', t => {
  const { backend } = coordinateStore(t);
  assert.equal(createLaneState({ backend, idempotencyKey: 'state-create-delete' }).revision, '1');
  assert.equal(unwrap(putLaneState({ backend, position: 2, baseRevision: '1' })).revision, '2');
  assert.equal(failure(deleteLaneState({ backend, baseRevision: '1' })).code, 'conflict.revision');
  assert.equal(unwrap(deleteLaneState({ backend, baseRevision: '2' })).revision, '3');
  const missing = failure(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.equal(missing.code, 'not_found');
  assert.equal(failure(deleteLaneState({ backend, baseRevision: '2' })).code, 'not_found');
  assert.equal(
    createLaneState({ backend, idempotencyKey: 'state-create-after-delete' }).revision,
    '4'
  );
  assert.equal(
    failure(putLaneState({ backend, position: 3, baseRevision: '1' })).code,
    'conflict.revision'
  );
});

test('state.put resurrection advances tombstone revisions and delete writes audit', t => {
  const { backend } = coordinateStore(t);
  assert.equal(
    createLaneState({ backend, idempotencyKey: 'state-create-resurrect' }).revision,
    '1'
  );
  assert.equal(unwrap(deleteLaneState({ backend, baseRevision: '1' })).revision, '2');
  assert.equal(unwrap(putLaneState({ backend, position: 6 })).revision, '3');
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

test('state parser accepts legacy tombstones that omit value', t => {
  const { root, backend } = coordinateStore(t);
  const pair = JSON.stringify(['merge', 'legacy-deleted']);
  const fileName = `${createHash('sha256').update(pair, 'utf8').digest('hex')}.json`;
  const directory = join(root, '.beads', 'bro-facade', 'state');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, fileName),
    JSON.stringify({
      dimension: 'merge',
      key: 'legacy-deleted',
      revision: '7',
      deletedAt: '2026-01-01T00:00:00.000Z',
    })
  );
  const missing = failure(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'legacy-deleted', actor })
  );
  assert.equal(missing.code, 'not_found');
  const created = unwrap(
    backend.coordinateCommand({
      op: 'state.create',
      dimension: 'merge',
      key: 'legacy-deleted',
      value: { position: 8 },
      actor,
      idempotencyKey: 'legacy-deleted-create',
    })
  );
  assert.equal(created.revision, '8');
});

test('state reads reject symlinked backend rows', t => {
  const { root, backend } = coordinateStore(t);
  const pair = JSON.stringify(['merge', 'symlinked-state']);
  const fileName = `${createHash('sha256').update(pair, 'utf8').digest('hex')}.json`;
  const directory = join(root, '.beads', 'bro-facade', 'state');
  const outside = join(root, 'outside-state.json');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    outside,
    JSON.stringify({
      dimension: 'merge',
      key: 'symlinked-state',
      revision: '1',
      value: { position: 1 },
    })
  );
  symlinkSync(outside, join(directory, fileName));
  const result = failure(
    backend.coordinateCommand({
      op: 'state.get',
      dimension: 'merge',
      key: 'symlinked-state',
      actor,
    })
  );
  assert.equal(result.code, 'unavailable');
});

interface LeaseAcquireRequest {
  backend: Backend;
  key: string;
  ttlMs?: number;
  owner?: Actor;
}

function acquireLease(request: LeaseAcquireRequest) {
  return unwrap(
    request.backend.coordinateCommand({
      op: 'lease.acquire',
      key: request.key,
      ttlMs: request.ttlMs ?? 1_000,
      actor: request.owner ?? actor,
    })
  );
}

test('lease inspection reports expiry without exposing raw fencing tokens', t => {
  const { backend, clock } = coordinateStore(t);
  assert.equal(acquireLease({ backend, key: 'lane-lock' }).token, '1');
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
  acquireLease({ backend, key: 'lane-lock' });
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
  acquireLease({ backend, key: 'page-a', ttlMs: 10_000 });
  acquireLease({ backend, key: 'page-b', ttlMs: 10_000 });
  const first = unwrap(backend.coordinateCommand({ op: 'leases.list', actor, limit: 2 }));
  assert.deepEqual(
    first.leases.map(row => row.key),
    ['lane-lock', 'page-a']
  );
  assert.ok(first.leases.every(row => row.liveness === 'active'));
  assert.equal(typeof first.nextCursor, 'string');
  const second = unwrap(
    backend.coordinateCommand({ op: 'leases.list', actor, limit: 2, cursor: first.nextCursor })
  );
  assert.deepEqual(
    second.leases.map(row => row.key),
    ['page-b']
  );
  assert.ok(second.leases.every(row => row.liveness === 'active'));
  assert.equal(second.nextCursor, undefined);
  unwrap(
    backend.coordinateCommand({ op: 'lease.release', key: 'lane-lock', token: '2', actor: other })
  );
  const released = unwrap(backend.coordinateCommand({ op: 'leases.get', key: 'lane-lock', actor }));
  assert.equal(released.liveness, 'released');
});

interface StateSeed {
  root: string;
  key: string;
  revision: string;
}

function seedStateRow(seed: StateSeed): void {
  const { root, key, revision } = seed;
  const pair = JSON.stringify(['merge', key]);
  const fileName = `${createHash('sha256').update(pair, 'utf8').digest('hex')}.json`;
  const directory = join(root, '.beads', 'bro-facade', 'state');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, fileName),
    JSON.stringify({ dimension: 'merge', key, value: null, revision })
  );
}

test('state revisions fail closed at the safe-integer boundary', t => {
  const { root, backend } = coordinateStore(t);
  seedStateRow({ root, key: 'exhausted', revision: String(Number.MAX_SAFE_INTEGER - 1) });
  const put = failure(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'exhausted',
      value: { position: 7 },
      actor,
    })
  );
  assert.equal(put.code, 'conflict');
  const del = failure(
    backend.coordinateCommand({
      op: 'state.delete',
      dimension: 'merge',
      key: 'exhausted',
      baseRevision: String(Number.MAX_SAFE_INTEGER - 1),
      actor,
    })
  );
  assert.equal(del.code, 'conflict');
});

function leaseCursorForKey(key: string): string {
  const digest = createHash('sha256').update(key, 'utf8').digest('hex');
  return JSON.stringify([digest, Buffer.byteLength(key, 'utf8')]);
}

test('lease enumeration accepts empty keys with opaque cursor paging', t => {
  const { backend } = coordinateStore(t);
  acquireLease({ backend, key: '', ttlMs: 10_000 });
  acquireLease({ backend, key: 'after-empty', ttlMs: 10_000 });
  const inspected = unwrap(backend.coordinateCommand({ op: 'leases.get', key: '', actor }));
  assert.equal(inspected.liveness, 'active');
  const first = unwrap(backend.coordinateCommand({ op: 'leases.list', actor, limit: 1 }));
  assert.deepEqual(
    first.leases.map(row => row.key),
    ['']
  );
  const second = unwrap(
    backend.coordinateCommand({ op: 'leases.list', actor, limit: 1, cursor: first.nextCursor })
  );
  assert.deepEqual(
    second.leases.map(row => row.key),
    ['after-empty']
  );
  assert.equal(second.nextCursor, undefined);
  const exhausted = unwrap(
    backend.coordinateCommand({
      op: 'leases.list',
      actor,
      limit: 1,
      cursor: leaseCursorForKey('after-empty'),
    })
  );
  assert.equal(exhausted.leases.length, 0);
});

test('lease enumeration fails loudly for non-regular storage entries', t => {
  const { root, backend } = coordinateStore(t);
  const directory = join(root, '.beads', 'bro-facade', 'leases');
  mkdirSync(join(directory, `${'0'.repeat(64)}.json`), { recursive: true });
  const result = failure(backend.coordinateCommand({ op: 'leases.list', actor }));
  assert.equal(result.code, 'unavailable');
});

test('state mutations roll back when audit cannot commit', t => {
  const { root, backend } = coordinateStore(t);
  const auditSequence = join(root, '.beads', 'bro-facade', 'audit-sequence');
  mkdirSync(auditSequence, { recursive: true });
  const failedCreate = createLaneStateResult({ backend, idempotencyKey: 'audit-rollback' });
  assert.equal(failure(failedCreate).code, 'unavailable');
  const missing = failure(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.equal(missing.code, 'not_found');

  rmSync(auditSequence, { recursive: true });
  const created = createLaneState({ backend, idempotencyKey: 'audit-rollback' });
  rmSync(auditSequence);
  mkdirSync(auditSequence);
  const failedDelete = failure(
    backend.coordinateCommand({
      op: 'state.delete',
      dimension: 'merge',
      key: 'create-lane',
      baseRevision: created.revision,
      actor,
    })
  );
  assert.equal(failedDelete.code, 'unavailable');
  const restored = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.equal(restored.revision, created.revision);
});

test('state.create rolls back when its replay marker cannot commit', t => {
  const { root, backend } = coordinateStore(t);
  if (process.getuid?.() === 0) {
    t.skip('permission-based replay-marker failure requires a non-root user');
    return;
  }
  const idempotencyDirectory = join(root, '.beads', 'bro-facade', 'idempotency');
  mkdirSync(idempotencyDirectory, { recursive: true });
  chmodSync(idempotencyDirectory, 0o500);
  t.after(() => {
    if (existsSync(idempotencyDirectory)) chmodSync(idempotencyDirectory, 0o700);
  });
  const failed = createLaneStateResult({ backend, idempotencyKey: 'replay-rollback' });
  assert.equal(failure(failed).code, 'unavailable');
  const missing = failure(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'create-lane', actor })
  );
  assert.equal(missing.code, 'not_found');

  chmodSync(idempotencyDirectory, 0o700);
  const created = createLaneState({ backend, idempotencyKey: 'replay-rollback' });
  assert.equal(created.revision, '1');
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
    ['coordinate.state.create', 'coordinate.state.create.rollback', 'coordinate.state.create']
  );
});

test('lease enumeration rejects a symlinked storage directory', t => {
  const { root, backend } = coordinateStore(t);
  const facadeDirectory = join(root, '.beads', 'bro-facade');
  const outside = join(root, 'outside-leases');
  mkdirSync(facadeDirectory, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(facadeDirectory, 'leases'), 'dir');
  const result = failure(backend.coordinateCommand({ op: 'leases.list', actor }));
  assert.equal(result.code, 'unavailable');
});

test('lease enumeration rejects a symlinked backend parent directory', t => {
  const { root, backend } = coordinateStore(t);
  const beadsDirectory = join(root, '.beads');
  const outside = join(root, 'outside-facade');
  mkdirSync(beadsDirectory, { recursive: true });
  mkdirSync(join(outside, 'leases'), { recursive: true });
  symlinkSync(outside, join(beadsDirectory, 'bro-facade'), 'dir');
  const result = failure(backend.coordinateCommand({ op: 'leases.list', actor }));
  assert.equal(result.code, 'unavailable');
});

interface NormalLeaseSeed {
  root: string;
  key: string;
  token: string;
}

function seedNormalLease(seed: NormalLeaseSeed): void {
  const digest = createHash('sha256')
    .update(`bro.facade.coordinate.lease. ${seed.key}`, 'utf8')
    .digest('hex');
  const directory = join(seed.root, '.beads', 'bro-facade', 'leases');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${digest}.json`),
    JSON.stringify({
      key: seed.key,
      owner: actor,
      token: seed.token,
      acquiredAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2025-01-01T00:00:01.000Z',
    })
  );
}

test('lease reclaim fails closed at fencing-token exhaustion', t => {
  const { root, backend } = coordinateStore(t);
  seedNormalLease({ root, key: 'token-exhausted', token: String(Number.MAX_SAFE_INTEGER) });
  const result = failure(
    backend.coordinateCommand({
      op: 'lease.reclaim',
      key: 'token-exhausted',
      ttlMs: 1_000,
      evidence: 'expired at the token boundary',
      actor: other,
    })
  );
  assert.equal(result.code, 'conflict');
});

test('lease enumeration keeps cursors bounded for legacy long keys', t => {
  const { root, backend } = coordinateStore(t);
  const longKey = 'x'.repeat(9_000);
  seedNormalLease({ root, key: longKey, token: '1' });
  acquireLease({ backend, key: 'zz-after', ttlMs: 10_000 });
  const first = unwrap(backend.coordinateCommand({ op: 'leases.list', actor, limit: 1 }));
  assert.equal(first.leases[0]?.key.length, 9_000);
  assert.ok(Buffer.byteLength(first.nextCursor ?? '', 'utf8') <= 256);
  const second = unwrap(
    backend.coordinateCommand({ op: 'leases.list', actor, limit: 1, cursor: first.nextCursor })
  );
  assert.deepEqual(
    second.leases.map(row => row.key),
    ['zz-after']
  );
});

interface MergeLeaseSeed {
  root: string;
  lane: string;
}

function seedLegacyMergeLease(seed: MergeLeaseSeed): string {
  const { root, lane } = seed;
  const digest = createHash('sha256')
    .update(`bro.facade.coordinate.merge.\0${lane}`, 'utf8')
    .digest('hex');
  const fileName = `${digest}.json`;
  const directory = join(root, '.beads', 'bro-facade', 'leases');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, fileName),
    JSON.stringify({
      key: lane,
      owner: actor,
      token: '7',
      acquiredAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    })
  );
  return fileName;
}

test('lease enumeration migrates legacy merge rows out of normal storage', t => {
  const { root, backend } = coordinateStore(t);
  const fileName = seedLegacyMergeLease({ root, lane: 'legacy-lane' });
  acquireLease({ backend, key: 'normal-key', ttlMs: 10_000 });
  const listed = unwrap(backend.coordinateCommand({ op: 'leases.list', actor }));
  assert.deepEqual(
    listed.leases.map(row => row.key),
    ['normal-key']
  );
  assert.equal(existsSync(join(root, '.beads', 'bro-facade', 'leases', fileName)), false);
  assert.equal(existsSync(join(root, '.beads', 'bro-facade', 'merge-leases', fileName)), true);
  const heartbeat = backend.coordinateCommand({
    op: 'merge.heartbeat',
    lane: 'legacy-lane',
    token: '7',
    ttlMs: 10_000,
    actor,
  });
  assert.equal(unwrap(heartbeat).lane, 'legacy-lane');

  const conflictFile = seedLegacyMergeLease({ root, lane: 'conflict-lane' });
  const canonicalDirectory = join(root, '.beads', 'bro-facade', 'merge-leases');
  writeFileSync(
    join(canonicalDirectory, conflictFile),
    JSON.stringify({
      key: 'conflict-lane',
      owner: actor,
      token: '9',
      acquiredAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    })
  );
  unwrap(backend.coordinateCommand({ op: 'leases.list', actor }));
  const preserved = backend.coordinateCommand({
    op: 'merge.heartbeat',
    lane: 'conflict-lane',
    token: '9',
    ttlMs: 10_000,
    actor,
  });
  assert.equal(unwrap(preserved).lane, 'conflict-lane');
  assert.equal(existsSync(join(root, '.beads', 'bro-facade', 'leases', conflictFile)), false);
});
