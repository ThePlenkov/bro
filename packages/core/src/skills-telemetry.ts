/** BRO-69 local-first skill telemetry.
 *
 *  The writer is append-only JSONL, machine-local, and privacy-preserving by
 *  construction: repo identity is an HMAC keyed by a machine-local 32-byte
 *  salt, and command identity is a spelling token sequence only. The module
 *  has no network dependency and no export path. Write failures are values
 *  returned to the caller; user operations never fail because telemetry did.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { canonicalJsonBytes, type CanonicalJsonValue } from './canonical-json.ts';
import { acquireFileLock } from './filelock.ts';
import {
  ioAppendPrivateText,
  ioEnsurePrivateFileMode,
  ioPathKind,
  ioReadRegularFileBytes,
  ioReadRegularFileTail,
  ioRealpath,
  ioWritePrivateBytesIfAbsent,
} from './io.ts';
import { broStateDir } from './modes.ts';

export const SKILL_TELEMETRY_SCHEMA = 'bro.skill-telemetry.v1';
export const SKILL_TELEMETRY_EVENTS = [
  'skill_invoked',
  'skill_finished',
  'command_observed',
  'candidate_created',
  'artifact_wrapped',
  'artifact_approved',
] as const;
export const SKILL_TELEMETRY_OUTCOMES = ['success', 'failure', 'abandoned', 'unknown'] as const;

export type SkillTelemetryEventName = (typeof SKILL_TELEMETRY_EVENTS)[number];
export type SkillTelemetryOutcome = (typeof SKILL_TELEMETRY_OUTCOMES)[number];

export interface SkillTelemetryEvent {
  schema: typeof SKILL_TELEMETRY_SCHEMA;
  seq: number;
  ts: string;
  event: SkillTelemetryEventName;
  sessionId?: string;
  repoKey?: string;
  skillId?: string;
  skillVersion?: string;
  artifactSha256?: string;
  command?: string;
  outcome?: SkillTelemetryOutcome;
  durationMs?: number;
  evidenceRef?: string;
}

export type SkillTelemetryEventInput = Omit<SkillTelemetryEvent, 'schema' | 'seq' | 'ts'> & {
  ts?: string;
};

export interface SkillTelemetryPaths {
  telemetryPath?: string;
  saltPath?: string;
}

export type SkillTelemetryWriteResult =
  | { ok: true; event: SkillTelemetryEvent }
  | { ok: true; skipped: true }
  | {
      ok: false;
      code: 'skills.telemetry_invalid' | 'skills.telemetry_write_failed';
      message: string;
    };

const EVENT_KEYS = [
  'schema',
  'seq',
  'ts',
  'event',
  'sessionId',
  'repoKey',
  'skillId',
  'skillVersion',
  'artifactSha256',
  'command',
  'outcome',
  'durationMs',
  'evidenceRef',
] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function exactKeys(value: Record<string, unknown>): boolean {
  const allowed = new Set<string>(EVENT_KEYS);
  return Object.keys(value).every(key => allowed.has(key));
}

function visibleText(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20) return false;
    if (code === 0x7f) return false;
  }
  return true;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const DIGITS = /^[0-9]+$/u;

function sha256Hex(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}

function digits(value: string): boolean {
  return DIGITS.test(value);
}

const FIXED_LAYOUT_POSITIONS: readonly (readonly [number, string])[] = [
  [4, '-'],
  [7, '-'],
  [10, 'T'],
  [13, ':'],
  [16, ':'],
];

function fixedLayout(value: string): boolean {
  return FIXED_LAYOUT_POSITIONS.every(([index, char]) => value.charAt(index) === char);
}

interface DateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function dateTimeParts(value: string): DateTimeParts {
  return {
    year: Number(value.slice(0, 4)),
    month: Number(value.slice(5, 7)),
    day: Number(value.slice(8, 10)),
    hour: Number(value.slice(11, 13)),
    minute: Number(value.slice(14, 16)),
    second: Number(value.slice(17, 19)),
  };
}

function validDatePart(parts: DateTimeParts): boolean {
  const utc = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  return [
    utc.getUTCFullYear() === parts.year,
    utc.getUTCMonth() === parts.month - 1,
    utc.getUTCDate() === parts.day,
  ].every(Boolean);
}

function validDateTimeFields(value: string): boolean {
  const parts = dateTimeParts(value);
  return [validDatePart(parts), parts.hour <= 23, parts.minute <= 59, parts.second <= 59].every(
    Boolean
  );
}

function validOffsetShape(value: string): boolean {
  return [
    value.length === 6,
    ['+', '-'].includes(value.charAt(0)),
    value.charAt(3) === ':',
    digits(value.slice(1, 3)),
    digits(value.slice(4, 6)),
  ].every(Boolean);
}

function validOffset(value: string): boolean {
  if (value === 'Z') return true;
  if (!validOffsetShape(value)) return false;
  return [Number(value.slice(1, 3)) <= 23, Number(value.slice(4, 6)) <= 59].every(Boolean);
}

function validFraction(fraction: string): boolean {
  if (fraction === '') return true;
  return [fraction.charAt(0) === '.', digits(fraction.slice(1))].every(Boolean);
}

/** Strict RFC 3339 timestamp validation. Date.parse alone accepts input the
 *  telemetry contract does not, so the fixed ASCII layout and calendar ranges
 *  are checked before the parse supplies final validation. */
export function validRfc3339Timestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 20) return false;
  const offsetStart = value.endsWith('Z') ? value.length - 1 : value.length - 6;
  if (offsetStart < 19) return false;
  const local = value.slice(0, offsetStart);
  const offset = value.slice(offsetStart);
  return [
    fixedLayout(local),
    digits(local.slice(17, 19)),
    validDateTimeFields(local),
    validOffset(offset),
    validFraction(local.slice(19)),
    Number.isFinite(Date.parse(value)),
  ].every(Boolean);
}

function optionalValue(
  fields: Record<string, unknown>,
  key: string,
  valid: (value: unknown) => boolean
): boolean {
  const value = own(fields, key);
  if (value === undefined) return true;
  return valid(value);
}

function optionalVisible(fields: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every(key => optionalValue(fields, key, visibleText));
}

function optionalHex(fields: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every(key => optionalValue(fields, key, sha256Hex));
}

function validOutcome(value: unknown): boolean {
  if (value === undefined) return true;
  return SKILL_TELEMETRY_OUTCOMES.includes(value as SkillTelemetryOutcome);
}

function validDuration(value: unknown): boolean {
  if (value === undefined) return true;
  return [typeof value === 'number', Number.isFinite(value), Number(value) >= 0].every(Boolean);
}

function validSeq(value: unknown): boolean {
  return [typeof value === 'number', Number.isSafeInteger(value), Number(value) > 0].every(Boolean);
}

/** Validate the closed telemetry envelope. This is a transport/privacy shape
 *  check: command is one spelling string, never argv, and all optional text
 *  fields reject control characters so one event remains exactly one JSONL
 *  row. */
export function validSkillTelemetryEvent(value: unknown): value is SkillTelemetryEvent {
  if (!isObject(value)) return false;
  if (!exactKeys(value)) return false;
  const event = own(value, 'event');
  return [
    own(value, 'schema') === SKILL_TELEMETRY_SCHEMA,
    validSeq(own(value, 'seq')),
    validRfc3339Timestamp(own(value, 'ts')),
    SKILL_TELEMETRY_EVENTS.includes(event as SkillTelemetryEventName),
    optionalVisible(value, ['sessionId', 'skillId', 'skillVersion', 'command', 'evidenceRef']),
    optionalHex(value, ['repoKey', 'artifactSha256']),
    validOutcome(own(value, 'outcome')),
    validDuration(own(value, 'durationMs')),
  ].every(Boolean);
}

function inputValid(input: SkillTelemetryEventInput): boolean {
  const candidate = {
    ...input,
    schema: SKILL_TELEMETRY_SCHEMA,
    seq: 1,
    ts: input.ts ?? new Date(0).toISOString(),
  };
  return validSkillTelemetryEvent(candidate);
}

export function defaultSkillTelemetryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const state = broStateDir(env);
  return state === null ? null : join(state, 'skills', 'telemetry.jsonl');
}

export function defaultSkillTelemetrySaltPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const state = broStateDir(env);
  return state === null ? null : join(state, 'telemetry-salt');
}

function paths(options: SkillTelemetryPaths): { telemetry: string; salt: string } | null {
  const telemetry = options.telemetryPath ?? defaultSkillTelemetryPath();
  const salt = options.saltPath ?? defaultSkillTelemetrySaltPath();
  if (telemetry === null || salt === null) return null;
  return { telemetry, salt };
}

function missingFile(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function readSalt(input: { path: string }): Buffer | null {
  try {
    const opened = ioReadRegularFileBytes(input.path);
    if ((opened.mode & 0o777) !== 0o600) ioEnsurePrivateFileMode(input.path);
    return opened.bytes.length === 32 ? opened.bytes : null;
  } catch (err) {
    if (!missingFile(err)) throw err;
    return null;
  }
}

/** Load the machine-local salt, creating it exactly once when absent. The
 *  bytes stay inside this module's caller and are never written to telemetry. */
export function loadSkillTelemetrySalt(path?: string): Buffer {
  const saltPath = path ?? defaultSkillTelemetrySaltPath();
  if (saltPath === null) throw new Error('no local state directory for telemetry salt');
  const existing = readSalt({ path: saltPath });
  if (existing !== null) return existing;
  ioWritePrivateBytesIfAbsent(saltPath, randomBytes(32));
  const winner = readSalt({ path: saltPath });
  if (winner === null) throw new Error('telemetry salt is missing or malformed');
  return winner;
}

/** HMAC-SHA256 over the UTF-8 canonical absolute repository path. The output
 *  is safe to store because the salt never leaves machine-local state. */
export function keyedSkillTelemetryRepoKey(
  canonicalAbsoluteRepositoryPath: string,
  salt: Buffer
): string {
  if (!isAbsolute(canonicalAbsoluteRepositoryPath)) {
    throw new TypeError('repository path must be canonical and absolute before keying');
  }
  return createHmac('sha256', salt).update(canonicalAbsoluteRepositoryPath, 'utf8').digest('hex');
}

export function skillTelemetryRepoKey(
  canonicalAbsoluteRepositoryPath: string,
  options: Pick<SkillTelemetryPaths, 'saltPath'> = {}
): string {
  return keyedSkillTelemetryRepoKey(
    canonicalAbsoluteRepositoryPath,
    loadSkillTelemetrySalt(options.saltPath)
  );
}

/** Discover the canonical worktree root by upward `.git` marker presence.
 *  This deliberately avoids spawning git on the command hot path; absence of
 *  a marker only means the optional repoKey field is omitted. */
export function skillTelemetryRepositoryRoot(cwd: string): string | null {
  let current: string;
  try {
    current = ioRealpath(cwd);
  } catch {
    return null;
  }
  for (;;) {
    try {
      if (ioPathKind(join(current, '.git')) !== null) return current;
    } catch {
      return null;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Canonicalize a repository root through the filesystem before keying. The
 *  caller still owns repository-root discovery; this helper owns the exact
 *  canonical-path/HMAC privacy boundary. */
export function canonicalSkillTelemetryRepoKey(
  repositoryRoot: string,
  options: Pick<SkillTelemetryPaths, 'saltPath'> = {}
): string {
  return skillTelemetryRepoKey(ioRealpath(repositoryRoot), options);
}

function seqOfLine(input: { line: string }): number {
  try {
    const parsed: unknown = JSON.parse(input.line);
    if (!isObject(parsed)) return 0;
    const seq = own(parsed, 'seq');
    return [typeof seq === 'number', Number.isSafeInteger(seq), Number(seq) > 0].every(Boolean)
      ? Number(seq)
      : 0;
  } catch {
    return 0;
  }
}

/** Recover the next per-file sequence and row-boundary state from the tail.
 *  Writer-generated rows are small single-line JSON values; corrupt or
 *  oversized trailing bytes degrade to sequence one rather than blocking the
 *  user operation. A partial trailing row is terminated before the next
 *  append so corruption cannot consume that new event too. */
function appendPosition(input: { path: string }): { seq: number; needsSeparator: boolean } {
  let tail: { bytes: Buffer; size: number };
  try {
    tail = ioReadRegularFileTail(input.path, 1024 * 1024);
  } catch (err) {
    if (missingFile(err)) return { seq: 1, needsSeparator: false };
    throw err;
  }
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(tail.bytes);
  const seq = text.split('\n').reduce((max, line) => Math.max(max, seqOfLine({ line })), 0) + 1;
  return {
    seq,
    needsSeparator: tail.size > 0 && tail.bytes.at(-1) !== 0x0a,
  };
}

function eventJson(event: SkillTelemetryEvent): string {
  return `${canonicalJsonBytes(event as unknown as CanonicalJsonValue)}\n`;
}

function writeFailure(input: { message: string }): SkillTelemetryWriteResult {
  return { ok: false, code: 'skills.telemetry_write_failed', message: input.message };
}

/** Append one telemetry event after filling schema, per-file sequence, and
 *  the current timestamp. The append is local-only. All filesystem and salt
 *  failures are returned as structured values so the calling user operation
 *  can continue unchanged. */
export function appendSkillTelemetryEvent(
  input: SkillTelemetryEventInput,
  options: SkillTelemetryPaths = {}
): SkillTelemetryWriteResult {
  if (!inputValid(input)) {
    return {
      ok: false,
      code: 'skills.telemetry_invalid',
      message: 'event does not match bro.skill-telemetry.v1',
    };
  }
  const target = paths(options);
  if (target === null) return writeFailure({ message: 'no local state directory is available' });
  try {
    loadSkillTelemetrySalt(target.salt);
    const ts = input.ts ?? new Date().toISOString();
    const release = acquireFileLock(`${target.telemetry}.lock`, {
      waitMs: 0,
      label: 'skill telemetry lock',
    });
    try {
      const position = appendPosition({ path: target.telemetry });
      const event: SkillTelemetryEvent = {
        ...input,
        schema: SKILL_TELEMETRY_SCHEMA,
        seq: position.seq,
        ts,
      };
      const separator = position.needsSeparator ? '\n' : '';
      ioAppendPrivateText({ path: target.telemetry, content: `${separator}${eventJson(event)}` });
      return { ok: true, event };
    } finally {
      release();
    }
  } catch (err) {
    return writeFailure({ message: err instanceof Error ? err.message : String(err) });
  }
}

/** BRO-69's outcome mapping for a completed command process. Exit zero is
 *  success, other exit codes are failure, explicit timeout/abort termination
 *  is abandoned, and non-process outcomes remain unknown. */
export function skillTelemetryOutcomeForExit(input: {
  exitCode?: number;
  aborted?: boolean;
  timedOut?: boolean;
}): SkillTelemetryOutcome {
  if (input.aborted === true) return 'abandoned';
  if (input.timedOut === true) return 'abandoned';
  if (input.exitCode === 0) return 'success';
  if (typeof input.exitCode === 'number') return 'failure';
  return 'unknown';
}

let telemetryWarningPrinted = false;

function warnableWriteFailure(
  result: SkillTelemetryWriteResult
): result is Extract<SkillTelemetryWriteResult, { ok: false }> {
  if (result.ok) return false;
  if (telemetryWarningPrinted) return false;
  return result.code === 'skills.telemetry_write_failed';
}

/** Non-blocking emission seam for commands. Exactly one structured stderr
 *  warning is printed per process, as BRO-69 requires; subsequent failures are
 *  still silent with respect to the user operation. */
export function emitSkillTelemetryEvent(
  input: SkillTelemetryEventInput,
  options: SkillTelemetryPaths = {}
): SkillTelemetryWriteResult {
  if (process.env.BRO_TELEMETRY === '0') return { ok: true, skipped: true };
  const result = appendSkillTelemetryEvent(input, options);
  if (warnableWriteFailure(result)) {
    telemetryWarningPrinted = true;
    console.error(
      JSON.stringify({
        code: 'skills.telemetry_write_failed',
        severity: 'warning',
        message: result.message,
      })
    );
  }
  return result;
}

/** Read the local JSONL telemetry log. Rows that do not validate are skipped
 *  by the distillation scanner rather than silently reinterpreted. */
function telemetryRowBytes(bytes: Buffer): Buffer[] {
  const rows: Buffer[] = [];
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start);
    const stop = end === -1 ? bytes.length : end;
    if (stop > start) rows.push(bytes.subarray(start, stop));
    if (end === -1) break;
    start = end + 1;
  }
  return rows;
}

function telemetryEventFromRow(input: {
  row: Buffer;
  decoder: TextDecoder;
}): SkillTelemetryEvent | null {
  try {
    const parsed: unknown = JSON.parse(input.decoder.decode(input.row));
    return validSkillTelemetryEvent(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readSkillTelemetryEvents(path: string): SkillTelemetryEvent[] {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(path).bytes;
  } catch (err) {
    if (missingFile(err)) return [];
    throw err;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return telemetryRowBytes(bytes)
    .map(row => telemetryEventFromRow({ row, decoder }))
    .filter((event): event is SkillTelemetryEvent => event !== null);
}
