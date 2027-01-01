/** Shared constants, validation primitives, and private-state helpers for
 *  BRO-69's local distillation stages. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { canonicalJsonBytes, type CanonicalJsonValue } from './canonical-json.ts';
import { ioEnsurePrivateDirectory, ioReadRegularFileBytes } from './io.ts';
import { broStateDir } from './modes.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const DISTILL_CANDIDATE_SCHEMA = 'bro.skill-distill-candidate.v1';
export const DISTILL_DRAFT_SCHEMA = 'bro.skill-distill-draft.v1';
export const DISTILL_ARTIFACT_PROVENANCE_SCHEMA = 'bro.skill-distill-artifact.v1';
export const DISTILL_REVIEW_SCHEMA = 'bro.skill-distill-review.v1';
export const DISTILL_GENERATOR_VERSION = 'bro.skills-distill.v1';
export const APPROVED_DISTILLED_SCHEMA = 'bro.approved-distilled.v1';
export const DISTILL_WINDOW_DAYS = 30;
export const DISTILL_MIN_SESSIONS = 3;
export const DISTILL_MIN_SEQUENCE_LENGTH = 2;

export const SHA256_HEX = /^[0-9a-f]{64}$/u;
export const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class SkillDistillError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SkillDistillError';
    this.code = code;
  }
}

export function fail(code: string, message: string): never {
  throw new SkillDistillError(code, message);
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function own(value: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

export function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item !== '');
}

export function byteSorted(values: string[]): string[] {
  return [...values].sort(comparePathBytes);
}

export function canonicalRecord(value: unknown): string {
  return `${canonicalJsonBytes(value as CanonicalJsonValue)}\n`;
}

export function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function defaultSkillsStateDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const state = broStateDir(env);
  return state === null ? null : join(state, 'skills');
}

export function defaultDistillStateDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const skills = defaultSkillsStateDir(env);
  return skills === null ? null : join(skills, 'distill');
}

export function distillRoot(stateDir?: string): string {
  const root = stateDir ?? defaultDistillStateDir();
  if (root === null)
    fail('skills.distill_state_unavailable', 'no local state directory is available');
  return root;
}

export function ensureDistillDirs(root: string, names: readonly string[]): void {
  ioEnsurePrivateDirectory(root);
  for (const name of names) ioEnsurePrivateDirectory(join(root, name));
}

export function keysExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every(key => allowed.has(key)) && keys.every(key => key in value);
}

export function nonEmptyStringValue(value: unknown): value is string {
  return [typeof value === 'string', value !== ''].every(Boolean);
}

export function sha256HexValue(value: unknown): value is string {
  return nonEmptyStringValue(value) && SHA256_HEX.test(value);
}

export function stringArrayAtLeast(value: unknown, minimum: number): value is string[] {
  if (!stringArray(value)) return false;
  return value.length >= minimum;
}

export function nonNegativeInteger(value: unknown): boolean {
  return [typeof value === 'number', Number.isInteger(value), Number(value) >= 0].every(Boolean);
}

export function readJsonFile(path: string): unknown {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(path).bytes;
  } catch {
    fail('skills.distill_input_missing', `${path} is missing or unreadable`);
  }
  try {
    return JSON.parse(UTF8.decode(bytes));
  } catch {
    fail('skills.distill_input_invalid', `${path} is not valid UTF-8 JSON`);
  }
}
