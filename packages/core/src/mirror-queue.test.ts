import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareUnsignedDecimal,
  createMirrorQueueState,
  dueMirrorPendingEvents,
  enqueueMirrorEvent,
  markMirrorEventApplied,
  MIRROR_MAX_CONSECUTIVE_FAILURES,
  orderedMirrorPendingEvents,
  recordMirrorEventFailure,
  type MirrorQueueStateV1,
} from './mirror-queue.ts';
import { MIRROR_LEAF_LABEL } from './mirror-selection.ts';
import { mirrorEvent, mirrorStateKey } from './mirror-test-utils.ts';

function emptyState(): MirrorQueueStateV1 {
  return createMirrorQueueState(mirrorStateKey());
}

function selectedEvent(sequence: string, id = 'bd-1', eventId = `event-${sequence}`) {
  return mirrorEvent({ sequence, eventId, item: { id, labels: [MIRROR_LEAF_LABEL] } });
}

function firstPending(state: MirrorQueueStateV1) {
  const pending = state.items.at(0)?.pending;
  assert.ok(pending !== undefined);
  return pending;
}

test('unsigned decimal ordering is numeric at arbitrary precision, not Number precision', () => {
  assert.equal(compareUnsignedDecimal('0002', '2'), 0);
  assert.ok(compareUnsignedDecimal('2', '10') < 0);
  assert.ok(compareUnsignedDecimal('9007199254740993', '9007199254740992') > 0);
  assert.ok(compareUnsignedDecimal('100000000000000000000', '99999999999999999999') > 0);
});

test('unselected ordinary work advances the durable cursor without creating queue state', () => {
  const result = enqueueMirrorEvent(emptyState(), mirrorEvent({ sequence: '7' }));
  assert.equal(result.disposition, 'dropped-unselected');
  assert.equal(result.selected, false);
  assert.equal(result.state.cursor, '7');
  assert.deepEqual(result.state.items, []);
});

test('selected work enqueues and newer arbitrary-precision sequences coalesce over older ones', () => {
  const first = selectedEvent('9007199254740992');
  const second = selectedEvent('9007199254740993', 'bd-1', 'newer-event');
  const older = selectedEvent('09007199254740991', 'bd-1', 'older-event');
  const initial = enqueueMirrorEvent(emptyState(), first);
  assert.equal(initial.disposition, 'enqueued');
  const replaced = enqueueMirrorEvent(initial.state, second);
  assert.equal(replaced.disposition, 'replaced');
  assert.equal(replaced.state.items[0]?.pending?.event.eventId, 'newer-event');
  const stale = enqueueMirrorEvent(replaced.state, older);
  assert.equal(stale.disposition, 'coalesced-stale');
  assert.equal(stale.state.items[0]?.pending?.event.eventId, 'newer-event');
  assert.equal(stale.state.cursor, '9007199254740993');
});

test('coalescing preserves consecutive item failure count and backoff across newer observations', () => {
  const first = selectedEvent('1', 'bd-1', 'first');
  const newer = selectedEvent('2', 'bd-1', 'newer');
  let state = enqueueMirrorEvent(emptyState(), first).state;
  state = recordMirrorEventFailure(state, first, { class: 'server' }, 1000).state;
  const replaced = enqueueMirrorEvent(state, newer);
  assert.equal(replaced.disposition, 'replaced');
  assert.equal(replaced.state.items[0]?.pending?.consecutiveFailures, 1);
  assert.equal(replaced.state.items[0]?.pending?.nextAttemptAt, 2000);
});

test('removing opt-in cancels unprojected pending work because stickiness starts after projection', () => {
  const created = enqueueMirrorEvent(emptyState(), selectedEvent('1'));
  assert.equal(created.state.items[0]?.pending !== undefined, true);
  const removed = mirrorEvent({
    sequence: '2',
    item: { id: 'bd-1', labels: [] },
  });
  const result = enqueueMirrorEvent(created.state, removed);
  assert.equal(result.disposition, 'dropped-unselected');
  assert.deepEqual(result.state.items, []);
  assert.equal(result.state.cursor, '2');
});

test('projection success makes selection sticky through label removal, close, and backend delete', () => {
  const created = selectedEvent('1');
  let result = enqueueMirrorEvent(emptyState(), created);
  const applied = markMirrorEventApplied(result.state, created);
  assert.equal(applied.disposition, 'applied');
  assert.equal(applied.state.items[0]?.tracked, true);

  const unlabeled = mirrorEvent({ sequence: '2', item: { id: 'bd-1', labels: [] } });
  result = enqueueMirrorEvent(applied.state, unlabeled);
  assert.equal(result.disposition, 'enqueued');
  assert.equal(result.selected, true);
  const afterUpdate = markMirrorEventApplied(result.state, unlabeled);

  const closed = mirrorEvent({
    sequence: '3',
    op: 'close',
    item: { id: 'bd-1', labels: [], status: 'closed' },
  });
  result = enqueueMirrorEvent(afterUpdate.state, closed);
  assert.equal(result.disposition, 'enqueued');
  const afterClose = markMirrorEventApplied(result.state, closed);
  assert.equal(afterClose.state.items[0]?.tracked, true);

  const deleted = mirrorEvent({
    sequence: '4',
    op: 'delete',
    subject: { id: 'bd-1', deleted: true },
  });
  result = enqueueMirrorEvent(afterClose.state, deleted);
  assert.equal(result.disposition, 'enqueued');
  const afterDelete = markMirrorEventApplied(result.state, deleted);
  assert.equal(afterDelete.state.items[0]?.tracked, false);
  assert.equal(afterDelete.state.items[0]?.deleted, true);
});

test('an older applied event cannot remove a newer coalesced pending event', () => {
  const older = selectedEvent('1', 'bd-1', 'older');
  const newer = selectedEvent('2', 'bd-1', 'newer');
  let result = enqueueMirrorEvent(emptyState(), older);
  result = enqueueMirrorEvent(result.state, newer);
  const applied = markMirrorEventApplied(result.state, older);
  assert.equal(applied.disposition, 'superseded');
  assert.equal(applied.state.items[0]?.appliedSequence, '1');
  assert.equal(applied.state.items[0]?.pending?.event.eventId, 'newer');
});

test('pending ancestors drain before pending descendants even when their sequence is newer', () => {
  const parent = mirrorEvent({
    sequence: '20',
    item: { id: 'parent', labels: [MIRROR_LEAF_LABEL] },
  });
  const child = mirrorEvent({
    sequence: '10',
    item: {
      id: 'child',
      labels: [MIRROR_LEAF_LABEL],
      parentId: 'parent',
      ancestors: [{ id: 'parent', issueType: 'epic', structural: true, labels: [] }],
    },
  });
  let state = enqueueMirrorEvent(emptyState(), parent).state;
  state = enqueueMirrorEvent(state, child).state;
  assert.deepEqual(
    orderedMirrorPendingEvents(state).map(queued => queued.event.subject.id),
    ['parent', 'child']
  );
});

test('independent same-sequence rows use UTF-8 byte-order item ids as the total tie-breaker', () => {
  const bmp = '￿';
  const supplementary = '𐀀';
  assert.ok(Buffer.compare(Buffer.from(bmp, 'utf8'), Buffer.from(supplementary, 'utf8')) < 0);
  assert.ok(bmp > supplementary, 'UTF-16 order alone would choose the opposite row');
  let state = enqueueMirrorEvent(emptyState(), selectedEvent('9', supplementary, 'event-a')).state;
  state = enqueueMirrorEvent(state, selectedEvent('9', bmp, 'event-b')).state;
  assert.deepEqual(
    orderedMirrorPendingEvents(state).map(queued => queued.event.subject.id),
    [bmp, supplementary]
  );
  assert.deepEqual(
    state.items.map(item => item.id),
    [bmp, supplementary]
  );
});

test('retryable failures stay pending with durable exponential or Retry-After backoff', () => {
  const event = selectedEvent('1');
  let state = enqueueMirrorEvent(emptyState(), event).state;
  const first = recordMirrorEventFailure(state, event, { class: 'network' }, 100_000);
  assert.equal(first.disposition, 'pending');
  assert.equal(firstPending(first.state).consecutiveFailures, 1);
  assert.equal(firstPending(first.state).nextAttemptAt, 101_000);
  assert.equal(dueMirrorPendingEvents(first.state, 100_999).length, 0);
  assert.equal(dueMirrorPendingEvents(first.state, 101_000).length, 1);

  const second = recordMirrorEventFailure(
    first.state,
    event,
    { class: 'rate-limit', sanitizedHttpStatus: 429, retryAfterMs: 5_000 },
    101_000
  );
  assert.equal(firstPending(second.state).nextAttemptAt, 106_000);
  state = second.state;
  assert.equal(firstPending(state).event.eventId, event.eventId);
});

test('authentication failure becomes an immediate dead letter with only sanitized status metadata', () => {
  const event = selectedEvent('1');
  const state = enqueueMirrorEvent(emptyState(), event).state;
  const result = recordMirrorEventFailure(
    state,
    event,
    { class: 'authentication', sanitizedHttpStatus: 401, remediation: 'refresh the token source' },
    1000
  );
  assert.equal(result.disposition, 'dead-letter');
  assert.deepEqual(result.deadLetter, {
    backendId: 'bd-1',
    operation: 'update',
    sequence: '1',
    sanitizedHttpStatus: 401,
    code: 'mirror.authentication',
    remediation: 'refresh the token source',
  });
  assert.equal(result.state.items[0]?.pending, undefined);
  assert.equal(result.state.items[0]?.deadLetters.length, 1);
});

test('the eighth consecutive item failure is a dead letter and is never silently dropped', () => {
  const event = selectedEvent('1');
  const state = enqueueMirrorEvent(emptyState(), event).state;
  let result = recordMirrorEventFailure(state, event, { class: 'server' }, 0);
  for (let failure = 2; failure < MIRROR_MAX_CONSECUTIVE_FAILURES; failure += 1) {
    result = recordMirrorEventFailure(result.state, event, { class: 'server' }, failure * 2000);
    assert.equal(result.disposition, 'pending');
  }
  result = recordMirrorEventFailure(result.state, event, { class: 'server' }, 20_000);
  assert.equal(result.disposition, 'dead-letter');
  assert.equal(result.deadLetter?.code, 'mirror.item_failures');
  assert.equal(result.state.items[0]?.deadLetters.length, 1);
  assert.equal(result.state.items[0]?.pending, undefined);
});
