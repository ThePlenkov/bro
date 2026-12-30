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
import type { EventSlotContract } from './slot-contract.ts';

const EVENT_ID = '@broject/event.command.pre';
const SIGNAL_ID = '@broject/event.test.signal';

const EVENT: EventSlotContract = {
  shape: 'event',
  id: EVENT_ID,
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['validate', 'transform', 'observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 25,
};

const SIGNAL: EventSlotContract = {
  ...EVENT,
  id: SIGNAL_ID,
  maxReentrancyDepth: 1,
};

interface OrderingInput {
  validate?: string[];
  transform?: string[];
  observe?: string[];
}

function ordering(input: OrderingInput = {}) {
  return {
    validate: input.validate ?? [],
    transform: input.transform ?? [],
    observe: input.observe ?? [],
  };
}

function lockWith(tables: Record<string, ReturnType<typeof ordering>>): BroLock {
  const lock = createEmptyLock('test', '2026-01-01T00:00:00.000Z');
  lock.hooks = Object.fromEntries(Object.entries(tables));
  return lock;
}

interface DispatcherInput {
  ordering?: ReturnType<typeof ordering>;
  handlers?: Map<string, HookPluginHandlers>;
  catalog?: Map<string, HookCatalogEntry>;
  contract?: EventSlotContract;
  lock?: BroLock;
  journal?: InMemoryHookJournal;
}

function dispatcher(input: DispatcherInput = {}): HookDispatcher {
  const contract = input.contract ?? EVENT;
  return new HookDispatcher({
    lock: input.lock ?? lockWith(Object.fromEntries([[EVENT_ID, input.ordering ?? ordering()]])),
    contracts: new Map([
      [EVENT_ID, contract],
      [SIGNAL_ID, SIGNAL],
    ]),
    handlers: input.handlers ?? new Map(),
    ...(input.catalog === undefined ? {} : { catalog: input.catalog }),
    repoStateHash: 'repo-state',
    ...(input.journal === undefined ? {} : { journal: input.journal }),
    now: () => 1_767_000_000_000,
  });
}

function commandPayload(argv: string[] = []): JsonValue {
  return {
    command: { id: 'command-1', name: 'review', argv, cwd: '/repo' },
    sessionId: 'session-1',
  };
}

function commandPayloadObject(argv: string[] = []): {
  [key: string]: JsonValue;
} {
  return commandPayload(argv) as { [key: string]: JsonValue };
}

async function dispatchForTest(
  hookOrdering: ReturnType<typeof ordering>,
  handlers: Map<string, HookPluginHandlers>
) {
  return dispatcher({ ordering: hookOrdering, handlers }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
}

function transformWithMarker(marker: string) {
  return (context: { payload: JsonValue }) => {
    const payload = context.payload as {
      steps: string[];
      [key: string]: JsonValue;
    };
    return { payload: { ...payload, steps: [...payload.steps, marker] } };
  };
}

function recordingOrderingHandlers(
  calls: string[],
  observedSteps: string[][]
): Map<string, HookPluginHandlers> {
  const handlers = new Map<string, HookPluginHandlers>();
  for (const plugin of ['validate-a', 'validate-b']) {
    handlers.set(plugin, {
      validate: () => {
        calls.push(plugin);
      },
    });
  }
  for (const plugin of ['transform-a', 'transform-b']) {
    handlers.set(plugin, {
      transform: context => {
        calls.push(plugin);
        return transformWithMarker(plugin)(context);
      },
    });
  }
  for (const plugin of ['observe-a', 'observe-b']) {
    handlers.set(plugin, {
      observe: context => {
        calls.push(plugin);
        observedSteps.push((context.payload as { steps: string[] }).steps);
      },
    });
  }
  return handlers;
}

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
    payload: { ...commandPayloadObject(), steps: [] },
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
  assert.deepEqual((result.payload as { steps: string[] }).steps, ['transform-b', 'transform-a']);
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
    payload: { ...commandPayloadObject(), steps: [] },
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
  const original = { ...commandPayloadObject(), steps: [] };
  const replacement = { ...commandPayloadObject(), steps: ['one'] };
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
  const catalog = new Map<string, HookCatalogEntry>([
    [
      EVENT_ID,
      {
        attention: 'blocking',
        validatePayload: payload => {
          const command = (payload as { command?: { id?: unknown } }).command;
          return typeof command?.id === 'string' ? [] : ['command.id is required'];
        },
      },
    ],
  ]);
  const handlers = new Map<string, HookPluginHandlers>([
    ['drop-id', { transform: () => ({ payload: { sessionId: 'session-1' } }) }],
  ]);
  const result = await dispatcher({
    ordering: ordering({ transform: ['drop-id'] }),
    handlers,
    catalog,
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  assert.equal(result.status, 'failed');
  assert.match(result.failure?.message ?? '', /command\.id/);
});

async function attentionRowsFor(catalogAttention: 'blocking' | 'advisory') {
  const candidate = {
    messageId: 'urgent-message',
    severity: 'urgent' as const,
    text: 'urgent text',
  };
  const handlers = new Map<string, HookPluginHandlers>([
    ['validate', { validate: () => ({ decision: 'allow', attention: [candidate] }) }],
    ['observe', { observe: () => ({ attention: [candidate] }) }],
  ]);
  const result = await dispatcher({
    ordering: ordering({ validate: ['validate'], observe: ['observe'] }),
    handlers,
    catalog: new Map([[EVENT_ID, { attention: catalogAttention }]]),
  }).dispatch({ slotId: EVENT_ID, payload: commandPayload() });
  return result.attention.map(row => [row.severity, row.classification, row.blocking]);
}

test('attention classification is catalog law in both directions', async () => {
  assert.deepEqual(
    classifyAttentionCandidate('blocking', {
      messageId: 'm',
      severity: 'info',
      text: 'x',
    }),
    {
      messageId: 'm',
      severity: 'info',
      text: 'x',
      classification: 'blocking',
      blocking: true,
    }
  );
  assert.deepEqual(await attentionRowsFor('blocking'), [
    ['urgent', 'blocking', true],
    ['urgent', 'blocking', true],
  ]);
  assert.deepEqual(await attentionRowsFor('advisory'), [
    ['urgent', 'advisory', false],
    ['urgent', 'advisory', false],
  ]);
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
  assert.equal(result.emitted[0]?.depth, 1);
  assert.equal(result.emitted[1]?.payload, null);
  assert.equal(Object.isFrozen(result.emitted[0]?.payload), true);
  assert.equal(Object.isFrozen((result.emitted[0]?.payload as { signal: object }).signal), true);
  assert.deepEqual(result.emitted[0]?.emittedBy, {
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
  const lock = lockWith(
    Object.fromEntries([
      [EVENT_ID, ordering({ transform: ['slow'] })],
      [SIGNAL_ID, ordering()],
    ])
  );
  const result = await dispatcher({ handlers, lock }).dispatch({
    slotId: EVENT_ID,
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

test('an observe invocation boundary failure is fail-open', async () => {
  const handlers = new Map<string, HookPluginHandlers>([
    [
      '',
      {
        observe: () => {
          throw new Error('handler must never run');
        },
      },
    ],
  ]);
  const result = await dispatchForTest(ordering({ observe: [''] }), handlers);
  assert.equal(result.status, 'completed');
  const row = result.journal.handlers.find(entry => entry.phase === 'observe');
  assert.equal(row?.code, 'hook.observe_error');
  assert.match(row?.message ?? '', /invocation boundary failed open/);
  assert.equal(row?.startedAt, '2025-12-29T09:20:00.000Z');
  assert.equal(row?.finishedAt, row?.startedAt);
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
      payload: commandPayload(),
      depth: 1,
      emittedBy: { pluginId: 'p', eventId: 'e' },
    }),
    (err: unknown) => err instanceof HookDispatchError && err.code === 'hook.event_depth_rejected'
  );
});
