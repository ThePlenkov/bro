import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  WORKFLOW_COMMAND_SLOT_CONTRACT,
  WORKFLOW_COMMAND_TIMEOUT_MS,
  WORKFLOW_FACADE_SEMVER,
  WORKFLOW_SLOT_CONTRACTS,
  type WorkflowCommandImplementation,
  type WorkflowCommandImplResult,
  type WorkflowCommandInput,
  type WorkflowInstance,
  type WorkflowTemplate,
} from './workflow-facade.ts';

const actor = { kind: 'agent' as const, id: 'devin' };
const templateFixture: WorkflowTemplate = {
  format: 'bro.workflow/v1',
  name: 'release',
  variables: {
    version: { type: 'string', required: true },
    dryRun: { type: 'boolean', required: false, default: false },
  },
  nodes: [
    { key: 'build', title: 'build {{version}}', dependsOn: [] },
    { key: 'tag', title: 'tag release', dependsOn: ['build'] },
  ],
};
const instanceFixture: WorkflowInstance = {
  id: 'wf-1',
  templateName: 'release',
  templateHash: '0123456789abcdef',
  variables: { version: '1.0.0', dryRun: false },
  status: 'running',
  nodes: [
    {
      key: 'build',
      work: { backend: 'bd', id: 'bro-camm9', kind: 'task' },
      state: 'created',
    },
    { key: 'tag', state: 'pending' },
  ],
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledWorkflowSlots(): NonNullable<SetupResolutionInput['slots']> {
  return {
    'workflow.command': { mode: 'single', active: [] },
  };
}

function assertUnfilledWorkflowSlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['workflow.command'], {
    mode: 'single',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 1);
}

test('workflow.command is exactly the specced single command slot', () => {
  assert.deepEqual(validateSlotContract(WORKFLOW_COMMAND_SLOT_CONTRACT), []);
  assert.equal(WORKFLOW_COMMAND_SLOT_CONTRACT.shape, 'command');
  assert.equal(WORKFLOW_COMMAND_SLOT_CONTRACT.id, 'workflow.command');
  assert.equal(WORKFLOW_COMMAND_SLOT_CONTRACT.semver, WORKFLOW_FACADE_SEMVER);
  assert.equal(WORKFLOW_COMMAND_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(WORKFLOW_COMMAND_SLOT_CONTRACT.supportedModes, ['single']);
  assert.equal(WORKFLOW_COMMAND_SLOT_CONTRACT.timeoutMs, WORKFLOW_COMMAND_TIMEOUT_MS);
  assert.equal(WORKFLOW_COMMAND_TIMEOUT_MS, 30_000);
});

test('the workflow facade declares exactly its one slot in spec-table order', () => {
  assert.deepEqual(
    WORKFLOW_SLOT_CONTRACTS.map(contract => contract.id),
    ['workflow.command']
  );
  assert.equal(Object.isFrozen(WORKFLOW_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(WORKFLOW_COMMAND_SLOT_CONTRACT), true);
});

test('workflow slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({ contracts: [...WORKFLOW_SLOT_CONTRACTS], slots: unfilledWorkflowSlots() })
  );
  assertUnfilledWorkflowSlots(result);
});

test('workflow slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledWorkflowSlots() }));
  assertUnfilledWorkflowSlots(result);
});

test('redeclaring a registered workflow slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({
        contracts: [
          { ...WORKFLOW_COMMAND_SLOT_CONTRACT, timeoutMs: WORKFLOW_COMMAND_TIMEOUT_MS + 1 },
        ],
      })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

test('workflow payload types express the specced command union', () => {
  const commands: WorkflowCommandInput[] = [
    {
      op: 'instantiate',
      template: templateFixture,
      variables: { version: '1.0.0' },
      actor,
      idempotencyKey: 'wf-create-1',
    },
    {
      op: 'instantiate',
      templateRef: 'release-formula',
      variables: { version: '1.0.0' },
      actor,
      idempotencyKey: 'wf-create-2',
    },
    { op: 'status', instance: 'wf-1', actor },
    { op: 'cancel', instance: 'wf-1', actor, reason: 'superseded' },
  ];
  assert.equal(commands.length, 4);
  assert.equal(commands[0].op, 'instantiate');
  assert.equal(templateFixture.format, 'bro.workflow/v1');
  assert.equal(instanceFixture.nodes[0]?.work?.kind, 'task');
  assert.equal(instanceFixture.nodes[1]?.state, 'pending');
});

type Assignable<Value, Target> = Value extends Target ? true : false;

test('instantiate with both or neither template field is not representable in the input type', () => {
  type InstantiateBase = {
    op: 'instantiate';
    variables: Record<string, unknown>;
    actor: typeof actor;
    idempotencyKey: string;
  };
  type Neither = InstantiateBase;
  type Both = InstantiateBase & { template: WorkflowTemplate; templateRef: string };
  type InlineOnly = InstantiateBase & { template: WorkflowTemplate };
  type RefOnly = InstantiateBase & { templateRef: string };
  const neitherRejected: Assignable<Neither, WorkflowCommandInput> = false;
  const bothRejected: Assignable<Both, WorkflowCommandInput> = false;
  const inlineAccepted: Assignable<InlineOnly, WorkflowCommandInput> = true;
  const refAccepted: Assignable<RefOnly, WorkflowCommandInput> = true;
  assert.equal(neitherRejected, false);
  assert.equal(bothRejected, false);
  assert.equal(inlineAccepted, true);
  assert.equal(refAccepted, true);
});

test('command implementation signatures tie successful payloads to requested operations', () => {
  type BadCommand = () => { status: 'ok'; value: { id: string } };
  const badCommandRejected: Assignable<BadCommand, WorkflowCommandImplementation> = false;

  type CancelInput = Extract<WorkflowCommandInput, { op: 'cancel' }>;
  type NonCancelInput = Exclude<WorkflowCommandInput, { op: 'cancel' }>;
  type CancelCommand = { op: 'cancel'; instance: string; actor: typeof actor };
  const cancelInputPresent: Assignable<CancelCommand, CancelInput> = true;
  const cancelExcludedFromOthers: Assignable<CancelCommand, NonCancelInput> = false;
  type PlainInstanceResult = { status: 'ok'; value: WorkflowInstance };
  const instanceAcceptedForCancel: Assignable<
    PlainInstanceResult,
    WorkflowCommandImplResult<'cancel'>
  > = true;

  function commandImpl(input: WorkflowCommandInput): WorkflowCommandImplResult {
    void input;
    return { status: 'ok', value: instanceFixture };
  }
  const typedCommand: WorkflowCommandImplementation = commandImpl;
  const goodCommandAccepted: Assignable<typeof commandImpl, WorkflowCommandImplementation> = true;

  assert.equal(badCommandRejected, false);
  assert.equal(cancelInputPresent, true);
  assert.equal(cancelExcludedFromOthers, false);
  assert.equal(instanceAcceptedForCancel, true);
  assert.equal(goodCommandAccepted, true);
  assert.equal(typeof typedCommand, 'function');
  assert.deepEqual(commandImpl({ op: 'status', instance: 'wf-1', actor }), {
    status: 'ok',
    value: instanceFixture,
  });
});
