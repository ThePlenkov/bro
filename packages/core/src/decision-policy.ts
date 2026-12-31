/**
 * decision-policy — BRO-68's setup-time scalar legislation projection.
 *
 * The meta-budget ratio and shadow-log rotation bound are operator law, so
 * runtime receives them through `bro.lock` rather than re-evaluating config.
 * The projection is scalar-only: priority ordering remains the separate
 * `bro-68.priorityTable` projection with its own hash and conflict algebra.
 */
import type { BroLock } from './bro-lock.ts';
import { DECISION_META_BUDGET_DEFAULT_RATIO } from './decision-meta-meter.ts';
import { DECISION_SHADOW_LOG_DEFAULT_MAX_BYTES } from './decision-shadow-log.ts';
import { SetupResolutionError } from './setup-error.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const DECISION_POLICY_PROJECTION_KEY = 'bro-68.decisionPolicy';
export const DECISION_POLICY_SCHEMA = 'bro-68.decisionPolicy.v1';

export interface DecisionPolicyProjection {
  schema: typeof DECISION_POLICY_SCHEMA;
  metaBudgetRatio: number;
  shadowLogMaxBytes: number;
}

export interface DecisionPolicyIssue {
  path: string;
  message: string;
}

export class DecisionPolicyError extends SetupResolutionError {
  readonly code = 'decide.policy_invalid';
  readonly issues: readonly DecisionPolicyIssue[];

  constructor(issues: readonly DecisionPolicyIssue[]) {
    super({
      code: 'decide.policy_invalid',
      severity: 'error',
      message:
        `decision policy projection is invalid: ${issues[0]?.path ?? ''} ${issues[0]?.message ?? ''}`.trim(),
      details: { issues: [...issues] },
    });
    this.name = 'DecisionPolicyError';
    this.issues = Object.freeze([...issues]) as DecisionPolicyIssue[];
  }
}

const PROJECTION_KEYS = ['schema', 'metaBudgetRatio', 'shadowLogMaxBytes'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function issue(path: string, message: string): DecisionPolicyIssue {
  return { path, message };
}

function validRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1;
}

function validByteBound(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Validate the closed scalar projection. Empty means exact schema, exact
 *  keys, a ratio in (0,1], and a positive whole-byte rotation bound. */
export function verifyDecisionPolicyProjection(value: unknown): DecisionPolicyIssue[] {
  if (!isObject(value)) return [issue('', 'decision policy projection must be an object')];
  const known = new Set<string>(PROJECTION_KEYS);
  const unknown = Object.keys(value)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key => issue(key, 'is not a decision policy projection field'));
  const scalar = [
    ['schema', value.schema === DECISION_POLICY_SCHEMA, `must be ${DECISION_POLICY_SCHEMA}`],
    ['metaBudgetRatio', validRatio(value.metaBudgetRatio), 'must be a finite ratio in (0, 1]'],
    [
      'shadowLogMaxBytes',
      validByteBound(value.shadowLogMaxBytes),
      'must be a positive safe integer byte bound',
    ],
  ] as const;
  return [
    ...unknown,
    ...scalar.filter(([, ok]) => !ok).map(([key, , message]) => issue(key, message)),
  ];
}

/** Build the locked scalar projection, filling BRO-68's shipped defaults.
 *  There is no wildcard or partial row semantics here: both scalars are
 *  total operator legislation once setup completes. */
export function createDecisionPolicyProjection(
  input: { metaBudgetRatio?: number; shadowLogMaxBytes?: number } = {}
): DecisionPolicyProjection {
  const projection = {
    schema: DECISION_POLICY_SCHEMA as typeof DECISION_POLICY_SCHEMA,
    metaBudgetRatio: input.metaBudgetRatio ?? DECISION_META_BUDGET_DEFAULT_RATIO,
    shadowLogMaxBytes: input.shadowLogMaxBytes ?? DECISION_SHADOW_LOG_DEFAULT_MAX_BYTES,
  };
  const issues = verifyDecisionPolicyProjection(projection);
  if (issues.length > 0) throw new DecisionPolicyError(issues);
  return Object.freeze(projection);
}

/** Parse a locked projection. Runtime and setup share this one validator so
 *  a hand-edited scalar fails loudly instead of silently changing the wall. */
export function parseDecisionPolicyProjection(value: unknown): DecisionPolicyProjection {
  const issues = verifyDecisionPolicyProjection(value);
  if (issues.length > 0) throw new DecisionPolicyError(issues);
  const projection = value as DecisionPolicyProjection;
  return Object.freeze({
    schema: DECISION_POLICY_SCHEMA,
    metaBudgetRatio: projection.metaBudgetRatio,
    shadowLogMaxBytes: projection.shadowLogMaxBytes,
  });
}

/** Choose this setup run's decision-policy output: operator input may carry
 *  an older valid projection forward, while absence receives the shipped
 *  defaults. Malformed input fails through the one canonical parser. */
export function decisionPolicyProjectionOutput(projections: Record<string, unknown>): unknown {
  const projection = Object.getOwnPropertyDescriptor(
    projections,
    DECISION_POLICY_PROJECTION_KEY
  )?.value;
  if (projection === undefined) return createDecisionPolicyProjection();
  return parseDecisionPolicyProjection(projection);
}

/** Read the locked scalar policy, applying the shipped zero-plugin defaults
 *  when an older lock predates this projection. Anything present but malformed
 *  is a setup/runtime integrity failure, never a silently ignored override. */
export function decisionPolicyFromLock(lock: BroLock): DecisionPolicyProjection {
  const projection = Object.getOwnPropertyDescriptor(
    lock.projections,
    DECISION_POLICY_PROJECTION_KEY
  )?.value;
  return projection === undefined
    ? createDecisionPolicyProjection()
    : parseDecisionPolicyProjection(projection);
}
