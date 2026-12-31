import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DECISION_ROLE_BY_SLOT,
  DECISION_ROLE_SLOT_CONTRACTS,
  DECISION_ROLES,
  validateDecisionRoleDefinition,
  validateDecisionRoleTaxonomy,
  type DecisionSlotId,
} from './decision-roles.ts';
import { validateSlotContract } from './slot-contract.ts';

test('the decision taxonomy is exactly the four specced roles in spec-table order', () => {
  assert.deepEqual(
    DECISION_ROLES.map(row => [
      row.role,
      row.slotId,
      row.contextBudget,
      row.invocation,
      row.fallback,
    ]),
    [
      ['arbiter', 'decide.arbiter', 'hundreds', 'async-precomputed', 'static-priority-table'],
      ['advisor', 'decide.advisor', 'tens-of-thousands', 'manual', 'unavailable'],
      ['scorer', 'decide.scorer', 'medium', 'arena-run', 'deterministic-scoring'],
      ['router', 'decide.router', 'small', 'selection-event', 'mechanical-router-default'],
    ]
  );
  assert.equal(DECISION_ROLES.length, 4);
  assert.equal(new Set(DECISION_ROLES.map(row => row.role)).size, 4);
});

test('every decision role is a valid single-mode BRO-63 query slot', () => {
  assert.equal(DECISION_ROLE_SLOT_CONTRACTS.length, 4);
  for (const contract of DECISION_ROLE_SLOT_CONTRACTS) {
    assert.deepEqual(validateSlotContract(contract), []);
    assert.equal(contract.shape, 'query');
    assert.deepEqual(contract.supportedModes, ['single']);
    assert.equal(DECISION_ROLE_BY_SLOT.get(contract.id as DecisionSlotId)?.contract, contract);
  }
});

test('the shipped taxonomy passes taxonomy validation', () => {
  assert.deepEqual(validateDecisionRoleTaxonomy(DECISION_ROLES), []);
  for (const role of DECISION_ROLES) {
    assert.deepEqual(validateDecisionRoleDefinition(role), []);
  }
});

test('taxonomy validation rejects a fifth role', () => {
  const fifth = {
    ...DECISION_ROLES[0],
    role: 'oracle',
    slotId: 'decide.oracle',
  };
  const issues = validateDecisionRoleTaxonomy([...DECISION_ROLES, fifth]);
  assert.equal(
    issues.some(row => row.message.includes('exactly four')),
    true
  );
  assert.equal(
    issues.some(row => row.message.includes('no fifth role')),
    true
  );
});

test('taxonomy validation rejects duplicate and cardinality-drifted roles', () => {
  const drifted = {
    ...DECISION_ROLES[0],
    cardinality: 'multi',
    contract: {
      ...DECISION_ROLES[0].contract,
      supportedModes: ['single', 'multi'],
    },
  };
  const rows = [...DECISION_ROLES.slice(1), drifted, DECISION_ROLES[1]];
  const issues = validateDecisionRoleTaxonomy(rows);
  assert.equal(
    issues.some(row => row.message.includes('duplicate decision role advisor')),
    true
  );
  assert.equal(
    issues.some(row => row.path.endsWith('cardinality')),
    true
  );
  assert.equal(
    issues.some(row => row.path.endsWith('contract.supportedModes')),
    true
  );
});

test('taxonomy validation requires every specced role and rejects extension keys', () => {
  const missing = validateDecisionRoleTaxonomy(DECISION_ROLES.slice(1));
  assert.equal(
    missing.some(row => row.message.includes('missing decision role arbiter')),
    true
  );
  const extended = { ...DECISION_ROLES[0], owner: 'plugin' };
  const issues = validateDecisionRoleDefinition(extended);
  assert.equal(
    issues.some(row => row.path === 'role.owner'),
    true
  );
});

test('role validation rejects fallback and invocation drift from the spec table', () => {
  const drifted = {
    ...DECISION_ROLES[1],
    invocation: 'async-precomputed',
    fallback: 'static-priority-table',
  };
  const issues = validateDecisionRoleDefinition(drifted);
  assert.equal(
    issues.some(row => row.path === 'role.invocation'),
    true
  );
  assert.equal(
    issues.some(row => row.path === 'role.fallback'),
    true
  );
});

test('role validation rejects compatibility-shim drift in the exact contract', () => {
  const drifted = {
    ...DECISION_ROLES[0],
    contract: { ...DECISION_ROLES[0].contract, shimMajors: [0] },
  };
  assert.equal(
    validateDecisionRoleDefinition(drifted).some(row => row.path === 'role.contract.shimMajors'),
    true
  );
});
