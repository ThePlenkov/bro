/**
 * decision-roles — BRO-68's closed four-role decision-model taxonomy.
 *
 * The taxonomy is bootstrap-core law: exactly these four roles exist, each
 * behind one single-cardinality slot. The role rows are data, not dispatch
 * logic, so a fifth role or a changed fallback is a spec revision rather
 * than a plugin behavior. Slot contracts use BRO-63's query shape because
 * every role returns a decision/assessment for a bounded input; the timeout
 * is the bootstrap-core v1 deployment constant, not model policy.
 */
import type { QuerySlotContract } from './slot-contract.ts';
import { immutableMap } from './immutable-map.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { validateSlotContract } from './slot-contract.ts';

export const DECISION_ROLE_SEMVER = '1.0.0';
export const DECISION_ROLE_TIMEOUT_MS = 30_000;

export type DecisionRole = 'arbiter' | 'advisor' | 'scorer' | 'router';
export type DecisionSlotId =
  'decide.arbiter' | 'decide.advisor' | 'decide.scorer' | 'decide.router';
/** Machine-readable normalizations of the spec table's prose budget cells. */
export type DecisionContextBudget = 'hundreds' | 'tens-of-thousands' | 'medium' | 'small';
/** Machine-readable normalizations of the spec table's invocation cells. */
export type DecisionInvocation = 'async-precomputed' | 'manual' | 'arena-run' | 'selection-event';
/** Machine-readable normalizations of the fallback half of the spec table's
 *  cardinality/fallback cells. */
export type DecisionFallback =
  'static-priority-table' | 'unavailable' | 'deterministic-scoring' | 'mechanical-router-default';

export interface DecisionRoleDefinition {
  role: DecisionRole;
  slotId: DecisionSlotId;
  /** The spec-table job statement, verbatim. */
  job: string;
  contextBudget: DecisionContextBudget;
  invocation: DecisionInvocation;
  cardinality: 'single';
  fallback: DecisionFallback;
  contract: QuerySlotContract;
}

export interface DecisionRoleIssue {
  path: string;
  message: string;
}

function contractFor(slotId: DecisionSlotId): QuerySlotContract {
  return Object.freeze({
    shape: 'query',
    id: slotId,
    semver: DECISION_ROLE_SEMVER,
    supportedModes: Object.freeze(['single']) as unknown as QuerySlotContract['supportedModes'],
    merge: 'tagged-union',
    timeoutMs: DECISION_ROLE_TIMEOUT_MS,
    onError: 'fail-open-with-provenance',
  });
}

function defineDecisionRole(row: Omit<DecisionRoleDefinition, 'contract'>): DecisionRoleDefinition {
  return Object.freeze({ ...row, contract: contractFor(row.slotId) });
}

/** The spec-table facts, in spec-table order, with prose cells normalized into closed tokens. */
export const DECISION_ROLES: readonly DecisionRoleDefinition[] = Object.freeze([
  defineDecisionRole({
    role: 'arbiter',
    slotId: 'decide.arbiter',
    job: 'attention allocation: what the agent sees in hooks',
    contextBudget: 'hundreds',
    invocation: 'async-precomputed',
    cardinality: 'single',
    fallback: 'static-priority-table',
  }),
  defineDecisionRole({
    role: 'advisor',
    slotId: 'decide.advisor',
    job: 'expert audit on request',
    contextBudget: 'tens-of-thousands',
    invocation: 'manual',
    cardinality: 'single',
    fallback: 'unavailable',
  }),
  defineDecisionRole({
    role: 'scorer',
    slotId: 'decide.scorer',
    job: 'arena evaluation per rubric',
    contextBudget: 'medium',
    invocation: 'arena-run',
    cardinality: 'single',
    fallback: 'deterministic-scoring',
  }),
  defineDecisionRole({
    role: 'router',
    slotId: 'decide.router',
    job: 'model/agent/skill/plugin selection',
    contextBudget: 'small',
    invocation: 'selection-event',
    cardinality: 'single',
    fallback: 'mechanical-router-default',
  }),
]);

export const DECISION_ROLE_SLOT_CONTRACTS: readonly QuerySlotContract[] = Object.freeze(
  DECISION_ROLES.map(row => row.contract)
);

export const DECISION_ROLE_BY_SLOT: ReadonlyMap<DecisionSlotId, DecisionRoleDefinition> =
  immutableMap(DECISION_ROLES.map(row => [row.slotId, row] as const));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(path: string, message: string): DecisionRoleIssue {
  return { path, message };
}

function unknownKeyIssues(
  row: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): DecisionRoleIssue[] {
  const known = new Set(allowed);
  return Object.keys(row)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue(`${path}.${key}`, 'is not part of the closed BRO-68 role taxonomy'));
}

const ROLE_KEYS = [
  'role',
  'slotId',
  'job',
  'contextBudget',
  'invocation',
  'cardinality',
  'fallback',
  'contract',
] as const;

const CONTRACT_KEYS = [
  'shape',
  'id',
  'semver',
  'supportedModes',
  'shimMajors',
  'merge',
  'timeoutMs',
  'onError',
] as const;

function validateScalars(
  row: Record<string, unknown>,
  expected: DecisionRoleDefinition,
  path: string
): DecisionRoleIssue[] {
  const scalarRules = [
    ['role', expected.role, (row: Record<string, unknown>) => row.role],
    ['slotId', expected.slotId, (row: Record<string, unknown>) => row.slotId],
    ['job', expected.job, (row: Record<string, unknown>) => row.job],
    ['contextBudget', expected.contextBudget, (row: Record<string, unknown>) => row.contextBudget],
    ['invocation', expected.invocation, (row: Record<string, unknown>) => row.invocation],
    ['cardinality', expected.cardinality, (row: Record<string, unknown>) => row.cardinality],
    ['fallback', expected.fallback, (row: Record<string, unknown>) => row.fallback],
  ] as const;
  return scalarRules
    .filter(([, want, read]) => read(row) !== want)
    .map(([key, want]) => issue(`${path}.${key}`, `must be exactly ${JSON.stringify(want)}`));
}

function validateRoleContract(
  value: unknown,
  expected: DecisionRoleDefinition,
  path: string
): DecisionRoleIssue[] {
  const contractIssues = validateSlotContract(value).map(row =>
    issue(`${path}.contract.${row.path}`, row.message)
  );
  if (!isObject(value)) return contractIssues;
  const unknownKeys = unknownKeyIssues(value, CONTRACT_KEYS, `${path}.contract`);
  const expectedContract = expected.contract;
  const scalarRules = [
    ['shape', expectedContract.shape, (row: Record<string, unknown>) => row.shape],
    ['id', expectedContract.id, (row: Record<string, unknown>) => row.id],
    ['semver', expectedContract.semver, (row: Record<string, unknown>) => row.semver],
    ['merge', expectedContract.merge, (row: Record<string, unknown>) => row.merge],
    ['timeoutMs', expectedContract.timeoutMs, (row: Record<string, unknown>) => row.timeoutMs],
    ['onError', expectedContract.onError, (row: Record<string, unknown>) => row.onError],
  ] as const;
  const mismatches = scalarRules
    .filter(([, want, read]) => read(value) !== want)
    .map(([key, want]) =>
      issue(`${path}.contract.${key}`, `must be exactly ${JSON.stringify(want)}`)
    );
  const modes = value.supportedModes;
  const modeIssue =
    Array.isArray(modes) && modes.length === 1 && modes[0] === 'single'
      ? []
      : [issue(`${path}.contract.supportedModes`, 'must be exactly ["single"]')];
  const shimIssue =
    value.shimMajors === undefined
      ? []
      : [issue(`${path}.contract.shimMajors`, 'must be absent for BRO-68 v1 contracts')];
  return [...contractIssues, ...unknownKeys, ...mismatches, ...modeIssue, ...shimIssue];
}

/** Validate one taxonomy row against the closed role law. This is not a
 *  plugin extension point: role facts may not be amended by config. */
export function validateDecisionRoleDefinition(value: unknown): DecisionRoleIssue[] {
  if (!isObject(value)) return [issue('', 'role definition must be an object')];
  const expected = DECISION_ROLES.find(row => row.role === value.role);
  if (expected === undefined) {
    return [issue('role', 'must be one of arbiter | advisor | scorer | router — no fifth role')];
  }
  return [
    ...unknownKeyIssues(value, ROLE_KEYS, 'role'),
    ...validateScalars(value, expected, 'role'),
    ...validateRoleContract(value.contract, expected, 'role'),
  ];
}

function duplicateRoles(rows: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    if (!isObject(row) || typeof row.role !== 'string') continue;
    if (seen.has(row.role)) duplicates.add(row.role);
    seen.add(row.role);
  }
  return [...duplicates].sort(comparePathBytes);
}

/** Validate a complete taxonomy declaration: exactly four rows, one per
 *  specced role, with no fifth role and no cardinality/fallback drift. */
export function validateDecisionRoleTaxonomy(value: unknown): DecisionRoleIssue[] {
  if (!Array.isArray(value)) return [issue('', 'taxonomy must be an array of exactly four roles')];
  const issues: DecisionRoleIssue[] = [];
  if (value.length !== DECISION_ROLES.length) {
    issues.push(issue('', 'taxonomy must contain exactly four roles'));
  }
  for (const role of duplicateRoles(value)) {
    issues.push(issue('role', `duplicate decision role ${role}`));
  }
  for (const expected of DECISION_ROLES) {
    if (!value.some(row => isObject(row) && row.role === expected.role)) {
      issues.push(issue('role', `missing decision role ${expected.role}`));
    }
  }
  value.forEach((row, index) => {
    issues.push(
      ...validateDecisionRoleDefinition(row).map(rowIssue => ({
        path: `[${index}]${rowIssue.path === '' ? '' : `.${rowIssue.path}`}`,
        message: rowIssue.message,
      }))
    );
  });
  return issues;
}
