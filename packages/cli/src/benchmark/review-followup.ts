import { z } from 'zod';

export interface ReviewFollowupInput {
  mergedAt: string;
  observationEndsAt: string;
  threads: readonly unknown[];
  checkRuns?: readonly unknown[];
}

export interface ReviewFollowupResult {
  count: number;
  observationEndsAt: string;
  unknown: boolean;
  notes: string[];
}

const objectSchema = z.record(z.string(), z.unknown());

function text(row: Record<string, unknown>, key: string): string | null {
  const value = Object.getOwnPropertyDescriptor(row, key)?.value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function date(value: string): number {
  const result = Date.parse(value);
  return Number.isNaN(result) ? -1 : result;
}

function isFinding(row: Record<string, unknown>): boolean {
  const conclusion = text(row, 'conclusion');
  return (
    row.isFinding === true &&
    row.isResolved !== true &&
    row.resolved !== true &&
    conclusion !== 'success' &&
    conclusion !== 'neutral' &&
    conclusion !== 'skipped'
  );
}

function resolvedAfterMerge(row: Record<string, unknown>, mergedAt: number, end: number): boolean {
  const resolved = text(row, 'resolvedAt') ?? text(row, 'resolved_at');
  const timestamp = resolved === null ? -1 : date(resolved);
  const author = text(row, 'resolvedBy') ?? text(row, 'resolved_by');
  return timestamp >= mergedAt && timestamp <= end && author !== null;
}

interface FindingAssessment {
  count: number;
  unknown: boolean;
}

const noFinding: FindingAssessment = { count: 0, unknown: false };

function assessFinding(
  value: unknown,
  mergedAt: number,
  observationEndsAt: number
): FindingAssessment {
  const row = objectSchema.parse(value);
  if (!isFinding(row)) return noFinding;

  const created = text(row, 'createdAt') ?? text(row, 'created_at');
  if (created !== null && date(created) > mergedAt) return noFinding;

  const unknown = created === null;
  const followedUp = resolvedAfterMerge(row, mergedAt, observationEndsAt);
  return { count: followedUp ? 0 : 1, unknown };
}

function assessmentTotals(
  values: readonly unknown[],
  mergedAt: number,
  observationEndsAt: number
): FindingAssessment {
  return values
    .map(value => assessFinding(value, mergedAt, observationEndsAt))
    .reduce(
      (total, assessment) => ({
        count: total.count + assessment.count,
        unknown: total.unknown || assessment.unknown,
      }),
      noFinding
    );
}

/** Count merge-time findings that have no author/maintainer resolution in
 * the explicitly supplied observation window. Missing dates are unknown,
 * never treated as a successful follow-up. */
export function extractMergedFindingsWithoutFollowup(
  input: ReviewFollowupInput
): ReviewFollowupResult {
  const merged = date(input.mergedAt);
  const end = date(input.observationEndsAt);
  const notes: string[] = [];
  if (merged < 0 || end < merged) {
    return {
      count: 0,
      observationEndsAt: input.observationEndsAt,
      unknown: true,
      notes: ['invalid or inverted post-merge observation window'],
    };
  }
  const checks = input.checkRuns ?? [];
  const totals = assessmentTotals([...input.threads, ...checks], merged, end);
  if (input.checkRuns === undefined) notes.push('check-runs unavailable');
  return {
    count: totals.count,
    observationEndsAt: input.observationEndsAt,
    unknown: totals.unknown,
    notes,
  };
}
