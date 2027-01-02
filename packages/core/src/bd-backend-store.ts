/**
 * bd-backend-store — the small bd invocation and typed-storage seam behind
 * the BRO-71 reference backend. Facade modules work in typed values; this
 * module is the only place that knows those values ride bd's key-value store
 * or that bd itself is invoked through `bdAt`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { bdAt, bdTimeoutMs } from './bd.ts';
import { LockTimeout, lockHolderPid, withFileLock } from './filelock.ts';
import { canonicalJson, isJsonValue } from './hook-event.ts';
import {
  ioPathKind,
  ioReadDirRawBounded,
  ioReadText,
  ioRemoveFile,
  ioLstatKind,
  ioWritePrivateTextAtomic,
} from './io.ts';
import type { AuditEvent, AuditObjectKind } from './audit-facade.ts';
import type { Actor, Failure, ImplResult } from './work-envelope.ts';

export interface BdBackendContext {
  beadsDir: string;
  timeoutMs: number;
  now: () => Date;
}

export interface BdBackendContextInput {
  beadsDir: string;
  timeoutMs?: number;
  now?: () => Date;
}

export function createBdBackendContext(input: BdBackendContextInput): BdBackendContext {
  return {
    beadsDir: input.beadsDir,
    timeoutMs: input.timeoutMs ?? bdTimeoutMs(),
    now: input.now ?? (() => new Date()),
  };
}

function backendLockPath(ctx: BdBackendContext): string {
  return join(ctx.beadsDir, 'bro-facade-backend.lock');
}

function withMutationLock<T>(ctx: BdBackendContext, operation: () => T): T {
  try {
    return withFileLock(backendLockPath(ctx), operation, { label: 'bd backend mutation lock' });
  } catch (error) {
    if (error instanceof LockTimeout) {
      throwBackend({
        code: 'unavailable',
        message: 'bd backend mutation lock remained held beyond the wait bound',
        retryable: true,
      });
    }
    throw error;
  }
}

/** Serialize one cooperating backend mutation across processes on this store.
 *  The lock covers the validate/write/audit sequence; re-entrant nested facade
 *  calls (notably workflow task creation) share the outer hold. */
export function lockedBackendMutation<T>(
  ctx: BdBackendContext,
  operation: () => ImplResult<T>
): ImplResult<T> {
  return captureBackend(() => need(withMutationLock(ctx, operation)));
}

export function ok<T>(value: T): ImplResult<T> {
  return { status: 'ok', value };
}

export interface FailureInput {
  code: string;
  message: string;
  retryable?: boolean;
}

export function failure(input: FailureInput): Failure {
  return { code: input.code, message: input.message, retryable: input.retryable ?? false };
}

export function failureResult<T>(input: FailureInput): ImplResult<T> {
  return { status: 'error', error: failure(input) };
}

/** Internal control-flow carrier for an already typed backend failure. The
 *  public implementation boundary converts it back to ImplResult with
 *  captureBackend; unexpected programmer errors still throw normally. */
export class BackendFailure extends Error {
  readonly failure: Failure;

  constructor(cause: Failure) {
    super(cause.message);
    this.name = 'BackendFailure';
    this.failure = cause;
  }
}

export function throwBackend(input: FailureInput): never {
  throw new BackendFailure(failure(input));
}

export function need<T>(result: ImplResult<T>): T {
  if (result.status === 'error') throw new BackendFailure(result.error);
  return result.value;
}

export function captureBackend<T>(operation: () => T): ImplResult<T> {
  try {
    return ok(operation());
  } catch (error) {
    if (error instanceof BackendFailure) return { status: 'error', error: error.failure };
    throw error;
  }
}

export function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function newBackendId(prefix: string): string {
  return `${prefix}-${randomBytes(9).toString('hex')}`;
}

/** Property reads go through descriptors rather than dynamic index access:
 *  the shape is explicit, and prototype properties are never treated as bd data. */
export function property(row: unknown, key: string): unknown {
  if (typeof row !== 'object') return undefined;
  if (row === null) return undefined;
  if (Array.isArray(row)) return undefined;
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

export function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export interface BdRunResult {
  code: number;
  out: string;
  err: string;
  ran: boolean;
}

function renewMutationLock(ctx: BdBackendContext): void {
  const lock = backendLockPath(ctx);
  if (lockHolderPid(lock) !== process.pid) return;
  if (ioPathKind(lock) !== 'directory') return;
  const entry = join(lock, `h-${process.pid}`);
  try {
    const token = ioReadText(entry);
    ioWritePrivateTextAtomic({ path: entry, content: token });
  } catch {
    // Renewal is best-effort: a missing or racing entry must not fail the
    // mutation itself; the next bounded bd invocation gets another chance.
  }
}

export function runBd(ctx: BdBackendContext, args: string[]): BdRunResult {
  renewMutationLock(ctx);
  return bdAt(ctx.beadsDir, args, ctx.timeoutMs);
}

export function runBdJson(ctx: BdBackendContext, args: string[]): ImplResult<unknown> {
  const result = runBd(ctx, [...args, '--json']);
  if (!result.ran) {
    return failureResult({
      code: 'unavailable',
      message: result.err || 'bd did not execute',
      retryable: true,
    });
  }
  if (result.code !== 0) {
    return failureResult({
      code: 'unavailable',
      message: result.err || `bd exited ${result.code}`,
      retryable: true,
    });
  }
  try {
    return ok(JSON.parse(result.out) as unknown);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failureResult({
      code: 'unavailable',
      message: `bd returned malformed JSON: ${message}`,
    });
  }
}

export function bdCliFailure(result: BdRunResult): Failure {
  if (!result.ran) {
    const timeout = /timed? ?out|killed by SIGTERM/i.test(result.err);
    return failure({
      code: timeout ? 'timeout' : 'unavailable',
      message: result.err || 'bd did not execute',
      retryable: true,
    });
  }
  const text = result.err || `bd exited ${result.code}`;
  const lower = text.toLowerCase();
  const rules: readonly { code: string; matches: boolean }[] = [
    { code: 'not_found', matches: lower.includes('no issue found') },
    { code: 'not_found', matches: lower.includes('not found') },
    { code: 'invalid.cycle', matches: lower.includes('cycle') },
    { code: 'conflict.claimed', matches: lower.includes('already claimed') },
    { code: 'conflict.claimed', matches: lower.includes('held by') },
    { code: 'conflict', matches: result.code === 13 },
    { code: 'conflict', matches: lower.includes('precondition') },
  ];
  const matched = rules.find(rule => rule.matches);
  return matched === undefined
    ? failure({ code: 'unavailable', message: text, retryable: true })
    : failure({ code: matched.code, message: text });
}

export function bdCommandFailure<T>(result: BdRunResult): ImplResult<T> {
  return { status: 'error', error: bdCliFailure(result) };
}

function jsonClone(value: unknown): unknown {
  try {
    const encoded = JSON.stringify(value) as string | undefined;
    return encoded === undefined ? undefined : (JSON.parse(encoded) as unknown);
  } catch {
    return undefined;
  }
}

function plainDataObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function dataArray(value: unknown[], active: Set<object>): boolean {
  if (active.has(value)) return false;
  active.add(value);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !transportJsonData(value.at(index), active, false)) {
      active.delete(value);
      return false;
    }
  }
  active.delete(value);
  return true;
}

function dataObject(value: Record<string, unknown>, active: Set<object>): boolean {
  if (!plainDataObject(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  if (active.has(value)) return false;
  const descriptors = Object.values(Object.getOwnPropertyDescriptors(value));
  if (!descriptors.every(descriptor => 'value' in descriptor)) return false;
  active.add(value);
  const valid = descriptors.every(descriptor => transportJsonData(descriptor.value, active, true));
  active.delete(value);
  return valid;
}

function transportJsonData(value: unknown, active: Set<object>, objectProperty: boolean): boolean {
  if (value === null) return true;
  if (typeof value === 'string') return true;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === undefined) return objectProperty;
  if (Array.isArray(value)) return dataArray(value, active);
  if (typeof value === 'object') return dataObject(value as Record<string, unknown>, active);
  return false;
}

/** True when the value belongs to the closed JSON data algebra before
 *  transport conversion. Undefined-valued optional object properties are
 *  allowed because JSON transport drops them; undefined array elements, NaN,
 *  functions, class instances, cycles, and non-finite numbers are invalid. */
export function jsonData(value: unknown): boolean {
  return transportJsonData(value, new Set<object>(), false);
}

/** Canonical input for idempotency comparison. Undefined-valued optional
 *  fields are dropped exactly as JSON transport would drop them. */
export function canonicalInput(value: unknown): string | undefined {
  if (!jsonData(value)) return undefined;
  const cloned = jsonClone(value);
  return isJsonValue(cloned) ? canonicalJson(cloned) : undefined;
}

export function stableJson(value: unknown): string {
  const cloned = jsonClone(value);
  return isJsonValue(cloned) ? canonicalJson(cloned) : JSON.stringify(cloned);
}

export function backendKvKey(prefix: string, key: string): string {
  return `${prefix}${Buffer.from(key, 'utf8').toString('hex')}`;
}

type JsonParseResult =
  { readonly parsed: true; readonly value: unknown } | { readonly parsed: false };

function parseJson(text: string): JsonParseResult {
  try {
    return { parsed: true, value: JSON.parse(text) as unknown };
  } catch {
    return { parsed: false };
  }
}

function malformedKvGet(result: ReturnType<typeof runBd>): ImplResult<undefined> {
  if (result.code !== 0) {
    if (/\(not set\)/.test(result.err)) return ok(undefined);
    return bdCommandFailure(result);
  }
  return failureResult({ code: 'unavailable', message: 'bd kv get returned malformed JSON' });
}

function kvStoredValue<T>(encoded: unknown, key: string): ImplResult<T | undefined> {
  if (typeof encoded !== 'string') return ok(undefined);
  const decoded = parseJson(encoded);
  if (decoded.parsed) return ok(decoded.value as T);
  return failureResult({
    code: 'unavailable',
    message: `bd kv value for ${key} is malformed backend JSON`,
  });
}

type KvPayloadKind = 'raw' | 'miss' | 'hit';

function kvPayloadKind(parsed: unknown, key: string): KvPayloadKind {
  const envelope = property(parsed, 'key') === key && property(parsed, 'schema_version') === 1;
  if (!envelope) return 'raw';
  if (property(parsed, 'found') === false) return 'miss';
  return property(parsed, 'found') === true ? 'hit' : 'raw';
}

export function kvGetJson<T>(ctx: BdBackendContext, key: string): ImplResult<T | undefined> {
  const result = runBd(ctx, ['kv', 'get', key, '--json']);
  if (!result.ran) {
    return failureResult({
      code: 'unavailable',
      message: result.err || 'bd did not execute',
      retryable: true,
    });
  }
  // bd versions disagree on the miss surface: current bd exits nonzero but
  // still emits a {found:false} JSON envelope, while simpler kv-compatible
  // implementations emit only a not-set diagnostic. Parse before interpreting
  // the exit code so neither miss shape becomes infrastructure noise.
  const stdout = parseJson(result.out);
  if (!stdout.parsed) return malformedKvGet(result);
  const parsed = stdout.value;
  const kind = kvPayloadKind(parsed, key);
  if (kind === 'miss') return ok(undefined);
  if (result.code !== 0) return bdCommandFailure(result);
  if (kind === 'raw') {
    // Older/simple kv implementations answer the stored JSON document
    // directly rather than the schema_versioned bd envelope. The backend
    // wrote that document as JSON, so accepting it here is compatibility,
    // not a new storage format.
    return ok(parsed as T);
  }
  return kvStoredValue(property(parsed, 'value'), key);
}

export function kvSetJson(ctx: BdBackendContext, key: string, value: unknown): ImplResult<true> {
  const result = runBd(ctx, ['kv', 'set', key, stableJson(value)]);
  return result.code === 0 ? ok(true) : bdCommandFailure(result);
}

const AUDIT_EVENT_DIRECTORY = 'bro-facade/audit';

export interface AuditMutationInput {
  action: string;
  objectKind: AuditObjectKind;
  objectId: string;
  actor: Actor;
  before?: unknown;
  after?: unknown;
  reason?: string;
  extra?: Record<string, unknown>;
}

function auditDetails(input: AuditMutationInput): Record<string, unknown> {
  const details: Record<string, unknown> = { ...input.extra };
  if (input.before !== undefined) details.before = input.before;
  if (input.after !== undefined) details.after = input.after;
  if (input.reason !== undefined) details.reason = input.reason;
  return details;
}

interface BackendStorageFile {
  path: string;
}

const ASCII_ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SAFE_BACKEND_FILE_SUFFIX_CHARS = `${ASCII_ALNUM}._-`;

function safeBackendFileName(fileName: string): boolean {
  if (fileName.length === 0) return false;
  if (fileName.length > 200) return false;
  if (!ASCII_ALNUM.includes(fileName.charAt(0))) return false;
  for (const char of fileName.slice(1)) {
    if (!SAFE_BACKEND_FILE_SUFFIX_CHARS.includes(char)) return false;
  }
  return true;
}

export interface BackendStorageRef {
  directory: string;
  fileName: string;
}

function backendStorageFile(ctx: BdBackendContext, ref: BackendStorageRef): BackendStorageFile {
  backendOwnedDirectoryKind(ctx, ref.directory);
  if (!safeBackendFileName(ref.fileName)) {
    throwBackend({
      code: 'unavailable',
      message: `backend storage file name ${ref.fileName} is unsafe`,
    });
  }
  return { path: join(ctx.beadsDir, ref.directory, ref.fileName) };
}

export function readBackendStorageText(
  ctx: BdBackendContext,
  ref: BackendStorageRef
): string | undefined {
  return readBackendText(backendStorageFile(ctx, ref));
}

export interface BackendStorageWrite extends BackendStorageRef {
  content: string;
}

export function writeBackendStorageText(ctx: BdBackendContext, ref: BackendStorageWrite): void {
  writeBackendText(ctx, backendStorageFile(ctx, ref), ref.content);
}

/** Remove one backend-storage row during rollback of a mutation that failed
 *  before its replay marker became durable. Missing rows are already in the
 *  rollback target state; non-file occupants remain loud storage corruption. */
export function removeBackendStorageText(ctx: BdBackendContext, ref: BackendStorageRef): void {
  const file = backendStorageFile(ctx, ref);
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(file.path);
  } catch (error) {
    if (missingStoragePath(error)) return;
    backendIoFailure('inspect', file, error);
  }
  if (!kind.regularFile) {
    throwBackend({
      code: 'unavailable',
      message: `backend storage path ${file.path} is not a regular file`,
    });
  }
  try {
    ioRemoveFile(file.path);
  } catch (error) {
    backendIoFailure('remove', file, error);
  }
}

function auditSequenceFile(ctx: BdBackendContext): BackendStorageFile {
  return backendStorageFile(ctx, { directory: 'bro-facade', fileName: 'audit-sequence' });
}

function auditEventFile(ctx: BdBackendContext, sequence: number): BackendStorageFile {
  return backendStorageFile(ctx, {
    directory: AUDIT_EVENT_DIRECTORY,
    fileName: `${String(sequence).padStart(20, '0')}.json`,
  });
}

function backendIoFailure(action: string, file: BackendStorageFile, error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);
  throwBackend({
    code: 'unavailable',
    message: `backend storage could not ${action} ${file.path}: ${detail}`,
    retryable: true,
  });
}

const BACKEND_STORAGE_LIST_ENTRY_BOUND = 10_000;

/** Keep only backend-safe regular files. A safe-shaped directory or symlink
 *  is storage corruption because it may occupy the exact address of a row;
 *  unsafe foreign names remain outside the backend's filename alphabet. */
function backendStorageEntryNames(
  entries: ReturnType<typeof ioReadDirRawBounded>['entries'],
  directory: string
): string[] {
  const names: string[] = [];
  for (const entry of entries) {
    const name = entry.name.toString('utf8');
    if (!safeBackendFileName(name)) continue;
    if (!entry.isFile()) {
      throwBackend({
        code: 'unavailable',
        message: `backend storage entry ${join(directory, name)} is not a regular file`,
      });
    }
    names.push(name);
  }
  return names;
}

/** Enumerate regular backend-storage filenames in deterministic UTF-8 byte
 *  order. The bound is infrastructure protection, not a pagination contract:
 *  overflowing it fails loudly because silently truncating coordination truth
 *  would fabricate an empty or partial success. Callers filter their own
 *  narrower filename shape; atomic-write temp siblings may share the broad
 *  backend-safe alphabet and are not interpreted here. */
function missingStoragePath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT';
}

/** Validate every backend-owned directory component without following a
 *  symlink. The caller-selected beads root is the trust boundary; the
 *  backend-owned `bro-facade` tree beneath it must be real directories so
 *  operator corruption cannot turn enumeration, reads, writes, or rollback
 *  cleanup into access outside that boundary. A missing chain is absence,
 *  while a file, symlink, or other occupant is loud storage corruption. */
function backendOwnedDirectoryKind(
  ctx: BdBackendContext,
  directory: string
): 'directory' | 'missing' {
  let current = ctx.beadsDir;
  for (const segment of directory.split('/')) {
    current = join(current, segment);
    let kind: ReturnType<typeof ioLstatKind>;
    try {
      kind = ioLstatKind(current);
    } catch (error) {
      if (missingStoragePath(error)) return 'missing';
      backendIoFailure('inspect', { path: current }, error);
    }
    if (kind.directory) continue;
    throwBackend({
      code: 'unavailable',
      message: `backend storage path ${current} is not a real directory`,
    });
  }
  return 'directory';
}

export function listBackendStorageFileNames(ctx: BdBackendContext, directory: string): string[] {
  const file = { path: join(ctx.beadsDir, directory) };
  if (backendOwnedDirectoryKind(ctx, directory) === 'missing') return [];
  let scanned: ReturnType<typeof ioReadDirRawBounded>;
  try {
    scanned = ioReadDirRawBounded(file.path, BACKEND_STORAGE_LIST_ENTRY_BOUND);
  } catch (error) {
    backendIoFailure('list', file, error);
  }
  if (scanned.overflowed) {
    throwBackend({
      code: 'unavailable',
      message: `backend storage directory ${file.path} exceeds the enumeration safety bound`,
      retryable: true,
    });
  }
  return backendStorageEntryNames(scanned.entries, file.path).sort(compareUtf8);
}

function readBackendText(file: BackendStorageFile): string | undefined {
  let kind: ReturnType<typeof ioLstatKind>;
  try {
    kind = ioLstatKind(file.path);
  } catch (error) {
    if (missingStoragePath(error)) return undefined;
    backendIoFailure('inspect', file, error);
  }
  if (!kind.regularFile) {
    throwBackend({
      code: 'unavailable',
      message: `backend storage path ${file.path} is not a regular file`,
    });
  }
  try {
    return ioReadText(file.path);
  } catch (error) {
    backendIoFailure('read', file, error);
  }
}

const BACKEND_STORAGE_IGNORE = '*\n';

function backendStorageIgnoreFile(ctx: BdBackendContext): BackendStorageFile {
  return { path: join(ctx.beadsDir, 'bro-facade', '.gitignore') };
}

function writeBackendTextRaw(file: BackendStorageFile, content: string): void {
  try {
    ioWritePrivateTextAtomic({ path: file.path, content });
  } catch (error) {
    backendIoFailure('write', file, error);
  }
}

/* Keep every backend-private payload out of `git add -A` even when the
 * surrounding project's bd-generated ignore rules predate this backend. Git
 * honors an untracked nested .gitignore while deciding whether to descend into
 * the directory, and the `*` rule also hides the guard file itself. */
function ensureBackendStorageIgnored(ctx: BdBackendContext): void {
  const guard = backendStorageIgnoreFile(ctx);
  if (readBackendText(guard) === BACKEND_STORAGE_IGNORE) return;
  writeBackendTextRaw(guard, BACKEND_STORAGE_IGNORE);
}

function writeBackendText(ctx: BdBackendContext, file: BackendStorageFile, content: string): void {
  ensureBackendStorageIgnored(ctx);
  writeBackendTextRaw(file, content);
}

function auditHighWaterNow(ctx: BdBackendContext): number {
  const text = readBackendText(auditSequenceFile(ctx));
  if (text === undefined) return 0;
  const sequence = Number(text.trim());
  if (!Number.isSafeInteger(sequence)) {
    throwBackend({ code: 'unavailable', message: 'backend audit sequence counter is malformed' });
  }
  if (sequence < 0) {
    throwBackend({ code: 'unavailable', message: 'backend audit sequence counter is malformed' });
  }
  return sequence;
}

export function auditHighWater(ctx: BdBackendContext): ImplResult<number> {
  return captureBackend(() => auditHighWaterNow(ctx));
}

function parseAuditEvent(text: string, file: BackendStorageFile): AuditEvent {
  try {
    return JSON.parse(text) as AuditEvent;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throwBackend({
      code: 'unavailable',
      message: `backend audit event ${file.path} is malformed JSON: ${detail}`,
    });
  }
}

export function readAuditEvent(
  ctx: BdBackendContext,
  sequence: number
): ImplResult<AuditEvent | undefined> {
  return captureBackend(() => {
    const path = auditEventFile(ctx, sequence);
    const text = readBackendText(path);
    return text === undefined ? undefined : parseAuditEvent(text, path);
  });
}

/** Append one normalized backend-scoped audit row. Rows are individual
 *  operator-private JSON files addressed by a small durable sequence counter,
 *  so neither large transition snapshots nor journal growth ever ride one
 *  bd command argument or one unbounded kv-list output. */
function appendAuditNow(ctx: BdBackendContext, input: AuditMutationInput): AuditEvent {
  const sequence = auditHighWaterNow(ctx) + 1;
  const nativeEventId = `${AUDIT_EVENT_DIRECTORY}/${String(sequence).padStart(20, '0')}.json`;
  const event: AuditEvent = {
    id: `bd-audit-${sequence}`,
    at: ctx.now().toISOString(),
    sequence,
    actor: input.actor,
    action: input.action,
    object: { kind: input.objectKind, id: input.objectId },
    details: auditDetails(input),
    nativeEventId,
  };
  writeBackendText(ctx, auditEventFile(ctx, sequence), stableJson(event));
  writeBackendText(ctx, auditSequenceFile(ctx), String(sequence));
  return event;
}

export function appendAudit(
  ctx: BdBackendContext,
  input: AuditMutationInput
): ImplResult<AuditEvent> {
  return captureBackend(() => appendAuditNow(ctx, input));
}

interface StoredIdempotency {
  input: string;
  value: unknown;
}

const IDEMPOTENCY_DIRECTORY = 'bro-facade/idempotency';

function idempotencyFile(
  ctx: BdBackendContext,
  namespace: string,
  key: string
): BackendStorageFile {
  const digest = createHash('sha256').update(`${namespace}\0${key}`, 'utf8').digest('hex');
  return backendStorageFile(ctx, {
    directory: IDEMPOTENCY_DIRECTORY,
    fileName: `${digest}.json`,
  });
}

function isStoredIdempotency(value: unknown): value is StoredIdempotency {
  if (typeof value !== 'object' || value === null) return false;
  if (typeof property(value, 'input') !== 'string') return false;
  return Object.hasOwn(value, 'value');
}

function parseStoredIdempotency(text: string, file: BackendStorageFile): StoredIdempotency {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isStoredIdempotency(parsed)) throw new Error('expected an object with input and value');
    return parsed;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throwBackend({
      code: 'unavailable',
      message: `backend idempotency record ${file.path} is malformed JSON: ${detail}`,
    });
  }
}

function readStoredIdempotency(
  ctx: BdBackendContext,
  namespace: string,
  key: string
): ImplResult<StoredIdempotency | undefined> {
  return captureBackend(() => {
    const file = idempotencyFile(ctx, namespace, key);
    const text = readBackendText(file);
    return text === undefined ? undefined : parseStoredIdempotency(text, file);
  });
}

export function readIdempotency<T>(
  ctx: BdBackendContext,
  namespace: string,
  key: string,
  input: unknown
): ImplResult<{ hit: false } | { hit: true; value: T }> {
  const canonical = canonicalInput(input);
  if (canonical === undefined)
    return failureResult({ code: 'invalid', message: 'idempotent input is not JSON data' });
  const stored = readStoredIdempotency(ctx, namespace, key);
  if (stored.status === 'error')
    return failureResult({
      code: stored.error.code,
      message: stored.error.message,
      retryable: true,
    });
  if (stored.value === undefined) return ok({ hit: false });
  if (stored.value.input !== canonical) {
    return failureResult({
      code: 'conflict.idempotency',
      message: 'idempotency key was reused with different input',
    });
  }
  return ok({ hit: true, value: stored.value.value as T });
}

interface WriteIdempotencyInput<T> {
  namespace: string;
  key: string;
  input: unknown;
  value: T;
}

function writeIdempotency<T>(
  ctx: BdBackendContext,
  request: WriteIdempotencyInput<T>
): ImplResult<true> {
  const canonical = canonicalInput(request.input);
  if (canonical === undefined)
    return failureResult({ code: 'invalid', message: 'idempotent input is not JSON data' });
  return captureBackend(() => {
    writeBackendText(
      ctx,
      idempotencyFile(ctx, request.namespace, request.key),
      stableJson({ input: canonical, value: request.value })
    );
    return true;
  });
}

export interface IdempotencyRequest<T> {
  namespace: string;
  key: string;
  input: unknown;
  operation: () => ImplResult<T>;
  /** Best-effort compensation when the mutation succeeded but its replay
   *  marker cannot be persisted. Runs inside the same backend mutation lock;
   *  failure is loud rather than being converted into apparent success. */
  rollback?: () => void;
}

/** Run an operation under the spec's exact-input idempotency rule. The
 *  stored value is the implementation-boundary success payload, not a facade
 *  envelope — provenance and latency always belong to the facade layer. */
export function idempotent<T>(
  ctx: BdBackendContext,
  request: IdempotencyRequest<T>
): ImplResult<T> {
  const prior = readIdempotency<T>(ctx, request.namespace, request.key, request.input);
  if (prior.status === 'error')
    return failureResult({
      code: prior.error.code,
      message: prior.error.message,
      retryable: prior.error.retryable,
    });
  if (prior.value.hit) return ok(prior.value.value);
  const result = request.operation();
  if (result.status === 'error') return result;
  const written = writeIdempotency(ctx, { ...request, value: result.value });
  if (written.status === 'error') {
    request.rollback?.();
    return failureResult({
      code: written.error.code,
      message: written.error.message,
      retryable: true,
    });
  }
  return result;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(stableJson(value), 'utf8');
}
