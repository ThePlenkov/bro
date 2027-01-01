/** arena-bundle — BRO-70.1 materialization and integrity verification.
 *
 *  Setup is the control plane: it verifies immutable input trees, copies
 *  them into a content-identified bundle, and atomically publishes that
 *  bundle. Nothing here resolves or invokes `arena.agent`; execution is
 *  deliberately outside this slice. Verification is the measurement-plane
 *  precondition every later runner must pass before it may trust an input.
 */
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { ArtifactFetchOptions } from './artifact-context.ts';
import { materializeRegistryArtifact } from './artifact-fetch.ts';
import {
  type ArenaArtifactRecord,
  type ArenaArtifactRef,
  type ArenaExperimentConfig,
  type ArenaExperimentManifest,
  ARENA_ARMS,
  ARENA_TERMINAL_CLASSES,
  arenaExperimentId,
  canonicalRfc8785Json,
  createArenaExperimentManifest,
  isArenaExperimentId,
  isArenaSlug,
  ArenaManifestError,
  parseArenaExperimentConfig,
  parseArenaExperimentManifest,
} from './arena-manifest.ts';
import {
  ioEnsureDirectory,
  IoFileTooLargeError,
  ioEnsureParent,
  ioLstatKind,
  ioPathKind,
  ioReadDirRaw,
  ioReadRegularFileBytes,
  ioRealpath,
  ioRemoveArtifactTree,
  ioRename,
  ioWriteArtifactBytes,
  ioWriteBytesIfAbsent,
  ioWriteText,
} from './io.ts';
import type { ResolutionPlugin } from './resolution.ts';
import {
  comparePathBytes,
  hashPluginTree,
  isManifestRelativePath,
  type ManifestEntry,
} from './tree-manifest.ts';

export type ArenaBundleErrorCode =
  | 'arena.bundle_invalid'
  | 'arena.experiment_exists'
  | 'arena.experiment_unknown'
  | 'arena.integrity_mismatch'
  | 'arena.run_already_terminal'
  | 'arena.run_ambiguous'
  | 'arena.run_unknown'
  | 'arena.export_invalid'
  | 'arena.export_exists';

export interface ArenaBundleIssue {
  path: string;
  message: string;
}

export class ArenaBundleError extends Error {
  readonly code: ArenaBundleErrorCode;
  readonly issues: readonly ArenaBundleIssue[];

  constructor(
    code: ArenaBundleErrorCode,
    message: string,
    issues: readonly ArenaBundleIssue[] = []
  ) {
    super(message);
    this.name = 'ArenaBundleError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

export interface ArenaSetupOptions {
  /** Experiments root. Defaults to `~/.local/state/bro/arena/experiments`. */
  root?: string;
  /** Base for operator-authored relative artifact paths; CLI passes the
   *  experiment config file's directory. */
  baseDir?: string;
  homeDir?: string;
  artifactFetch?: ArtifactFetchOptions;
}

export interface ArenaSetupResult {
  experimentId: string;
  path: string;
  manifest: ArenaExperimentManifest;
  materialized: boolean;
}

export interface ArenaBundleVerification {
  experimentId: string;
  path: string;
  manifest: ArenaExperimentManifest;
}

export interface ArenaAbortResult {
  experimentId: string;
  runId: string;
  path: string;
  alreadyAborted: boolean;
}

export interface ArenaExportResult {
  experimentId: string;
  outputPath: string;
  sidecarRoot: string;
  rowCount: number;
  sidecarFileCount: number;
  incompleteRunCount: number;
}

interface ArenaRunExport {
  runId: string;
  root: string;
  row: Record<string, unknown> | null;
}

interface CopiedArtifact {
  role: string;
  ref: ArenaArtifactRef;
  record: ArenaArtifactRecord;
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const EXPORT_MARKER = 'bro-arena-export-v1\n';
const ARENA_CONFIG_MAX_BYTES = 1024 * 1024;
const ARENA_MANIFEST_MAX_BYTES = 1024 * 1024;
const ARENA_LEDGER_MAX_BYTES = 1024 * 1024;
const ROOT_ENTRIES = [
  { name: 'inputs', directory: true },
  { name: 'manifest.json', directory: false },
  { name: 'runs', directory: true },
] as const;
const INPUT_ENTRIES = [
  { name: 'adapters', directory: true },
  { name: 'corpus', directory: true },
  { name: 'runner', directory: true },
  { name: 'treatments', directory: true },
  { name: 'verifiers', directory: true },
] as const;
const terminalClassSchema = z.enum(ARENA_TERMINAL_CLASSES);
const rfc3339Schema = z
  .string()
  .refine(
    value => z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success,
    'must be a valid RFC 3339 timestamp'
  );

/** Terminal ledger v1 as BRO-70 names it. The object is deliberately loose
 *  after these owned keys: BRO-20 owns outcome and metric fields, so arena
 *  passes them through without redefining them, while identity, ordering,
 *  timing, artifact provenance, and terminal class remain validation
 *  requirements rather than optional prose. */
const terminalLedgerSchema = z.looseObject({
  schemaVersion: z.literal(1),
  runId: z.string().refine(isArenaSlug, 'must be a lowercase dashed run id'),
  cellId: z.string().min(1),
  arm: z.enum(ARENA_ARMS),
  repeat: z.number().int().min(1),
  adapterEnvironment: z.string().refine(isArenaSlug, 'must be a lowercase dashed environment id'),
  startedAt: rfc3339Schema,
  finishedAt: rfc3339Schema,
  artifactRefs: z
    .record(z.string(), z.unknown())
    .refine(value => Object.keys(value).length > 0, 'must name at least one artifact reference'),
  terminalClass: terminalClassSchema,
});

const abortMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.string().refine(isArenaSlug, 'must be a lowercase dashed run id'),
  terminalClass: z.literal('aborted'),
  reason: z.string().refine(value => value.trim() !== '', 'must be non-empty'),
  abortedAt: rfc3339Schema,
});

function issue(path: string, message: string): ArenaBundleIssue {
  return { path, message };
}

function fail(
  code: ArenaBundleErrorCode,
  message: string,
  issues: readonly ArenaBundleIssue[] = []
): never {
  const first = issues.at(0);
  const detail = first === undefined ? '' : `: ${first.path} ${first.message}`;
  throw new ArenaBundleError(code, `${message}${detail}`, issues);
}

function bundlePath(input: { root: string; experimentId: string }): string {
  return join(input.root, input.experimentId);
}

/** The specced default experiments root. `--root` replaces this whole root,
 *  not merely the machine-local home prefix. */
export function defaultArenaExperimentsRoot(homeDir = homedir()): string {
  return join(homeDir, '.local', 'state', 'bro', 'arena', 'experiments');
}

function experimentsRoot(options: ArenaSetupOptions): string {
  const root = options.root ?? defaultArenaExperimentsRoot(options.homeDir);
  if (!isAbsolute(root)) throw new TypeError('arena experiments root must be absolute');
  return root;
}

function bundleRelativeJoin(input: { root: string; path: string }): string {
  if (!isManifestRelativePath(input.path)) {
    fail('arena.bundle_invalid', 'arena bundle contains a non-contained relative path', [
      issue(input.path, 'must be a contained manifest-relative path'),
    ]);
  }
  return join(input.root, ...input.path.split('/'));
}

function artifactPseudoPlugin(ref: ArenaArtifactRef): ResolutionPlugin {
  if (ref.type === 'path') throw new TypeError('local path artifacts do not use registry fetch');
  return {
    ref: '@arena/frozen-input',
    version: '0.0.0',
    implements: [],
    origin: {
      type: 'registry',
      registry: 'wild',
      source: ref.url,
      treeHash: ref.sha256,
      artifact:
        ref.type === 'tarball'
          ? { type: 'tarball', url: ref.url }
          : { type: 'git', url: ref.url, ref: ref.ref },
      untrusted: true,
    },
  };
}

async function artifactSourceRoot(
  input: CopiedArtifact,
  options: ArenaSetupOptions
): Promise<string> {
  const { ref } = input;
  if (ref.type === 'path') {
    const base = options.baseDir ?? process.cwd();
    return resolve(base, ref.path);
  }
  const fetched = await materializeRegistryArtifact(
    artifactPseudoPlugin(ref),
    options.artifactFetch ?? {}
  );
  return fetched.artifactPath;
}

function sha256Bytes(bytes: Buffer): string {
  // Hash exactly the bytes being written, not a second read of a mutable
  // source file.
  return createHash('sha256').update(bytes).digest('hex');
}

function entryMode(mode: ManifestEntry['mode']): 0o644 | 0o755 {
  return mode === '755' ? 0o755 : 0o644;
}

function copyOneEntry(input: {
  sourceRoot: string;
  targetRoot: string;
  entry: ManifestEntry;
  role: string;
}): void {
  const segments = input.entry.path.split('/');
  const source = join(input.sourceRoot, ...segments);
  const target = join(input.targetRoot, ...segments);
  const opened = ioReadRegularFileBytes(source);
  const actual = sha256Bytes(opened.bytes);
  const actualMode = opened.mode & 0o111 ? '755' : '644';
  if (actual !== input.entry.sha256 || actualMode !== input.entry.mode) {
    fail('arena.integrity_mismatch', `arena input ${input.role} changed during materialization`, [
      issue(input.entry.path, 'file bytes no longer match the verified tree manifest'),
    ]);
  }
  ioWriteArtifactBytes(target, opened.bytes, entryMode(input.entry.mode));
}

function measureInputTree(input: {
  sourceRoot: string;
  role: string;
}): ReturnType<typeof hashPluginTree> {
  try {
    return hashPluginTree(input.sourceRoot);
  } catch (err) {
    fail('arena.integrity_mismatch', `arena input ${input.role} cannot be measured`, [
      issue(input.role, (err as Error).message),
    ]);
  }
}

function copyVerifiedTree(input: {
  sourceRoot: string;
  targetRoot: string;
  expectedHash: string;
  role: string;
}): void {
  const tree = measureInputTree({ sourceRoot: input.sourceRoot, role: input.role });
  if (tree.treeHash !== input.expectedHash) {
    fail('arena.integrity_mismatch', `arena input ${input.role} hash does not match its pin`, [
      issue(input.role, `expected ${input.expectedHash}, measured ${tree.treeHash}`),
    ]);
  }
  ioEnsureDirectory(input.targetRoot);
  for (const entry of tree.entries) {
    copyOneEntry({ ...input, entry });
  }
  const copied = measureInputTree({ sourceRoot: input.targetRoot, role: input.role });
  if (copied.treeHash !== input.expectedHash) {
    fail('arena.integrity_mismatch', `arena input ${input.role} copy hash does not match its pin`, [
      issue(input.role, `expected ${input.expectedHash}, copied ${copied.treeHash}`),
    ]);
  }
}

function pathContains(input: { parent: string; child: string }): boolean {
  const rel = relative(input.parent, input.child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertLocalSourceOutsideStaging(input: {
  sourceRoot: string;
  staging: string;
  role: string;
}): void {
  const source = ioRealpath(input.sourceRoot);
  const stage = ioRealpath(input.staging);
  if (pathContains({ parent: source, child: stage })) {
    fail('arena.bundle_invalid', 'arena local input contains its own experiment staging root', [
      issue(
        input.role,
        'choose an input outside the experiments root; recursive inputs cannot freeze'
      ),
    ]);
  }
}

async function materializeArtifact(
  input: CopiedArtifact,
  staging: string,
  options: ArenaSetupOptions
): Promise<void> {
  const sourceRoot = await artifactSourceRoot(input, options);
  if (input.ref.type === 'path' && ioPathKind(sourceRoot) !== null)
    assertLocalSourceOutsideStaging({ sourceRoot, staging, role: input.role });
  copyVerifiedTree({
    sourceRoot,
    targetRoot: bundleRelativeJoin({ root: staging, path: input.record.path }),
    expectedHash: input.record.sha256,
    role: input.role,
  });
}

interface MaterializationInput {
  config: ArenaExperimentConfig;
  manifest: ArenaExperimentManifest;
}

function requiredMapValue<K, V>(map: ReadonlyMap<K, V>, key: K, role: string): V {
  const value = map.get(key);
  if (value === undefined) throw new TypeError(`arena manifest/config mismatch for ${role}`);
  return value;
}

function artifactJobInputs(input: MaterializationInput): CopiedArtifact[] {
  const { config, manifest } = input;
  const jobs: CopiedArtifact[] = [
    { role: 'runner', ref: config.runner.artifact, record: manifest.runner },
    { role: 'corpus', ref: config.corpus.artifact, record: manifest.corpus },
  ];
  const environments = new Map(config.agentEnvironments.map(row => [row.id, row]));
  const treatments = new Map(config.treatments.map(row => [row.arm, row]));
  const verifiers = new Map(config.verifiers.map(row => [row.id, row]));
  jobs.push(
    ...manifest.agentEnvironments.map(row => ({
      role: `adapter:${row.id}`,
      ref: requiredMapValue(environments, row.id, `adapter:${row.id}`).adapter,
      record: row.adapter,
    })),
    ...manifest.treatments.flatMap(row => {
      const artifact = treatments.get(row.arm)?.artifact;
      return artifact === null || artifact === undefined || row.artifact === null
        ? []
        : [{ role: `treatment:${row.arm}`, ref: artifact, record: row.artifact }];
    }),
    ...manifest.verifiers.map(row => ({
      role: `verifier:${row.id}`,
      ref: requiredMapValue(verifiers, row.id, `verifier:${row.id}`).artifact,
      record: row.artifact,
    }))
  );
  return jobs;
}

function writeFrozenLayout(input: { staging: string; manifest: ArenaExperimentManifest }): void {
  for (const entry of INPUT_ENTRIES) {
    ioEnsureDirectory(join(input.staging, 'inputs', entry.name));
  }
  ioEnsureDirectory(join(input.staging, 'runs'));
  ioWriteText(join(input.staging, 'manifest.json'), canonicalRfc8785Json(input.manifest));
}

async function populateStaging(input: {
  staging: string;
  config: ArenaExperimentConfig;
  manifest: ArenaExperimentManifest;
  options: ArenaSetupOptions;
}): Promise<void> {
  writeFrozenLayout({ staging: input.staging, manifest: input.manifest });
  const jobs = artifactJobInputs(input).sort((left, right) =>
    comparePathBytes(left.role, right.role)
  );
  for (const job of jobs) {
    await materializeArtifact(job, input.staging, input.options);
  }
}

function stagingPath(input: { root: string; experimentId: string }): string {
  return join(
    input.root,
    `.${input.experimentId}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  );
}

function publishStaging(input: { staging: string; target: string }): boolean {
  try {
    ioRename(input.staging, input.target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
    throw err;
  }
}

function existingBundle(input: {
  target: string;
  experimentId: string;
}): ArenaBundleVerification | null {
  if (ioPathKind(input.target) !== 'directory') return null;
  return verifyArenaExperimentBundle(input.target, { expectedExperimentId: input.experimentId });
}

async function setupNewExperiment(input: {
  root: string;
  experimentId: string;
  target: string;
  config: ArenaExperimentConfig;
  manifest: ArenaExperimentManifest;
  options: ArenaSetupOptions;
}): Promise<ArenaSetupResult> {
  const staging = stagingPath({ root: input.root, experimentId: input.experimentId });
  ioEnsureDirectory(staging);
  let published = false;
  try {
    await populateStaging({
      staging,
      config: input.config,
      manifest: input.manifest,
      options: input.options,
    });
    verifyArenaExperimentBundle(staging, { expectedExperimentId: input.experimentId });
    published = publishStaging({ staging, target: input.target });
  } finally {
    if (!published) ioRemoveArtifactTree(staging);
  }
  if (!published) {
    const winner = existingBundle({ target: input.target, experimentId: input.experimentId });
    if (winner === null) {
      fail('arena.experiment_exists', 'arena experiment path is occupied by invalid content', [
        issue(input.target, 'refusing to replace a non-bundle path'),
      ]);
    }
    if (canonicalRfc8785Json(winner.manifest) !== canonicalRfc8785Json(input.manifest)) {
      fail('arena.experiment_exists', 'arena experiment id collision names a different manifest', [
        issue(input.target, 'truncated content-addressed ids must never alias distinct inputs'),
      ]);
    }
    return { ...winner, materialized: false };
  }
  return {
    experimentId: input.experimentId,
    path: input.target,
    manifest: input.manifest,
    materialized: true,
  };
}

function configInvalid(input: { path: string; message: string }): never {
  throw new ArenaManifestError(
    'arena.config_invalid',
    `arena experiment config is invalid: ${input.message}`,
    [{ path: input.path, message: input.message }]
  );
}

/** Read one strict-JSON experiment config through the guarded io seam. The
 *  input is bounded because frozen experiments are control-plane manifests,
 *  not arbitrary payload containers. */
export function readArenaExperimentConfigFile(path: string): unknown {
  if (!isAbsolute(path)) throw new TypeError('arena experiment config path must be absolute');
  let opened: { bytes: Buffer; mode: number };
  try {
    opened = ioReadRegularFileBytes(path, { maxBytes: ARENA_CONFIG_MAX_BYTES });
  } catch (err) {
    if (err instanceof IoFileTooLargeError) {
      configInvalid({ path, message: `must not exceed ${ARENA_CONFIG_MAX_BYTES} bytes` });
    }
    throw err;
  }
  let text: string;
  try {
    text = UTF8_FATAL.decode(opened.bytes);
  } catch {
    configInvalid({ path, message: 'must be valid UTF-8' });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    configInvalid({ path, message: 'must be strict JSON' });
  }
}

/** File-based setup entry used by the CLI. Relative artifact paths resolve
 *  beside the experiment config, never beside the operator's incidental cwd. */
export async function setupArenaExperimentFile(
  path: string,
  options: ArenaSetupOptions = {}
): Promise<ArenaSetupResult> {
  const config = readArenaExperimentConfigFile(path);
  return setupArenaExperiment(config, {
    ...options,
    baseDir: options.baseDir ?? dirname(path),
  });
}

/** Resolve and materialize an experiment without starting any run. Re-running
 *  setup with byte-identical semantic inputs is idempotent; any input change
 *  hashes to a different experiment id and therefore a different bundle. */
export async function setupArenaExperiment(
  configInput: unknown,
  options: ArenaSetupOptions = {}
): Promise<ArenaSetupResult> {
  const config = parseArenaExperimentConfig(configInput);
  const manifest = createArenaExperimentManifest(config);
  const experimentId = arenaExperimentId(manifest);
  const root = experimentsRoot(options);
  const target = bundlePath({ root, experimentId });
  const existing = existingBundle({ target, experimentId });
  if (existing !== null) {
    if (canonicalRfc8785Json(existing.manifest) !== canonicalRfc8785Json(manifest)) {
      fail('arena.experiment_exists', 'arena experiment id collision names a different manifest', [
        issue(target, 'truncated content-addressed ids must never alias distinct inputs'),
      ]);
    }
    return { ...existing, materialized: false };
  }
  if (ioPathKind(target) !== null) {
    fail('arena.experiment_exists', 'arena experiment id is occupied by invalid content', [
      issue(target, 'content-addressed experiment ids are immutable'),
    ]);
  }
  ioEnsureDirectory(root);
  return setupNewExperiment({ root, experimentId, target, config, manifest, options });
}

function decodeEntryName(bytes: Buffer): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    fail('arena.bundle_invalid', 'arena bundle contains a non-UTF-8 filename');
  }
}

interface DirEntryFact {
  name: string;
  directory: boolean;
  file: boolean;
}

function directoryFacts(input: { path: string }): DirEntryFact[] {
  return ioReadDirRaw(input.path)
    .map(entry => ({
      name: decodeEntryName(entry.name),
      directory: entry.isDirectory(),
      file: entry.isFile(),
    }))
    .sort((left, right) => comparePathBytes(left.name, right.name));
}

function expectedFacts(rows: readonly { name: string; directory: boolean }[]): DirEntryFact[] {
  return rows
    .map(row => ({ name: row.name, directory: row.directory, file: !row.directory }))
    .sort((left, right) => comparePathBytes(left.name, right.name));
}

function factMismatch(left: DirEntryFact, right: DirEntryFact): boolean {
  return left.name !== right.name || left.directory !== right.directory || left.file !== right.file;
}

function expectEntries(
  path: string,
  expected: readonly { name: string; directory: boolean }[],
  label: string
): void {
  const actual = directoryFacts({ path });
  const wanted = expectedFacts(expected);
  const mismatch =
    actual.length !== wanted.length ||
    actual.some((row, index) => factMismatch(row, wanted.at(index) ?? row));
  if (mismatch) {
    fail('arena.bundle_invalid', `arena bundle ${label} entries do not match the frozen layout`, [
      issue(label, `expected ${wanted.map(row => row.name).join(',')}`),
    ]);
  }
}

function entryNames(manifest: ArenaExperimentManifest): {
  adapters: { name: string; directory: boolean }[];
  treatments: { name: string; directory: boolean }[];
  verifiers: { name: string; directory: boolean }[];
} {
  return {
    adapters: manifest.agentEnvironments
      .map(row => ({ name: row.id, directory: true }))
      .sort((left, right) => comparePathBytes(left.name, right.name)),
    treatments: manifest.treatments.flatMap(row =>
      row.artifact === null ? [] : [{ name: row.arm, directory: true }]
    ),
    verifiers: manifest.verifiers.map(row => ({ name: row.id, directory: true })),
  };
}

function verifyLayout(input: { path: string; manifest: ArenaExperimentManifest }): void {
  expectEntries(input.path, ROOT_ENTRIES, 'root');
  expectEntries(join(input.path, 'inputs'), INPUT_ENTRIES, 'inputs');
  const names = entryNames(input.manifest);
  expectEntries(join(input.path, 'inputs', 'adapters'), names.adapters, 'inputs/adapters');
  expectEntries(join(input.path, 'inputs', 'treatments'), names.treatments, 'inputs/treatments');
  expectEntries(join(input.path, 'inputs', 'verifiers'), names.verifiers, 'inputs/verifiers');
}

function manifestBytes(input: { path: string }): Buffer {
  const manifestPath = join(input.path, 'manifest.json');
  try {
    return ioReadRegularFileBytes(manifestPath, { maxBytes: ARENA_MANIFEST_MAX_BYTES }).bytes;
  } catch (err) {
    fail('arena.bundle_invalid', 'arena bundle manifest is missing, oversized, or unreadable', [
      issue('manifest.json', (err as Error).message),
    ]);
  }
}

function decodeManifest(bytes: Buffer): unknown {
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    fail('arena.bundle_invalid', 'arena bundle manifest is not valid UTF-8');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail('arena.bundle_invalid', 'arena bundle manifest is not valid JSON');
  }
}

function canonicalManifestBytes(manifest: ArenaExperimentManifest): Buffer {
  return Buffer.from(canonicalRfc8785Json(manifest), 'utf8');
}

function readVerifiedManifest(input: { path: string }): ArenaExperimentManifest {
  const bytes = manifestBytes({ path: input.path });
  const manifest = parseArenaExperimentManifest(decodeManifest(bytes));
  if (!bytes.equals(canonicalManifestBytes(manifest))) {
    fail('arena.bundle_invalid', 'arena bundle manifest is not canonical RFC 8785 bytes', [
      issue('manifest.json', 'must be exact canonical JCS bytes'),
    ]);
  }
  return manifest;
}

function artifactRecords(manifest: ArenaExperimentManifest): ArenaArtifactRecord[] {
  return [
    manifest.runner,
    manifest.corpus,
    ...manifest.agentEnvironments.map(row => row.adapter),
    ...manifest.treatments.flatMap(row => (row.artifact === null ? [] : [row.artifact])),
    ...manifest.verifiers.map(row => row.artifact),
  ];
}

function verifyArtifactRecord(input: { path: string; record: ArenaArtifactRecord }): void {
  const artifactPath = bundleRelativeJoin({ root: input.path, path: input.record.path });
  let actual = '';
  try {
    actual = hashPluginTree(artifactPath).treeHash;
  } catch (err) {
    fail('arena.integrity_mismatch', 'arena frozen input tree cannot be measured', [
      issue(input.record.path, (err as Error).message),
    ]);
  }
  if (actual !== input.record.sha256) {
    fail('arena.integrity_mismatch', 'arena frozen input hash does not match its manifest pin', [
      issue(input.record.path, `expected ${input.record.sha256}, measured ${actual}`),
    ]);
  }
}

/** Verify manifest shape/canonical bytes/id and every immutable input tree.
 *  Any content mismatch fails with exactly `arena.integrity_mismatch`. */
export function verifyArenaExperimentBundle(
  path: string,
  options: { expectedExperimentId?: string } = {}
): ArenaBundleVerification {
  const rootKind = ioLstatKind(path);
  if (!rootKind.directory || rootKind.symbolicLink) {
    fail('arena.bundle_invalid', 'arena experiment root must be a real bundle directory', [
      issue(path, 'symlinks and non-directories cannot define the immutable boundary'),
    ]);
  }
  const manifest = readVerifiedManifest({ path });
  const experimentId = arenaExperimentId(manifest);
  const expected = options.expectedExperimentId ?? basename(path);
  if (!isArenaExperimentId(expected) || expected !== experimentId) {
    fail('arena.integrity_mismatch', 'arena experiment id does not match its semantic manifest', [
      issue('experimentId', `expected ${experimentId}, found ${expected}`),
    ]);
  }
  verifyLayout({ path, manifest });
  for (const record of artifactRecords(manifest)) {
    verifyArtifactRecord({ path, record });
  }
  return { experimentId, path, manifest };
}

export function loadArenaExperiment(
  experimentId: string,
  options: ArenaSetupOptions = {}
): ArenaBundleVerification {
  if (!isArenaExperimentId(experimentId)) {
    fail('arena.experiment_unknown', 'arena experiment id is malformed', [
      issue(experimentId, 'must be arena- plus sixteen lowercase hex characters'),
    ]);
  }
  const root = experimentsRoot(options);
  const path = bundlePath({ root, experimentId });
  if (ioPathKind(path) !== 'directory') {
    fail('arena.experiment_unknown', 'arena experiment does not exist', [issue(path, 'missing')]);
  }
  return verifyArenaExperimentBundle(path, { expectedExperimentId: experimentId });
}

function parseJsonObjectText(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function ledgerTerminalClass(row: Record<string, unknown>): string | null {
  const value = row.terminalClass;
  return typeof value === 'string' ? value : null;
}

function readLedgerBytes(input: {
  ledgerPath: string;
  code: 'arena.bundle_invalid' | 'arena.export_invalid';
}): Buffer {
  try {
    return ioReadRegularFileBytes(input.ledgerPath, { maxBytes: ARENA_LEDGER_MAX_BYTES }).bytes;
  } catch (err) {
    if (err instanceof IoFileTooLargeError) {
      fail(input.code, 'arena run ledger exceeds its byte bound', [
        issue(input.ledgerPath, `must not exceed ${ARENA_LEDGER_MAX_BYTES} bytes`),
      ]);
    }
    throw err;
  }
}

function existingTerminal(input: { runRoot: string }): boolean {
  const ledgerPath = join(input.runRoot, 'ledger.json');
  if (ioPathKind(ledgerPath) !== 'file') return false;
  const bytes = readLedgerBytes({ ledgerPath, code: 'arena.bundle_invalid' });
  let text: string;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    fail('arena.bundle_invalid', 'arena run ledger is not valid UTF-8', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  const row = parseJsonObjectText(text);
  if (row === null) {
    fail('arena.bundle_invalid', 'arena run ledger is malformed JSON', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  const terminal = ledgerTerminalClass(row);
  if (terminal === null) return false;
  if (!terminalClassSchema.safeParse(terminal).success) {
    fail('arena.bundle_invalid', 'arena run ledger has no valid terminal class', [
      issue(ledgerPath, 'malformed run evidence is never overridden by abort'),
    ]);
  }
  return true;
}

function runIdValid(runId: string): boolean {
  return isArenaSlug(runId);
}

function findRun(input: { experiment: ArenaBundleVerification; runId: string }): string {
  if (!runIdValid(input.runId)) {
    fail('arena.run_unknown', 'arena run id is malformed', [
      issue(input.runId, 'must be a lowercase dashed run id'),
    ]);
  }
  const runRoot = join(input.experiment.path, 'runs', input.runId);
  if (ioPathKind(runRoot) !== 'directory' || !ioLstatKind(runRoot).directory) {
    fail('arena.run_unknown', 'arena run does not exist as a real directory in this experiment', [
      issue(input.runId, 'missing or non-contained run root'),
    ]);
  }
  return runRoot;
}

function experimentCandidates(input: { root: string; runId: string }): ArenaBundleVerification[] {
  if (ioPathKind(input.root) !== 'directory') return [];
  return directoryFacts({ path: input.root }).flatMap(row => {
    if (!row.directory || !isArenaExperimentId(row.name)) return [];
    const runRoot = join(input.root, row.name, 'runs', input.runId);
    return ioPathKind(runRoot) === 'directory'
      ? [loadArenaExperiment(row.name, { root: input.root })]
      : [];
  });
}

/** Locate a run by the globally unique run id exposed on the command
 *  surface. A collision is loud ambiguity rather than a nondeterministic
 *  first-match choice. */
export function locateArenaRun(
  runId: string,
  options: ArenaSetupOptions = {}
): { experiment: ArenaBundleVerification; runRoot: string } {
  if (!runIdValid(runId)) {
    fail('arena.run_unknown', 'arena run id is malformed', [
      issue(runId, 'must be a lowercase dashed run id'),
    ]);
  }
  const root = experimentsRoot(options);
  const matches = experimentCandidates({ root, runId }).map(experiment => ({
    experiment,
    runRoot: join(experiment.path, 'runs', runId),
  }));
  if (matches.length === 1)
    return matches[0] as { experiment: ArenaBundleVerification; runRoot: string };
  if (matches.length > 1) {
    fail('arena.run_ambiguous', 'arena run id exists in multiple experiments', [
      issue(runId, 'run ids must be unique across the experiments root'),
    ]);
  }
  fail('arena.run_unknown', 'arena run does not exist', [issue(runId, 'missing run root')]);
}

function assertExistingAbortMarker(input: { path: string; runId: string }): void {
  let row: unknown;
  try {
    row = JSON.parse(
      UTF8_FATAL.decode(
        ioReadRegularFileBytes(input.path, { maxBytes: ARENA_LEDGER_MAX_BYTES }).bytes
      )
    ) as unknown;
  } catch (err) {
    fail('arena.bundle_invalid', 'arena abort marker is malformed or oversized', [
      issue(input.path, (err as Error).message),
    ]);
  }
  const parsed = abortMarkerSchema.safeParse(row);
  if (!parsed.success || parsed.data.runId !== input.runId) {
    fail('arena.bundle_invalid', 'arena abort marker does not match schema v1 and its run id', [
      issue(input.path, 'append-only markers are never overwritten or treated as interchangeable'),
    ]);
  }
}

interface ArenaAbortInput {
  runId: string;
  reason: string;
  now?: () => Date;
}

function assertAbortMarkerContained(input: { runRoot: string; path: string }): void {
  const control = dirname(input.path);
  const sidecars = dirname(control);
  for (const path of [sidecars, control]) {
    const kind = lstatKindOrNull(path);
    if (kind === null) continue;
    if (!isRealDirectoryKind(kind)) {
      fail('arena.bundle_invalid', 'arena abort control path is not a real contained directory', [
        issue(path, 'sidecar control directories must not be symlinks or regular files'),
      ]);
    }
  }
  const contained = pathContains({
    parent: ioRealpath(input.runRoot),
    child: realpathWithMissingTail(control),
  });
  if (!contained) {
    fail('arena.bundle_invalid', 'arena abort control path escapes its run root', [
      issue(input.path, 'append-only intervention evidence must stay inside the run root'),
    ]);
  }
}

function abortInExperiment(
  experiment: ArenaBundleVerification,
  runRoot: string,
  input: ArenaAbortInput
): ArenaAbortResult {
  if (input.reason.trim() === '') {
    fail('arena.bundle_invalid', 'arena abort reason must be non-empty');
  }
  if (existingTerminal({ runRoot })) {
    fail('arena.run_already_terminal', 'arena run already reached a terminal class', [
      issue(input.runId, 'terminal rows are never rewritten'),
    ]);
  }
  const marker = {
    schemaVersion: 1,
    runId: input.runId,
    terminalClass: 'aborted',
    reason: input.reason,
    abortedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
  // Intervention evidence lives below `sidecars/` so export carries it
  // keyed by run id instead of silently dropping non-ledgered aborts.
  const path = join(runRoot, 'sidecars', 'control', 'abort.json');
  assertAbortMarkerContained({ runRoot, path });
  const written = ioWriteBytesIfAbsent(
    path,
    Buffer.from(`${JSON.stringify(marker, null, 2)}\n`, 'utf8'),
    0o644
  );
  if (!written) assertExistingAbortMarker({ path, runId: input.runId });
  return {
    experimentId: experiment.experimentId,
    runId: input.runId,
    path,
    alreadyAborted: !written,
  };
}

/** Record explicit operator abort as an append-only marker when the
 *  experiment id is already known. The execution plane (BRO-70.2) owns
 *  process termination; this control-plane slice makes the intervention
 *  visible without rewriting ledger data. */
export function abortArenaRun(input: {
  experimentId: string;
  runId: string;
  reason: string;
  root?: string;
  homeDir?: string;
  now?: () => Date;
}): ArenaAbortResult {
  const experiment = loadArenaExperiment(input.experimentId, {
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  });
  return abortInExperiment(experiment, findRun({ experiment, runId: input.runId }), input);
}

/** BRO-70's exact abort surface keys aborts by run id alone. */
export function abortArenaRunById(input: {
  runId: string;
  reason: string;
  root?: string;
  homeDir?: string;
  now?: () => Date;
}): ArenaAbortResult {
  const located = locateArenaRun(input.runId, {
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  });
  return abortInExperiment(located.experiment, located.runRoot, input);
}

function decodeUtf8(bytes: Buffer, path: string): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    fail('arena.export_invalid', 'arena export input is not valid UTF-8', [
      issue(path, 'must be valid UTF-8'),
    ]);
  }
}

function parseExportLedger(runRoot: string, runId: string): Record<string, unknown> | null {
  const ledgerPath = join(runRoot, 'ledger.json');
  if (ioPathKind(ledgerPath) !== 'file') return null;
  const text = decodeUtf8(
    readLedgerBytes({ ledgerPath, code: 'arena.export_invalid' }),
    ledgerPath
  );
  const row = parseJsonObjectText(text);
  if (row === null) {
    fail('arena.export_invalid', 'arena run ledger is not a JSON object', [
      issue(ledgerPath, 'malformed ledger'),
    ]);
  }
  const parsed = terminalLedgerSchema.safeParse(row);
  if (!parsed.success) {
    const first = parsed.error.issues.at(0);
    fail('arena.export_invalid', 'arena run ledger fails schema v1 validation', [
      issue(ledgerPath, `${first?.path.join('.') ?? 'ledger'} ${first?.message ?? 'is invalid'}`),
    ]);
  }
  if (parsed.data.runId !== runId) {
    fail('arena.export_invalid', 'arena run ledger run id does not match its run root', [
      issue(ledgerPath, `expected ${runId}, found ${parsed.data.runId}`),
    ]);
  }
  if (
    Date.parse(parsed.data.finishedAt.toUpperCase()) <
    Date.parse(parsed.data.startedAt.toUpperCase())
  ) {
    fail('arena.export_invalid', 'arena run ledger finish precedes its start', [
      issue(ledgerPath, 'finishedAt must not precede startedAt'),
    ]);
  }
  return row;
}

function realSidecarRoot(input: { runRoot: string; runId: string }): string | null {
  const sidecarRoot = join(input.runRoot, 'sidecars');
  const kind = lstatKindOrNull(sidecarRoot);
  if (kind === null) return null;
  if (!isRealDirectoryKind(kind)) {
    fail('arena.export_invalid', 'arena sidecar path is not a real directory', [
      issue(input.runId, 'sidecars must be a contained directory, never a symlink or file'),
    ]);
  }
  return sidecarRoot;
}

function countSidecarFiles(runRoot: string, runId: string): number {
  const sidecarRoot = realSidecarRoot({ runRoot, runId });
  if (sidecarRoot === null) return 0;
  try {
    return hashPluginTree(sidecarRoot).entries.length;
  } catch (err) {
    fail('arena.export_invalid', 'arena sidecar tree is not exportable content', [
      issue(runId, (err as Error).message),
    ]);
  }
}

function collectExportRuns(experiment: ArenaBundleVerification): ArenaRunExport[] {
  const runsRoot = join(experiment.path, 'runs');
  const facts = directoryFacts({ path: runsRoot });
  const nonDirectory = facts.find(row => !row.directory);
  if (nonDirectory !== undefined) {
    fail('arena.export_invalid', 'arena runs root contains a non-run file', [
      issue(nonDirectory.name, 'runs may contain only append-only run directories'),
    ]);
  }
  return facts.map(row => {
    if (!isArenaSlug(row.name)) {
      fail('arena.export_invalid', 'arena run root name is not a valid run id', [
        issue(row.name, 'runs may contain only lowercase dashed run directories'),
      ]);
    }
    const root = join(runsRoot, row.name);
    const ledger = parseExportLedger(root, row.name);
    countSidecarFiles(root, row.name);
    return { runId: row.name, root, row: ledger };
  });
}

function copyMeasuredTree(input: { sourceRoot: string; targetRoot: string; role: string }): number {
  const tree = hashPluginTree(input.sourceRoot);
  ioEnsureDirectory(input.targetRoot);
  for (const entry of tree.entries) {
    copyOneEntry({ ...input, entry });
  }
  const copied = hashPluginTree(input.targetRoot).treeHash;
  if (copied !== tree.treeHash) {
    fail('arena.integrity_mismatch', 'arena sidecar copy does not match its measured source', [
      issue(input.role, `expected ${tree.treeHash}, copied ${copied}`),
    ]);
  }
  return tree.entries.length;
}

function markerBytes(path: string): Buffer | null {
  const marker = join(path, '.bro-arena-export');
  return ioPathKind(marker) === 'file' ? ioReadRegularFileBytes(marker).bytes : null;
}

function isRealDirectoryKind(kind: ReturnType<typeof ioLstatKind>): boolean {
  if (kind.symbolicLink) return false;
  return kind.directory;
}

function lstatKindOrNull(path: string): ReturnType<typeof ioLstatKind> | null {
  try {
    return ioLstatKind(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function assertReplaceableSidecarRoot(path: string): void {
  const kind = lstatKindOrNull(path);
  if (kind === null) return;
  const marker = kind.directory && !kind.symbolicLink ? markerBytes(path) : null;
  if (marker?.equals(Buffer.from(EXPORT_MARKER, 'utf8'))) return;
  fail('arena.export_exists', 'arena sidecar export path is not a generated arena export', [
    issue(path, 'refusing to replace operator content'),
  ]);
}

function writeSidecarExport(runs: readonly ArenaRunExport[], outputRoot: string): number {
  const staging = `${outputRoot}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  ioEnsureDirectory(staging);
  let count = 0;
  let published = false;
  try {
    ioWriteText(join(staging, '.bro-arena-export'), EXPORT_MARKER);
    for (const run of runs) {
      const sidecars = realSidecarRoot({ runRoot: run.root, runId: run.runId });
      if (sidecars === null) continue;
      count += copyMeasuredTree({
        sourceRoot: sidecars,
        targetRoot: join(staging, run.runId),
        role: `sidecars:${run.runId}`,
      });
    }
    if (ioPathKind(outputRoot) === 'directory') ioRemoveArtifactTree(outputRoot);
    published = publishStaging({ staging, target: outputRoot });
  } finally {
    if (!published) ioRemoveArtifactTree(staging);
  }
  if (!published) {
    fail('arena.export_exists', 'arena sidecar export could not be published atomically', [
      issue(outputRoot, 'rename failed'),
    ]);
  }
  return count;
}

function exportLine(row: Record<string, unknown>): string {
  return `${canonicalRfc8785Json(row as Parameters<typeof canonicalRfc8785Json>[0])}\n`;
}

function realpathWithMissingTail(path: string): string {
  const missing: string[] = [];
  let cursor = path;
  while (ioPathKind(cursor) === null) {
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  return join(ioRealpath(cursor), ...missing);
}

function assertReplaceableOutput(path: string, bytes: Buffer): void {
  const kind = lstatKindOrNull(path);
  if (kind === null) return;
  if (!kind.regularFile || kind.symbolicLink) {
    fail('arena.export_exists', 'arena export output path is not a regular file', [
      issue(path, 'refusing to replace operator content'),
    ]);
  }
  let existing: Buffer;
  try {
    existing = ioReadRegularFileBytes(path, { maxBytes: Math.max(1, bytes.length) }).bytes;
  } catch (err) {
    if (err instanceof IoFileTooLargeError) {
      fail('arena.export_exists', 'arena export output differs from the validated rows', [
        issue(path, 'refusing to replace operator content'),
      ]);
    }
    throw err;
  }
  if (!existing.equals(bytes)) {
    fail('arena.export_exists', 'arena export output differs from the validated rows', [
      issue(path, 'refusing to replace operator content'),
    ]);
  }
}

/** Validate a frozen bundle and emit deterministic JSONL rows plus a
 *  sidecar tree. Rows order by run id in UTF-8 byte order. Incomplete run
 *  roots are not evidence and are omitted; malformed completed evidence is
 *  fatal. Export is deliberately not reporting and performs no metric
 *  aggregation or interpretation. */
export function exportArenaExperiment(input: {
  experimentId: string;
  outputPath: string;
  root?: string;
  homeDir?: string;
}): ArenaExportResult {
  if (!isAbsolute(input.outputPath)) throw new TypeError('arena export output must be absolute');
  const experiment = loadArenaExperiment(input.experimentId, {
    ...(input.root === undefined ? {} : { root: input.root }),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  });
  const runs = collectExportRuns(experiment);
  const insideBundle = pathContains({
    parent: ioRealpath(experiment.path),
    child: realpathWithMissingTail(input.outputPath),
  });
  if (insideBundle) {
    fail('arena.export_invalid', 'arena export output must not mutate its experiment bundle', [
      issue(input.outputPath, 'choose an output outside the frozen experiment root'),
    ]);
  }
  const sidecarRoot = `${input.outputPath}.sidecars`;
  const terminalRuns = runs.flatMap(run => (run.row === null ? [] : [{ row: run.row }]));
  const rowBytes = Buffer.from(terminalRuns.map(run => exportLine(run.row)).join(''), 'utf8');
  assertReplaceableSidecarRoot(sidecarRoot);
  assertReplaceableOutput(input.outputPath, rowBytes);
  ioEnsureParent(input.outputPath);
  const sidecarFileCount = writeSidecarExport(runs, sidecarRoot);
  // The JSONL row file is the export's commit point: it is written only
  // after every sidecar tree has been measured, copied, and republished.
  ioWriteArtifactBytes(input.outputPath, rowBytes, 0o644);
  return {
    experimentId: experiment.experimentId,
    outputPath: input.outputPath,
    sidecarRoot,
    rowCount: terminalRuns.length,
    sidecarFileCount,
    incompleteRunCount: runs.length - terminalRuns.length,
  };
}
