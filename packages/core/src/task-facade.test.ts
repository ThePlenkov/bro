import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  TASK_COMMAND_SLOT_CONTRACT,
  TASK_COMMAND_TIMEOUT_MS,
  TASK_CREATE_DEFAULTS,
  TASK_FACADE_SEMVER,
  TASK_QUERY_SLOT_CONTRACT,
  TASK_QUERY_TIMEOUT_MS,
  TASK_SLOT_CONTRACTS,
  type Task,
  type TaskCommandImplementation,
  type TaskCommandImplResult,
  type TaskCommandInput,
  type TaskCommandOp,
  type TaskDependencyNeighborhood,
  type TaskPatch,
  type TaskQueryImplementation,
  type TaskQueryImplResult,
  type TaskQueryInput,
} from './task-facade.ts';

const actor = { kind: 'agent' as const, id: 'devin' };
const taskFixture: Task = {
  id: 'bro-camm9',
  revision: 'r1',
  title: 'common envelope + task facade',
  type: 'task',
  priority: 2,
  labels: [],
  status: 'open',
  createdAt: '2026-12-31T00:00:00Z',
  updatedAt: '2026-12-31T00:00:00Z',
  links: [],
  notes: [],
};
const neighborhoodFixture: TaskDependencyNeighborhood = {
  nodes: ['bro-camm9'],
  edges: [{ from: 'bro-camm9', to: 'bro-s3vw6', type: 'parent' }],
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledTaskSlots(): NonNullable<SetupResolutionInput['slots']> {
  return {
    'task.command': { mode: 'single', active: [] },
    'task.query': { mode: 'multi', active: [] },
  };
}

function assertUnfilledTaskSlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['task.command'], { mode: 'single', active: [], disabled: [] });
  assert.deepEqual(result.lock.slots['task.query'], { mode: 'multi', active: [], disabled: [] });
  assert.equal(result.summary.slotsUnfilled, 2);
}

test('task.command is exactly the specced single command slot', () => {
  assert.deepEqual(validateSlotContract(TASK_COMMAND_SLOT_CONTRACT), []);
  assert.equal(TASK_COMMAND_SLOT_CONTRACT.shape, 'command');
  assert.equal(TASK_COMMAND_SLOT_CONTRACT.id, 'task.command');
  assert.equal(TASK_COMMAND_SLOT_CONTRACT.semver, TASK_FACADE_SEMVER);
  assert.deepEqual(TASK_COMMAND_SLOT_CONTRACT.supportedModes, ['single']);
  assert.equal(TASK_COMMAND_SLOT_CONTRACT.timeoutMs, TASK_COMMAND_TIMEOUT_MS);
  assert.equal(TASK_COMMAND_TIMEOUT_MS, 10_000);
});

test('task.query is exactly the specced tagged-union query slot', () => {
  assert.deepEqual(validateSlotContract(TASK_QUERY_SLOT_CONTRACT), []);
  assert.equal(TASK_QUERY_SLOT_CONTRACT.shape, 'query');
  assert.equal(TASK_QUERY_SLOT_CONTRACT.id, 'task.query');
  assert.equal(TASK_QUERY_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(TASK_QUERY_SLOT_CONTRACT.supportedModes, ['single', 'multi']);
  assert.equal(TASK_QUERY_SLOT_CONTRACT.merge, 'tagged-union');
  assert.equal(TASK_QUERY_SLOT_CONTRACT.timeoutMs, TASK_QUERY_TIMEOUT_MS);
  assert.equal(TASK_QUERY_TIMEOUT_MS, 5_000);
  assert.equal(TASK_QUERY_SLOT_CONTRACT.onError, 'fail-open-with-provenance');
});

test('the task facade declares exactly its two slots in spec-table order', () => {
  assert.deepEqual(
    TASK_SLOT_CONTRACTS.map(contract => contract.id),
    ['task.command', 'task.query']
  );
  assert.equal(Object.isFrozen(TASK_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(TASK_COMMAND_SLOT_CONTRACT), true);
  assert.equal(Object.isFrozen(TASK_QUERY_SLOT_CONTRACT), true);
});

test('task slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({
      contracts: [...TASK_SLOT_CONTRACTS],
      slots: unfilledTaskSlots(),
    })
  );
  assertUnfilledTaskSlots(result);
});

test('task slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledTaskSlots() }));
  assertUnfilledTaskSlots(result);
});

test('redeclaring a registered task slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({ contracts: [{ ...TASK_QUERY_SLOT_CONTRACT, timeoutMs: TASK_QUERY_TIMEOUT_MS + 1 }] })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

test('task payload types express the specced command union', () => {
  const commands: TaskCommandInput[] = [
    {
      op: 'create',
      task: { title: 'implement facade', parent: 'bro-s3vw6' },
      actor,
      idempotencyKey: 'create-1',
    },
    {
      op: 'update',
      id: 'bro-camm9',
      patch: { body: null, parent: null, labels: ['facade'] } satisfies TaskPatch,
      baseRevision: 'r1',
      actor,
    },
    { op: 'claim', id: 'bro-camm9', actor },
    { op: 'release', id: 'bro-camm9', actor },
    { op: 'reopen', id: 'bro-camm9', actor },
    { op: 'delete', id: 'bro-camm9', actor },
    { op: 'close', id: 'bro-camm9', resolution: 'done', actor, idempotencyKey: 'close-1' },
    { op: 'comment', id: 'bro-camm9', body: 'note', actor, idempotencyKey: 'comment-1' },
    { op: 'link', link: { from: 'a', to: 'b', type: 'blocks' }, actor },
    { op: 'unlink', link: { from: 'a', to: 'b', type: 'related' }, actor },
  ];
  assert.equal(commands.length, 10);
  assert.equal(commands[0].op, 'create');
});

test('task payload types express the specced query union and result items', () => {
  const queries: TaskQueryInput[] = [
    { op: 'get', id: 'bro-camm9' },
    { op: 'ready', limit: 10 },
    { op: 'ready', actor: 'devin', limit: 10 },
    {
      op: 'list',
      status: ['open', 'in_progress'],
      labels: ['facade'],
      assignee: 'devin',
      limit: 20,
    },
    { op: 'dependencies', id: 'bro-camm9', direction: 'both', depth: 2 },
  ];
  assert.equal(queries.length, 5);
  assert.equal(taskFixture.status, TASK_CREATE_DEFAULTS.status);
  assert.equal(taskFixture.priority, TASK_CREATE_DEFAULTS.priority);
  assert.equal(taskFixture.type, TASK_CREATE_DEFAULTS.type);
  assert.deepEqual(neighborhoodFixture.edges[0], {
    from: 'bro-camm9',
    to: 'bro-s3vw6',
    type: 'parent',
  });
});

type Assignable<Value, Target> = Value extends Target ? true : false;

test('command implementation signatures tie successful payloads to requested operations', () => {
  type BadCommand = () => { status: 'ok'; value: { id: string } };
  const badCommandRejected: Assignable<BadCommand, TaskCommandImplementation> = false;

  type DeleteInput = Extract<TaskCommandInput, { op: 'delete' }>;
  type NonDeleteInput = Exclude<TaskCommandInput, { op: 'delete' }>;
  type DeleteCommand = { op: 'delete'; id: string; actor: typeof actor };
  const deleteInputPresent: Assignable<DeleteCommand, DeleteInput> = true;
  const deleteExcludedFromNonDelete: Assignable<DeleteCommand, NonDeleteInput> = false;
  type NonDeleteOp = Exclude<TaskCommandOp, 'delete'>;
  function commandImpl(input: DeleteInput): TaskCommandImplResult<'delete'>;
  function commandImpl(input: NonDeleteInput): TaskCommandImplResult<NonDeleteOp>;
  function commandImpl(input: TaskCommandInput): TaskCommandImplResult {
    if (input.op === 'delete') return { status: 'ok', value: { id: input.id } };
    return { status: 'ok', value: taskFixture };
  }
  const typedCommand: TaskCommandImplementation = commandImpl;
  const goodCommandAccepted: Assignable<typeof commandImpl, TaskCommandImplementation> = true;

  assert.equal(badCommandRejected, false);
  assert.equal(deleteInputPresent, true);
  assert.equal(deleteExcludedFromNonDelete, false);
  assert.equal(goodCommandAccepted, true);
  assert.equal(typeof typedCommand, 'function');
});

test('query implementation signatures tie successful items to requested operations', () => {
  type BadQuery = () => {
    status: 'ok';
    value: { items: TaskDependencyNeighborhood[] };
  };
  const badQueryRejected: Assignable<BadQuery, TaskQueryImplementation> = false;
  type EmptyDependenciesResult = { status: 'ok'; value: { items: [] } };
  type OneDependenciesResult = {
    status: 'ok';
    value: { items: [TaskDependencyNeighborhood] };
  };
  const emptyDependenciesRejected: Assignable<
    EmptyDependenciesResult,
    TaskQueryImplResult<'dependencies'>
  > = false;
  const oneDependenciesAccepted: Assignable<
    OneDependenciesResult,
    TaskQueryImplResult<'dependencies'>
  > = true;

  type DependenciesInput = Extract<TaskQueryInput, { op: 'dependencies' }>;
  type TaskReadInput = Exclude<TaskQueryInput, { op: 'dependencies' }>;
  function queryImpl(input: DependenciesInput): TaskQueryImplResult<'dependencies'>;
  function queryImpl(input: TaskReadInput): TaskQueryImplResult<'get' | 'ready' | 'list'>;
  function queryImpl(input: TaskQueryInput): TaskQueryImplResult {
    if (input.op === 'dependencies')
      return { status: 'ok', value: { items: [neighborhoodFixture] } };
    return { status: 'ok', value: { items: [taskFixture] } };
  }
  const typedQuery: TaskQueryImplementation = queryImpl;
  const goodQueryAccepted: Assignable<typeof queryImpl, TaskQueryImplementation> = true;

  assert.equal(badQueryRejected, false);
  assert.equal(emptyDependenciesRejected, false);
  assert.equal(oneDependenciesAccepted, true);
  assert.equal(goodQueryAccepted, true);
  assert.equal(typeof typedQuery, 'function');
});

test('create defaults are exactly type task, priority 2, status open, and no labels', () => {
  assert.deepEqual(TASK_CREATE_DEFAULTS, { type: 'task', priority: 2, status: 'open', labels: [] });
});
