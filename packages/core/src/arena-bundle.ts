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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ArtifactFetchOptions } from './artifact-context.ts';
import { materializeRegistryArtifact } from './artifact-fetch.ts';
import {
  type ArenaArtifactRecord,
  type ArenaArtifactRef,
  type ArenaExperimentConfig,
  type ArenaExperimentManifest,
  type ArenaTerminalClass,
  ARENA_ARMS,
  ARENA_SCORE_GROUNDINGS,
  ARENA_TERMINAL_CLASSES,
  arenaExperimentId,
  arenaTerminalGroundingProblem,
  canonicalRfc8785Json,
  compareRfc3339Instants,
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
  ioWriteText,
} from './io.ts';
import type { ResolutionPlugin } from './resolution.ts';
import {
  comparePathBytes,
  hashPluginTree,
  isManifestRelativePath,
  type ManifestEntry,
  treeHashOf,
} from './tree-manifest.ts';
import { withFileLock } from './filelock.ts';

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

export const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const EXPORT_MARKER_NAME = '.bro-arena-export';
const EXPORT_MARKER_MAX_BYTES = 256;
const exportMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  treeHash: z.string().regex(/^[0-9a-f]{64}$/),
});
const ARENA_CONFIG_MAX_BYTES = 1024 * 1024;
const ARENA_MANIFEST_MAX_BYTES = 1024 * 1024;
export const ARENA_LEDGER_MAX_BYTES = 1024 * 1024;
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
export const terminalClassSchema = z.enum(ARENA_TERMINAL_CLASSES);
const rfc3339Schema = z
  .string()
  .refine(
    value => z.iso.datetime({ offset: true }).safeParse(value.toUpperCase()).success,
    'must be a valid RFC 3339 timestamp'
  );

/** Terminal ledger v1 as BRO-70 names it. The object is deliberately loose
 *  after these owned keys: BRO-20 owns metric definitions, while BRO-70 owns
 *  the terminal-class/outcome invariant validated here. Identity, ordering,
 *  timing, artifact provenance, exact categorical outcome/grounding
 *  provenance, and terminal class are requirements rather than optional
 *  prose. */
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
  outcome: z.enum(['pass', 'partial', 'fail']).nullable().optional(),
  verificationGrounded: z.boolean().optional(),
  grounding: z.enum(ARENA_SCORE_GROUNDINGS).optional(),
});

export const abortMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  experimentId: z
    .string()
    .refine(isArenaExperimentId, 'must be arena- plus sixteen lowercase hex characters'),
  runId: z.string().refine(isArenaSlug, 'must be a lowercase dashed run id'),
  terminalClass: z.literal('aborted'),
  reason: z.string().refine(value => value.trim() !== '', 'must be non-empty'),
  abortedAt: rfc3339Schema,
});

export function issue(path: string, message: string): ArenaBundleIssue {
  return { path, message };
}

export function fail(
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

export function experimentsRoot(options: ArenaSetupOptions): string {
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

export function pathContains(input: { parent: string; child: string }): boolean {
  const rel = relative(input.parent, input.child);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}

function assertLocalSourceOutsideStaging(input: {
  sourceRoot: string;
  staging: string;
  role: string;
}): void {
  const source = ioRealpath(input.sourceRoot);
  const stage = ioRealpath(input.staging);
  const nested =
    pathContains({ parent: source, child: stage }) ||
    pathContains({ parent: stage, child: source });
  if (nested) {
    fail('arena.bundle_invalid', 'arena local input overlaps its own experiment staging root', [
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
  if (lstatKindOrNull(input.target) !== null) return false;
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

export function directoryFacts(input: { path: string }): DirEntryFact[] {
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

export function parseJsonObjectText(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function ledgerTerminalClass(row: Record<string, unknown>): string | null {
  const value = row.terminalClass;
  return typeof value === 'string' ? value : null;
}

export function readLedgerBytes(input: {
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

function decodeUtf8(input: { bytes: Buffer; path: string }): string {
  try {
    return UTF8_FATAL.decode(input.bytes);
  } catch {
    fail('arena.export_invalid', 'arena export input is not valid UTF-8', [
      issue(input.path, 'must be valid UTF-8'),
    ]);
  }
}

function terminalLedgerData(input: {
  row: Record<string, unknown>;
  ledgerPath: string;
}): z.infer<typeof terminalLedgerSchema> {
  const parsed = terminalLedgerSchema.safeParse(input.row);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues.at(0);
  fail('arena.export_invalid', 'arena run ledger fails schema v1 validation', [
    issue(
      input.ledgerPath,
      `${first?.path.join('.') ?? 'ledger'} ${first?.message ?? 'is invalid'}`
    ),
  ]);
}

function assertCanonicalLedger(input: { row: Record<string, unknown>; ledgerPath: string }): void {
  try {
    canonicalRfc8785Json(input.row as Parameters<typeof canonicalRfc8785Json>[0]);
  } catch (err) {
    fail('arena.export_invalid', 'arena run ledger is not RFC 8785 serializable', [
      issue(input.ledgerPath, (err as Error).message),
    ]);
  }
}

function outcomeCapableTerminal(terminalClass: ArenaTerminalClass): boolean {
  return terminalClass === 'completed' || terminalClass === 'timeout';
}

function noncompletionCarriesOutcome(parsed: z.infer<typeof terminalLedgerSchema>): boolean {
  return (
    parsed.outcome !== undefined &&
    parsed.outcome !== null &&
    !outcomeCapableTerminal(parsed.terminalClass)
  );
}

function outcomeAbsent(outcome: 'pass' | 'partial' | 'fail' | null | undefined): boolean {
  return outcome === undefined || outcome === null;
}

function terminalOutcomeProblem(parsed: z.infer<typeof terminalLedgerSchema>): string | null {
  if (parsed.terminalClass === 'completed' && outcomeAbsent(parsed.outcome)) {
    return 'completed requires the exact verification- or judge-produced outcome';
  }
  if (parsed.terminalClass === 'timeout' && parsed.outcome !== 'fail') {
    return 'timeout must be scored fail without verification';
  }
  if (noncompletionCarriesOutcome(parsed)) {
    return 'aborted and infrastructure-error terminal classes are invalid noncompletions and cannot carry an outcome';
  }
  return arenaTerminalGroundingProblem(parsed);
}

function assertTerminalLedgerFacts(input: {
  row: Record<string, unknown>;
  parsed: z.infer<typeof terminalLedgerSchema>;
  runId: string;
  ledgerPath: string;
}): void {
  const outcomeProblem = terminalOutcomeProblem(input.parsed);
  if (outcomeProblem !== null) {
    fail('arena.export_invalid', 'arena run ledger terminal class and outcome disagree', [
      issue(input.ledgerPath, outcomeProblem),
    ]);
  }
  if (input.parsed.runId !== input.runId) {
    fail('arena.export_invalid', 'arena run ledger run id does not match its run root', [
      issue(input.ledgerPath, `expected ${input.runId}, found ${input.parsed.runId}`),
    ]);
  }
  assertCanonicalLedger({ row: input.row, ledgerPath: input.ledgerPath });
  if (
    compareRfc3339Instants({
      left: input.parsed.finishedAt,
      right: input.parsed.startedAt,
    }) < 0
  ) {
    fail('arena.export_invalid', 'arena run ledger finish precedes its start', [
      issue(input.ledgerPath, 'finishedAt must not precede startedAt'),
    ]);
  }
}

function parseExportLedger(input: {
  runRoot: string;
  runId: string;
}): Record<string, unknown> | null {
  const ledgerPath = join(input.runRoot, 'ledger.json');
  const ledgerKind = lstatKindOrNull(ledgerPath);
  if (ledgerKind === null) return null;
  if (!ledgerKind.regularFile || ledgerKind.symbolicLink) {
    fail('arena.export_invalid', 'arena run ledger is not a real regular file', [
      issue(ledgerPath, 'tampered or malformed evidence is never omitted'),
    ]);
  }
  const text = decodeUtf8({
    bytes: readLedgerBytes({ ledgerPath, code: 'arena.export_invalid' }),
    path: ledgerPath,
  });
  const row = parseJsonObjectText(text);
  if (row === null) {
    fail('arena.export_invalid', 'arena run ledger is not a JSON object', [
      issue(ledgerPath, 'malformed ledger'),
    ]);
  }
  // A ledger without a terminal class is an in-progress attempt, not a
  // malformed terminal row. Export omits it from row evidence while still
  // carrying its sidecars; once terminalClass exists, the full terminal
  // schema is mandatory.
  if (!Object.hasOwn(row, 'terminalClass')) return null;
  const parsed = terminalLedgerData({ row, ledgerPath });
  assertTerminalLedgerFacts({ row, parsed, runId: input.runId, ledgerPath });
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
    const ledger = parseExportLedger({ runRoot: root, runId: row.name });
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

function foreignExport(input: { path: string; detail: string }): never {
  fail('arena.export_exists', 'arena sidecar export path is not an unchanged generated export', [
    issue(input.path, input.detail),
  ]);
}

function exportContentHash(input: { path: string }): string {
  try {
    const entries = hashPluginTree(input.path).entries.filter(
      entry => entry.path !== EXPORT_MARKER_NAME
    );
    return treeHashOf(entries);
  } catch (err) {
    foreignExport({
      path: input.path,
      detail: `generated tree cannot be verified: ${(err as Error).message}`,
    });
  }
}

function exportMarkerText(input: { treeHash: string }): string {
  return `${JSON.stringify({ schemaVersion: 1, treeHash: input.treeHash })}\n`;
}

function readExportMarkerHash(input: { path: string }): string {
  const marker = join(input.path, EXPORT_MARKER_NAME);
  let text: string;
  try {
    const bytes = ioReadRegularFileBytes(marker, { maxBytes: EXPORT_MARKER_MAX_BYTES }).bytes;
    text = UTF8_FATAL.decode(bytes);
  } catch (err) {
    foreignExport({
      path: marker,
      detail: `generated marker is unreadable or oversized: ${(err as Error).message}`,
    });
  }
  const parsed = exportMarkerSchema.safeParse(parseJsonObjectText(text));
  if (!parsed.success) {
    foreignExport({ path: marker, detail: 'generated marker does not match schema v1' });
  }
  return parsed.data.treeHash;
}

function assertGeneratedExportTree(input: { path: string }): void {
  const recorded = readExportMarkerHash(input);
  if (exportContentHash(input) !== recorded) {
    foreignExport({
      path: input.path,
      detail: 'generated tree content changed; refusing to delete unowned content',
    });
  }
}

export function isRealDirectoryKind(kind: ReturnType<typeof ioLstatKind>): boolean {
  if (kind.symbolicLink) return false;
  return kind.directory;
}

export function lstatKindOrNull(path: string): ReturnType<typeof ioLstatKind> | null {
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
  if (!kind.directory || kind.symbolicLink) {
    foreignExport({ path, detail: 'refusing to replace operator content' });
  }
  assertGeneratedExportTree({ path });
}

function writeSidecarExport(runs: readonly ArenaRunExport[], outputRoot: string): number {
  const staging = `${outputRoot}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  ioEnsureDirectory(staging);
  let count = 0;
  let published = false;
  try {
    for (const run of runs) {
      const sidecars = realSidecarRoot({ runRoot: run.root, runId: run.runId });
      if (sidecars === null) continue;
      count += copyMeasuredTree({
        sourceRoot: sidecars,
        targetRoot: join(staging, run.runId),
        role: `sidecars:${run.runId}`,
      });
    }
    const desiredHash = exportContentHash({ path: staging });
    ioWriteText(join(staging, EXPORT_MARKER_NAME), exportMarkerText({ treeHash: desiredHash }));
    if (
      lstatKindOrNull(outputRoot) !== null &&
      exportContentHash({ path: outputRoot }) === desiredHash
    ) {
      return count;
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

export function realpathWithMissingTail(path: string): string {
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

function outputDiffers(path: string): never {
  fail('arena.export_exists', 'arena export output differs from the validated rows', [
    issue(path, 'refusing to replace operator content'),
  ]);
}

function readExistingOutput(path: string, bytes: Buffer): Buffer {
  try {
    return ioReadRegularFileBytes(path, { maxBytes: bytes.length }).bytes;
  } catch (err) {
    if (err instanceof IoFileTooLargeError) outputDiffers(path);
    throw err;
  }
}

function existingOutputMatches(input: {
  path: string;
  bytes: Buffer;
  kind: ReturnType<typeof ioLstatKind>;
}): boolean {
  if (input.bytes.length === 0) return input.kind.size === 0;
  return readExistingOutput(input.path, input.bytes).equals(input.bytes);
}

function assertReplaceableOutput(path: string, bytes: Buffer): boolean {
  const kind = lstatKindOrNull(path);
  if (kind === null) return false;
  if (!kind.regularFile || kind.symbolicLink) {
    fail('arena.export_exists', 'arena export output path is not a regular file', [
      issue(path, 'refusing to replace operator content'),
    ]);
  }
  if (!existingOutputMatches({ path, bytes, kind })) outputDiffers(path);
  return true;
}

/** The export lock lives in an arena-owned namespace directory beside the
 *  output — never as `<output>.lock` in the operator's own directory, where
 *  a pre-existing operator file could be mistaken for abandoned lock
 *  contents. */
export function arenaExportLockPath(outputPath: string): string {
  // Canonicalize before deriving: symlink/`..` aliases of the same output
  // must serialize on one lock, or exporters using different spellings of
  // the same path race on rows and sidecars. The basename is operator-
  // controlled text, so it is sanitized and the canonical path digested —
  // no external string reaches the lock filename raw.
  const canonical = realpathWithMissingTail(outputPath);
  // Bounded: basename can reach the 255-byte component limit on its own,
  // and appending the digest must never push the lock name past it.
  const safeBase = basename(canonical)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 100);
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
  return join(dirname(canonical), '.bro-arena-locks', `${safeBase}-${digest}.lock`);
}

/** Prepare the export lock namespace. A pre-existing symlinked or foreign
 *  `.bro-arena-locks` is refused outright; after creation the namespace's
 *  realpath must not resolve inside the frozen experiment bundle, so a
 *  redirected namespace can never mutate frozen evidence — the one asset
 *  whose integrity outranks the export itself. */
function prepareArenaLockNamespace(experimentRealPath: string, lockDir: string): void {
  const lockDirKind = lstatKindOrNull(lockDir);
  if (lockDirKind !== null && !isRealDirectoryKind(lockDirKind)) {
    fail('arena.export_invalid', 'arena export lock namespace is not a real directory', [
      issue(lockDir, 'remove the foreign lock namespace; arena never follows it'),
    ]);
  }
  // Verify before creating anything: realpathWithMissingTail resolves a
  // not-yet-existing tail, so the containment check must precede mkdir —
  // creating the namespace inside the frozen bundle would itself be the
  // mutation this guard exists to prevent.
  if (pathContains({ parent: experimentRealPath, child: realpathWithMissingTail(lockDir) })) {
    fail('arena.export_invalid', 'arena export lock namespace resolves inside the frozen bundle', [
      issue(lockDir, 'lock writes must never mutate frozen experiment evidence'),
    ]);
  }
  ioEnsureDirectory(lockDir);
}

/** Locked publication: replaceability checks and writes share one export
 *  lock so concurrent exporters cannot interleave rows with foreign sidecars.
 *  The JSONL row file is the commit point: written only after every sidecar
 *  tree has been measured, copied, and republished; a byte-identical file
 *  already is the commit point and is left untouched. */
function publishArenaExport(
  outputPath: string,
  sidecarRoot: string,
  rowBytes: Buffer,
  runs: readonly ArenaRunExport[]
): number {
  assertReplaceableSidecarRoot(sidecarRoot);
  const outputExists = assertReplaceableOutput(outputPath, rowBytes);
  ioEnsureParent(outputPath);
  const written = writeSidecarExport(runs, sidecarRoot);
  if (!outputExists) ioWriteArtifactBytes(outputPath, rowBytes, 0o644);
  return written;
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
  lockWaitMs?: number;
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
  // Replaceability checks and publication share one cross-process lock:
  // two exporters targeting the same output must never both pass the
  // absence checks and interleave rows with another export's sidecars.
  const lockPath = arenaExportLockPath(input.outputPath);
  prepareArenaLockNamespace(ioRealpath(experiment.path), dirname(lockPath));
  const sidecarFileCount = withFileLock(
    lockPath,
    () => publishArenaExport(input.outputPath, sidecarRoot, rowBytes, runs),
    {
      label: 'arena export publication lock',
      ...(input.lockWaitMs === undefined ? {} : { waitMs: input.lockWaitMs }),
    }
  );
  return {
    experimentId: experiment.experimentId,
    outputPath: input.outputPath,
    sidecarRoot,
    rowCount: terminalRuns.length,
    sidecarFileCount,
    incompleteRunCount: runs.length - terminalRuns.length,
  };
}
