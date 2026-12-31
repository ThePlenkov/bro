import assert from 'node:assert/strict';
import { createEmptyLock, type BroLock } from './bro-lock.ts';
import { InMemoryDecisionShadowLog, type DecisionShadowLog } from './decision-shadow-log.ts';
import {
  HookDispatcher,
  type HookCatalogEntry,
  type HookEventJournal,
  type HookPluginHandlers,
} from './hook-dispatch.ts';
import type { JsonValue } from './hook-event.ts';
import {
  createStaticPriorityProjection,
  STATIC_PRIORITY_PROJECTION_KEY,
  type StaticPriorityRow,
} from './priority-table.ts';
import type { EventSlotContract } from './slot-contract.ts';

export const EVENT_ID = '@broject/event.command.pre';
export const SIGNAL_ID = '@broject/event.test.signal';

export const EVENT: EventSlotContract = {
  shape: 'event',
  id: EVENT_ID,
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['validate', 'transform', 'observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 100,
};

export const SIGNAL: EventSlotContract = {
  ...EVENT,
  id: SIGNAL_ID,
  maxReentrancyDepth: 1,
};

export interface OrderingInput {
  validate?: string[];
  transform?: string[];
  observe?: string[];
}

export function ordering(input: OrderingInput = {}) {
  return {
    validate: input.validate ?? [],
    transform: input.transform ?? [],
    observe: input.observe ?? [],
  };
}

export function lockWith(tables: Record<string, ReturnType<typeof ordering>>): BroLock {
  const lock = createEmptyLock('test', '2026-01-01T00:00:00.000Z');
  lock.hooks = Object.fromEntries(Object.entries(tables));
  return lock;
}

export interface DispatcherInput {
  ordering?: ReturnType<typeof ordering>;
  handlers?: Map<string, HookPluginHandlers>;
  catalog?: Map<string, HookCatalogEntry>;
  contract?: EventSlotContract;
  lock?: BroLock;
  journal?: HookEventJournal;
  shadowLog?: DecisionShadowLog;
}

export function dispatcher(input: DispatcherInput = {}): HookDispatcher {
  const contract = input.contract ?? EVENT;
  return new HookDispatcher({
    lock: input.lock ?? lockWith(Object.fromEntries([[EVENT_ID, input.ordering ?? ordering()]])),
    contracts: new Map([
      [EVENT_ID, contract],
      [SIGNAL_ID, SIGNAL],
    ]),
    handlers: input.handlers ?? new Map(),
    ...(input.catalog === undefined ? {} : { catalog: input.catalog }),
    repoStateHash: '0'.repeat(64),
    shadowLog: input.shadowLog ?? new InMemoryDecisionShadowLog(),
    ...(input.journal === undefined ? {} : { journal: input.journal }),
    now: () => 1_767_000_000_000,
  });
}

export function requiredValue<T>(value: T | undefined): T {
  assert.ok(value !== undefined, 'required test value');
  return value;
}

export function commandPayload(argv: string[] = []): JsonValue {
  return {
    command: { id: 'command-1', name: 'review', argv, cwd: '/repo' },
    sessionId: 'session-1',
  };
}

export function commandPayloadObject(argv: string[] = []): {
  [key: string]: JsonValue;
} {
  return commandPayload(argv) as { [key: string]: JsonValue };
}

export async function dispatchForTest(
  hookOrdering: ReturnType<typeof ordering>,
  handlers: Map<string, HookPluginHandlers>
) {
  return dispatcher({ ordering: hookOrdering, handlers }).dispatch({
    slotId: EVENT_ID,
    payload: commandPayload(),
  });
}

export function transformWithMarker(marker: string) {
  return (context: { payload: JsonValue }) => {
    const payload = context.payload as {
      command: { argv: string[]; [key: string]: JsonValue };
      [key: string]: JsonValue;
    };
    return {
      payload: {
        ...payload,
        command: { ...payload.command, argv: [...payload.command.argv, marker] },
      },
    };
  };
}

export function recordingOrderingHandlers(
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
        observedSteps.push((context.payload as { command: { argv: string[] } }).command.argv);
      },
    });
  }
  return handlers;
}

export function commandPostPayload(): JsonValue {
  return {
    command: { id: 'command-1', name: 'review', argv: [], cwd: '/repo' },
    sessionId: 'session-1',
    result: { exitCode: 0, durationMs: 3 },
  };
}

function attentionFor(messageId: string) {
  return { messageId, severity: 'warn' as const, text: messageId };
}

export function transformAttention(messageId: string, text = messageId): HookPluginHandlers {
  return {
    transform: context => ({
      payload: context.payload,
      attention: [{ ...attentionFor(messageId), text }],
    }),
  };
}

export function lockWithPriority(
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

export function advisoryPriorityLock(): BroLock {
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
