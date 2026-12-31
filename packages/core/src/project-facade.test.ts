import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  PROJECT_FACADE_SEMVER,
  PROJECT_QUERY_SLOT_CONTRACT,
  PROJECT_QUERY_TIMEOUT_MS,
  PROJECT_SLOT_CONTRACTS,
  type BlockedAnalysis,
  type ProjectGraph,
  type ProjectNode,
  type ProjectQueryImplementation,
  type ProjectQueryImplResult,
  type ProjectQueryInput,
  type Rollup,
} from './project-facade.ts';

const rollupFixture: Rollup = { total: 3, closed: 1, inProgress: 1, blocked: 1 };
const nodeFixture: ProjectNode = { taskId: 'bro-q52lj', children: [], rollup: rollupFixture };
const graphFixture: ProjectGraph = {
  nodes: ['bro-q52lj', 'bro-camm9'],
  edges: [{ from: 'bro-q52lj', to: 'bro-camm9', type: 'parent' }],
  cycles: [],
};
const blockedFixture: BlockedAnalysis = {
  blocked: [{ taskId: 'bro-camm9', blockedBy: ['bro-q52lj'] }],
  actionable: ['bro-q52lj'],
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledProjectSlots(): NonNullable<SetupResolutionInput['slots']> {
  return { 'project.query': { mode: 'multi', active: [] } };
}

function assertUnfilledProjectSlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['project.query'], {
    mode: 'multi',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 1);
}

test('project.query is exactly the specced tagged-union query slot', () => {
  assert.deepEqual(validateSlotContract(PROJECT_QUERY_SLOT_CONTRACT), []);
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.shape, 'query');
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.id, 'project.query');
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.semver, PROJECT_FACADE_SEMVER);
  assert.deepEqual(PROJECT_QUERY_SLOT_CONTRACT.supportedModes, ['single', 'multi']);
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.merge, 'tagged-union');
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.timeoutMs, PROJECT_QUERY_TIMEOUT_MS);
  assert.equal(PROJECT_QUERY_TIMEOUT_MS, 5_000);
  assert.equal(PROJECT_QUERY_SLOT_CONTRACT.onError, 'fail-open-with-provenance');
});

test('the project facade declares exactly its one slot in spec-table order', () => {
  assert.deepEqual(
    PROJECT_SLOT_CONTRACTS.map(contract => contract.id),
    ['project.query']
  );
  assert.equal(Object.isFrozen(PROJECT_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(PROJECT_QUERY_SLOT_CONTRACT), true);
});

test('project slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({ contracts: [...PROJECT_SLOT_CONTRACTS], slots: unfilledProjectSlots() })
  );
  assertUnfilledProjectSlots(result);
});

test('project slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledProjectSlots() }));
  assertUnfilledProjectSlots(result);
});

test('redeclaring a registered project slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({
        contracts: [{ ...PROJECT_QUERY_SLOT_CONTRACT, timeoutMs: PROJECT_QUERY_TIMEOUT_MS + 1 }],
      })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

test('project payload types express the specced query union and result items', () => {
  const queries: ProjectQueryInput[] = [
    { op: 'tree' },
    { op: 'tree', root: 'bro-q52lj', depth: 2 },
    { op: 'rollup', root: 'bro-q52lj' },
    { op: 'graph' },
    { op: 'graph', root: 'bro-q52lj' },
    { op: 'graph', ids: ['bro-q52lj', 'bro-camm9'] },
    { op: 'blocked' },
    { op: 'blocked', root: 'bro-q52lj' },
  ];
  assert.equal(queries.length, 8);
  type GraphInput = Extract<ProjectQueryInput, { op: 'graph' }>;
  type BothSelectors = { op: 'graph'; root: string; ids: string[] };
  const bothSelectorsRejected: Assignable<BothSelectors, GraphInput> = false;
  assert.equal(bothSelectorsRejected, false);
  assert.equal(nodeFixture.rollup.total, rollupFixture.total);
  assert.equal(graphFixture.cycles.length, 0);
  assert.deepEqual(blockedFixture.actionable, ['bro-q52lj']);
});

type Assignable<Value, Target> = Value extends Target ? true : false;

test('query implementation signatures tie successful items to requested operations', () => {
  type BadQuery = () => { status: 'ok'; value: { items: Rollup[] } };
  const badQueryRejected: Assignable<BadQuery, ProjectQueryImplementation> = false;
  type EmptyRollupResult = { status: 'ok'; value: { items: [] } };
  type OneRollupResult = { status: 'ok'; value: { items: [Rollup] } };
  const emptyRollupRejected: Assignable<
    EmptyRollupResult,
    ProjectQueryImplResult<'rollup'>
  > = false;
  const oneRollupAccepted: Assignable<OneRollupResult, ProjectQueryImplResult<'rollup'>> = true;

  type TreeInput = Extract<ProjectQueryInput, { op: 'tree' }>;
  type RollupInput = Extract<ProjectQueryInput, { op: 'rollup' }>;
  type GraphInput = Extract<ProjectQueryInput, { op: 'graph' }>;
  type BlockedInput = Extract<ProjectQueryInput, { op: 'blocked' }>;
  type NonTreeInput = Exclude<ProjectQueryInput, { op: 'tree' }>;
  type NonTreeOp = Exclude<ProjectQueryInput['op'], 'tree'>;
  type BroadFallbackQuery = {
    (input: TreeInput): ProjectQueryImplResult<'tree'>;
    (input: NonTreeInput): ProjectQueryImplResult<NonTreeOp>;
  };
  const broadFallbackRejected: Assignable<BroadFallbackQuery, ProjectQueryImplementation> = false;
  function queryImpl(input: TreeInput): ProjectQueryImplResult<'tree'>;
  function queryImpl(input: RollupInput): ProjectQueryImplResult<'rollup'>;
  function queryImpl(input: GraphInput): ProjectQueryImplResult<'graph'>;
  function queryImpl(input: BlockedInput): ProjectQueryImplResult<'blocked'>;
  function queryImpl(input: ProjectQueryInput): ProjectQueryImplResult {
    if (input.op === 'tree') return { status: 'ok', value: { items: [nodeFixture] } };
    if (input.op === 'rollup') return { status: 'ok', value: { items: [rollupFixture] } };
    if (input.op === 'graph') return { status: 'ok', value: { items: [graphFixture] } };
    return { status: 'ok', value: { items: [blockedFixture] } };
  }
  const typedQuery: ProjectQueryImplementation = queryImpl;
  const goodQueryAccepted: Assignable<typeof queryImpl, ProjectQueryImplementation> = true;

  assert.equal(badQueryRejected, false);
  assert.equal(broadFallbackRejected, false);
  assert.equal(emptyRollupRejected, false);
  assert.equal(oneRollupAccepted, true);
  assert.equal(goodQueryAccepted, true);
  assert.equal(typeof typedQuery, 'function');
});
