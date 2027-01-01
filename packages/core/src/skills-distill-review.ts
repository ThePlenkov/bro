/** Distill convergence review schema, closed validation, and exact bundle
 *  reads. Converge writes this evidence; approval displays it unchanged. */
import { join } from 'node:path';
import { ioReadRegularFileBytes } from './io.ts';
import type { DistillStageOptions } from './skills-distill-document.ts';
import {
  distillRoot,
  DISTILL_REVIEW_SCHEMA,
  fail,
  isObject,
  keysExactly,
  own,
  readJsonFile,
  SHA256_HEX,
  stringArray,
  UTF8,
} from './skills-distill-shared.ts';
import { validRfc3339Timestamp } from './skills-telemetry.ts';

export type DistillConvergeOutcome = 'create' | 'update' | 'merge' | 'reject';

export interface DistillReview {
  schema: typeof DISTILL_REVIEW_SCHEMA;
  artifactSha256: string;
  outcome: DistillConvergeOutcome;
  target: null | { artifactSha256: string; skillId: string; state: string };
  baseline: null | { artifactSha256: string; skillId: string; state: string };
  evidenceRefs: string[];
  vocabularyCollision: {
    skillId: boolean;
    commandNames: string[];
    summaryTokens: string[];
  };
  diff: 'diff.patch';
  createdAt: string;
}

function validReviewTarget(value: unknown): boolean {
  if (value === null) return true;
  if (!isObject(value) || !keysExactly(value, ['artifactSha256', 'skillId', 'state'])) return false;
  return (
    SHA256_HEX.test(String(own(value, 'artifactSha256'))) &&
    typeof own(value, 'skillId') === 'string' &&
    own(value, 'skillId') !== '' &&
    typeof own(value, 'state') === 'string' &&
    own(value, 'state') !== ''
  );
}

function validStringList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(item => typeof item === 'string');
}

function validCollision(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (!keysExactly(value, ['skillId', 'commandNames', 'summaryTokens'])) return false;
  return [
    typeof own(value, 'skillId') === 'boolean',
    validStringList(own(value, 'commandNames')),
    validStringList(own(value, 'summaryTokens')),
  ].every(Boolean);
}

function validDistillReview(value: unknown, artifactSha256: string): value is DistillReview {
  if (!isObject(value)) return false;
  const keys = [
    'schema',
    'artifactSha256',
    'outcome',
    'target',
    'baseline',
    'evidenceRefs',
    'vocabularyCollision',
    'diff',
    'createdAt',
  ];
  if (!keysExactly(value, keys)) return false;
  return [
    own(value, 'schema') === DISTILL_REVIEW_SCHEMA,
    own(value, 'artifactSha256') === artifactSha256,
    ['create', 'update', 'merge', 'reject'].includes(String(own(value, 'outcome'))),
    validReviewTarget(own(value, 'target')),
    validReviewTarget(own(value, 'baseline')),
    stringArray(own(value, 'evidenceRefs')),
    validCollision(own(value, 'vocabularyCollision')),
    own(value, 'diff') === 'diff.patch',
    validRfc3339Timestamp(own(value, 'createdAt')),
  ].every(Boolean);
}

export function readReview(root: string, artifactSha256: string): DistillReview {
  const parsed = readJsonFile(join(root, 'reviews', artifactSha256, 'review.json'));
  if (!validDistillReview(parsed, artifactSha256)) {
    fail('skills.distill_review_missing', 'converge review bundle is missing or invalid');
  }
  return structuredClone(parsed);
}

/** Read the review bundle exactly as the approval surface displays it. The
 *  diff is local evidence bytes; this function performs no network or plugin
 *  resolution. */
export function readDistillReviewBundle(
  artifactSha256: string,
  options: Pick<DistillStageOptions, 'stateDir'> = {}
): { review: DistillReview; diff: string } {
  const root = distillRoot(options.stateDir);
  const review = readReview(root, artifactSha256);
  const path = join(root, 'reviews', artifactSha256, review.diff);
  try {
    return { review, diff: UTF8.decode(ioReadRegularFileBytes(path).bytes) };
  } catch {
    fail('skills.distill_review_missing', 'converge diff is missing or unreadable');
  }
}
