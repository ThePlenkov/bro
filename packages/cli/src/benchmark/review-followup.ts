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
  const value = row[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

function date(value: string): number {
  const result = Date.parse(value);
  return Number.isNaN(result) ? -1 : result;
}

function isFinding(row: Record<string, unknown>): boolean {
  const conclusion = text(row, 'conclusion');
  return (
    row.isFinding !== false &&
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
  let count = 0;
  let unknown = false;
  const checks = input.checkRuns ?? [];
  for (const value of [...input.threads, ...checks]) {
    const row = objectSchema.parse(value);
    if (!isFinding(row)) continue;
    const created = text(row, 'createdAt') ?? text(row, 'created_at');
    if (created !== null && date(created) > merged) continue;
    if (created === null) unknown = true;
    if (!resolvedAfterMerge(row, merged, end)) count += 1;
  }
  if (input.checkRuns === undefined) notes.push('check-runs unavailable');
  return { count, observationEndsAt: input.observationEndsAt, unknown, notes };
}
