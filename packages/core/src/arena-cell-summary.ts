/** arena-cell-summary — per-cell repetition accounting and numeric dispersion.
 *
 *  This is descriptive evidence plumbing, not a statistical decision rule and
 *  not BRO-20 metric ownership. Callers supply already-normalized numeric
 *  metric values; `null` or absence means unknown and is never rewritten as
 *  zero. Aggregation is keyed strictly by one planned cell, so task, model,
 *  adapter implementation, host image, network policy, environment class, and
 *  arm are never pooled.
 */
import { z } from 'zod';
import {
  type ArenaArm,
  type ArenaIssue,
  type ArenaScoreGrounding,
  type ArenaTerminalClass,
  ARENA_ARMS,
  ARENA_SCORE_GROUNDINGS,
  ARENA_TERMINAL_CLASSES,
  arenaTerminalGroundingProblem,
  isArenaSlug,
} from './arena-manifest.ts';
import type { ArenaRepetitionPlan } from './arena-repetition.ts';
import type { ArenaRunScore } from './arena-scoring.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export type ArenaCellSummaryErrorCode = 'arena.cell_summary_invalid';

export class ArenaCellSummaryError extends Error {
  readonly code: ArenaCellSummaryErrorCode;
  readonly issues: readonly ArenaIssue[];

  constructor(code: ArenaCellSummaryErrorCode, message: string, issues: readonly ArenaIssue[]) {
    super(message);
    this.name = 'ArenaCellSummaryError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function summaryIssue(path: string, message: string): ArenaIssue {
  return { path, message };
}

function compareIssues(left: ArenaIssue, right: ArenaIssue): number {
  const path = comparePathBytes(left.path, right.path);
  return path !== 0 ? path : comparePathBytes(left.message, right.message);
}

function zodIssues(error: z.ZodError): ArenaIssue[] {
  return error.issues
    .map(row => summaryIssue(row.path.map(part => String(part)).join('.'), row.message))
    .sort(compareIssues);
}

function invalidSummary(issues: readonly ArenaIssue[]): never {
  const first = issues.at(0);
  throw new ArenaCellSummaryError(
    'arena.cell_summary_invalid',
    `arena cell summary input is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    issues
  );
}

const metricValueSchema = z
  .record(z.string(), z.union([z.number(), z.null()]))
  .refine(
    value =>
      Object.entries(value).every(
        ([key, item]) =>
          key.length > 0 && wellFormedString(key) && (item === null || Number.isFinite(item))
      ),
    'metric names must be non-empty well-formed strings and values must be finite numbers or null'
  );

/** One terminal measurement row after BRO-70 scoring. `metrics` is the
 *  caller's normalized metric projection; missing keys and nulls both mean
 *  unknown. Invalid noncompletions may carry raw sidecar metrics, but they
 *  are excluded from valid dispersion by construction. */
export const arenaCellMeasurementSchema = z.strictObject({
  runId: z.string().refine(isArenaSlug, 'must be a lowercase dashed run id'),
  cellId: z.string().refine(isArenaSlug, 'must be a lowercase dashed cell id'),
  repeat: z.number().int().min(1),
  arm: z.enum(ARENA_ARMS),
  terminalClass: z.enum(ARENA_TERMINAL_CLASSES),
  outcome: z.enum(['pass', 'partial', 'fail']).nullable(),
  validRepetition: z.boolean(),
  verificationGrounded: z.boolean(),
  grounding: z.enum(ARENA_SCORE_GROUNDINGS),
  metrics: metricValueSchema,
});

export type ArenaCellMeasurement = z.infer<typeof arenaCellMeasurementSchema>;

/** Canonical scorer-to-measurement projection. Keeping this projection in
 *  core prevents a future runner from dropping grounding provenance while
 *  copying terminal outcome fields into the repetition matrix. */
export function arenaCellMeasurementFromScore(input: {
  run: Pick<ArenaRepetitionPlan['runs'][number], 'runId' | 'cellId' | 'repeat' | 'arm'>;
  score: Pick<
    ArenaRunScore,
    'terminalClass' | 'outcome' | 'validRepetition' | 'verificationGrounded' | 'grounding'
  >;
  metrics?: Record<string, number | null>;
}): ArenaCellMeasurement {
  const candidate = {
    runId: input.run.runId,
    cellId: input.run.cellId,
    repeat: input.run.repeat,
    arm: input.run.arm,
    terminalClass: input.score.terminalClass,
    outcome: input.score.outcome,
    validRepetition: input.score.validRepetition,
    verificationGrounded: input.score.verificationGrounded,
    grounding: input.score.grounding,
    metrics: input.metrics ?? {},
  };
  const parsed = arenaCellMeasurementSchema.safeParse(candidate);
  if (!parsed.success) invalidSummary(zodIssues(parsed.error));
  const issues = measurementCrossIssues(parsed.data, 0);
  if (issues.length > 0) invalidSummary(issues.sort(compareIssues));
  return parsed.data;
}

export interface ArenaNumericDispersion {
  count: number;
  unknownCount: number;
  median: number | null;
  interquartileRange: number | null;
  minimum: number | null;
  maximum: number | null;
  mean: number | null;
  /** population variance of the valid finite values. */
  variance: number | null;
  standardDeviation: number | null;
}

function quantile(sorted: readonly number[], fraction: number): number {
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted.at(lower);
  const upperValue = sorted.at(upper);
  if (lowerValue === undefined || upperValue === undefined) {
    throw new TypeError('quantile input must be non-empty');
  }
  const weight = position - lower;
  return lowerValue * (1 - weight) + upperValue * weight;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

interface ScaledMoments {
  mean: number | null;
  variance: number | null;
  standardDeviation: number | null;
}

/** Mean/variance through a magnitude scale so finite inputs do not overflow
 *  their own sum. If the true moment itself is outside the finite double
 *  range, the field is unknown (`null`) rather than an Infinity/NaN artifact
 *  that JSON would silently rewrite. */
function scaledMoments(values: readonly number[]): ScaledMoments {
  const scale = values.reduce((largest, value) => Math.max(largest, Math.abs(value)), 0);
  if (scale === 0) return { mean: 0, variance: 0, standardDeviation: 0 };
  const scaled = values.map(value => value / scale);
  const scaledMean = scaled.reduce((sum, value) => sum + value, 0) / scaled.length;
  const scaledVariance =
    scaled.reduce((sum, value) => sum + (value - scaledMean) ** 2, 0) / scaled.length;
  return {
    mean: finiteOrNull(scaledMean * scale),
    variance: finiteOrNull(scaledVariance * scale * scale),
    standardDeviation: finiteOrNull(Math.sqrt(scaledVariance) * scale),
  };
}

function validDispersionInput(valuesInput: readonly number[], unknownCount: number): boolean {
  return (
    valuesInput.every(value => Number.isFinite(value)) &&
    Number.isInteger(unknownCount) &&
    unknownCount >= 0
  );
}

/** Deterministic descriptive dispersion. Quartiles use linear interpolation
 *  over the sorted finite values; variance is population variance because the
 *  repetitions being summarized are the complete planned cell population, not
 *  a sample correction for a larger population. Empty input stays unknown. */
export function arenaNumericDispersion(
  valuesInput: readonly number[],
  unknownCount = 0
): ArenaNumericDispersion {
  if (!validDispersionInput(valuesInput, unknownCount)) {
    throw new TypeError('dispersion values must be finite and unknownCount a non-negative integer');
  }
  const values = [...valuesInput].sort((left, right) => left - right);
  if (values.length === 0) {
    return {
      count: 0,
      unknownCount,
      median: null,
      interquartileRange: null,
      minimum: null,
      maximum: null,
      mean: null,
      variance: null,
      standardDeviation: null,
    };
  }
  const moments = scaledMoments(values);
  const q1 = quantile(values, 0.25);
  const q3 = quantile(values, 0.75);
  return {
    count: values.length,
    unknownCount,
    median: quantile(values, 0.5),
    interquartileRange: finiteOrNull(q3 - q1),
    minimum: values.at(0) ?? null,
    maximum: values.at(-1) ?? null,
    mean: moments.mean,
    variance: moments.variance,
    standardDeviation: moments.standardDeviation,
  };
}

export interface ArenaOutcomeCounts {
  pass: number;
  partial: number;
  fail: number;
  none: number;
}

export interface ArenaCellSummary {
  cellId: string;
  plannedRepetitions: number;
  completedRepetitions: number;
  validRepetitions: number;
  verificationGroundedRepetitions: number;
  infrastructureErrors: number;
  terminalCounts: Record<ArenaTerminalClass, number>;
  outcomeCounts: ArenaOutcomeCounts;
  groundingCounts: Record<ArenaScoreGrounding, number>;
  metrics: Record<string, ArenaNumericDispersion>;
}

interface MeasurementRule {
  field: 'validRepetition' | 'outcome' | 'terminalClass';
  message: string;
  applies: (row: ArenaCellMeasurement) => boolean;
}

function isScoredTerminal(row: ArenaCellMeasurement): boolean {
  return row.terminalClass === 'completed' || row.terminalClass === 'timeout';
}

const MEASUREMENT_RULES: readonly MeasurementRule[] = Object.freeze([
  {
    field: 'validRepetition',
    message: 'completed is by definition a valid repetition',
    applies: row => row.terminalClass === 'completed' && !row.validRepetition,
  },
  {
    field: 'validRepetition',
    message: 'timeout is a valid protocol-scored failure',
    applies: row => row.terminalClass === 'timeout' && !row.validRepetition,
  },
  {
    field: 'outcome',
    message: 'a valid repetition requires an exact outcome',
    applies: row => row.validRepetition && row.outcome === null,
  },
  {
    field: 'outcome',
    message: 'an invalid noncompletion cannot carry an outcome',
    applies: row => !row.validRepetition && row.outcome !== null,
  },
  {
    field: 'terminalClass',
    message: 'abort and infrastructure errors are noncompletions',
    applies: row => !isScoredTerminal(row) && row.validRepetition,
  },
  {
    field: 'outcome',
    message: 'timeout is scored fail without verification',
    applies: row => row.terminalClass === 'timeout' && row.outcome !== 'fail',
  },
]);

function measurementCrossIssues(row: ArenaCellMeasurement, index: number): ArenaIssue[] {
  const issues = MEASUREMENT_RULES.filter(rule => rule.applies(row)).map(rule =>
    summaryIssue(`rows.${index}.${rule.field}`, rule.message)
  );
  const groundingProblem = arenaTerminalGroundingProblem({
    terminalClass: row.terminalClass,
    grounding: row.grounding,
    verificationGrounded: row.verificationGrounded,
  });
  if (groundingProblem !== null) {
    issues.push(summaryIssue(`rows.${index}.grounding`, groundingProblem));
  }
  return issues;
}

function parseMeasurements(value: unknown): ArenaCellMeasurement[] {
  const parsed = z.array(arenaCellMeasurementSchema).safeParse(value);
  if (!parsed.success) invalidSummary(zodIssues(parsed.error));
  const runIdCounts = new Map<string, number>();
  for (const row of parsed.data) runIdCounts.set(row.runId, (runIdCounts.get(row.runId) ?? 0) + 1);
  const duplicateRunIds = new Set(
    [...runIdCounts.entries()].filter(([, count]) => count > 1).map(([runId]) => runId)
  );
  const issues = [
    ...parsed.data.flatMap((row, index) => measurementCrossIssues(row, index)),
    ...parsed.data.flatMap((row, index) =>
      duplicateRunIds.has(row.runId)
        ? [summaryIssue(`rows.${index}.runId`, `duplicate measurement for ${row.runId}`)]
        : []
    ),
  ];
  const sorted = issues.sort(compareIssues);
  if (sorted.length > 0) invalidSummary(sorted);
  return parsed.data;
}

function emptyTerminalCounts(): Record<ArenaTerminalClass, number> {
  return Object.fromEntries(ARENA_TERMINAL_CLASSES.map(row => [row, 0])) as Record<
    ArenaTerminalClass,
    number
  >;
}

function plannedRunLookup(
  plan: ArenaRepetitionPlan
): Map<string, { cellId: string; repeat: number; arm: ArenaArm }> {
  return new Map(
    plan.runs.map(run => [run.runId, { cellId: run.cellId, repeat: run.repeat, arm: run.arm }])
  );
}

function measurementPlanIssues(
  rows: readonly ArenaCellMeasurement[],
  plan: ArenaRepetitionPlan
): ArenaIssue[] {
  const plannedCells = new Set(plan.cells.map(row => row.cellId));
  const plannedRuns = plannedRunLookup(plan);
  return rows.flatMap((row, index) => {
    const planned = plannedRuns.get(row.runId);
    return [
      ...(!plannedCells.has(row.cellId)
        ? [summaryIssue(`rows.${index}.cellId`, 'measurement names no planned cell')]
        : []),
      ...(planned === undefined
        ? [summaryIssue(`rows.${index}.runId`, 'measurement names no planned run')]
        : []),
      ...(planned !== undefined &&
      (planned.cellId !== row.cellId || planned.repeat !== row.repeat || planned.arm !== row.arm)
        ? [summaryIssue(`rows.${index}`, 'measurement identity does not match the planned run')]
        : []),
    ];
  });
}

function emptyGroundingCounts(): Record<ArenaScoreGrounding, number> {
  return { verification: 0, judge: 0, 'protocol-timeout': 0, none: 0 };
}

function outcomeCounts(rows: readonly ArenaCellMeasurement[]): ArenaOutcomeCounts {
  const counts: ArenaOutcomeCounts = { pass: 0, partial: 0, fail: 0, none: 0 };
  for (const row of rows) counts[row.outcome ?? 'none'] += 1;
  return counts;
}

function metricKeys(rows: readonly ArenaCellMeasurement[]): string[] {
  return [...new Set(rows.flatMap(row => Object.keys(row.metrics)))].sort(comparePathBytes);
}

function metricValue(row: ArenaCellMeasurement, key: string): number | null | undefined {
  return Object.entries(row.metrics).find(([name]) => name === key)?.[1];
}

function metricSummaries(
  rows: readonly ArenaCellMeasurement[]
): Record<string, ArenaNumericDispersion> {
  const valid = rows.filter(row => row.validRepetition);
  return Object.fromEntries(
    metricKeys(rows).map(key => {
      const values = valid.flatMap(row => {
        const value = metricValue(row, key);
        return typeof value === 'number' ? [value] : [];
      });
      const unknownCount = valid.length - values.length;
      return [key, arenaNumericDispersion(values, unknownCount)];
    })
  );
}

function summarizeOneCell(
  plan: ArenaRepetitionPlan,
  cellId: string,
  rows: readonly ArenaCellMeasurement[]
): ArenaCellSummary {
  const terminalCounts = emptyTerminalCounts();
  const groundingCounts = emptyGroundingCounts();
  for (const row of rows) {
    terminalCounts[row.terminalClass] += 1;
    groundingCounts[row.grounding] += 1;
  }
  return {
    cellId,
    plannedRepetitions: plan.repetitionsPerCell,
    completedRepetitions: rows.filter(row => row.terminalClass === 'completed').length,
    validRepetitions: rows.filter(row => row.validRepetition).length,
    verificationGroundedRepetitions: rows.filter(row => row.verificationGrounded).length,
    infrastructureErrors: rows.filter(row =>
      [
        'infrastructure_error',
        'interrupted_infrastructure_error',
        'verification_infrastructure_error',
      ].includes(row.terminalClass)
    ).length,
    terminalCounts,
    outcomeCounts: outcomeCounts(rows),
    groundingCounts,
    metrics: metricSummaries(rows),
  };
}

/** Summarize terminal measurements strictly within their planned cells. Rows
 *  that name foreign runs/cells or contradict the planned `(cell,repeat,arm)`
 *  identity are rejected rather than pooled. Missing planned rows simply keep
 *  the planned/completed/valid counts apart; no row is fabricated. */
export function summarizeArenaCells(
  plan: ArenaRepetitionPlan,
  rowsInput: unknown
): ArenaCellSummary[] {
  const rows = parseMeasurements(rowsInput);
  const issues = measurementPlanIssues(rows, plan).sort(compareIssues);
  if (issues.length > 0) invalidSummary(issues);
  const rowsByCell = new Map(plan.cells.map(cell => [cell.cellId, [] as ArenaCellMeasurement[]]));
  for (const row of rows) rowsByCell.get(row.cellId)?.push(row);
  return plan.cells.map(cell =>
    summarizeOneCell(plan, cell.cellId, rowsByCell.get(cell.cellId) ?? [])
  );
}
