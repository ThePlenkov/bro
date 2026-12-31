import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHookContext, type HookContext, type JsonValue } from './hook-event.ts';
import { FileMirrorEventQueue, mirrorQueueStatePath } from './mirror-queue-store.ts';
import { createMirrorSinkHandler, MirrorSinkError } from './mirror-sink.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent, mirrorStateKey } from './mirror-test-utils.ts';
import { tmpDir } from './testtmp.ts';

function sinkContext(payload: unknown, phase: 'validate' | 'transform' | 'observe' = 'observe') {
  let emissions = 0;
  const context = createHookContext({
    slotId: 'mirror.sink',
    phase,
    depth: 0,
    payload: payload as JsonValue,
    repoStateHash: '0'.repeat(64),
    pluginId: '@broject/test',
    onEmit: () => {
      emissions += 1;
    },
  });
  return { context, emissions: () => emissions };
}

test('observe sink durably enqueues within its seam and never emits a reentrant event', () => {
  const dir = tmpDir('bro-mirror-sink-');
  const key = mirrorStateKey();
  const queue = new FileMirrorEventQueue({ path: mirrorQueueStatePath(dir, key), key });
  const handler = createMirrorSinkHandler(queue);
  const event = mirrorEvent({ item: { labels: [MIRROR_LEAF_LABEL] } });
  const invocation = sinkContext(event);
  assert.equal(handler(invocation.context), undefined);
  assert.equal(invocation.emissions(), 0);
  assert.deepEqual(
    queue.pendingEvents().map(queued => queued.event.eventId),
    [event.eventId]
  );
});

test('sink rejects validate/transform invocation and malformed payloads before queueing', () => {
  const calls: unknown[] = [];
  const handler = createMirrorSinkHandler({ enqueue: event => calls.push(event) });
  const event = mirrorEvent();
  assert.throws(
    () => handler(sinkContext(event, 'validate').context as HookContext),
    MirrorSinkError
  );
  assert.throws(() => handler(sinkContext({ ...event, eventVersion: 2 }).context));
  assert.deepEqual(calls, []);
});
