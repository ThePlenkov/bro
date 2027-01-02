import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  COORDINATE_COMMAND_SLOT_CONTRACT,
  COORDINATE_COMMAND_TIMEOUT_MS,
  COORDINATE_EVENTS_SLOT_CONTRACT,
  COORDINATE_EVENTS_TIMEOUT_MS,
  COORDINATE_FACADE_SEMVER,
  COORDINATE_MIN_STATE_BYTES,
  COORDINATE_SLOT_CONTRACTS,
  type CoordinateCommandImplementation,
  type CoordinateCommandImplResult,
  type CoordinateCommandInput,
  type CoordinateCommandOp,
  type CoordinateEvent,
  type Gate,
  type Lease,
  type MergeLease,
} from './coordinate-facade.ts';

const actor = { kind: 'agent' as const, id: 'devin' };
const gateFixture: Gate = {
  id: 'gate-1',
  kind: 'human',
  target: {},
  status: 'pending',
  createdAt: '2026-12-31T00:00:00Z',
};
const leaseFixture: Lease = {
  key: 'worktree',
  owner: actor,
  token: '1',
  acquiredAt: '2026-12-31T00:00:00Z',
  expiresAt: '2026-12-31T00:00:10Z',
};
const mergeLeaseFixture: MergeLease = { ...leaseFixture, key: 'main', lane: 'main' };
const leaseInspectionFixture = {
  key: leaseFixture.key,
  owner: leaseFixture.owner,
  acquiredAt: leaseFixture.acquiredAt,
  expiresAt: leaseFixture.expiresAt,
  liveness: 'active' as const,
  fencingToken: { redacted: true as const, scheme: 'decimal-monotonic' as const },
};
const eventFixture: CoordinateEvent = {
  type: 'coordinate.gate_changed',
  at: '2026-12-31T00:00:01Z',
  actor,
  objectId: 'gate-1',
  after: gateFixture,
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledCoordinateSlots(): NonNullable<SetupResolutionInput['slots']> {
  return {
    'coordinate.command': { mode: 'single', active: [] },
    'coordinate.events': { mode: 'multi', active: [] },
  };
}

function assertUnfilledCoordinateSlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['coordinate.command'], {
    mode: 'single',
    active: [],
    disabled: [],
  });
  assert.deepEqual(result.lock.slots['coordinate.events'], {
    mode: 'multi',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 2);
}

test('coordinate.command is exactly the specced single command slot', () => {
  assert.deepEqual(validateSlotContract(COORDINATE_COMMAND_SLOT_CONTRACT), []);
  assert.equal(COORDINATE_COMMAND_SLOT_CONTRACT.shape, 'command');
  assert.equal(COORDINATE_COMMAND_SLOT_CONTRACT.id, 'coordinate.command');
  assert.equal(COORDINATE_COMMAND_SLOT_CONTRACT.semver, COORDINATE_FACADE_SEMVER);
  assert.deepEqual(COORDINATE_COMMAND_SLOT_CONTRACT.supportedModes, ['single']);
  assert.equal(COORDINATE_COMMAND_SLOT_CONTRACT.timeoutMs, COORDINATE_COMMAND_TIMEOUT_MS);
  assert.equal(COORDINATE_COMMAND_TIMEOUT_MS, 10_000);
});

test('coordinate.events is exactly the specced observe-only event slot', () => {
  assert.deepEqual(validateSlotContract(COORDINATE_EVENTS_SLOT_CONTRACT), []);
  assert.equal(COORDINATE_EVENTS_SLOT_CONTRACT.shape, 'event');
  assert.equal(COORDINATE_EVENTS_SLOT_CONTRACT.id, 'coordinate.events');
  assert.equal(COORDINATE_EVENTS_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(COORDINATE_EVENTS_SLOT_CONTRACT.supportedModes, ['multi']);
  assert.deepEqual(COORDINATE_EVENTS_SLOT_CONTRACT.phases, ['observe']);
  assert.equal(COORDINATE_EVENTS_SLOT_CONTRACT.maxReentrancyDepth, 0);
  assert.equal(COORDINATE_EVENTS_SLOT_CONTRACT.timeoutMs, COORDINATE_EVENTS_TIMEOUT_MS);
  assert.equal(COORDINATE_EVENTS_TIMEOUT_MS, 2_000);
});

test('the coordinate facade declares exactly its two slots in spec-table order', () => {
  assert.deepEqual(
    COORDINATE_SLOT_CONTRACTS.map(contract => contract.id),
    ['coordinate.command', 'coordinate.events']
  );
  assert.equal(Object.isFrozen(COORDINATE_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(COORDINATE_COMMAND_SLOT_CONTRACT), true);
  assert.equal(Object.isFrozen(COORDINATE_EVENTS_SLOT_CONTRACT), true);
});

test('coordinate slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({ contracts: [...COORDINATE_SLOT_CONTRACTS], slots: unfilledCoordinateSlots() })
  );
  assertUnfilledCoordinateSlots(result);
});

test('coordinate slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledCoordinateSlots() }));
  assertUnfilledCoordinateSlots(result);
});

test('redeclaring a registered coordinate slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({
        contracts: [
          { ...COORDINATE_EVENTS_SLOT_CONTRACT, timeoutMs: COORDINATE_EVENTS_TIMEOUT_MS + 1 },
        ],
      })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

test('coordinate payload types express the specced command union', () => {
  const commands: CoordinateCommandInput[] = [
    { op: 'capabilities' },
    { op: 'gate.create', kind: 'human', target: {}, actor, idempotencyKey: 'gate-1' },
    { op: 'gate.check', id: 'gate-1', actor },
    { op: 'gate.satisfy', id: 'gate-1', actor, reason: 'approved' },
    { op: 'gate.fail', id: 'gate-1', actor },
    { op: 'gate.cancel', id: 'gate-1', actor },
    { op: 'lease.acquire', key: 'worktree', ttlMs: 1_000, actor },
    { op: 'lease.heartbeat', key: 'worktree', token: '1', ttlMs: 1_000, actor },
    { op: 'lease.release', key: 'worktree', token: '1', actor },
    { op: 'lease.reclaim', key: 'worktree', ttlMs: 1_000, evidence: 'expired', actor },
    { op: 'leases.get', key: 'worktree', actor },
    { op: 'leases.list', actor, limit: 10 },
    { op: 'merge.acquire', lane: 'main', ttlMs: 1_000, actor },
    { op: 'merge.heartbeat', lane: 'main', token: '1', ttlMs: 1_000, actor },
    { op: 'merge.release', lane: 'main', token: '1', actor },
    { op: 'state.get', dimension: 'orchestration', key: 'lane', actor },
    {
      op: 'state.create',
      dimension: 'orchestration',
      key: 'lane',
      value: { lane: 'main' },
      actor,
      idempotencyKey: 'state-create-1',
    },
    {
      op: 'state.put',
      dimension: 'orchestration',
      key: 'lane',
      value: { lane: 'main' },
      baseRevision: 'r1',
      actor,
    },
    {
      op: 'state.delete',
      dimension: 'orchestration',
      key: 'lane',
      baseRevision: 'r2',
      actor,
    },
  ];
  assert.equal(commands.length, 19);
  assert.equal(commands[0].op, 'capabilities');
  assert.equal(COORDINATE_MIN_STATE_BYTES, 65_536);
});

type Assignable<Value, Target> = Value extends Target ? true : false;

type InputFor<Op extends CoordinateCommandOp> = Extract<CoordinateCommandInput, { op: Op }>;
type CoordinateCommandHandlers = {
  [Op in CoordinateCommandOp]: (input: InputFor<Op>) => CoordinateCommandImplResult<Op>;
};
const coordinateCommandHandlers: CoordinateCommandHandlers = {
  capabilities: () => ({
    status: 'ok',
    value: { gateKinds: ['human', 'timer', 'task'], maxStateBytes: 65_536 },
  }),
  'gate.create': () => ({ status: 'ok', value: gateFixture }),
  'gate.check': () => ({ status: 'ok', value: gateFixture }),
  'gate.satisfy': () => ({ status: 'ok', value: gateFixture }),
  'gate.fail': () => ({ status: 'ok', value: gateFixture }),
  'gate.cancel': () => ({ status: 'ok', value: gateFixture }),
  'lease.acquire': () => ({ status: 'ok', value: leaseFixture }),
  'lease.heartbeat': () => ({ status: 'ok', value: leaseFixture }),
  'lease.release': input => ({ status: 'ok', value: { key: input.key, released: true } }),
  'lease.reclaim': () => ({ status: 'ok', value: leaseFixture }),
  'leases.get': () => ({ status: 'ok', value: leaseInspectionFixture }),
  'leases.list': () => ({ status: 'ok', value: { leases: [leaseInspectionFixture] } }),
  'merge.acquire': () => ({ status: 'ok', value: mergeLeaseFixture }),
  'merge.heartbeat': () => ({ status: 'ok', value: mergeLeaseFixture }),
  'merge.release': input => ({ status: 'ok', value: { lane: input.lane, released: true } }),
  'state.get': () => ({ status: 'ok', value: { value: null, revision: 'r1' } }),
  'state.create': () => ({ status: 'ok', value: { revision: 'r1' } }),
  'state.put': () => ({ status: 'ok', value: { revision: 'r2' } }),
  'state.delete': () => ({ status: 'ok', value: { revision: 'r3' } }),
};

function coordinateCommandImpl<Input extends CoordinateCommandInput>(
  input: Input
): CoordinateCommandImplResult<Input['op']> {
  const handler = coordinateCommandHandlers[input.op] as unknown as (
    input: Input
  ) => CoordinateCommandImplResult<Input['op']>;
  return handler(input);
}

test('command implementation signatures tie successful payloads to requested operations', () => {
  type BadCommand = () => { status: 'ok'; value: { id: string } };
  const badCommandRejected: Assignable<BadCommand, CoordinateCommandImplementation> = false;

  type ReleaseInput = Extract<CoordinateCommandInput, { op: 'lease.release' }>;
  type NonReleaseInput = Exclude<CoordinateCommandInput, { op: 'lease.release' }>;
  type ReleaseCommand = { op: 'lease.release'; key: string; token: string; actor: typeof actor };
  const releaseInputPresent: Assignable<ReleaseCommand, ReleaseInput> = true;
  const releaseExcludedFromOthers: Assignable<ReleaseCommand, NonReleaseInput> = false;
  type NonReleaseOp = Exclude<CoordinateCommandOp, 'lease.release'>;
  type BroadFallbackCommand = {
    (input: ReleaseInput): CoordinateCommandImplResult<'lease.release'>;
    (input: NonReleaseInput): CoordinateCommandImplResult<NonReleaseOp>;
  };
  const broadFallbackRejected: Assignable<BroadFallbackCommand, CoordinateCommandImplementation> =
    false;
  const gateAsStatePutRejected: Assignable<
    { status: 'ok'; value: Gate },
    CoordinateCommandImplResult<'state.put'>
  > = false;

  const typedCommand: CoordinateCommandImplementation = coordinateCommandImpl;
  const goodCommandAccepted: Assignable<
    typeof coordinateCommandImpl,
    CoordinateCommandImplementation
  > = true;

  assert.equal(badCommandRejected, false);
  assert.equal(releaseInputPresent, true);
  assert.equal(releaseExcludedFromOthers, false);
  assert.equal(broadFallbackRejected, false);
  assert.equal(gateAsStatePutRejected, false);
  assert.equal(goodCommandAccepted, true);
  assert.equal(typeof typedCommand, 'function');
  assert.deepEqual(
    coordinateCommandHandlers['state.put']({
      op: 'state.put',
      dimension: 'orchestration',
      key: 'lane',
      value: null,
      actor,
    }),
    { status: 'ok', value: { revision: 'r2' } }
  );
});

test('coordinate event types express the specced payload shape', () => {
  assert.equal(eventFixture.type, 'coordinate.gate_changed');
  assert.equal(eventFixture.objectId, gateFixture.id);
  assert.equal(eventFixture.after, gateFixture);
});
