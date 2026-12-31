/**
 * hook-event — the BRO-67 event invocation envelope and bootstrap-core
 * repository-state hash. This module owns data shape only: JSON-value
 * admission, canonical serialization, payload freezing, context creation,
 * and the content-sensitive `repoStateHash`. It never resolves plugins or
 * ordering; those are setup facts already fixed in `bro.lock`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { compareCodeUnits } from './compare.ts';
import { git } from './git.ts';
import { gitBytes } from './git-bytes.ts';
import { ioLstatKind, ioPathKind, ioReadRegularFileBytes } from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type HookPhase = 'validate' | 'transform' | 'observe';
export type HookDepth = 0 | 1;

/** Canonical JSON payloads are capped at 64 KiB (BRO-67 explicit bet). */
export const HOOK_PAYLOAD_MAX_BYTES = 65_536;
export const TRACKED_DELETION_MARKER = 'deleted';

const SYMLINK_ENTRY_PREFIX = 'symlink:';
const GITLINK_ENTRY_PREFIX = 'gitlink:';
const COMMIT_OID_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface AttentionCandidate {
  /** stable per logical message, not per emission. */
  messageId: string;
  severity: 'info' | 'warn' | 'urgent';
  /** canonical-size bounded text. */
  text: string;
}

export type ValidateResult =
  | undefined
  | { decision: 'allow'; attention?: AttentionCandidate[] }
  | { decision: 'veto'; code: string; message: string; details?: JsonValue };

export type TransformResult =
  | undefined
  | {
      payload: JsonValue;
      attention?: AttentionCandidate[];
    };

export type ObserveResult = undefined | { attention?: AttentionCandidate[] };
export type HookHandler<R> = (context: HookContext) => R | Promise<R>;

export interface HookEmission {
  slotId: string;
  payload: JsonValue;
}

export interface HookContext {
  eventId: string;
  slotId: string;
  phase: HookPhase;
  depth: HookDepth;
  /** causal provenance — absent at depth 0. */
  emittedBy?: { pluginId: string; eventId: string };
  /** RFC 3339 timestamp assigned when the event was accepted. */
  occurredAt: string;
  /** deterministic content-sensitive worktree hash owned by bootstrap-core. */
  repoStateHash: string;
  /** deep-frozen; handlers express mutation only through transform results. */
  payload: JsonValue;
  /** present only for transform and observe handlers. */
  emit?(event: HookEmission): void;
}

const OBJECT_PROTOTYPES = new Set<object | null>([Object.prototype, null]);

function plainJsonObject(value: object): value is Record<string, JsonValue> {
  return OBJECT_PROTOTYPES.has(Object.getPrototypeOf(value));
}

function finiteJsonNumber(value: number): boolean {
  return Number.isFinite(value);
}

function primitiveJsonValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && finiteJsonNumber(value))
  );
}

function arrayElementDescriptors(value: unknown[]): PropertyDescriptor[] | null {
  if (Object.getPrototypeOf(value) !== Array.prototype) return null;
  if (Object.getOwnPropertySymbols(value).length > 0) return null;
  const names = Object.getOwnPropertyNames(value).filter(name => name !== 'length');
  if (names.length !== value.length) return null;
  const descriptors: PropertyDescriptor[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !('value' in descriptor)) return null;
    descriptors.push(descriptor);
  }
  return descriptors;
}

function arrayJsonValue(value: unknown[], active: Set<object>): boolean {
  const descriptors = arrayElementDescriptors(value);
  if (descriptors === null || active.has(value)) return false;
  active.add(value);
  const valid = descriptors.every(descriptor => jsonValueWithActive(descriptor.value, active));
  active.delete(value);
  return valid;
}

function objectJsonValue(value: Record<string, unknown>, active: Set<object>): boolean {
  if (!plainJsonObject(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  if (active.has(value)) return false;
  const descriptors = Object.values(Object.getOwnPropertyDescriptors(value));
  if (!descriptors.every(descriptor => 'value' in descriptor)) return false;
  active.add(value);
  const valid = descriptors.every(descriptor => jsonValueWithActive(descriptor.value, active));
  active.delete(value);
  return valid;
}

function jsonValueWithActive(value: unknown, active: Set<object>): value is JsonValue {
  if (primitiveJsonValue(value)) return true;
  if (Array.isArray(value)) return arrayJsonValue(value, active);
  if (typeof value === 'object') {
    return objectJsonValue(value as Record<string, unknown>, active);
  }
  return false;
}

/** JSON values are exactly the closed data algebra of the spec: plain
 *  objects, arrays, strings, finite numbers, booleans, and null. Functions,
 *  class instances, dates, binary objects, bigints, symbols, cycles, NaN and
 *  infinities are not payload data. */
export function isJsonValue(value: unknown): value is JsonValue {
  return jsonValueWithActive(value, new Set<object>());
}

function canonicalJsonUnchecked(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJsonUnchecked(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJsonUnchecked(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface CanonicalPayload {
  value: JsonValue;
  canonical: string;
  bytes: number;
  sha256: string;
}

export type PayloadAdmission =
  | { ok: true; payload: CanonicalPayload }
  | {
      ok: false;
      code: 'hook.payload_invalid' | 'hook.payload_too_large';
      reason: string;
    };

/** Canonicalize and fingerprint one admitted payload. Canonical object keys
 *  are lexicographic by UTF-16 code unit exactly as BRO-67 specifies; byte
 *  ordering is reserved for paths and lockfile ordering. */
export function admitJsonPayload(value: unknown): PayloadAdmission {
  if (!isJsonValue(value)) {
    return {
      ok: false,
      code: 'hook.payload_invalid',
      reason: 'payload is outside the closed JSON-value algebra',
    };
  }
  const canonical = canonicalJsonUnchecked(value);
  const bytes = Buffer.byteLength(canonical, 'utf8');
  if (bytes > HOOK_PAYLOAD_MAX_BYTES) {
    return {
      ok: false,
      code: 'hook.payload_too_large',
      reason: `canonical payload is ${bytes} bytes; limit is ${HOOK_PAYLOAD_MAX_BYTES}`,
    };
  }
  return {
    ok: true,
    payload: {
      value,
      canonical,
      bytes,
      sha256: createHash('sha256').update(canonical, 'utf8').digest('hex'),
    },
  };
}

/** Canonical JSON of an already validated value. Exported for tests and for
 *  provenance code that carries a validated `JsonValue` rather than unknown
 *  input. */
export function canonicalJson(value: JsonValue): string {
  return canonicalJsonUnchecked(value);
}

export function canonicalPayloadHash(value: JsonValue): string {
  return createHash('sha256').update(canonicalJsonUnchecked(value), 'utf8').digest('hex');
}

function jsonChildren(value: JsonValue): JsonValue[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'object' && value !== null) return Object.values(value);
  return [];
}

/** Deep-freeze a JSON tree. Cycles are impossible after admission; duplicate
 *  references are harmless because freezing is idempotent. */
export function deepFreezeJson<T extends JsonValue>(value: T): T {
  for (const item of jsonChildren(value)) deepFreezeJson(item);
  return Object.freeze(value) as T;
}

export interface HookContextInput {
  slotId: string;
  phase: HookPhase;
  depth: HookDepth;
  payload: JsonValue;
  repoStateHash: string;
  eventId?: string;
  occurredAt?: string;
  emittedBy?: { pluginId: string; eventId: string };
  onEmit?: (event: HookEmission, emittedBy: { pluginId: string; eventId: string }) => void;
  pluginId?: string;
}

function emissionCapable(phase: HookPhase): boolean {
  return phase === 'transform' || phase === 'observe';
}

function requiredProvenancePluginId(pluginId: string | undefined): string {
  if (pluginId === undefined) throw new Error('emission-capable hook context requires pluginId');
  if (pluginId === '')
    throw new Error('emission-capable hook context requires a non-empty pluginId');
  return pluginId;
}

/** Construct one immutable invocation envelope. `randomUUID` is lowercase
 *  RFC 4122 v4 by Node's contract; tests may pass a fixed id through the
 *  optional seam. Validate receives no emit capability structurally. */
export function createHookContext(input: HookContextInput): HookContext {
  if ((input.depth === 0) !== (input.emittedBy === undefined)) {
    throw new Error('hook context causal invariant: emittedBy exists exactly at depth 1');
  }
  const eventId = input.eventId ?? randomUUID();
  const payload = deepFreezeJson(input.payload);
  const base: HookContext = {
    eventId,
    slotId: input.slotId,
    phase: input.phase,
    depth: input.depth,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    repoStateHash: input.repoStateHash,
    payload,
  };
  if (input.emittedBy !== undefined) {
    base.emittedBy = Object.freeze({ ...input.emittedBy });
  }
  if (emissionCapable(input.phase) && input.onEmit !== undefined) {
    const emittedBy = Object.freeze({
      pluginId: requiredProvenancePluginId(input.pluginId),
      eventId,
    });
    const onEmit = input.onEmit;
    base.emit = event => {
      onEmit(event, emittedBy);
    };
  }
  return Object.freeze(base);
}

interface DirtyPathRow {
  xy: string;
  path: string;
}

const UTF8_PATH_FATAL = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});

function decodePathBytes(bytes: Buffer): string {
  try {
    return UTF8_PATH_FATAL.decode(bytes);
  } catch {
    throw new Error(`git status path is not valid UTF-8: ${bytes.toString('hex')}`);
  }
}

function nulRecords(output: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  while (start <= output.length) {
    const end = output.indexOf(0, start);
    if (end < 0) {
      if (start < output.length) records.push(output.subarray(start));
      return records;
    }
    records.push(output.subarray(start, end));
    start = end + 1;
  }
  return records;
}

function porcelainRow(record: Buffer): DirtyPathRow {
  if (record.length < 3) throw new Error('malformed git status record');
  return {
    xy: record.subarray(0, 2).toString('ascii'),
    path: decodePathBytes(record.subarray(3)),
  };
}

/** Parse `git status --porcelain=v1 -z` without lossy filename decoding.
 *  In the NUL format a rename/copy source follows its target as a bare
 *  record. A rename source is itself a dirty tracked deletion and must join
 *  the hash input; a copy source remains clean and is skipped. */
type SourceKind = 'none' | 'rename' | 'copy';

function sourceKindFor(row: DirtyPathRow): SourceKind {
  if (row.xy.includes('R')) return 'rename';
  if (row.xy.includes('C')) return 'copy';
  return 'none';
}

function appendRenameSource(rows: DirtyPathRow[], record: Buffer, kind: SourceKind): void {
  if (kind === 'rename') rows.push({ xy: 'D ', path: decodePathBytes(record) });
}

export function parsePorcelainZBytes(output: Buffer): DirtyPathRow[] {
  const rows: DirtyPathRow[] = [];
  let sourceKind: SourceKind = 'none';
  for (const record of nulRecords(output)) {
    if (record.length === 0) continue;
    if (sourceKind !== 'none') {
      appendRenameSource(rows, record, sourceKind);
      sourceKind = 'none';
      continue;
    }
    const row = porcelainRow(record);
    rows.push(row);
    sourceKind = sourceKindFor(row);
  }
  return rows;
}

/** String convenience wrapper for already-decoded porcelain output. Runtime
 *  hashing uses the byte form so invalid UTF-8 cannot collapse distinct
 *  filenames through replacement characters. */
export function parsePorcelainZ(output: string): DirtyPathRow[] {
  return parsePorcelainZBytes(Buffer.from(output, 'utf8'));
}

function dirtyRows(output: Buffer): DirtyPathRow[] {
  const byPath = new Map<string, DirtyPathRow>();
  for (const row of parsePorcelainZBytes(output)) {
    if (!byPath.has(row.path)) byPath.set(row.path, row);
  }
  return [...byPath.values()].sort((left, right) => comparePathBytes(left.path, right.path));
}

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function missingTrackedDeletion(err: unknown, row: DirtyPathRow): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return (code === 'ENOENT' || code === 'ENOTDIR') && row.xy.includes('D');
}

type DirtyEntryKind = ReturnType<typeof ioLstatKind>;

interface DirtyEntryInput {
  path: string;
  kind: DirtyEntryKind;
}

function readRegularFileEntry({ path }: DirtyEntryInput): string {
  return sha256Bytes(ioReadRegularFileBytes(path).bytes);
}

function readSymlinkEntry({ path, kind }: DirtyEntryInput): string {
  if (kind.symlinkTargetBytes === undefined) {
    throw new Error(`symlink target bytes missing for dirty path: ${path}`);
  }
  return `${SYMLINK_ENTRY_PREFIX}${sha256Bytes(kind.symlinkTargetBytes)}`;
}

function readGitlinkEntry({ path }: DirtyEntryInput): string {
  if (ioPathKind(join(path, '.git')) === null) {
    throw new Error(`dirty directory is not a gitlink worktree: ${path}`);
  }
  const oid = git(['-C', path, 'rev-parse', 'HEAD']).trim();
  if (!COMMIT_OID_HEX.test(oid)) {
    throw new Error(`gitlink HEAD is not a lowercase hex commit oid: ${path}`);
  }
  return `${GITLINK_ENTRY_PREFIX}${sha256Bytes(Buffer.from(oid, 'ascii'))}`;
}

interface DirtyEntryReader {
  matches: (kind: DirtyEntryKind) => boolean;
  read: (input: DirtyEntryInput) => string;
}

const DIRTY_ENTRY_READERS: readonly DirtyEntryReader[] = [
  { matches: kind => kind.regularFile, read: readRegularFileEntry },
  { matches: kind => kind.symbolicLink, read: readSymlinkEntry },
  { matches: kind => kind.directory, read: readGitlinkEntry },
];

function readDirtyEntry(repoPath: string, row: DirtyPathRow): string {
  const path = join(repoPath, row.path);
  try {
    const kind = ioLstatKind(path, { includeSymlinkTarget: true });
    const reader = DIRTY_ENTRY_READERS.find(entry => entry.matches(kind));
    if (reader === undefined) {
      throw new Error(`dirty path has no BRO-67 byte encoding: ${row.path}`);
    }
    return reader.read({ path, kind });
  } catch (err) {
    if (missingTrackedDeletion(err, row)) return TRACKED_DELETION_MARKER;
    throw err;
  }
}

/**
 * Compute BRO-67's content-sensitive repository state hash. The preimage is
 * the HEAD commit id followed, for every dirty path sorted by UTF-8 bytes, by
 * exactly `<path>\0<entry>\0`. A regular file's entry is the lowercase hex
 * SHA-256 of its bytes. A tracked deletion contributes the literal `deleted`;
 * symlinks and gitlinks carry `symlink:` / `gitlink:` before the lowercase hex
 * SHA-256 of their target bytes or lowercase ASCII commit-oid bytes. Those
 * prefixes contain non-hex characters, so typed entries cannot collide with a
 * bare blob digest. Non-regular, non-link entries without a git worktree at
 * the dirty directory boundary fail loudly. An unchanged clean worktree
 * therefore hashes only the fixed-length HEAD id.
 */
export function computeRepoStateHash(repoPath: string): string {
  const head = git(['-C', repoPath, 'rev-parse', 'HEAD']).trim();
  const status = gitBytes([
    '-C',
    repoPath,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);
  const hash = createHash('sha256').update(head, 'utf8');
  for (const row of dirtyRows(status)) {
    hash.update(row.path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(readDirtyEntry(repoPath, row), 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}
