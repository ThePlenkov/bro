/**
 * projection-validation — small structural primitives shared by generated
 * lockfile projections. These helpers validate data only; resolution and
 * projection-specific semantics stay in their owning modules.
 */
import { comparePathBytes } from './tree-manifest.ts';

export interface ProjectionIssue {
  path: string;
  message: string;
}

export const isProjectionObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function projectionIssue(path: string, message: string): ProjectionIssue {
  return { path, message };
}

export function unknownProjectionKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): ProjectionIssue[] {
  const known = new Set(allowed);
  return Object.keys(value)
    .filter(key => !known.has(key))
    .sort(comparePathBytes)
    .map(key =>
      projectionIssue(path === '' ? key : `${path}.${key}`, 'field is not part of the projection')
    );
}

export function validProjectionTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Validate uniqueness and UTF-8 byte ordering of projection rows by slot.
 *  Corrupt rows are skipped so valid neighbors still prove ordering without
 *  cascading parser noise. */
export function byteOrderedUniqueSlotIssues(
  rows: unknown[],
  collection: string
): ProjectionIssue[] {
  const issues: ProjectionIssue[] = [];
  let previousValid: string | undefined;
  for (const [index, row] of rows.entries()) {
    const slot = isProjectionObject(row) && typeof row.slot === 'string' ? row.slot : undefined;
    if (slot === undefined) continue;
    if (previousValid !== undefined && comparePathBytes(previousValid, slot) >= 0) {
      issues.push(
        projectionIssue(
          `${collection}[${index}].slot`,
          `${collection} must be unique and sorted by slot bytes`
        )
      );
    }
    previousValid = slot;
  }
  return issues;
}
