import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEmptyLock, type BroLock } from './bro-lock.ts';
import {
  classifyAttentionCandidate,
  HookDispatchError,
  HookDispatcher,
  InMemoryHookJournal,
  type HookCatalogEntry,
  type HookPluginHandlers,
} from './hook-dispatch.ts';
import { canonicalPayloadHash, HOOK_PAYLOAD_MAX_BYTES, type JsonValue } from './hook-event.ts';
import {
  createStaticPriorityProjection,
  STATIC_PRIORITY_PROJECTION_KEY,
  type StaticPriorityRow,
} from './priority-table.ts';
import type { EventSlotContract } from './slot-contract.ts';
import {
  EVENT,
  EVENT_ID,
  SIGNAL,
  SIGNAL_ID,
  commandPayload,
  commandPayloadObject,
  dispatchForTest,
  dispatcher,
  lockWith,
  ordering,
  recordingOrderingHandlers,
  requiredValue,
  transformWithMarker,
} from './hook-dispatch.test-utils.ts';

test('zero-plugin empty phases complete successfully with the original payload', async () => {
  const journal = new InMemoryHookJournal();
  const result = await dispatcher({ journal }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.payload, commandPayload());
  assert.equal(result.originalPayloadHash, canonicalPayloadHash(commandPayload()));
  assert.equal(result.finalPayloadHash, result.originalPayloadHash);
  assert.deepEqual(result.journal.handlers, []);
  assert.equal(journal.events.length, 1);
});

test('a completely absent locked hook table is the same designed zero-plugin path', async () => {
  const result = await dispatcher({
    lock: createEmptyLock('test', '2026-01-01T00:00:00.000Z'),
  }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.payload, commandPayload());
});

test('phases execute validate, transform, observe in locked order', async () => {
  const calls: string[] = [];
  const observedSteps: string[][] = [];
  const handlers = recordingOrderingHandlers(calls, observedSteps);
  const result = await dispatcher({
    ordering: ordering({
      validate: ['validate-b', 'validate-a'],
      transform: ['transform-b', 'transform-a'],
      observe: ['observe-b', 'observe-a'],
    }),
    handlers,
  }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, [
    'validate-b',
    'validate-a',
    'transform-b',
    'transform-a',
    'observe-b',
    'observe-a',
  ]);
  assert.deepEqual((result.payload as { command: { argv: string[] } }).command.argv, [
    'transform-b',
    'transform-a',
  ]);
  assert.deepEqual(observedSteps, [
    ['transform-b', 'transform-a'],
    ['transform-b', 'transform-a'],
  ]);
});

test('validate veto stops validation and skips transform and observe with provenance', async () => {
  const calls: string[] = [];
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'vetoer',
      {
        validate: () => ({
          decision: 'veto',
          code: 'test.stop',
          message: 'stopped',
          details: { reason: 'unit' },
        }),
      },
    ],
    ['late-validate', { validate: () => calls.push('late-validate') }],
    ['transform', { transform: () => calls.push('transform') }],
    ['observe', { observe: () => calls.push('observe') }],
  ]);
  const result = await dispatcher({
    ordering: ordering({
      validate: ['vetoer', 'late-validate'],
      transform: ['transform'],
      observe: ['observe'],
    }),
    handlers,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(result.status, 'vetoed');
  assert.equal(result.veto?.code, 'test.stop');
  assert.deepEqual(result.veto?.details, { reason: 'unit' });
  assert.deepEqual(calls, []);
  assert.deepEqual(
    result.journal.handlers.map(row => `${row.phase}:${row.pluginId}:${row.outcome}`),
    [
      'validate:vetoer:vetoed',
      'validate:late-validate:skipped',
      'transform:transform:skipped',
      'observe:observe:skipped',
    ]
  );
  assert.equal(result.journal.finalPayloadHash, undefined);
});

test('a registered validate handler error fails closed as hook.validate_error', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'broken',
      {
        validate: () => {
          throw new Error('validator exploded');
        },
      },
    ],
    ['never-runs', { transform: () => undefined }],
  ]);
  const result = await dispatchForTest(
    ordering({ validate: ['broken'], transform: ['never-runs'] }),
    handlers
  );
  assert.equal(result.status, 'vetoed');
  assert.equal(result.veto?.code, 'hook.validate_error');
  assert.match(result.veto?.message ?? '', /validator exploded/);
  assert.equal(result.journal.handlers[0]?.outcome, 'failed');
  assert.equal(result.journal.handlers[0]?.code, 'hook.validate_error');
});

test('a locked validate handler missing its executable is failure, not empty-phase absence', async () => {
  const result = await dispatchForTest(ordering({ validate: ['missing'] }), new Map());
  assert.equal(result.status, 'vetoed');
  assert.equal(result.veto?.code, 'hook.validate_error');
  assert.match(result.veto?.message ?? '', /no registered implementation/);
});

test('validate timeout fails closed and records timeout provenance', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    ['slow', { validate: () => new Promise(() => undefined) }],
  ]);
  const result = await dispatcher({
    ordering: ordering({ validate: ['slow'] }),
    handlers,
    contract: { ...EVENT, timeoutMs: 2 },
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(result.status, 'vetoed');
  assert.equal(result.veto?.code, 'hook.validate_error');
  assert.equal(result.journal.handlers[0]?.timedOut, true);
});

test('transform failure aborts without a final payload and observe is skipped', async () => {
  const calls: string[] = [];
  const handlers = new Map<string, HookPluginHandlers>([
    ['good-transform', { transform: transformWithMarker('good') }],
    [
      'bad-transform',
      {
        transform: () => {
          throw new Error('bad replacement');
        },
      },
    ],
    ['late-transform', { transform: () => calls.push('late-transform') }],
    ['observe', { observe: () => calls.push('observe') }],
  ]);
  const result = await dispatcher({
    ordering: ordering({
      transform: ['good-transform', 'bad-transform', 'late-transform'],
      observe: ['observe'],
    }),
    handlers,
  }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'hook.transform_error');
  assert.equal(result.payload, undefined);
  assert.equal(result.finalPayloadHash, undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    result.journal.handlers.map(row => `${row.pluginId}:${row.outcome}`),
    [
      'good-transform:transformed',
      'bad-transform:failed',
      'late-transform:skipped',
      'observe:skipped',
    ]
  );
});

test('observe failure is fail-open and remaining observe handlers run', async () => {
  const calls: string[] = [];
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'bad-observe',
      {
        observe: () => {
          throw new Error('telemetry exploded');
        },
      },
    ],
    [
      'good-observe',
      {
        observe: () => {
          calls.push('good-observe');
        },
      },
    ],
  ]);
  const result = await dispatcher({
    ordering: ordering({ observe: ['bad-observe', 'good-observe'] }),
    handlers,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, ['good-observe']);
  assert.equal(result.journal.handlers[0]?.code, 'hook.observe_error');
  assert.equal(result.journal.handlers[1]?.outcome, 'observed');
});

test('accepted transform journal rows carry canonical input and replacement hashes', async () => {
  const original = commandPayload();
  const replacement = commandPayload(['one']);
  const handlers = new Map<string, HookPluginHandlers>([
    ['transform', { transform: () => ({ payload: replacement }) }],
  ]);
  const result = await dispatcher({
    ordering: ordering({ transform: ['transform'] }),
    handlers,
  }).dispatch({ slotId: EVENT_ID, payload: original });
  const row = result.journal.handlers[0];
  assert.equal(row?.outcome, 'transformed');
  assert.equal(row?.inputPayloadHash, canonicalPayloadHash(original));
  assert.equal(row?.outputPayloadHash, canonicalPayloadHash(replacement));
  assert.equal(result.finalPayloadHash, canonicalPayloadHash(replacement));
});

test('transform cannot change immutable entity identity fields but can change operation arguments', async () => {
  const changingIdentity = new Map<string, HookPluginHandlers>([
    [
      'rewrite-id',
      {
        transform: () => ({
          payload: {
            ...commandPayloadObject(),
            command: { id: 'other', name: 'review', argv: [], cwd: '/repo' },
          },
        }),
      },
    ],
  ]);
  const failed = await dispatcher({
    ordering: ordering({ transform: ['rewrite-id'] }),
    handlers: changingIdentity,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(failed.status, 'failed');
  assert.match(failed.failure?.message ?? '', /identity/);

  const changingArgv = new Map<string, HookPluginHandlers>([
    ['rewrite-argv', { transform: () => ({ payload: commandPayload(['--fast']) }) }],
  ]);
  const completed = await dispatcher({
    ordering: ordering({ transform: ['rewrite-argv'] }),
    handlers: changingArgv,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(completed.status, 'completed');
  assert.deepEqual((completed.payload as { command: { argv: string[] } }).command.argv, ['--fast']);
});

test('catalog payload contract violations are transform failures', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'drop-id',
      {
        transform: () => ({
          payload: {
            command: { name: 'review', argv: [], cwd: '/repo' },
            sessionId: 'session-1',
          },
        }),
      },
    ],
  ]);
  const result = await dispatcher({
    ordering: ordering({ transform: ['drop-id'] }),
    handlers,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(result.status, 'failed');
  assert.match(result.failure?.message ?? '', /command\.id/);
});

test('extension catalog validators reject non-core event payloads with their own error', async () => {
  const catalog = new Map<string, HookCatalogEntry>([
    [
      SIGNAL_ID,
      {
        attention: 'advisory',
        validatePayload: () => ['extension signal payload failed'],
      },
    ],
  ]);
  const lock = lockWith(Object.fromEntries([[SIGNAL_ID, ordering()]]));
  await assert.rejects(
    () =>
      dispatcher({ catalog, lock }).dispatch({
        slotId: SIGNAL_ID,
        payload: { mark: 'invalid' },
      }),
    (err: unknown) =>
      err instanceof HookDispatchError &&
      err.code === 'hook.payload_invalid' &&
      err.message === 'extension signal payload failed'
  );
});

function commandPostPayload(): JsonValue {
  return {
    command: { id: 'command-1', name: 'review', argv: [], cwd: '/repo' },
    sessionId: 'session-1',
    result: { exitCode: 0, durationMs: 3 },
  };
}

async function attentionRowsFor(input: {
  slotId: string;
  payload: JsonValue;
  phases: ('validate' | 'transform' | 'observe')[];
  catalog?: Map<string, HookCatalogEntry>;
  contracts?: Map<string, EventSlotContract>;
}) {
  const candidate = {
    messageId: 'urgent-message',
    severity: 'urgent' as const,
    text: 'urgent text',
  };
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'candidate',
      {
        validate: () => ({ decision: 'allow', attention: [candidate] }),
        transform: context => ({ payload: context.payload, attention: [candidate] }),
        observe: () => ({ attention: [candidate] }),
      },
    ],
  ]);
  const table = ordering(Object.fromEntries(input.phases.map(phase => [phase, ['candidate']])));
  const result = await new HookDispatcher({
    lock: lockWith(Object.fromEntries([[input.slotId, table]])),
    handlers,
    ...(input.catalog === undefined ? {} : { catalog: input.catalog }),
    ...(input.contracts === undefined ? {} : { contracts: input.contracts }),
    repoStateHash: 'repo-state',
  }).dispatch({ slotId: input.slotId, payload: input.payload });
  return result.attention.map(row => [row.severity, row.classification, row.blocking]);
}

test('core attention classification is catalog law and cannot be overridden', async () => {
  assert.deepEqual(
    classifyAttentionCandidate(
      'blocking',
      {
        messageId: 'm',
        severity: 'info',
        text: 'x',
      },
      'plugin.a'
    ),
    {
      messageId: 'm',
      severity: 'info',
      text: 'x',
      pluginId: 'plugin.a',
      classification: 'blocking',
      blocking: true,
    }
  );
  assert.deepEqual(
    await attentionRowsFor({
      slotId: EVENT_ID,
      payload: commandPayload(),
      phases: ['validate', 'observe'],
      catalog: new Map([[EVENT_ID, { attention: 'advisory' }]]),
    }),
    [
      ['urgent', 'blocking', true],
      ['urgent', 'blocking', true],
    ]
  );
  assert.deepEqual(
    await attentionRowsFor({
      slotId: '@broject/event.command.post',
      payload: commandPostPayload(),
      phases: ['transform', 'observe'],
    }),
    [
      ['urgent', 'advisory', false],
      ['urgent', 'advisory', false],
    ]
  );
});

function attentionFor(messageId: string) {
  return { messageId, severity: 'warn' as const, text: messageId };
}

function transformAttention(messageId: string): HookPluginHandlers {
  return {
    transform: context => ({ payload: context.payload, attention: [attentionFor(messageId)] }),
  };
}

function lockWithPriority(
  tables: Record<string, ReturnType<typeof ordering>>,
  rows: StaticPriorityRow[],
  projectionOverride?: unknown
): BroLock {
  const lock = lockWith(tables);
  lock.projections = {
    ...lock.projections,
    [STATIC_PRIORITY_PROJECTION_KEY]: projectionOverride ?? createStaticPriorityProjection(rows),
  };
  return lock;
}

function advisoryPriorityLock(): BroLock {
  return lockWithPriority(
    Object.fromEntries([
      ['@broject/event.command.post', ordering({ transform: ['plugin.a', 'plugin.b'] })],
    ]),
    [
      {
        eventType: '@broject/event.command.post',
        pluginId: 'plugin.a',
        severity: '*',
        rank: 20,
      },
      {
        eventType: '@broject/event.command.post',
        pluginId: 'plugin.b',
        severity: '*',
        rank: 5,
      },
      { eventType: '*', pluginId: '*', severity: '*', rank: 100, maxAdvisory: 1 },
    ]
  );
}

test('locked static priority orders and caps advisory attention with system plugin attribution', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    ['plugin.a', transformAttention('a-first')],
    ['plugin.b', transformAttention('b-first')],
  ]);
  const result = await new HookDispatcher({
    lock: advisoryPriorityLock(),
    handlers,
    repoStateHash: 'repo-state',
  }).dispatch({ slotId: '@broject/event.command.post', payload: commandPostPayload() });
  assert.deepEqual(
    result.attention.map(row => [row.messageId, row.pluginId]),
    [
      ['a-first', 'plugin.a'],
      ['b-first', 'plugin.b'],
    ]
  );
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['b-first']
  );
  assert.deepEqual(
    result.suppressed.map(row => row.messageId),
    ['a-first']
  );
});

test('a malformed locked static priority projection fails loud before dispatch', () => {
  const lock = lockWithPriority(Object.fromEntries([[EVENT_ID, ordering()]]), [], {
    schema: 'forged',
    rows: [],
    tableHash: '0'.repeat(64),
  });
  assert.throws(
    () =>
      new HookDispatcher({
        lock,
        contracts: new Map([[EVENT_ID, EVENT]]),
        handlers: new Map(),
        repoStateHash: 'repo-state',
      }),
    (err: unknown) =>
      err instanceof Error &&
      Object.getOwnPropertyDescriptor(err, 'code')?.value === 'decide.priority_invalid'
  );
});

test('locked static priority never caps blocking attention', async () => {
  const candidate = {
    messageId: 'blocking-message',
    severity: 'urgent' as const,
    text: 'blocking',
  };
  const handlers = new Map<string, HookPluginHandlers>([
    ['plugin.a', { validate: () => ({ decision: 'allow', attention: [candidate] }) }],
  ]);
  const lock = lockWithPriority(
    Object.fromEntries([[EVENT_ID, ordering({ validate: ['plugin.a'] })]]),
    [{ eventType: '*', pluginId: '*', severity: '*', rank: 1, maxAdvisory: 0 }]
  );
  const result = await new HookDispatcher({
    lock,
    contracts: new Map([[EVENT_ID, EVENT]]),
    handlers,
    repoStateHash: 'repo-state',
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.deepEqual(
    result.shown.map(row => row.messageId),
    ['blocking-message']
  );
  assert.deepEqual(result.suppressed, []);
});

test('lone-surrogate attention message ids are malformed handler results', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'bad',
      {
        validate: () => ({
          decision: 'allow' as const,
          attention: [{ messageId: '\ud800', severity: 'info' as const, text: 'ill-formed' }],
        }),
      },
    ],
  ]);
  const result = await dispatchForTest(ordering({ validate: ['bad'] }), handlers);
  assert.equal(result.status, 'vetoed');
  assert.deepEqual(result.attention, []);
});

test('extension catalog entries classify non-core events', async () => {
  assert.deepEqual(
    await attentionRowsFor({
      slotId: SIGNAL_ID,
      payload: { mark: 'extension' },
      phases: ['transform', 'observe'],
      catalog: new Map([[SIGNAL_ID, { attention: 'advisory' }]]),
      contracts: new Map([[SIGNAL_ID, SIGNAL]]),
    }),
    [
      ['urgent', 'advisory', false],
      ['urgent', 'advisory', false],
    ]
  );
});

test('a plugin cannot smuggle a classification key into an attention candidate', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'self-elevating',
      {
        validate: () => ({
          decision: 'allow',
          attention: [
            {
              messageId: 'm',
              severity: 'info',
              text: 'x',
              classification: 'blocking',
            },
          ],
        }),
      },
    ],
  ]);
  const result = await dispatchForTest(ordering({ validate: ['self-elevating'] }), handlers);
  assert.equal(result.status, 'vetoed');
  assert.equal(result.veto?.code, 'hook.validate_error');
  assert.match(result.veto?.message ?? '', /malformed result/);
});

test('a transform invocation context failure fails closed', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      '',
      {
        transform: () => {
          throw new Error('handler must never run');
        },
      },
    ],
  ]);
  const result = await dispatchForTest(ordering({ transform: [''] }), handlers);
  assert.equal(result.status, 'failed');
  assert.equal(result.failure?.code, 'hook.transform_error');
  assert.match(result.failure?.message ?? '', /invocation context could not be constructed/);
  assert.equal(result.journal.handlers[0]?.code, 'hook.transform_error');
});

test('validate context has no emit while transform emission is queued with provenance', async () => {
  let validateEmit: unknown = 'present';
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'validate',
      {
        validate: context => {
          validateEmit = context.emit;
        },
      },
    ],
    [
      'transform',
      {
        transform: context => {
          context.emit?.({ slotId: SIGNAL_ID, payload: { signal: { nested: true } } });
          context.emit?.({ slotId: SIGNAL_ID, payload: null });
        },
      },
    ],
  ]);
  const lock = lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ validate: ['validate'], transform: ['transform'] })],
      [SIGNAL_ID, ordering()],
    ])
  );
  const result = await dispatcher({ handlers, lock }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(validateEmit, undefined);
  assert.equal(result.emitted.length, 2);
  const firstEmission = requiredValue(result.emitted[0]);
  const secondEmission = requiredValue(result.emitted[1]);
  assert.equal(firstEmission.depth, 1);
  assert.equal(secondEmission.payload, null);
  assert.equal(Object.isFrozen(firstEmission.payload), true);
  const firstPayload = firstEmission.payload as { signal: object };
  assert.equal(Object.isFrozen(firstPayload.signal), true);
  assert.deepEqual(firstEmission.emittedBy, {
    pluginId: 'transform',
    eventId: result.eventId,
  });
});

test('emission admission reports unknown slot before depth rejection', async () => {
  const target = '@broject/event.not-locked';
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'emitter',
      {
        transform: context => {
          context.emit?.({ slotId: target, payload: {} });
        },
      },
    ],
  ]);
  const lock = lockWith(Object.fromEntries([[SIGNAL_ID, ordering({ transform: ['emitter'] })]]));
  const result = await dispatcher({ handlers, lock }).dispatch({
    slotId: SIGNAL_ID,
    payload: commandPayload(),
    depth: 1,
    emittedBy: { pluginId: 'parent-plugin', eventId: 'parent-event' },
  });
  assert.equal(result.emitted.length, 0);
  assert.deepEqual(
    result.emissionRejections.map(rejection => rejection.code),
    ['hook.event_unknown_slot']
  );
});

test('emission to a locked slot without an event contract fails closed', async () => {
  const target = '@broject/event.uncontracted';
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'emitter',
      {
        transform: context => {
          context.emit?.({ slotId: target, payload: {} });
        },
      },
    ],
  ]);
  const lock = lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ transform: ['emitter'] })],
      [target, ordering()],
    ])
  );
  const dispatcherUnderTest = new HookDispatcher({
    lock,
    contracts: new Map([[EVENT_ID, EVENT]]),
    handlers,
    repoStateHash: 'repo-state',
  });
  const result = await dispatcherUnderTest.dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.emitted.length, 0);
  assert.equal(result.emissionRejections.length, 1);
  assert.equal(result.emissionRejections[0]?.code, 'hook.event_depth_rejected');
  assert.match(result.emissionRejections[0]?.reason ?? '', /no event slot contract/);
});

function timeoutEmissionSetup(): {
  timeoutEvent: string;
  timeoutContract: EventSlotContract;
  lock: BroLock;
} {
  const timeoutEvent = '@broject/event.test.timeout';
  const timeoutContract: EventSlotContract = {
    ...EVENT,
    id: timeoutEvent,
    maxReentrancyDepth: 1,
    timeoutMs: 2,
  };
  const lock = lockWith(
    Object.fromEntries([
      [timeoutEvent, ordering({ transform: ['slow'] })],
      [SIGNAL_ID, ordering()],
    ])
  );
  return { timeoutEvent, timeoutContract, lock };
}

test('a timed-out handler emission capability is closed before late resumption', async () => {
  let lateError: unknown;
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'slow',
      {
        transform: context =>
          new Promise<void>(resolve => {
            setTimeout(() => {
              try {
                context.emit?.({ slotId: SIGNAL_ID, payload: {} });
              } catch (err) {
                lateError = err;
              }
              resolve();
            }, 40);
          }),
      },
    ],
  ]);
  const setup = timeoutEmissionSetup();
  const result = await new HookDispatcher({
    lock: setup.lock,
    contracts: new Map([
      [setup.timeoutEvent, setup.timeoutContract],
      [SIGNAL_ID, SIGNAL],
    ]),
    handlers,
    repoStateHash: 'repo-state',
  }).dispatch({
    slotId: setup.timeoutEvent,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'failed');
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal((lateError as Error).message, 'hook emission capability is closed');
  assert.equal(result.emitted.length, 0);
});

test('an observe result getter failure is fail-open and later observers still run', async () => {
  const malformed = {};
  Object.defineProperty(malformed, 'attention', {
    enumerable: true,
    get: () => {
      throw new Error('attention getter exploded');
    },
  });
  const seen: string[] = [];
  const handlers = new Map<string, HookPluginHandlers>([
    ['malformed', { observe: () => malformed }],
    [
      'after',
      {
        observe: () => {
          seen.push('after');
        },
      },
    ],
  ]);
  const result = await dispatchForTest(ordering({ observe: ['malformed', 'after'] }), handlers);
  assert.equal(result.status, 'completed');
  assert.deepEqual(seen, ['after']);
  const rows = result.journal.handlers.filter(row => row.phase === 'observe');
  assert.equal(rows[0]?.code, 'hook.observe_error');
  assert.match(rows[0]?.message ?? '', /could not be inspected/);
  assert.equal(rows[1]?.outcome, 'observed');
});

test('dispatch admission enforces the depth/provenance invariant even without handlers', async () => {
  await assert.rejects(
    dispatcher().dispatch({
      slotId: SIGNAL_ID,
      payload: commandPayload(),
      depth: 1,
    }),
    TypeError
  );
  await assert.rejects(
    dispatcher().dispatch({
      slotId: EVENT_ID,
      payload: commandPayload(),
      emittedBy: { pluginId: 'p', eventId: 'e' },
    }),
    TypeError
  );
});

test('repoStateHash is one acceptance-time envelope fact across all phases', async () => {
  let probes = 0;
  const seen: string[] = [];
  const handlers = new Map<string, HookPluginHandlers>([
    [
      'all-phases',
      {
        validate: context => {
          seen.push(context.repoStateHash);
        },
        transform: context => {
          seen.push(context.repoStateHash);
        },
        observe: context => {
          seen.push(context.repoStateHash);
        },
      },
    ],
  ]);
  const lock = lockWith(
    Object.fromEntries([
      [
        EVENT_ID,
        ordering({
          validate: ['all-phases'],
          transform: ['all-phases'],
          observe: ['all-phases'],
        }),
      ],
    ])
  );
  const dispatcherUnderTest = new HookDispatcher({
    lock,
    contracts: new Map([[EVENT_ID, EVENT]]),
    handlers,
    repoStateHash: () => {
      probes += 1;
      return `hash-${probes}`;
    },
  });
  const result = await dispatcherUnderTest.dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
  assert.equal(result.status, 'completed');
  assert.equal(probes, 1);
  assert.deepEqual(seen, ['hash-1', 'hash-1', 'hash-1']);
  assert.equal(result.journal.repoStateHash, 'hash-1');
});

test('initial payload admission fails loudly before dispatch', async () => {
  await assert.rejects(
    dispatcher().dispatch({
      slotId: EVENT_ID,
      payload: { text: 'x'.repeat(HOOK_PAYLOAD_MAX_BYTES) },
    }),
    (err: unknown) => err instanceof HookDispatchError && err.code === 'hook.payload_too_large'
  );
  await assert.rejects(
    dispatcher().dispatch({ slotId: EVENT_ID, payload: { bad: new Date(0) } }),
    (err: unknown) => err instanceof HookDispatchError && err.code === 'hook.payload_invalid'
  );
  await assert.rejects(
    dispatcher().dispatch({
      slotId: EVENT_ID,
      payload: { command: { name: 'review', argv: [], cwd: '/repo' } },
    }),
    (err: unknown) => err instanceof HookDispatchError && err.code === 'hook.payload_invalid'
  );
  await assert.rejects(
    dispatcher().dispatch({
      slotId: EVENT_ID,
      payload: commandPayload(),
      depth: 1,
      emittedBy: { pluginId: 'p', eventId: 'e' },
    }),
    (err: unknown) => err instanceof HookDispatchError && err.code === 'hook.event_depth_rejected'
  );
});
