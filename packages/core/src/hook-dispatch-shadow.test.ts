import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decisionEventSignature,
  InMemoryDecisionShadowLog,
  validateDecisionShadowRecord,
  type DecisionShadowLog,
  type DecisionShadowRecord,
} from './decision-shadow-log.ts';
import {
  HookDispatcher,
  InMemoryHookJournal,
  type HookDispatchResult,
  type HookEventJournal,
  type HookPluginHandlers,
} from './hook-dispatch.ts';
import { STATIC_PRIORITY_PROJECTION_KEY } from './priority-table.ts';
import { estimateTokens } from './tokens.ts';
import {
  EVENT_ID,
  advisoryPriorityLock,
  commandPayload,
  commandPostPayload,
  dispatcher,
  transformAttention,
} from './hook-dispatch.test-utils.ts';

async function dispatchShadowProbe(): Promise<{
  record: DecisionShadowRecord;
  result: HookDispatchResult;
  tableHash: string;
}> {
  const shadowLog = new InMemoryDecisionShadowLog();
  const handlers = new Map<string, HookPluginHandlers>([
    ['plugin.a', transformAttention('a-first', 'alpha secret text')],
    ['plugin.b', transformAttention('b-first', 'beta secret text')],
  ]);
  const lock = advisoryPriorityLock();
  const result = await new HookDispatcher({
    lock,
    handlers,
    shadowLog,
    repoStateHash: '0'.repeat(64),
  }).dispatch({ slotId: '@broject/event.command.post', payload: commandPostPayload() });
  assert.equal(shadowLog.records.length, 1);
  const record = shadowLog.records[0];
  assert.ok(record !== undefined);
  const projection = lock.projections[STATIC_PRIORITY_PROJECTION_KEY] as { tableHash: string };
  return { record, result, tableHash: projection.tableHash };
}

function assertShadowIdentity(input: { record: DecisionShadowRecord; tableHash: string }): void {
  const { record } = input;
  assert.deepEqual(validateDecisionShadowRecord(record), []);
  assert.equal(record.eventType, '@broject/event.command.post');
  assert.equal(record.repoStateHash, '0'.repeat(64));
  assert.equal(record.tableHash, input.tableHash);
  assert.equal(
    record.eventSignature,
    decisionEventSignature({
      eventType: '@broject/event.command.post',
      repoStateHash: '0'.repeat(64),
      candidateIds: ['a-first', 'b-first'],
    })
  );
  assert.equal(record.fallback, null);
}

function assertShadowCandidates(record: DecisionShadowRecord): void {
  assert.deepEqual(
    record.candidates.map(row => [row.messageId, row.pluginId, row.class, row.tokenEstimate]),
    [
      ['a-first', 'plugin.a', 'advisory', estimateTokens('alpha secret text')],
      ['b-first', 'plugin.b', 'advisory', estimateTokens('beta secret text')],
    ]
  );
  assert.deepEqual(
    record.candidates.map(row => Object.keys(row).sort()),
    [
      ['class', 'messageId', 'pluginId', 'severity', 'tokenEstimate'],
      ['class', 'messageId', 'pluginId', 'severity', 'tokenEstimate'],
    ]
  );
}

function assertShadowRouting(input: {
  record: DecisionShadowRecord;
  result: HookDispatchResult;
}): void {
  const { record, result } = input;
  assert.deepEqual(
    record.shown,
    result.shown.map(row => row.messageId)
  );
  assert.deepEqual(
    record.suppressed,
    result.suppressed.map(row => row.messageId)
  );
  const serialized = JSON.stringify(record);
  for (const secret of ['alpha secret text', 'beta secret text']) {
    assert.equal(serialized.includes(secret), false);
  }
}

test('hook dispatch appends the exact shadow decision without message text', async () => {
  const probe = await dispatchShadowProbe();
  assertShadowIdentity(probe);
  assertShadowCandidates(probe.record);
  assertShadowRouting(probe);
});

test('hook dispatch logs even the zero-candidate attention decision', async () => {
  const shadowLog = new InMemoryDecisionShadowLog();
  const result = await dispatcher({ shadowLog }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.equal(shadowLog.records.length, 1);
  const record = shadowLog.records[0];
  assert.ok(record !== undefined);
  assert.deepEqual(validateDecisionShadowRecord(record), []);
  assert.deepEqual(record.candidates, []);
  assert.deepEqual(record.shown, []);
  assert.deepEqual(record.suppressed, []);
  assert.equal(record.seq, 1);
});

function shadowLogWithRotation(inner: InMemoryDecisionShadowLog): DecisionShadowLog {
  return {
    append(input) {
      const appended = inner.append(input);
      return {
        ...appended,
        rotated: {
          event: 'shadowlog.rotated',
          ts: appended.record.ts,
          bytesBefore: 200,
          bytesAfter: 100,
          droppedRecords: 1,
          maxBytes: 100,
        },
      };
    },
  };
}

test('a shadow-log rotation is announced in the hook journal with event provenance', async () => {
  const inner = new InMemoryDecisionShadowLog();
  const journal = new InMemoryHookJournal();
  const result = await dispatcher({ shadowLog: shadowLogWithRotation(inner), journal }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.equal(journal.infrastructureEvents.length, 1);
  assert.deepEqual(journal.infrastructureEvents[0], {
    event: 'shadowlog.rotated',
    hookEventId: result.eventId,
    slotId: EVENT_ID,
    ts: '1970-01-01T00:00:00.000Z',
    bytesBefore: 200,
    bytesAfter: 100,
    droppedRecords: 1,
    maxBytes: 100,
  });
});

test('a rotation journal failure does not fail the completed hook', async () => {
  const inner = new InMemoryDecisionShadowLog();
  const journal: HookEventJournal = {
    recordEvent() {},
    recordInfrastructureEvent() {
      throw new Error('journal persistence unavailable');
    },
  };
  const result = await dispatcher({ shadowLog: shadowLogWithRotation(inner), journal }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.equal(inner.records.length, 1, 'the durable shadow evidence remains appended');
  assert.deepEqual(result.infrastructureFailures, [
    {
      event: 'shadowlog.rotated',
      hookEventId: result.eventId,
      slotId: EVENT_ID,
      ts: '1970-01-01T00:00:00.000Z',
      bytesBefore: 200,
      bytesAfter: 100,
      droppedRecords: 1,
      maxBytes: 100,
      message: 'journal persistence unavailable',
    },
  ]);
});

test('occurrence journal failure cannot prevent the mandatory shadow append', async () => {
  const shadowLog = new InMemoryDecisionShadowLog();
  const journal: HookEventJournal = {
    recordEvent() {
      throw new Error('occurrence journal unavailable');
    },
  };
  await assert.rejects(
    dispatcher({ shadowLog, journal }).dispatch({ slotId: EVENT_ID, payload: commandPayload() }),
    /occurrence journal unavailable/
  );
  assert.equal(shadowLog.records.length, 1);
});
