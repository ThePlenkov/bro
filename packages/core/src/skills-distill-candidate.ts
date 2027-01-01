/** Candidate facts and their deterministic, tamper-evident validation for
 *  BRO-69 distillation. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJsonBytes, type CanonicalJsonValue } from './canonical-json.ts';
import {
  DISTILL_CANDIDATE_SCHEMA,
  DISTILL_MIN_SESSIONS,
  DISTILL_WINDOW_DAYS,
  fail,
  isObject,
  keysExactly,
  nonNegativeInteger,
  own,
  readJsonFile,
  SHA256_HEX,
  sha256HexValue,
  stringArray,
  stringArrayAtLeast,
} from './skills-distill-shared.ts';
import { type SkillTelemetryOutcome, validRfc3339Timestamp } from './skills-telemetry.ts';

export interface SkillDistillWindow {
  start: string;
  end: string;
  days: typeof DISTILL_WINDOW_DAYS;
}

export interface SkillDistillCandidate {
  schema: typeof DISTILL_CANDIDATE_SCHEMA;
  id: string;
  sequence: string[];
  sessions: string[];
  window: SkillDistillWindow;
  evidenceRefs: string[];
  outcomeCounts: Record<SkillTelemetryOutcome, number>;
}

export function candidateId(facts: Omit<SkillDistillCandidate, 'schema' | 'id'>): string {
  return createHash('sha256')
    .update(canonicalJsonBytes(facts as unknown as CanonicalJsonValue), 'utf8')
    .digest('hex');
}

function validWindow(value: unknown): value is SkillDistillWindow {
  if (!isObject(value)) return false;
  if (!keysExactly(value, ['start', 'end', 'days'])) return false;
  return [
    validRfc3339Timestamp(own(value, 'start')),
    validRfc3339Timestamp(own(value, 'end')),
    own(value, 'days') === DISTILL_WINDOW_DAYS,
  ].every(Boolean);
}

function validOutcomeCounts(value: unknown): value is Record<SkillTelemetryOutcome, number> {
  if (!isObject(value)) return false;
  if (!keysExactly(value, ['success', 'failure', 'abandoned', 'unknown'])) return false;
  return ['success', 'failure', 'abandoned', 'unknown'].every(key =>
    nonNegativeInteger(own(value, key))
  );
}

/** Validate one candidate record without trusting file-name provenance. */
export function validDistillCandidate(value: unknown): value is SkillDistillCandidate {
  if (!isObject(value)) return false;
  const keys = ['schema', 'id', 'sequence', 'sessions', 'window', 'evidenceRefs', 'outcomeCounts'];
  if (!keysExactly(value, keys)) return false;
  const facts = {
    sequence: own(value, 'sequence'),
    sessions: own(value, 'sessions'),
    window: own(value, 'window'),
    evidenceRefs: own(value, 'evidenceRefs'),
    outcomeCounts: own(value, 'outcomeCounts'),
  } as Omit<SkillDistillCandidate, 'schema' | 'id'>;
  return [
    own(value, 'schema') === DISTILL_CANDIDATE_SCHEMA,
    sha256HexValue(own(value, 'id')),
    stringArrayAtLeast(own(value, 'sequence'), 2),
    stringArrayAtLeast(own(value, 'sessions'), DISTILL_MIN_SESSIONS),
    validWindow(own(value, 'window')),
    stringArray(own(value, 'evidenceRefs')),
    validOutcomeCounts(own(value, 'outcomeCounts')),
    candidateId(facts) === own(value, 'id'),
  ].every(Boolean);
}

export function candidatePath(root: string, id: string): string {
  return join(root, 'candidates', `${id}.json`);
}

export function readCandidate(root: string, id: string): SkillDistillCandidate {
  if (!SHA256_HEX.test(id))
    fail('skills.distill_candidate_invalid', 'candidate id must be sha256 hex');
  const parsed = readJsonFile(candidatePath(root, id));
  if (!validDistillCandidate(parsed)) {
    fail(
      'skills.distill_candidate_invalid',
      `candidate ${id} does not match ${DISTILL_CANDIDATE_SCHEMA}`
    );
  }
  if (parsed.id !== id)
    fail('skills.distill_candidate_invalid', 'candidate file name and id differ');
  return parsed;
}
