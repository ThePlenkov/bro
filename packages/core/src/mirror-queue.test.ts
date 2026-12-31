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

function deletedEvent(sequence: string) {
  return mirrorEvent({ sequence, op: 'delete', subject: { id: 'bd-1', deleted: true } });
}

function applyCreateThenDelete() {
  const created = selectedEvent('1', 'bd-1', 'created');
  let state = enqueueMirrorEvent(emptyState(), created).state;
  state = markMirrorEventApplied(state, created).state;
  state = enqueueMirrorEvent(state, deletedEvent('2')).state;
  return { created, state: markMirrorEventApplied(state, deletedEvent('2')).state };
}

function deleteSuccessWithNewerPending() {
  const created = selectedEvent('1', 'bd-1', 'created');
  const deleted = deletedEvent('2');
  const newerUpdate = selectedEvent('3', 'bd-1', 'newer-update');
  let state = enqueueMirrorEvent(emptyState(), created).state;
  state = markMirrorEventApplied(state, created).state;
  state = enqueueMirrorEvent(state, deleted).state;
  state = enqueueMirrorEvent(state, newerUpdate).state;
  return { deleted, newerUpdate, appliedDelete: markMirrorEventApplied(state, deleted) };
}

test('unsigned decimal ordering is numeric at arbitrary precision, not Number precision', () => {
  assert.equal(compareUnsignedDecimal('0002', '2'), 0);
  assert.ok(compareUnsignedDecimal('2', '10') < 0);
  assert.ok(compareUnsignedDecimal('9007199254740993', '9007199254740992') > 0);
  assert.ok(compareUnsignedDecimal('100000000000000000000', '99999999999999999999') > 0);
});

test('unselected ordinary work advances the durable cursor without creating pending work', () => {
  const result = enqueueMirrorEvent(emptyState(), mirrorEvent({ sequence: '7' }));
  assert.equal(result.disposition, 'dropped-unselected');
  assert.equal(result.selected, false);
  assert.equal(result.state.cursor, '7');
  assert.equal(result.state.items[0]?.pending, undefined);
  assert.equal(result.state.items[0]?.observedSequence, '7');
});

test('a same-watermark snapshot can be re-evaluated after selection label law changes', () => {
  const snapshot = mirrorEvent({
    sequence: '7',
    op: 'snapshot',
    item: { id: 'bd-1', labels: ['mine'] },
  });
  const before = enqueueMirrorEvent(emptyState(), snapshot);
  assert.equal(before.disposition, 'dropped-unselected');
  const reconciled = enqueueMirrorEvent(before.state, snapshot, { leafLabel: 'mine' });
  assert.equal(reconciled.disposition, 'enqueued');
  assert.equal(reconciled.state.items[0]?.pending?.event.eventId, snapshot.eventId);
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
  assert.equal(result.state.items[0]?.pending?.canceled, true);
  assert.equal(result.state.items[0]?.observedSequence, '2');
  assert.equal(result.state.cursor, '2');
  assert.deepEqual(orderedMirrorPendingEvents(result.state), []);
});

test('an older selected snapshot cannot revive work canceled by a newer observation', () => {
  const created = enqueueMirrorEvent(emptyState(), selectedEvent('1', 'bd-1', 'created'));
  const removed = mirrorEvent({ sequence: '3', item: { id: 'bd-1', labels: [] } });
  const canceled = enqueueMirrorEvent(created.state, removed).state;
  const staleSnapshot = enqueueMirrorEvent(canceled, selectedEvent('2', 'bd-1', 'stale-snapshot'));
  assert.equal(staleSnapshot.disposition, 'coalesced-stale');
  assert.equal(staleSnapshot.state.items[0]?.pending?.event.eventId, 'event-3');
  assert.equal(staleSnapshot.state.items[0]?.pending?.canceled, true);
});

test('an in-flight create success reactivates the newer canceled observation', () => {
  const created = selectedEvent('1', 'bd-1', 'created');
  const removal = mirrorEvent({ sequence: '2', item: { id: 'bd-1', labels: [] } });
  let state = enqueueMirrorEvent(emptyState(), created).state;
  state = enqueueMirrorEvent(state, removal).state;
  assert.deepEqual(orderedMirrorPendingEvents(state), []);
  const applied = markMirrorEventApplied(state, created);
  assert.equal(applied.state.items[0]?.tracked, true);
  assert.deepEqual(
    orderedMirrorPendingEvents(applied.state).map(queued => queued.event.eventId),
    [removal.eventId]
  );
});

test('projection success without projection evidence is missing rather than phantom state', () => {
  const unknown = markMirrorEventApplied(emptyState(), selectedEvent('1'));
  assert.equal(unknown.disposition, 'missing');
  assert.deepEqual(unknown.state.items, []);
  assert.equal(unknown.state.cursor, undefined);
  const observed = enqueueMirrorEvent(emptyState(), mirrorEvent({ sequence: '2' })).state;
  const omission = markMirrorEventApplied(observed, selectedEvent('2'));
  assert.equal(omission.disposition, 'missing');
  assert.equal(omission.state.items[0]?.tracked, false);
  assert.equal(omission.state.items[0]?.appliedSequence, undefined);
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

test('a superseded failure backs off the newer pending payload instead of being lost', () => {
  const older = selectedEvent('1', 'bd-1', 'older');
  const newer = selectedEvent('2', 'bd-1', 'newer');
  let state = enqueueMirrorEvent(emptyState(), older).state;
  state = enqueueMirrorEvent(state, newer).state;
  const failure = recordMirrorEventFailure(
    state,
    older,
    { class: 'rate-limit', retryAfterMs: 5_000 },
    1000
  );
  assert.equal(failure.disposition, 'pending');
  assert.equal(firstPending(failure.state).event.eventId, 'newer');
  assert.equal(firstPending(failure.state).consecutiveFailures, 1);
  assert.equal(firstPending(failure.state).nextAttemptAt, 6000);
});

test('a superseded success resets the newer pending payload consecutive-failure epoch', () => {
  const older = selectedEvent('1', 'bd-1', 'older');
  const newer = selectedEvent('2', 'bd-1', 'newer');
  let state = enqueueMirrorEvent(emptyState(), older).state;
  state = recordMirrorEventFailure(state, older, { class: 'server' }, 1000).state;
  state = enqueueMirrorEvent(state, newer).state;
  const applied = markMirrorEventApplied(state, older);
  assert.equal(applied.disposition, 'superseded');
  assert.equal(firstPending(applied.state).event.eventId, 'newer');
  assert.equal(firstPending(applied.state).consecutiveFailures, 0);
  assert.equal(firstPending(applied.state).nextAttemptAt, undefined);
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

test('backend delete memory turns a reappearing non-delete id into an explicit dead letter', () => {
  const reappearing = enqueueMirrorEvent(
    applyCreateThenDelete().state,
    selectedEvent('3', 'bd-1', 'reappearing')
  );
  assert.equal(reappearing.disposition, 'dead-letter');
  assert.equal(reappearing.deadLetter?.code, 'mirror.deleted_id_reuse');
  assert.equal(reappearing.state.items[0]?.pending, undefined);
  assert.equal(reappearing.state.items[0]?.deadLetters.length, 1);
});

test('delete success turns a newer non-delete pending payload into an explicit reuse dead letter', () => {
  const appliedDelete = deleteSuccessWithNewerPending().appliedDelete;
  assert.equal(appliedDelete.state.items[0]?.deleted, true);
  assert.equal(appliedDelete.state.items[0]?.pending, undefined);
  assert.equal(appliedDelete.state.items[0]?.deadLetters[0]?.code, 'mirror.deleted_id_reuse');
  assert.equal(appliedDelete.state.items[0]?.deadLetters[0]?.sequence, '3');
});

test('a stale create success cannot untombstone an item whose newer delete already applied', () => {
  const setup = applyCreateThenDelete();
  const staleSuccess = markMirrorEventApplied(setup.state, setup.created);
  assert.equal(staleSuccess.state.items[0]?.deleted, true);
  assert.equal(staleSuccess.state.items[0]?.tracked, false);
});

test('a late non-delete success after delete keeps the tombstone instead of violating state', () => {
  const setup = deleteSuccessWithNewerPending();
  const lateSuccess = markMirrorEventApplied(setup.appliedDelete.state, setup.newerUpdate);
  assert.equal(lateSuccess.state.items[0]?.tracked, false);
  assert.equal(lateSuccess.state.items[0]?.deleted, true);
  assert.equal(lateSuccess.state.items[0]?.deadLetters.length, 1);
});

test('redelivery of a deleted-id reuse observation does not duplicate its dead letter', () => {
  let state = applyCreateThenDelete().state;
  const reappearing = selectedEvent('3', 'bd-1', 'reappearing');
  state = enqueueMirrorEvent(state, reappearing).state;
  const duplicate = enqueueMirrorEvent(state, reappearing);
  assert.equal(duplicate.disposition, 'dropped-stale');
  assert.equal(duplicate.state.items[0]?.deadLetters.length, 1);
});

test('foreign backend events fail loudly instead of entering a keyed queue', () => {
  const foreign = mirrorEvent({
    backendInstance: 'bd:foreign',
    item: { id: 'bd-1', labels: [MIRROR_LEAF_LABEL] },
  });
  assert.throws(() => enqueueMirrorEvent(emptyState(), foreign), /backend identity/);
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
