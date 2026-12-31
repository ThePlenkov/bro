import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CORE_HOOK_EVENT_CATALOG,
  CORE_HOOK_EVENT_CONTRACTS,
  CORE_HOOK_EVENT_IDS,
  CORE_HOOK_EVENT_TIMEOUT_MS,
  CORE_HOOK_EVENTS,
} from './hook-catalog.ts';
import type { JsonValue } from './hook-event.ts';

const IDS = {
  sessionStart: '@broject/event.session.start',
  sessionEnd: '@broject/event.session.end',
  commandPre: '@broject/event.command.pre',
  commandPost: '@broject/event.command.post',
  gatePre: '@broject/event.gate.pre',
  gatePost: '@broject/event.gate.post',
} as const;

function command(): JsonValue {
  return { id: 'command-1', name: 'review', argv: ['act'], cwd: '/repo' };
}

function gate(): JsonValue {
  return { id: 'gate-1', kind: 'stop', action: 'review', target: 'worktree' };
}

const VALID_PAYLOADS: Record<string, JsonValue> = {
  [IDS.sessionStart]: {
    session: { id: 'session-1', host: '@broject/devin' },
    invocation: { argv: ['node', 'bro', 'review'], cwd: '/repo', repoPath: '/repo' },
    extensions: { '@broject/test': { nested: [1, true, null] } },
  },
  [IDS.sessionEnd]: {
    session: { id: 'session-1' },
    reason: 'completed',
    exitCode: 0,
  },
  [IDS.commandPre]: {
    command: command(),
    sessionId: 'session-1',
  },
  [IDS.commandPost]: {
    command: command(),
    sessionId: 'session-1',
    result: { exitCode: 1, durationMs: 12.5 },
    error: { code: 'command.failed', message: 'exit 1' },
  },
  [IDS.gatePre]: {
    gate: gate(),
    sessionId: 'session-1',
  },
  [IDS.gatePost]: {
    gate: gate(),
    sessionId: 'session-1',
    result: { decision: 'blocked', reasons: ['review pending'] },
    durationMs: 2,
  },
};

test('catalog v1 is exactly the six specced core events with their phase, depth, and attention law', () => {
  assert.deepEqual(CORE_HOOK_EVENT_IDS, [
    IDS.sessionStart,
    IDS.sessionEnd,
    IDS.commandPre,
    IDS.commandPost,
    IDS.gatePre,
    IDS.gatePost,
  ]);
  const expected = new Map<string, [string[], 'blocking' | 'advisory']>([
    [IDS.sessionStart, [['validate', 'transform', 'observe'], 'blocking']],
    [IDS.sessionEnd, [['observe'], 'advisory']],
    [IDS.commandPre, [['validate', 'transform', 'observe'], 'blocking']],
    [IDS.commandPost, [['transform', 'observe'], 'advisory']],
    [IDS.gatePre, [['validate', 'transform', 'observe'], 'blocking']],
    [IDS.gatePost, [['observe'], 'advisory']],
  ]);
  for (const entry of CORE_HOOK_EVENTS) {
    const row = expected.get(entry.id);
    assert.ok(row !== undefined, `unexpected catalog event ${entry.id}`);
    assert.deepEqual([...entry.contract.phases], row[0]);
    assert.equal(entry.contract.maxReentrancyDepth, 0);
    assert.equal(entry.contract.timeoutMs, CORE_HOOK_EVENT_TIMEOUT_MS);
    assert.equal(entry.attention, row[1]);
    assert.equal(CORE_HOOK_EVENT_CONTRACTS.get(entry.id), entry.contract);
    assert.equal(CORE_HOOK_EVENT_CATALOG.get(entry.id)?.attention, row[1]);
    assert.equal(Object.isFrozen(entry.contract.supportedModes), true);
    assert.equal(Object.isFrozen(entry.contract.phases), true);
  }
});

test('core catalog registries are read-only views at runtime', () => {
  assert.deepEqual([...CORE_HOOK_EVENT_CONTRACTS.keys()], [...CORE_HOOK_EVENT_IDS]);
  assert.deepEqual([...CORE_HOOK_EVENT_CATALOG.keys()], [...CORE_HOOK_EVENT_IDS]);
  assert.equal((CORE_HOOK_EVENT_CONTRACTS as unknown as Record<string, unknown>).set, undefined);
  assert.equal((CORE_HOOK_EVENT_CATALOG as unknown as Record<string, unknown>).delete, undefined);
});

test('every catalog validator accepts its specced v1 payload shape', () => {
  for (const [slotId, payload] of Object.entries(VALID_PAYLOADS)) {
    assert.deepEqual(CORE_HOOK_EVENT_CATALOG.get(slotId)?.validatePayload(payload), [], slotId);
  }
});

const INVALID_ROWS: [string, string, JsonValue, RegExp][] = [
  [
    'missing required scalar',
    IDS.commandPre,
    { command: { name: 'review', argv: [], cwd: '/repo' } },
    /command\.id is required/,
  ],
  [
    'wrong scalar type',
    IDS.commandPre,
    { command: { id: 'c', name: 'review', argv: [], cwd: '/repo' }, sessionId: 4 },
    /sessionId must be a string/,
  ],
  [
    'optional null is not absence',
    IDS.sessionEnd,
    { session: { id: 's' }, reason: 'completed', exitCode: null },
    /exitCode must be an integer/,
  ],
  [
    'relative cwd',
    IDS.commandPre,
    { command: { id: 'c', name: 'review', argv: [], cwd: 'repo' } },
    /command\.cwd must be an absolute path/,
  ],
  [
    'non-string argv item',
    IDS.commandPre,
    { command: { id: 'c', name: 'review', argv: ['act', 1], cwd: '/repo' } },
    /command\.argv must be a string array/,
  ],
  [
    'unknown extension key ownership',
    IDS.commandPre,
    {
      command: { id: 'c', name: 'review', argv: [], cwd: '/repo' },
      extensions: { unqualified: {} },
    },
    /extensions must be an object keyed by fully qualified plugin ids/,
  ],
  [
    'unknown top-level field',
    IDS.commandPre,
    { command: { id: 'c', name: 'review', argv: [], cwd: '/repo' }, extra: true },
    /extra is not in the payload contract/,
  ],
  [
    'bad session end reason',
    IDS.sessionEnd,
    { session: { id: 's' }, reason: 'stopped' },
    /reason must be one of completed \| failed \| aborted/,
  ],
  [
    'negative duration',
    IDS.commandPost,
    {
      command: command(),
      result: { exitCode: 0, durationMs: -1 },
    },
    /result\.durationMs must be a non-negative number/,
  ],
  [
    'bad gate decision',
    IDS.gatePost,
    {
      gate: gate(),
      result: { decision: 'unknown', reasons: [] },
      durationMs: 0,
    },
    /result\.decision must be one of pass \| fail \| blocked/,
  ],
  [
    'non-string gate reasons',
    IDS.gatePost,
    {
      gate: gate(),
      result: { decision: 'pass', reasons: ['ok', 2] },
      durationMs: 0,
    },
    /result\.reasons must be a string array/,
  ],
];

test('catalog validators reject missing, wrongly typed, null optional, and unknown payload fields', () => {
  for (const [name, slotId, payload, pattern] of INVALID_ROWS) {
    const issues = CORE_HOOK_EVENT_CATALOG.get(slotId)?.validatePayload(payload) ?? [];
    assert.ok(
      issues.some(issue => pattern.test(issue)),
      `${name}: ${issues.join('; ')}`
    );
  }
});

test('validation issue paths escape ambiguous object keys', () => {
  const issues =
    CORE_HOOK_EVENT_CATALOG.get(IDS.commandPre)?.validatePayload({
      command: command(),
      'ambiguous.key': true,
    }) ?? [];
  assert.ok(
    issues.some(issue => issue === 'payload["ambiguous.key"] is not in the payload contract'),
    issues.join('; ')
  );
});

test('validation rejects accessor properties without invoking user getters', () => {
  const payload = { command: { id: 'c', name: 'review', argv: [], cwd: '/repo' } };
  Object.defineProperty(payload.command, 'id', {
    enumerable: true,
    get: () => {
      throw new Error('getter must not run');
    },
  });
  const issues = CORE_HOOK_EVENT_CATALOG.get(IDS.commandPre)?.validatePayload(payload) ?? [];
  assert.ok(
    issues.some(issue => issue === 'payload.command.id must be a JSON data property'),
    issues.join('; ')
  );
});
