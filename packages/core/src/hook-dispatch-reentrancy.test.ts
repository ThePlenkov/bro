import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BroLock } from './bro-lock.ts';
import {
  InMemoryHookJournal,
  type HookEventOccurrence,
  type HookPluginHandlers,
} from './hook-dispatch.ts';
import {
  EVENT_ID,
  SIGNAL_ID,
  commandPayload,
  dispatcher,
  lockWith,
  ordering,
  requiredValue,
} from './hook-dispatch.test-utils.ts';

function fifoHandlers(
  calls: string[],
  callsInsideEmit: string[][]
): Map<string, HookPluginHandlers> {
  return new Map<string, HookPluginHandlers>([
    [
      'parent',
      {
        transform: context => {
          context.emit?.({ slotId: SIGNAL_ID, payload: { mark: 'first' } });
          callsInsideEmit.push([...calls]);
          context.emit?.({ slotId: SIGNAL_ID, payload: { mark: 'second' } });
          callsInsideEmit.push([...calls]);
        },
        observe: () => {
          calls.push('parent-observe');
        },
      },
    ],
    [
      'child',
      {
        transform: context => {
          calls.push(`child:${(context.payload as { mark: string }).mark}`);
          return {
            payload: context.payload,
            attention: [
              { messageId: 'child-attention', severity: 'warn', text: 'child attention' },
            ],
          };
        },
      },
    ],
  ]);
}

function fifoLock(): BroLock {
  return lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ transform: ['parent'], observe: ['parent'] })],
      [SIGNAL_ID, ordering({ transform: ['child'] })],
    ])
  );
}

class FailFirstChildJournal extends InMemoryHookJournal {
  private failedFirstChild = false;

  override recordEvent(event: HookEventOccurrence): void {
    if (event.depth === 1 && !this.failedFirstChild) {
      this.failedFirstChild = true;
      throw new Error('journal unavailable');
    }
    super.recordEvent(event);
  }
}

test('accepted emissions drain in FIFO order only after the parent dispatch completes', async () => {
  const calls: string[] = [];
  const callsInsideEmit: string[][] = [];
  const journal = new InMemoryHookJournal();
  const result = await dispatcher({
    handlers: fifoHandlers(calls, callsInsideEmit),
    lock: fifoLock(),
    journal,
  }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.deepEqual(callsInsideEmit, [[], []]);
  assert.deepEqual(calls, ['parent-observe', 'child:first', 'child:second']);
  assert.equal(result.status, 'completed');
  assert.deepEqual(
    journal.events.map(event => [event.slotId, event.depth]),
    [
      [EVENT_ID, 0],
      [SIGNAL_ID, 1],
      [SIGNAL_ID, 1],
    ]
  );
  assert.deepEqual(requiredValue(journal.events[1]).emittedBy, {
    pluginId: 'parent',
    eventId: result.eventId,
  });
  const firstChild = requiredValue(requiredValue(result.children)[0]);
  assert.equal(firstChild.status, 'completed');
  const childAttention = requiredValue(firstChild.attention[0]);
  assert.equal(childAttention.text, 'child attention');
  assert.equal(childAttention.classification, 'advisory');
});

test('child drain infrastructure failures stay outside the parent outcome and do not stop siblings', async () => {
  const calls: string[] = [];
  const callsInsideEmit: string[][] = [];
  const journal = new FailFirstChildJournal();
  const result = await dispatcher({
    handlers: fifoHandlers(calls, callsInsideEmit),
    lock: fifoLock(),
    journal,
  }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, ['parent-observe', 'child:first', 'child:second']);
  assert.equal(requiredValue(result.children).length, 1);
  const failure = requiredValue(requiredValue(result.childFailures)[0]);
  assert.equal(failure.slotId, SIGNAL_ID);
  assert.match(failure.message, /journal unavailable/);
  assert.deepEqual(failure.emittedBy, { pluginId: 'parent', eventId: result.eventId });
  assert.deepEqual(
    journal.events.map(event => [event.slotId, event.depth]),
    [
      [EVENT_ID, 0],
      [SIGNAL_ID, 1],
    ]
  );
});

test('a depth-1 emission is rejected with causal provenance and no depth-2 event exists', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'parent',
      {
        transform: context => {
          context.emit?.({ slotId: SIGNAL_ID, payload: { generation: 'child' } });
        },
      },
    ],
    [
      'child',
      {
        transform: context => {
          context.emit?.({ slotId: SIGNAL_ID, payload: { generation: 'grandchild' } });
        },
      },
    ],
  ]);
  const lock = lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ transform: ['parent'] })],
      [SIGNAL_ID, ordering({ transform: ['child'] })],
    ])
  );
  const journal = new InMemoryHookJournal();
  await dispatcher({ handlers, lock, journal }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(journal.events.length, 2);
  const child = requiredValue(journal.events[1]);
  const rejection = requiredValue(child.emissionRejections[0]);
  assert.equal(child.status, 'completed');
  assert.deepEqual(
    child.emissionRejections.map(row => row.code),
    ['hook.reentrancy_depth_exceeded']
  );
  assert.equal(rejection.pluginId, 'child');
  assert.equal(rejection.parentEventId, child.eventId);
  assert.equal(rejection.targetSlotId, SIGNAL_ID);
  assert.deepEqual(
    journal.events.map(event => event.depth),
    [0, 1]
  );
});

test('child outcomes are independent and a vetoed child does not stop FIFO draining', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'parent',
      {
        transform: context => {
          context.emit?.({ slotId: SIGNAL_ID, payload: { mark: 'veto' } });
          context.emit?.({ slotId: SIGNAL_ID, payload: { mark: 'allow' } });
        },
      },
    ],
    [
      'child',
      {
        validate: context => {
          if ((context.payload as { mark: string }).mark === 'veto') {
            return { decision: 'veto', code: 'test.child_veto', message: 'child vetoed' };
          }
          return undefined;
        },
      },
    ],
  ]);
  const lock = lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ transform: ['parent'] })],
      [SIGNAL_ID, ordering({ validate: ['child'] })],
    ])
  );
  const journal = new InMemoryHookJournal();
  const result = await dispatcher({ handlers, lock, journal }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(
    journal.events.map(event => event.status),
    ['completed', 'vetoed', 'completed']
  );
  assert.equal(journal.events[1]?.handlers[0]?.code, 'test.child_veto');
});
