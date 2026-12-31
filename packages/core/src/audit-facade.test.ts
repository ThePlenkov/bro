import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBroLock, SetupResolutionError, type SetupResolutionInput } from './resolution.ts';
import { validateSlotContract } from './slot-contract.ts';
import {
  AUDIT_FACADE_SEMVER,
  AUDIT_QUERY_SLOT_CONTRACT,
  AUDIT_QUERY_TIMEOUT_MS,
  AUDIT_SLOT_CONTRACTS,
  type AuditEvent,
  type AuditQueryImplementation,
  type AuditQueryImplResult,
  type AuditQueryInput,
} from './audit-facade.ts';

const actor = { kind: 'agent' as const, id: 'devin' };
const eventFixture: AuditEvent = {
  id: 'evt-1',
  at: '2026-12-31T00:00:00Z',
  sequence: 1,
  actor,
  action: 'task.close',
  object: { kind: 'task', id: 'bro-camm9' },
  details: { before: { status: 'open' }, after: { status: 'closed' }, reason: 'done' },
  nativeEventId: 'bd-evt-9',
};

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function unfilledAuditSlots(): NonNullable<SetupResolutionInput['slots']> {
  return {
    'audit.query': { mode: 'multi', active: [] },
  };
}

function assertUnfilledAuditSlots(result: ReturnType<typeof resolveBroLock>): void {
  assert.deepEqual(result.lock.slots['audit.query'], {
    mode: 'multi',
    active: [],
    disabled: [],
  });
  assert.equal(result.summary.slotsUnfilled, 1);
}

test('audit.query is exactly the specced tagged-union fan-out query slot', () => {
  assert.deepEqual(validateSlotContract(AUDIT_QUERY_SLOT_CONTRACT), []);
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.shape, 'query');
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.id, 'audit.query');
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.semver, AUDIT_FACADE_SEMVER);
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.semver, '1.0.0');
  assert.deepEqual(AUDIT_QUERY_SLOT_CONTRACT.supportedModes, ['single', 'multi']);
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.merge, 'tagged-union');
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.timeoutMs, AUDIT_QUERY_TIMEOUT_MS);
  assert.equal(AUDIT_QUERY_TIMEOUT_MS, 5_000);
  assert.equal(AUDIT_QUERY_SLOT_CONTRACT.onError, 'fail-open-with-provenance');
});

test('the audit facade declares exactly its one slot in spec-table order', () => {
  assert.deepEqual(
    AUDIT_SLOT_CONTRACTS.map(contract => contract.id),
    ['audit.query']
  );
  assert.equal(Object.isFrozen(AUDIT_SLOT_CONTRACTS), true);
  assert.equal(Object.isFrozen(AUDIT_QUERY_SLOT_CONTRACT), true);
});

test('audit slots are registered resolution contracts; exact declarations dedupe and unfilled is legal', () => {
  const result = resolveBroLock(
    input({ contracts: [...AUDIT_SLOT_CONTRACTS], slots: unfilledAuditSlots() })
  );
  assertUnfilledAuditSlots(result);
});

test('audit slots resolve from the core catalog without host redeclaration', () => {
  const result = resolveBroLock(input({ contracts: [], slots: unfilledAuditSlots() }));
  assertUnfilledAuditSlots(result);
});

test('redeclaring a registered audit slot with different facts fails as duplicate slot law', () => {
  let code = '';
  try {
    resolveBroLock(
      input({
        contracts: [{ ...AUDIT_QUERY_SLOT_CONTRACT, timeoutMs: AUDIT_QUERY_TIMEOUT_MS + 1 }],
      })
    );
  } catch (error) {
    assert.ok(error instanceof SetupResolutionError);
    code = error.diagnostics[0]?.code ?? '';
  }
  assert.equal(code, 'contract.duplicate_slot');
});

test('audit payload types express the specced query union', () => {
  const queries: AuditQueryInput[] = [
    { op: 'tail', limit: 20 },
    {
      op: 'tail',
      since: '2026-12-31T00:00:00Z',
      until: '2027-01-01T00:00:00Z',
      actions: ['task.close'],
      objectKind: 'task',
      objectId: 'bro-camm9',
      limit: 20,
    },
    { op: 'history', objectKind: 'task', objectId: 'bro-camm9', limit: 10 },
    { op: 'provenance', objectKind: 'workflow', objectId: 'wf-1', limit: 10 },
  ];
  assert.equal(queries.length, 4);
  assert.equal(eventFixture.action, 'task.close');
  assert.equal(eventFixture.object.kind, 'task');
});

type Assignable<Value, Target> = Value extends Target ? true : false;

test('query implementation yields audit event items for every operation', () => {
  type BadQuery = () => { status: 'ok'; value: { items: Array<{ id: string }> } };
  const badQueryRejected: Assignable<BadQuery, AuditQueryImplementation> = false;
  type EmptyResult = { status: 'ok'; value: { items: [] } };
  const emptyAccepted: Assignable<EmptyResult, AuditQueryImplResult> = true;

  function queryImpl(input: AuditQueryInput): AuditQueryImplResult {
    void input;
    return { status: 'ok', value: { items: [eventFixture] } };
  }
  const typedQuery: AuditQueryImplementation = queryImpl;
  const goodQueryAccepted: Assignable<typeof queryImpl, AuditQueryImplementation> = true;

  assert.equal(badQueryRejected, false);
  assert.equal(emptyAccepted, true);
  assert.equal(goodQueryAccepted, true);
  assert.equal(typeof typedQuery, 'function');
  assert.deepEqual(queryImpl({ op: 'tail', limit: 1 }), {
    status: 'ok',
    value: { items: [eventFixture] },
  });
});
