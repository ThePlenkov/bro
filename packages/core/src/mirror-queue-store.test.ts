import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ioReadText, ioWritePrivateTextAtomic } from './io.ts';
import {
  FileMirrorEventQueue,
  MirrorQueueStateError,
  mirrorQueueStatePath,
  validateMirrorStateKeyV1,
} from './mirror-queue-store.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent, mirrorStateKey } from './mirror-test-utils.ts';
import { tmpDir } from './testtmp.ts';

function queuePair() {
  const dir = tmpDir('bro-mirror-queue-');
  const key = mirrorStateKey();
  const path = mirrorQueueStatePath(dir, key);
  return { dir, key, path };
}

test('state path is a sha256-addressed file below the bro mirror state area', () => {
  const { dir, path } = queuePair();
  assert.match(path, /mirror\/[0-9a-f]{64}\.json$/);
  assert.equal(path.startsWith(dir), true);
});

test('durable enqueue survives process-instance replacement and validate-load round trips', () => {
  const { key, path } = queuePair();
  const event = mirrorEvent({
    sequence: '42',
    item: { id: 'bd-1', labels: [MIRROR_LEAF_LABEL] },
  });
  const first = new FileMirrorEventQueue({ path, key });
  const enqueued = first.enqueue(event);
  assert.equal(enqueued.disposition, 'enqueued');

  const reopened = new FileMirrorEventQueue({ path, key });
  assert.equal(reopened.readState().cursor, '42');
  assert.deepEqual(
    reopened.pendingEvents().map(queued => queued.event.eventId),
    [event.eventId]
  );
  const applied = reopened.markApplied(event);
  assert.equal(applied.disposition, 'applied');

  const third = new FileMirrorEventQueue({ path, key });
  assert.equal(third.readState().items[0]?.tracked, true);
  assert.deepEqual(third.pendingEvents(), []);
});

test('key mismatch and malformed durable bytes fail loudly instead of emptying work', () => {
  const { key, path } = queuePair();
  ioWritePrivateTextAtomic({ path, content: '{"stateVersion":2}\n' });
  const queue = new FileMirrorEventQueue({ path, key });
  assert.throws(() => queue.readState(), MirrorQueueStateError);

  const otherKey = { ...mirrorStateKey(), repository: 'owner/other' };
  const mismatchPath = mirrorQueueStatePath(tmpDir('bro-mirror-mismatch-'), key);
  const foreign = new FileMirrorEventQueue({ path: mismatchPath, key: otherKey });
  foreign.enqueue(mirrorEvent({ item: { labels: [MIRROR_LEAF_LABEL] } }));
  const wrongReader = new FileMirrorEventQueue({ path: mismatchPath, key });
  assert.throws(() => wrongReader.readState(), /state key does not match/);
});

test('a recovered pending event from another backend instance is loud state corruption', () => {
  const { key, path } = queuePair();
  const queue = new FileMirrorEventQueue({ path, key });
  queue.enqueue(mirrorEvent({ item: { id: 'bd-1', labels: [MIRROR_LEAF_LABEL] } }));
  const persisted = JSON.parse(ioReadText(path)) as {
    items: { pending?: { event: { backendInstance: string } } }[];
  };
  if (persisted.items[0]?.pending !== undefined) {
    persisted.items[0].pending.event.backendInstance = 'bd:foreign';
  }
  ioWritePrivateTextAtomic({ path, content: `${JSON.stringify(persisted)}\n` });
  assert.throws(
    () => new FileMirrorEventQueue({ path, key }).readState(),
    error =>
      error instanceof MirrorQueueStateError &&
      error.issues.some(issue => issue.message === 'must match the durable queue key')
  );
});

test('noncanonical item byte order is state corruption, not a silent reorder recovery', () => {
  const { key, path } = queuePair();
  const state = {
    stateVersion: 1,
    key,
    items: [
      { id: 'z', tracked: false, deleted: false, deadLetters: [] },
      { id: 'a', tracked: false, deleted: false, deadLetters: [] },
    ],
  };
  ioWritePrivateTextAtomic({ path, content: `${JSON.stringify(state)}\n` });
  const queue = new FileMirrorEventQueue({ path, key });
  assert.throws(
    () => queue.readState(),
    error =>
      error instanceof MirrorQueueStateError &&
      error.issues.some(issue => issue.message === 'must be in UTF-8 byte order')
  );
});

test('queue construction rejects cwd-relative state paths before any filesystem use', () => {
  assert.throws(
    () => new FileMirrorEventQueue({ path: 'mirror-state.json', key: mirrorStateKey() }),
    /state path must be absolute/
  );
});

test('state key validation enforces one owner/repo target and exact project identity shape', () => {
  assert.deepEqual(validateMirrorStateKeyV1(mirrorStateKey()), []);
  assert.ok(
    validateMirrorStateKeyV1({ ...mirrorStateKey(), repository: 'repo-only' }).some(
      issue => issue.path === 'key.repository'
    )
  );
  assert.ok(
    validateMirrorStateKeyV1({
      ...mirrorStateKey(),
      project: { ownerType: 'org', owner: 'o', number: 0 },
    }).some(issue => issue.path === 'key.project.number')
  );
});
