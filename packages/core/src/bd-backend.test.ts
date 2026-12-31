import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bdTry } from './bd.ts';
import { withFileLock } from './filelock.ts';
import {
  BD_BACKEND_IMPLEMENTATION_FACTS,
  BD_BACKEND_PLUGIN_REF,
  bdBackendResolutionPlugin,
  createBdBackend,
  type BdBackendImplementations,
} from './bd-backend.ts';
import { createBdBackendContext, runBd, stableJson } from './bd-backend-store.ts';
import type { MemoryRecord } from './memory-facade.ts';
import type { NewTask, Task, TaskLink } from './task-facade.ts';
import type { ImplResult } from './work-envelope.ts';
import { createBdWorkflowCommand, type BdWorkflowTaskPort } from './bd-backend-workflow.ts';
import type { Actor } from './work-envelope.ts';

const actor: Actor = {
  kind: 'agent',
  id: 'backend-test',
  host: 'test-host',
  session: 'test-session',
};
const other: Actor = { kind: 'agent', id: 'other-worker' };

interface StoreFixture {
  root: string;
  backend: BdBackendImplementations;
}

function unwrap<T>(result: ImplResult<T> | Promise<ImplResult<T>>): T {
  if (result instanceof Promise) throw new Error('bd backend unexpectedly returned a promise');
  if (result.status === 'error') throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function failure<T>(result: ImplResult<T> | Promise<ImplResult<T>>): {
  code: string;
  message: string;
} {
  if (result instanceof Promise) throw new Error('bd backend unexpectedly returned a promise');
  assert.equal(result.status, 'error');
  return result.error;
}

function realStore(t: TestContext, clock?: () => Date): StoreFixture | undefined {
  const root = mkdtempSync(join(tmpdir(), 'bro-bd-backend-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const priorBeadsDir = process.env.BEADS_DIR;
  delete process.env.BEADS_DIR;
  const init = bdTry(
    ['init', '--stealth', '--skip-agents', '--skip-hooks', '--quiet'],
    30_000,
    root
  );
  if (priorBeadsDir !== undefined) process.env.BEADS_DIR = priorBeadsDir;
  if (init.code !== 0) {
    t.skip(`real bd store cannot initialize here: ${init.err}`);
    return undefined;
  }
  return {
    root,
    backend: createBdBackend({ beadsDir: join(root, '.beads'), now: clock }),
  };
}

test('bd backend declares exactly the implementable BRO-71 slots as non-legislative facts', () => {
  assert.equal(BD_BACKEND_PLUGIN_REF, '@broject/bd-backend');
  assert.deepEqual(
    BD_BACKEND_IMPLEMENTATION_FACTS.map(fact => fact.slot),
    [
      'task.command',
      'task.query',
      'project.query',
      'coordinate.command',
      'workflow.command',
      'memory.write',
      'memory.query',
      'audit.query',
    ]
  );
  assert.ok(BD_BACKEND_IMPLEMENTATION_FACTS.every(fact => fact.semver === '^1'));
  assert.ok(!BD_BACKEND_IMPLEMENTATION_FACTS.some(fact => fact.slot === 'coordinate.events'));
  assert.ok(BD_BACKEND_IMPLEMENTATION_FACTS.every(fact => !('phases' in fact)));
  const plugin = bdBackendResolutionPlugin({
    version: '1.0.0',
    origin: { type: 'core', path: 'packages/core' },
  });
  assert.equal(plugin.ref, BD_BACKEND_PLUGIN_REF);
  assert.equal(plugin.implements.length, BD_BACKEND_IMPLEMENTATION_FACTS.length);
});

test('backend bd invocations synchronously renew the mutation lock', t => {
  const root = mkdtempSync(join(tmpdir(), 'bro-bd-lock-renew-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const beadsDir = join(root, '.beads');
  const lock = join(beadsDir, 'bro-facade-backend.lock');
  withFileLock(lock, () => {
    const past = new Date(Date.now() - 20 * 60_000);
    utimesSync(lock, past, past);
    const aged = statSync(lock).mtimeMs;
    runBd(createBdBackendContext({ beadsDir }), ['--version']);
    assert.ok(statSync(lock).mtimeMs > aged);
  });
});

type Backend = BdBackendImplementations;

interface TaskPair {
  first: Task;
  second: Task;
}

function createTaskPair(backend: Backend): TaskPair {
  const first = unwrap(
    backend.taskCommand({
      op: 'create',
      task: { title: 'blocker' },
      actor,
      idempotencyKey: 'task-a',
    })
  );
  const second = unwrap(
    backend.taskCommand({
      op: 'create',
      task: { title: 'blocked', labels: ['lane'] },
      actor,
      idempotencyKey: 'task-b',
    })
  );
  assert.equal(first.type, 'task');
  assert.equal(first.priority, 2);
  assert.equal(first.status, 'open');
  assert.deepEqual(first.labels, []);
  return { first, second };
}

function verifyCreateIdempotency(backend: Backend, pair: TaskPair): void {
  const retry = unwrap(
    backend.taskCommand({
      op: 'create',
      task: { title: 'blocker' },
      actor,
      idempotencyKey: 'task-a',
    })
  );
  assert.equal(retry.id, pair.first.id);
  assert.equal(unwrap(backend.taskQuery({ op: 'list', limit: 20 })).items.length, 2);
}

function verifyDependencyDirection(backend: Backend, pair: TaskPair): void {
  unwrap(
    backend.taskCommand({
      op: 'link',
      link: { from: pair.first.id, to: pair.second.id, type: 'blocks' },
      actor,
    })
  );
  const linked = unwrap(backend.taskQuery({ op: 'get', id: pair.second.id })).items[0];
  assert.deepEqual(linked.links, [{ from: pair.first.id, to: pair.second.id, type: 'blocks' }]);
  const neighborhood = unwrap(
    backend.taskQuery({ op: 'dependencies', id: pair.first.id, direction: 'outgoing', depth: 1 })
  ).items[0];
  assert.deepEqual(neighborhood.nodes, [pair.second.id]);
}

function verifyLegacyRelatedCompatibility(backend: Backend, root: string, pair: TaskPair): void {
  const third = unwrap(
    backend.taskCommand({
      op: 'create',
      task: { title: 'legacy related target' },
      actor,
      idempotencyKey: 'task-related-target',
    })
  );
  const native = bdTry(['dep', 'add', pair.first.id, third.id, '--type', 'related'], 30_000, root);
  assert.equal(native.code, 0, native.err);
  const before = unwrap(backend.taskQuery({ op: 'get', id: third.id })).items[0];
  assert.ok(
    before.links.some(
      edge => edge.type === 'related' && edge.from === pair.first.id && edge.to === third.id
    )
  );
  unwrap(
    backend.taskCommand({
      op: 'unlink',
      link: { from: pair.first.id, to: third.id, type: 'related' },
      actor,
    })
  );
  const after = unwrap(backend.taskQuery({ op: 'get', id: third.id })).items[0];
  assert.ok(!after.links.some(edge => edge.type === 'related'));
}

function verifyBlockedAnalysis(backend: Backend, pair: TaskPair): void {
  const ready = unwrap(backend.taskQuery({ op: 'ready', limit: 20 })).items.map(task => task.id);
  assert.ok(ready.includes(pair.first.id));
  assert.ok(!ready.includes(pair.second.id));
  const blocked = unwrap(backend.projectQuery({ op: 'blocked' })).items[0];
  assert.deepEqual(blocked.blocked, [{ taskId: pair.second.id, blockedBy: [pair.first.id] }]);
  const cycle = failure(
    backend.taskCommand({
      op: 'link',
      link: { from: pair.second.id, to: pair.first.id, type: 'blocks' },
      actor,
    })
  );
  assert.equal(cycle.code, 'invalid.cycle');
}

function verifyCasAndClose(backend: Backend, pair: TaskPair): void {
  const stale = failure(
    backend.taskCommand({
      op: 'update',
      id: pair.second.id,
      patch: { title: 'stale' },
      baseRevision: 'not-current',
      actor,
    })
  );
  assert.equal(stale.code, 'conflict.revision');
  unwrap(
    backend.taskCommand({
      op: 'close',
      id: pair.first.id,
      resolution: 'done',
      actor,
      idempotencyKey: 'close-a',
    })
  );
  const ready = unwrap(backend.taskQuery({ op: 'ready', limit: 20 })).items.map(task => task.id);
  assert.ok(ready.includes(pair.second.id));
}

function verifyCommentAndDelete(backend: Backend, pair: TaskPair): void {
  const commented = unwrap(
    backend.taskCommand({
      op: 'comment',
      id: pair.second.id,
      body: 'evidence',
      actor,
      idempotencyKey: 'comment-b',
    })
  );
  assert.equal(commented.notes[0]?.actor.host, 'test-host');
  assert.equal(commented.notes[0]?.actor.session, 'test-session');
  unwrap(backend.taskCommand({ op: 'delete', id: pair.second.id, actor }));
  const missing = failure(backend.taskQuery({ op: 'get', id: pair.second.id }));
  assert.equal(missing.code, 'not_found');
}

function verifyTaskAudit(backend: Backend, pair: TaskPair): void {
  const history = unwrap(
    backend.auditQuery({ op: 'history', objectKind: 'task', objectId: pair.second.id, limit: 20 })
  ).items;
  assert.deepEqual(
    history.map(event => event.action),
    ['task.create', 'task.comment', 'task.delete']
  );
  const blockerHistory = unwrap(
    backend.auditQuery({ op: 'history', objectKind: 'task', objectId: pair.first.id, limit: 20 })
  ).items;
  assert.ok(blockerHistory.some(event => event.action === 'task.link'));
  assert.equal(history.at(-1)?.actor.id, actor.id);
}

test('task and project facades map native bd work with dependency direction, CAS, audit, and delete miss', t => {
  const fixture = realStore(t);
  if (fixture === undefined) return;
  const backend = fixture.backend;
  const { first, second } = createTaskPair(backend);
  verifyCreateIdempotency(backend, { first, second });
  verifyDependencyDirection(backend, { first, second });
  verifyLegacyRelatedCompatibility(backend, fixture.root, { first, second });
  verifyBlockedAnalysis(backend, { first, second });
  verifyCasAndClose(backend, { first, second });
  verifyCommentAndDelete(backend, { first, second });
  verifyTaskAudit(backend, { first, second });
});

interface MemorySeed {
  content: string;
  revision?: string;
  key?: string;
}

function rememberDeploy(backend: Backend, seed: MemorySeed) {
  return unwrap(
    backend.memoryWrite({
      op: 'remember',
      key: seed.key ?? 'deploy',
      kind: 'kv',
      content: seed.content,
      tags: ['release'],
      scope: 'project',
      baseRevision: seed.revision,
      actor,
      idempotencyKey: `mem-${seed.content}`,
    })
  );
}

function verifyMemoryCas(backend: Backend, written: MemoryRecord): void {
  const updated = rememberDeploy(backend, { content: 'use canaries', revision: written.revision });
  assert.equal(updated.id, written.id);
  assert.equal(updated.revision, '2');
  const stale = failure(
    backend.memoryWrite({
      op: 'remember',
      key: 'deploy',
      kind: 'kv',
      content: 'stale',
      scope: 'project',
      baseRevision: written.revision,
      actor,
      idempotencyKey: 'mem-3',
    })
  );
  assert.equal(stale.code, 'conflict.revision');
}

function verifyMemoryRecall(backend: Backend, written: MemoryRecord): void {
  const recalled = unwrap(
    backend.memoryQuery({ op: 'recall', text: 'CANARIES', tags: ['release'], limit: 5 })
  ).items;
  assert.deepEqual(
    recalled.map(row => row.id),
    [written.id]
  );
  const semantic = failure(
    backend.memoryQuery({ op: 'recall', text: 'x', match: 'semantic', limit: 5 })
  );
  assert.equal(semantic.code, 'unsupported');
}

function verifyMemoryForget(backend: Backend, written: MemoryRecord): void {
  const forgotten = unwrap(
    backend.memoryWrite({ op: 'forget', id: written.id, actor, reason: 'obsolete' })
  );
  assert.ok(forgotten.forgottenAt !== undefined);
  assert.equal(unwrap(backend.memoryQuery({ op: 'get', id: written.id })).items.length, 0);
  const includeForgotten = unwrap(
    backend.memoryQuery({ op: 'get', id: written.id, includeForgotten: true })
  ).items;
  assert.equal(includeForgotten.length, 1);
}

function verifyMemoryAudit(backend: Backend, written: MemoryRecord): void {
  const audit = unwrap(
    backend.auditQuery({ op: 'history', objectKind: 'memory', objectId: written.id, limit: 10 })
  ).items;
  assert.deepEqual(
    audit.map(event => event.action),
    ['memory.remember', 'memory.remember', 'memory.forget']
  );
}

function verifyAuditSequenceAcrossBackends(fixture: StoreFixture, backend: Backend): void {
  const second = createBdBackend({ beadsDir: join(fixture.root, '.beads') });
  unwrap(
    second.memoryWrite({
      op: 'remember',
      kind: 'note',
      content: 'second backend append',
      scope: 'project',
      actor,
      idempotencyKey: 'memory-second-backend',
    })
  );
  unwrap(
    backend.memoryWrite({
      op: 'remember',
      kind: 'note',
      content: 'first backend append after second',
      scope: 'project',
      actor,
      idempotencyKey: 'memory-first-backend-after-second',
    })
  );
  const events = unwrap(
    backend.auditQuery({ op: 'tail', actions: ['memory.remember'], limit: 20 })
  ).items;
  assert.ok(events.length >= 4);
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
}

function verifyLargeIdempotentRemember(backend: Backend): void {
  const content = `large-note-${'x'.repeat(70_000)}`;
  const input = {
    op: 'remember' as const,
    kind: 'note' as const,
    content,
    scope: 'project' as const,
    actor,
    idempotencyKey: 'memory-large-note',
  };
  const first = unwrap(backend.memoryWrite(input));
  const retry = unwrap(backend.memoryWrite(input));
  assert.equal(retry.id, first.id);
  assert.deepEqual(retry, first);
  const stored = unwrap(backend.memoryQuery({ op: 'get', id: first.id })).items[0];
  assert.equal(stored.content, content);
}

function verifyLargeKeyedRemember(backend: Backend): void {
  const key = `large-key-${'k'.repeat(70_000)}`;
  const written = unwrap(
    backend.memoryWrite({
      op: 'remember',
      key,
      kind: 'kv',
      content: 'large key payload',
      scope: 'project',
      actor,
      idempotencyKey: 'memory-large-key',
    })
  );
  const keyed = unwrap(backend.memoryQuery({ op: 'get-key', key, scope: 'project' })).items;
  assert.equal(keyed.length, 1);
  assert.equal(keyed[0]?.id, written.id);
}

function verifyRememberRevivesKeyedTombstone(backend: Backend): void {
  const created = rememberDeploy(backend, { content: 'revive me', key: 'revive' });
  const forgotten = unwrap(backend.memoryWrite({ op: 'forget', id: created.id, actor }));
  assert.equal(forgotten.revision, '2');
  const staleResurrection = failure(
    backend.memoryWrite({
      op: 'remember',
      key: 'revive',
      kind: 'kv',
      content: 'stale resurrection',
      scope: 'project',
      baseRevision: created.revision,
      actor,
      idempotencyKey: 'memory-stale-resurrection',
    })
  );
  assert.equal(staleResurrection.code, 'conflict.revision');
  const revived = rememberDeploy(backend, { content: 'revived', key: 'revive' });
  assert.equal(revived.id, created.id);
  assert.equal(revived.revision, '3');
  assert.equal(revived.forgottenAt, undefined);
  const keyed = unwrap(
    backend.memoryQuery({ op: 'get-key', key: 'revive', scope: 'project', includeForgotten: true })
  ).items;
  assert.equal(keyed.length, 1);
}

function verifyGlobalMemoryUnsupported(backend: Backend): void {
  const result = failure(
    backend.memoryWrite({
      op: 'remember',
      kind: 'kv',
      key: 'global-key',
      content: 'must not become project-local',
      scope: 'global',
      actor,
      idempotencyKey: 'memory-global-unsupported',
    })
  );
  assert.equal(result.code, 'unsupported');
}

function verifyBackendStorageIgnored(fixture: StoreFixture): void {
  const init = spawnSync('git', ['init', '--quiet'], { cwd: fixture.root, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const check = spawnSync('git', ['check-ignore', '.beads/bro-facade/memory/probe.json'], {
    cwd: fixture.root,
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, check.stderr);
}

test('memory facade keeps keyed upsert CAS, substring recall, tombstones, and backend audit', t => {
  const fixture = realStore(t);
  if (fixture === undefined) return;
  const backend = fixture.backend;
  const written = rememberDeploy(backend, { content: 'use blue green' });
  assert.equal(written.revision, '1');
  verifyBackendStorageIgnored(fixture);
  verifyMemoryCas(backend, written);
  verifyMemoryRecall(backend, written);
  verifyMemoryForget(backend, written);
  verifyMemoryAudit(backend, written);
  verifyAuditSequenceAcrossBackends(fixture, backend);
  verifyLargeIdempotentRemember(backend);
  verifyLargeKeyedRemember(backend);
  verifyRememberRevivesKeyedTombstone(backend);
});

interface ClockBox {
  now: number;
}

function verifyCapabilities(backend: Backend): void {
  assert.deepEqual(unwrap(backend.coordinateCommand({ op: 'capabilities' })), {
    gateKinds: ['human', 'timer', 'task'],
    maxStateBytes: 65_536,
  });
}

function acquireInitialLease(backend: Backend): void {
  const lease = unwrap(
    backend.coordinateCommand({ op: 'lease.acquire', key: 'lane-lock', ttlMs: 1_000, actor })
  );
  assert.equal(lease.token, '1');
  const conflict = failure(
    backend.coordinateCommand({ op: 'lease.acquire', key: 'lane-lock', ttlMs: 1_000, actor: other })
  );
  assert.equal(conflict.code, 'conflict');
  const heartbeat = failure(
    backend.coordinateCommand({
      op: 'lease.heartbeat',
      key: 'lane-lock',
      token: '999',
      ttlMs: 1_000,
      actor,
    })
  );
  assert.equal(heartbeat.code, 'conflict');
}

function verifyReclaim(backend: Backend): void {
  const reclaimed = unwrap(
    backend.coordinateCommand({
      op: 'lease.reclaim',
      key: 'lane-lock',
      ttlMs: 1_000,
      evidence: 'clock advanced past expiry',
      actor: other,
    })
  );
  assert.equal(reclaimed.token, '2');
  assert.equal(reclaimed.owner.id, other.id);
}

function putMergeState(backend: Backend, position: number, revision?: string) {
  return unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'lane',
      value: { position },
      baseRevision: revision,
      actor,
    })
  );
}

function verifyStateCas(backend: Backend): void {
  assert.equal(putMergeState(backend, 1).revision, '1');
  const stale = failure(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'lane',
      value: { position: 2 },
      baseRevision: '0',
      actor,
    })
  );
  assert.equal(stale.code, 'conflict.revision');
  assert.equal(putMergeState(backend, 2, '1').revision, '2');
  const current = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'lane', actor })
  );
  assert.deepEqual(current.value, { position: 2 });
}

function verifyStateKeyPairsAreUnambiguous(backend: Backend): void {
  unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'a\0b',
      key: 'c',
      value: { side: 'first' },
      actor,
    })
  );
  unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'a',
      key: 'b\0c',
      value: { side: 'second' },
      actor,
    })
  );
  const first = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'a\0b', key: 'c', actor })
  );
  const second = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'a', key: 'b\0c', actor })
  );
  assert.deepEqual(first.value, { side: 'first' });
  assert.deepEqual(second.value, { side: 'second' });
}

function verifyStateRejectsNonJson(backend: Backend): void {
  const invalid = failure(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'lane',
      value: { position: Number.NaN },
      baseRevision: '2',
      actor,
    })
  );
  assert.equal(invalid.code, 'invalid');
}

function verifyAuditOffsetClock(backend: Backend): void {
  const events = unwrap(
    backend.auditQuery({ op: 'tail', since: '2026-01-01T01:00:00+01:00', limit: 20 })
  ).items;
  assert.ok(events.some(event => event.action === 'coordinate.lease.acquire'));
}

function verifyTimerGate(backend: Backend, clock: ClockBox): void {
  const gate = unwrap(
    backend.coordinateCommand({
      op: 'gate.create',
      kind: 'timer',
      target: { notBefore: new Date(clock.now + 500).toISOString() },
      actor,
      idempotencyKey: 'gate-1',
    })
  );
  const pending = unwrap(backend.coordinateCommand({ op: 'gate.check', id: gate.id, actor }));
  assert.equal(pending.status, 'pending');
  clock.now += 600;
  const satisfied = unwrap(backend.coordinateCommand({ op: 'gate.check', id: gate.id, actor }));
  assert.equal(satisfied.status, 'satisfied');
  const cancelled = failure(backend.coordinateCommand({ op: 'gate.cancel', id: gate.id, actor }));
  assert.equal(cancelled.code, 'conflict');
}

function verifyLargeStateAudit(backend: Backend): void {
  const first = 'x'.repeat(64_000);
  const second = 'y'.repeat(64_000);
  unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'large-state',
      value: { payload: first },
      actor,
    })
  );
  unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'large-state',
      value: { payload: second },
      baseRevision: '1',
      actor,
    })
  );
  const events = unwrap(
    backend.auditQuery({
      op: 'history',
      objectKind: 'state',
      objectId: '["merge","large-state"]',
      limit: 10,
    })
  ).items;
  assert.equal(events.filter(event => event.action === 'coordinate.state.put').length, 2);
  const boundary = 'z'.repeat(65_534);
  unwrap(
    backend.coordinateCommand({
      op: 'state.put',
      dimension: 'merge',
      key: 'boundary-state',
      value: boundary,
      actor,
    })
  );
  const stored = unwrap(
    backend.coordinateCommand({ op: 'state.get', dimension: 'merge', key: 'boundary-state', actor })
  );
  assert.equal(stored.value, boundary);
}

test('coordinate facade enforces leases, reclaim fencing, state CAS, and gate terminal semantics', t => {
  const clock: ClockBox = { now: Date.parse('2026-01-01T00:00:00.000Z') };
  const fixture = realStore(t, () => new Date(clock.now));
  if (fixture === undefined) return;
  const backend = fixture.backend;
  verifyCapabilities(backend);
  acquireInitialLease(backend);
  clock.now += 2_000;
  verifyReclaim(backend);
  verifyStateCas(backend);
  verifyStateKeyPairsAreUnambiguous(backend);
  verifyStateRejectsNonJson(backend);
  verifyLargeStateAudit(backend);
  verifyAuditOffsetClock(backend);
  verifyTimerGate(backend, clock);
});

const releaseTemplate = {
  format: 'bro.workflow/v1' as const,
  name: 'release {{environment}}',
  variables: { environment: { type: 'string' as const, required: true } },
  nodes: [
    { key: 'prepare', title: 'prepare {{environment}}', dependsOn: [] },
    { key: 'ship', title: 'ship \\{{literal}} to {{environment}}', dependsOn: ['prepare'] },
  ],
};

function instantiateRelease(backend: Backend) {
  return unwrap(
    backend.workflowCommand({
      op: 'instantiate',
      template: releaseTemplate,
      variables: { environment: 'prod' },
      actor,
      idempotencyKey: 'workflow-1',
    })
  );
}

function verifyInitialWorkflow(instance: ReturnType<typeof instantiateRelease>): void {
  assert.equal(instance.templateName, 'release prod');
  assert.equal(instance.status, 'running');
  assert.equal(instance.nodes.find(node => node.key === 'prepare')?.state, 'created');
  assert.equal(instance.nodes.find(node => node.key === 'ship')?.state, 'pending');
  assert.equal(instance.templateHash.length, 64);
}

function verifyInstantiateRetry(backend: Backend, instanceId: string): void {
  const retried = instantiateRelease(backend);
  assert.equal(retried.id, instanceId);
  assert.equal(unwrap(backend.taskQuery({ op: 'list', limit: 20 })).items.length, 1);
}

function prepareWork(instance: ReturnType<typeof instantiateRelease>): { id: string } {
  const prepare = instance.nodes.find(node => node.key === 'prepare')?.work;
  if (prepare === undefined) throw new Error('prepare work was not created');
  return prepare;
}

function closePrepare(backend: Backend, prepareId: string): void {
  const prepareTask = unwrap(backend.taskQuery({ op: 'get', id: prepareId })).items[0];
  assert.equal(prepareTask.title, 'prepare prod');
  unwrap(
    backend.taskCommand({
      op: 'close',
      id: prepareId,
      resolution: 'done',
      actor,
      idempotencyKey: 'close-prepare',
    })
  );
}

function verifyProgressedWorkflow(backend: Backend, instanceId: string, prepareId: string): void {
  const progressed = unwrap(backend.workflowCommand({ op: 'status', instance: instanceId, actor }));
  assert.equal(progressed.nodes.find(node => node.key === 'prepare')?.state, 'closed');
  const ship = progressed.nodes.find(node => node.key === 'ship');
  assert.equal(ship?.state, 'created');
  if (ship?.work === undefined) throw new Error('ship work was not created');
  const shipTask = unwrap(backend.taskQuery({ op: 'get', id: ship.work.id })).items[0];
  assert.equal(shipTask.title, 'ship {{literal}} to prod');
  assert.deepEqual(shipTask.links, [{ from: prepareId, to: ship.work.id, type: 'blocks' }]);
}

function verifyWorkflowCancelAudit(backend: Backend, instanceId: string): void {
  const cancelled = unwrap(
    backend.workflowCommand({ op: 'cancel', instance: instanceId, actor, reason: 'test complete' })
  );
  assert.equal(cancelled.status, 'cancelled');
  const audit = unwrap(
    backend.auditQuery({ op: 'history', objectKind: 'workflow', objectId: instanceId, limit: 20 })
  ).items;
  assert.ok(audit.some(event => event.action === 'workflow.instantiate'));
  assert.ok(audit.some(event => event.action === 'workflow.cancel'));
  const statusEvent = audit.find(event => event.action === 'workflow.status');
  const before = statusEvent?.details.before as { nodes?: { key: string; state: string }[] };
  const after = statusEvent?.details.after as { nodes?: { key: string; state: string }[] };
  assert.equal(before.nodes?.find(node => node.key === 'prepare')?.state, 'created');
  assert.equal(after.nodes?.find(node => node.key === 'prepare')?.state, 'closed');
}

function verifyNullVariableRejected(backend: Backend): void {
  const invalid = failure(
    backend.workflowCommand({
      op: 'instantiate',
      template: releaseTemplate,
      variables: { environment: null },
      actor,
      idempotencyKey: 'workflow-null-variable',
    })
  );
  assert.equal(invalid.code, 'invalid');
}

function verifyInvalidFrontierIsAtomic(backend: Backend): void {
  const invalidTemplate = {
    ...releaseTemplate,
    nodes: [
      { key: 'first', title: 'first', dependsOn: [] },
      { key: 'invalid', title: '', dependsOn: [] },
    ],
  };
  const result = failure(
    backend.workflowCommand({
      op: 'instantiate',
      template: invalidTemplate,
      variables: { environment: 'prod' },
      actor,
      idempotencyKey: 'workflow-invalid-frontier',
    })
  );
  assert.equal(result.code, 'invalid');
  assert.equal(unwrap(backend.taskQuery({ op: 'list', limit: 20 })).items.length, 0);
}

function verifyLargeWorkflowInstance(backend: Backend): void {
  const payload = 'w'.repeat(70_000);
  const instance = unwrap(
    backend.workflowCommand({
      op: 'instantiate',
      template: {
        format: 'bro.workflow/v1',
        name: 'large workflow',
        variables: { payload: { type: 'string', required: false, default: payload } },
        nodes: [{ key: 'only', title: 'only', dependsOn: [] }],
      },
      variables: {},
      actor,
      idempotencyKey: 'workflow-large-instance',
    })
  );
  assert.equal(instance.variables.payload, payload);
  assert.equal(instance.nodes[0]?.state, 'created');
}

function fakeWorkflowTask(id: string, input: NewTask): Task {
  return {
    id,
    revision: '1',
    title: input.title,
    type: input.type ?? 'task',
    priority: input.priority ?? 2,
    labels: input.labels ?? [],
    status: 'open',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    links: [],
    notes: [],
  };
}

interface FakeWorkflowPort {
  port: BdWorkflowTaskPort;
  links: TaskLink[];
  close(id: string): void;
  allowLinks(): void;
}

function fakeWorkflowPort(): FakeWorkflowPort {
  const creations = new Map<string, { input: NewTask; actor: Actor; task: Task }>();
  const closed = new Set<string>();
  const links: TaskLink[] = [];
  let failLinks = true;
  const storedTask = (id: string): Task | undefined =>
    [...creations.values()].find(creation => creation.task.id === id)?.task;
  const port: BdWorkflowTaskPort = {
    create: (input, creator, key) => {
      const prior = creations.get(key);
      if (prior !== undefined) {
        const sameInput = stableJson(prior.input) === stableJson(input);
        const sameActor = stableJson(prior.actor) === stableJson(creator);
        if (!sameInput || !sameActor) {
          return {
            status: 'error',
            error: { code: 'conflict.idempotency', message: 'retry input changed', retryable: false },
          };
        }
        return { status: 'ok', value: prior.task };
      }
      const task = fakeWorkflowTask(`fake-${creations.size + 1}`, input);
      creations.set(key, { input, actor: creator, task });
      return { status: 'ok', value: task };
    },
    link: (link, _actor) => {
      if (failLinks) {
        return {
          status: 'error',
          error: { code: 'unavailable', message: 'temporary link failure', retryable: true },
        };
      }
      const task = storedTask(link.from);
      if (task === undefined) {
        return {
          status: 'error',
          error: { code: 'not_found', message: 'missing link endpoint', retryable: false },
        };
      }
      links.push(link);
      return { status: 'ok', value: task };
    },
    get: id => {
      const task = storedTask(id);
      if (task === undefined) return { status: 'ok', value: undefined };
      if (!closed.has(id)) return { status: 'ok', value: task };
      return { status: 'ok', value: { ...task, status: 'closed' } };
    },
  };
  return {
    port,
    links,
    close: id => closed.add(id),
    allowLinks: () => {
      failLinks = false;
    },
  };
}

test('workflow node creation remains resumable across actors after a link failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'bro-bd-workflow-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = fakeWorkflowPort();
  const workflow = createBdWorkflowCommand(
    createBdBackendContext({ beadsDir: join(root, '.beads') }),
    fake.port
  );
  const instance = unwrap(
    workflow({
      op: 'instantiate',
      template: {
        format: 'bro.workflow/v1',
        name: 'cross actor resume',
        variables: {},
        nodes: [
          { key: 'root', title: 'root', dependsOn: [] },
          { key: 'child', title: 'child', dependsOn: ['root'] },
        ],
      },
      variables: {},
      actor,
      idempotencyKey: 'workflow-cross-actor-resume',
    })
  );
  const rootWork = instance.nodes.find(node => node.key === 'root')?.work;
  if (rootWork === undefined) throw new Error('root work was not created');
  fake.close(rootWork.id);
  const failed = failure(workflow({ op: 'status', instance: instance.id, actor }));
  assert.equal(failed.code, 'unavailable');
  fake.allowLinks();
  const resumed = unwrap(workflow({ op: 'status', instance: instance.id, actor: other }));
  const child = resumed.nodes.find(node => node.key === 'child');
  assert.equal(child?.state, 'created');
  if (child?.work === undefined) throw new Error('child work was not created');
  assert.deepEqual(fake.links, [{ from: rootWork.id, to: child.work.id, type: 'blocks' }]);
});

test('workflow facade interpolates, creates the frontier lazily, wires dependencies, and reconciles closure', t => {
  const fixture = realStore(t);
  if (fixture === undefined) return;
  const backend = fixture.backend;
  verifyNullVariableRejected(backend);
  verifyInvalidFrontierIsAtomic(backend);
  const instance = instantiateRelease(backend);
  verifyInitialWorkflow(instance);
  verifyInstantiateRetry(backend, instance.id);
  const prepare = prepareWork(instance);
  closePrepare(backend, prepare.id);
  verifyProgressedWorkflow(backend, instance.id, prepare.id);
  verifyWorkflowCancelAudit(backend, instance.id);
  verifyLargeWorkflowInstance(backend);
});
