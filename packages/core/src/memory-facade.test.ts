import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  MEMORY_FACADE_SEMVER,
  MEMORY_QUERY_SLOT_CONTRACT,
  MEMORY_QUERY_TIMEOUT_MS,
  MEMORY_SLOT_CONTRACTS,
  MEMORY_WRITE_SLOT_CONTRACT,
  MEMORY_WRITE_TIMEOUT_MS,
  type MemoryQueryImplementation,
  type MemoryQueryImplResult,
  type MemoryQueryInput,
  type MemoryRecord,
  type MemoryWriteImplementation,
  type MemoryWriteImplResult,
  type MemoryWriteInput,
} from './memory-facade.ts';

const actor = { kind: 'agent' as const, id: 'devin' };
const recordFixture: MemoryRecord = {
  id: 'mem-1',
  revision: 'r1',
  key: 'review-style',
  kind: 'note',
  content: 'prefer small PRs',
  tags: ['review'],
  scope: 'project',
  createdAt: '2026-12-31T00:00:00Z',
  updatedAt: '2026-12-31T00:00:00Z',
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledMemorySlots(): NonNullable<SetupResolutionInput['slots']> {
  return {
    'memory.write': { mode: 'single', active: [] },
    'memory.query': { mode: 'multi', active: [] },
  };
}

function assertUnfilledMemorySlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['memory.write'], {
    mode: 'single',
    active: [],
    disabled: [],
  });
  assert.deepEqual(result.lock.slots['memory.query'], {
    mode: 'multi',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 2);
}

test('memory.write is exactly the specced single command slot', () => {
  assert.deepEqual(validateSlotContract(MEMORY_WRITE_SLOT_CONTRACT), []);
  assert.equal(MEMORY_WRITE_SLOT_CONTRACT.shape, 'command');
  assert.equal(MEMORY_WRITE_SLOT_CONTRACT.id, 'memory.write');
  assert.equal(MEMORY_WRITE_SLOT_CONTRACT.semver, MEMORY_FACADE_SEMVER);
  assert.equal(MEMORY_WRITE_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(MEMORY_WRITE_SLOT_CONTRACT.supportedModes, ['single']);
  assert.equal(MEMORY_WRITE_SLOT_CONTRACT.timeoutMs, MEMORY_WRITE_TIMEOUT_MS);
  assert.equal(MEMORY_WRITE_TIMEOUT_MS, 5_000);
});

test('memory.query is exactly the specced tagged-union fan-out query slot', () => {
  assert.deepEqual(validateSlotContract(MEMORY_QUERY_SLOT_CONTRACT), []);
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.shape, 'query');
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.id, 'memory.query');
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(MEMORY_QUERY_SLOT_CONTRACT.supportedModes, ['single', 'multi']);
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.merge, 'tagged-union');
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.timeoutMs, MEMORY_QUERY_TIMEOUT_MS);
  assert.equal(MEMORY_QUERY_TIMEOUT_MS, 5_000);
  assert.equal(MEMORY_QUERY_SLOT_CONTRACT.onError, 'fail-open-with-provenance');
});

test('the memory facade declares exactly its two slots in spec-table order', () => {
  assert.deepEqual(
    MEMORY_SLOT_CONTRACTS.map(contract => contract.id),
    ['memory.write', 'memory.query']
  );
  assert.equal(Object.isFrozen(MEMORY_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(MEMORY_WRITE_SLOT_CONTRACT), true);
  assert.equal(Object.isFrozen(MEMORY_QUERY_SLOT_CONTRACT), true);
});

test('memory slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({ contracts: [...MEMORY_SLOT_CONTRACTS], slots: unfilledMemorySlots() })
  );
  assertUnfilledMemorySlots(result);
});

test('memory slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledMemorySlots() }));
  assertUnfilledMemorySlots(result);
});

test('redeclaring a registered memory slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({
        contracts: [{ ...MEMORY_QUERY_SLOT_CONTRACT, timeoutMs: MEMORY_QUERY_TIMEOUT_MS + 1 }],
      })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

const writeInputs: MemoryWriteInput[] = [
  {
    op: 'remember',
    key: 'review-style',
    kind: 'note',
    content: 'prefer small PRs',
    tags: ['review'],
    scope: 'project',
    baseRevision: 'r1',
    actor,
    idempotencyKey: 'mem-1',
  },
  {
    op: 'remember',
    key: 'lane',
    kind: 'kv',
    content: 'main',
    scope: 'session',
    actor,
    idempotencyKey: 'mem-2',
  },
  {
    op: 'remember',
    kind: 'episode',
    content: 'shipped bro-71',
    scope: 'global',
    actor,
    idempotencyKey: 'mem-3',
  },
  { op: 'forget', id: 'mem-1', actor, reason: 'stale' },
];

const queryInputs: MemoryQueryInput[] = [
  { op: 'get', id: 'mem-1' },
  { op: 'get', id: 'mem-1', includeForgotten: true },
  { op: 'get-key', key: 'review-style', scope: 'project' },
  {
    op: 'recall',
    text: 'small prs',
    match: 'substring',
    kinds: ['note', 'lesson'],
    tags: ['review'],
    scope: 'project',
    includeForgotten: false,
    limit: 10,
  },
  { op: 'recall', text: 'small prs', match: 'semantic', limit: 5 },
];

test('memory payload types express the specced write and query unions', () => {
  assert.equal(writeInputs.length, 4);
  assert.equal(queryInputs.length, 5);
  assert.equal(recordFixture.forgottenAt, undefined);
});

type Assignable<Value, Target> = Value extends Target ? true : false;

test('kv remember without key is not representable in the input type', () => {
  type KeylessKv = {
    op: 'remember';
    kind: 'kv';
    content: string;
    scope: 'project';
    actor: typeof actor;
    idempotencyKey: string;
  };
  type KeyedKv = KeylessKv & { key: string };
  type KeylessCasNote = {
    op: 'remember';
    kind: 'note';
    content: string;
    scope: 'project';
    baseRevision: string;
    actor: typeof actor;
    idempotencyKey: string;
  };
  const keylessKvRejected: Assignable<KeylessKv, MemoryWriteInput> = false;
  const keyedKvAccepted: Assignable<KeyedKv, MemoryWriteInput> = true;
  const keylessCasRejected: Assignable<KeylessCasNote, MemoryWriteInput> = false;
  assert.equal(keylessKvRejected, false);
  assert.equal(keyedKvAccepted, true);
  assert.equal(keylessCasRejected, false);
});

test('write implementation signatures tie successful payloads to requested operations', () => {
  type BadWrite = () => { status: 'ok'; value: { id: string } };
  const badWriteRejected: Assignable<BadWrite, MemoryWriteImplementation> = false;

  type ForgetInput = Extract<MemoryWriteInput, { op: 'forget' }>;
  type NonForgetInput = Exclude<MemoryWriteInput, { op: 'forget' }>;
  type ForgetWrite = { op: 'forget'; id: string; actor: typeof actor };
  const forgetInputPresent: Assignable<ForgetWrite, ForgetInput> = true;
  const forgetExcludedFromRemember: Assignable<ForgetWrite, NonForgetInput> = false;
  type RecordResult = { status: 'ok'; value: MemoryRecord };
  const recordAcceptedForForget: Assignable<RecordResult, MemoryWriteImplResult<'forget'>> = true;

  function writeImpl(input: MemoryWriteInput): MemoryWriteImplResult {
    void input;
    return { status: 'ok', value: recordFixture };
  }
  const typedWrite: MemoryWriteImplementation = writeImpl;
  const goodWriteAccepted: Assignable<typeof writeImpl, MemoryWriteImplementation> = true;

  assert.equal(badWriteRejected, false);
  assert.equal(forgetInputPresent, true);
  assert.equal(forgetExcludedFromRemember, false);
  assert.equal(recordAcceptedForForget, true);
  assert.equal(goodWriteAccepted, true);
  assert.equal(typeof typedWrite, 'function');
});

test('query implementation yields memory record items for every operation', () => {
  type BadQuery = () => { status: 'ok'; value: { items: Array<{ id: string }> } };
  const badQueryRejected: Assignable<BadQuery, MemoryQueryImplementation> = false;
  type EmptyResult = { status: 'ok'; value: { items: [] } };
  const emptyAccepted: Assignable<EmptyResult, MemoryQueryImplResult> = true;

  function queryImpl(input: MemoryQueryInput): MemoryQueryImplResult {
    void input;
    return { status: 'ok', value: { items: [recordFixture] } };
  }
  const typedQuery: MemoryQueryImplementation = queryImpl;
  const goodQueryAccepted: Assignable<typeof queryImpl, MemoryQueryImplementation> = true;

  assert.equal(badQueryRejected, false);
  assert.equal(emptyAccepted, true);
  assert.equal(goodQueryAccepted, true);
  assert.equal(typeof typedQuery, 'function');
  assert.deepEqual(queryImpl({ op: 'get', id: 'mem-1' }), {
    status: 'ok',
    value: { items: [recordFixture] },
  });
});
