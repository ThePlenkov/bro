/**
 * runtime-integrity — BRO-63 §Runtime integrity verification.
 *
 * Runtime reads `bro.lock` only. This module performs no resolution and no
 * network access: it validates the lock's shape, invokes the config layer's
 * hash-only recomputation probe and compares the result, verifies a whole
 * plugin tree before code execution, and verifies each dynamically read file
 * hash-on-read.
 * Artifact divergence refuses the load; config drift only produces one
 * structured warning while the last locked resolution remains in use.
 *
 * Loader contract: call `verifyRuntimeLock` once per invocation, call
 * `verifyPluginTreeIntegrity` before any code from that plugin executes,
 * and route every first file read through `verifyPluginFileIntegrity`
 * (using the returned bytes where the host can). This module deliberately
 * does not load or execute plugin code itself.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { type BroLock, type LockedPlugin, readBroLockDetailed } from './bro-lock.ts';
import { IoNotRegularFileError, ioLstatKind, ioReadRegularFileBytes } from './io.ts';
import {
  comparePathBytes,
  hashPluginTree,
  isManifestRelativePath,
  type ManifestEntry,
  PluginTreeError,
} from './tree-manifest.ts';
import { validateBroLockShape } from './runtime-lock-shape.ts';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type ConfigLayer = 'global' | 'project' | 'local';

export type RuntimeIntegrityCode =
  'lockfile.missing' | 'lockfile.invalid' | 'lockfile.integrity_mismatch' | 'config.drift';

export interface RuntimeIntegrityDiagnostic {
  code: RuntimeIntegrityCode;
  severity: 'error' | 'warning';
  message: string;
  fix?: string;
  plugin?: string;
  path?: string;
  details?: Record<string, unknown>;
}

export type IntegrityFailureReason =
  | 'path_invalid'
  | 'unlisted'
  | 'missing'
  | 'sha256'
  | 'mode'
  | 'unexpected'
  | 'symlink'
  | 'not_regular_file'
  | 'tree_unreadable'
  | 'tree_hash';

export class PluginIntegrityError extends Error {
  readonly code = 'lockfile.integrity_mismatch' as const;
  readonly pluginRef: string;
  readonly path?: string;
  readonly reason: IntegrityFailureReason;
  readonly diagnostic: RuntimeIntegrityDiagnostic;

  constructor(input: {
    pluginRef: string;
    path?: string;
    reason: IntegrityFailureReason;
    detail: string;
    details?: Record<string, unknown>;
  }) {
    super(
      `lockfile.integrity_mismatch: ${input.pluginRef}:${input.path ?? 'tree'}: ${input.detail}`
    );
    this.pluginRef = input.pluginRef;
    this.path = input.path;
    this.reason = input.reason;
    this.diagnostic = {
      code: this.code,
      severity: 'error',
      message: input.detail,
      plugin: input.pluginRef,
      ...(input.path === undefined ? {} : { path: input.path }),
      details: { reason: input.reason, ...input.details },
    };
  }
}

function integrityFailure(input: {
  pluginRef: string;
  path?: string;
  reason: IntegrityFailureReason;
  detail: string;
  details?: Record<string, unknown>;
}): never {
  throw new PluginIntegrityError(input);
}

export interface PluginTreeVerificationRequest {
  pluginRef: string;
  locked: LockedPlugin;
  root: string;
}

export interface PluginFileVerificationRequest extends PluginTreeVerificationRequest {
  path: string;
}

export interface VerifiedPluginTree {
  pluginRef: string;
  root: string;
  treeHash: string;
  manifest: ManifestEntry[];
}

export interface VerifiedPluginFile {
  pluginRef: string;
  path: string;
  sha256: string;
  mode: '644' | '755';
  /** The exact bytes whose hash was verified. Callers that execute or parse
   *  these bytes avoid a second, unverified read. */
  contents: Buffer;
}

function manifestAt(entries: ManifestEntry[], index: number): ManifestEntry {
  const entry = entries.at(index);
  if (entry === undefined) throw new Error(`manifest index out of range: ${index}`);
  return entry;
}

function fileMode(mode: number): '644' | '755' {
  return (mode & 0o111) !== 0 ? '755' : '644';
}

function statManifestPath(request: PluginFileVerificationRequest): {
  full: string;
  stat: ReturnType<typeof ioLstatKind>;
} {
  const { pluginRef, root, path } = request;
  const segments = path.split('/');
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    const parent = ioLstatKind(current);
    if (parent.symbolicLink) {
      fileMismatch({
        pluginRef,
        path,
        reason: 'symlink',
        detail: 'manifest parent path is a symlink',
      });
    }
    if (!parent.directory) {
      fileMismatch({
        pluginRef,
        path,
        reason: 'not_regular_file',
        detail: 'manifest parent path is not a directory',
      });
    }
  }
  const full = join(current, segments.at(-1) ?? '');
  return { full, stat: ioLstatKind(full) };
}

function fileMismatch(input: {
  pluginRef: string;
  path: string;
  reason: IntegrityFailureReason;
  detail: string;
  details?: Record<string, unknown>;
}): never {
  return integrityFailure(input);
}

function manifestEntryForRequest(request: PluginFileVerificationRequest): ManifestEntry {
  const { pluginRef, locked, path } = request;
  if (!isManifestRelativePath(path)) {
    fileMismatch({
      pluginRef,
      path,
      reason: 'path_invalid',
      detail: 'requested path is not a manifest-relative path',
    });
  }
  const entry = locked.manifest.find(row => row.path === path);
  if (entry === undefined) {
    fileMismatch({
      pluginRef,
      path,
      reason: 'unlisted',
      detail: 'file is absent from the plugin manifest',
    });
  }
  return entry;
}

function assertRegularManifestFile(
  request: PluginFileVerificationRequest,
  stat: ReturnType<typeof ioLstatKind>
): void {
  const { pluginRef, path } = request;
  if (stat.symbolicLink) {
    fileMismatch({ pluginRef, path, reason: 'symlink', detail: 'manifest file is a symlink' });
  }
  if (!stat.regularFile) {
    fileMismatch({
      pluginRef,
      path,
      reason: 'not_regular_file',
      detail: 'manifest file is not a regular file',
    });
  }
}

function fsErrorCode(err: unknown): string | undefined {
  const value =
    typeof err === 'object' && err !== null
      ? Object.getOwnPropertyDescriptor(err, 'code')?.value
      : undefined;
  return typeof value === 'string' ? value : undefined;
}

function readManifestFile(request: PluginFileVerificationRequest): {
  bytes: Buffer;
  mode: '644' | '755';
} {
  try {
    const { full, stat } = statManifestPath(request);
    assertRegularManifestFile(request, stat);
    const opened = ioReadRegularFileBytes(full);
    return { bytes: opened.bytes, mode: fileMode(opened.mode) };
  } catch (err) {
    if (err instanceof PluginIntegrityError) throw err;
    if (err instanceof IoNotRegularFileError) {
      fileMismatch({
        pluginRef: request.pluginRef,
        path: request.path,
        reason: 'not_regular_file',
        detail: 'manifest file changed to a non-regular file during verification',
      });
    }
    if (fsErrorCode(err) === 'ELOOP') {
      fileMismatch({
        pluginRef: request.pluginRef,
        path: request.path,
        reason: 'symlink',
        detail: 'manifest file changed to a symlink during verification',
      });
    }
    fileMismatch({
      pluginRef: request.pluginRef,
      path: request.path,
      reason: 'missing',
      detail: 'manifest file is missing or unreadable',
      details: { error: errorMessage(err) },
    });
  }
}

function verifyFileContent(
  request: PluginFileVerificationRequest,
  entry: ManifestEntry,
  read: { bytes: Buffer; mode: '644' | '755' }
): string {
  const { pluginRef, path } = request;
  const sha256 = createHash('sha256').update(read.bytes).digest('hex');
  if (sha256 !== entry.sha256) {
    fileMismatch({
      pluginRef,
      path,
      reason: 'sha256',
      detail: 'file content hash does not match the manifest',
      details: { expected: entry.sha256, actual: sha256 },
    });
  }
  if (read.mode !== entry.mode) {
    fileMismatch({
      pluginRef,
      path,
      reason: 'mode',
      detail: 'file executable mode does not match the manifest',
      details: { expected: entry.mode, actual: read.mode },
    });
  }
  return sha256;
}

/** Verify one manifest-relative file hash-on-read. No trust decision is
 *  cached here: every call reads the current bytes and mode bits again.
 *  A path absent from the embedded manifest — including a sibling added
 *  after setup — is refused before any filesystem read is attempted. */
export function verifyPluginFileIntegrity(
  request: PluginFileVerificationRequest
): VerifiedPluginFile {
  const entry = manifestEntryForRequest(request);
  const read = readManifestFile(request);
  const sha256 = verifyFileContent(request, entry, read);
  return {
    pluginRef: request.pluginRef,
    path: request.path,
    sha256,
    mode: read.mode,
    contents: read.bytes,
  };
}

type Divergence =
  | { reason: 'missing' | 'sha256' | 'mode'; entry: ManifestEntry; actual?: ManifestEntry }
  | { reason: 'unexpected'; entry: ManifestEntry };

function compareSamePathEntries(expected: ManifestEntry, actual: ManifestEntry): Divergence | null {
  if (expected.sha256 !== actual.sha256) return { reason: 'sha256', entry: expected, actual };
  if (expected.mode !== actual.mode) return { reason: 'mode', entry: expected, actual };
  return null;
}

/** Merge two byte-order-sorted manifests. The first divergence is therefore
 *  deterministic and is ordered by UTF-8 bytes, never by UTF-16 code units. */
function firstManifestDivergence(
  expected: ManifestEntry[],
  actual: ManifestEntry[]
): Divergence | null {
  let left = 0;
  let right = 0;
  while (left < expected.length && right < actual.length) {
    const order = comparePathBytes(manifestAt(expected, left).path, manifestAt(actual, right).path);
    if (order < 0) return { reason: 'missing', entry: manifestAt(expected, left) };
    if (order > 0) return { reason: 'unexpected', entry: manifestAt(actual, right) };
    const samePath = compareSamePathEntries(manifestAt(expected, left), manifestAt(actual, right));
    if (samePath !== null) return samePath;
    left += 1;
    right += 1;
  }
  if (left < expected.length) return { reason: 'missing', entry: manifestAt(expected, left) };
  if (right < actual.length) return { reason: 'unexpected', entry: manifestAt(actual, right) };
  return null;
}

function throwDivergence(request: { pluginRef: string; divergence: Divergence }): never {
  const { pluginRef, divergence } = request;
  const path = divergence.entry.path;
  if (divergence.reason === 'missing') {
    fileMismatch({
      pluginRef,
      path,
      reason: 'missing',
      detail: 'manifest file is missing from the plugin tree',
    });
  }
  if (divergence.reason === 'unexpected') {
    fileMismatch({
      pluginRef,
      path,
      reason: 'unexpected',
      detail: 'plugin tree contains a file absent from the manifest',
    });
  }
  const expected = divergence.reason === 'sha256' ? divergence.entry.sha256 : divergence.entry.mode;
  const actual =
    divergence.reason === 'sha256' ? divergence.actual?.sha256 : divergence.actual?.mode;
  fileMismatch({
    pluginRef,
    path,
    reason: divergence.reason,
    detail: `file ${divergence.reason} does not match the manifest`,
    details: { expected, actual },
  });
}

function scanFailure(request: PluginTreeVerificationRequest, err: unknown): never {
  const { pluginRef, locked, root } = request;
  // The scan failed before producing a manifest. Re-check the locked files
  // in manifest byte order so a missing or tampered required file keeps its
  // precise provenance instead of collapsing into a raw fs error.
  for (const entry of locked.manifest) {
    verifyPluginFileIntegrity({ pluginRef, locked, root, path: entry.path });
  }
  if (err instanceof PluginTreeError) {
    integrityFailure({
      pluginRef,
      path: err.treePath,
      reason: err.code === 'plugin.symlink' ? 'symlink' : 'path_invalid',
      detail: `plugin tree is invalid: ${err.message}`,
    });
  }
  integrityFailure({
    pluginRef,
    reason: 'tree_unreadable',
    detail: `plugin tree cannot be read: ${errorMessage(err)}`,
  });
}

function scanTree(request: PluginTreeVerificationRequest) {
  try {
    return hashPluginTree(request.root);
  } catch (err) {
    scanFailure(request, err);
  }
}

/** Verify the whole artifact tree before any plugin code executes. The scan
 *  covers every regular file on disk, so a tampered sibling, a missing
 *  manifest file, a mode change, or an unexpected added file all refuse the
 *  load with the specced `lockfile.integrity_mismatch` code. */
export function verifyPluginTreeIntegrity(
  request: PluginTreeVerificationRequest
): VerifiedPluginTree {
  const { pluginRef, locked, root } = request;
  const actual = scanTree(request);
  const divergence = firstManifestDivergence(locked.manifest, actual.entries);
  if (divergence !== null) throwDivergence({ pluginRef, divergence });
  if (actual.treeHash !== locked.treeHash) {
    integrityFailure({
      pluginRef,
      reason: 'tree_hash',
      detail: 'lockfile treeHash does not match its embedded manifest and the verified tree',
      details: { expected: locked.treeHash, actual: actual.treeHash },
    });
  }
  return { pluginRef, root, treeHash: actual.treeHash, manifest: actual.entries };
}

const CONFIG_LAYERS: readonly ConfigLayer[] = ['global', 'project', 'local'];

function configHash(hashes: BroLock['configHashes'], layer: ConfigLayer): string | undefined {
  const value = Object.getOwnPropertyDescriptor(hashes, layer)?.value;
  return typeof value === 'string' ? value : undefined;
}

/** Compare the lock's config hashes with hashes recomputed by the config
 *  layer for this invocation. BRO-64 owns how the transitive config hash is
 *  computed; this comparison owns the BRO-63 asymmetry exactly — drift warns
 *  and never refuses the locked resolution. Undefined means the layer's
 *  config was absent in that state, so creation and deletion are both drift. */
export function configDriftDiagnostic(
  expected: BroLock['configHashes'],
  recomputed: BroLock['configHashes']
): RuntimeIntegrityDiagnostic | null {
  const layers = CONFIG_LAYERS.filter(
    layer => configHash(expected, layer) !== configHash(recomputed, layer)
  );
  if (layers.length === 0) return null;
  return {
    code: 'config.drift',
    severity: 'warning',
    message: 'config files changed since bro setup; using the last locked resolution',
    fix: 'bro setup',
    details: { layers },
  };
}

export interface VerifiedRuntimeLock {
  /** null means zero plugins may load; bootstrap-core remains operational. */
  lock: BroLock | null;
  diagnostics: RuntimeIntegrityDiagnostic[];
}

export type RuntimeConfigHashProbe = () => BroLock['configHashes'];

export interface RuntimeLockVerificationOptions {
  /** Operator-named bro.lock path. */
  lockPath: string;
  /** Recompute config hashes for this invocation by hashing only, never by
   *  evaluating config. The probe is invoked once per verification call;
   *  BRO-64 owns discovery and transitive-closure hashing, while this
   *  verifier owns invoking the recomputation and comparing its result. */
  recomputeConfigHashes: RuntimeConfigHashProbe;
}

function configProbeFailureDiagnostic(err: unknown): RuntimeIntegrityDiagnostic {
  return {
    code: 'config.drift',
    severity: 'warning',
    message: 'config files could not be rehashed; using the last locked resolution',
    fix: 'bro setup',
    details: { probeError: errorMessage(err) },
  };
}

function recomputeConfigDrift(
  expected: BroLock['configHashes'],
  probe: RuntimeConfigHashProbe
): RuntimeIntegrityDiagnostic | null {
  try {
    return configDriftDiagnostic(expected, probe());
  } catch (err) {
    // Drift policy is availability with a loud warning. Even a hashing
    // failure must not become a mid-skill refusal; the structured warning
    // carries the provenance instead.
    return configProbeFailureDiagnostic(err);
  }
}

function missingLockDiagnostic(lockPath: string): RuntimeIntegrityDiagnostic {
  return {
    code: 'lockfile.missing',
    severity: 'error',
    message: `${lockPath} does not exist; zero plugins load`,
    fix: 'bro setup',
  };
}

function invalidLockDiagnostic(lockPath: string, reason: string): RuntimeIntegrityDiagnostic {
  return {
    code: 'lockfile.invalid',
    severity: 'error',
    message: `${lockPath} is not a valid bro.lock: ${reason}`,
    fix: 'bro setup',
  };
}

const CONTROL_RANGES = [
  [0, 31],
  [127, 159],
] as const;

function isControlChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 32;
  return CONTROL_RANGES.some(([low, high]) => code >= low && code <= high);
}

/** Lockfile keys and parser-adjacent validation paths are untrusted input.
 *  A structured diagnostic may be rendered in a terminal or forwarded to a
 *  log sink, so text copied into a human message is control-scrubbed and
 *  bounded here. The raw structural issue remains available from
 *  validateBroLockShape to callers that need machine handling. */
function diagnosticText(value: string): string {
  const chars = [...value];
  const shown = chars
    .slice(0, 160)
    .map(ch => (isControlChar(ch) ? '�' : ch))
    .join('');
  return shown + (chars.length > 160 ? '…' : '');
}

/** Read and validate the runtime lock. A missing or invalid lock returns
 *  `lock: null` with a structured error — zero plugins load, never a crash.
 *  Config drift is appended as exactly one warning and the valid last locked
 *  resolution is still returned, per the integrity-refuses/drift-warns split. */
export function verifyRuntimeLock(options: RuntimeLockVerificationOptions): VerifiedRuntimeLock {
  const { lockPath } = options;
  const read = readBroLockDetailed({ path: lockPath });
  if (read.status === 'missing') {
    return { lock: null, diagnostics: [missingLockDiagnostic(lockPath)] };
  }
  if (read.status === 'invalid') {
    return { lock: null, diagnostics: [invalidLockDiagnostic(lockPath, read.reason)] };
  }
  const shapeIssues = validateBroLockShape(read.lock);
  if (shapeIssues.length > 0) {
    const shown = shapeIssues
      .slice(0, 5)
      .map(row => `${diagnosticText(row.path)}: ${diagnosticText(row.message)}`);
    const hidden = shapeIssues.length - shown.length;
    const reason = hidden === 0 ? shown.join('; ') : `${shown.join('; ')}; and ${hidden} more`;
    return { lock: null, diagnostics: [invalidLockDiagnostic(lockPath, reason)] };
  }
  const diagnostics: RuntimeIntegrityDiagnostic[] = [];
  const drift = recomputeConfigDrift(read.lock.configHashes, options.recomputeConfigHashes);
  if (drift !== null) diagnostics.push(drift);
  return { lock: read.lock, diagnostics };
}
