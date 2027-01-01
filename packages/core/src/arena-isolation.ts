/** arena-isolation — BRO-70.2's run-local workspace, environment, and
 *  treatment-activation boundary.
 *
 *  Isolation here is repeatability isolation, not a security sandbox. It
 *  still has hard evidence rules: every run gets a new append-only root,
 *  the measured checkout is an independent detached clone at the pinned
 *  revision, the child environment is constructed rather than scrubbed
 *  after the fact, and treatment activation is an explicit pre-run process
 *  whose declared writes are validated before adapter launch.
 */
import { spawnSync } from 'node:child_process';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  arenaActivationGitMetadataIssues,
  arenaGitMetadataSnapshot,
  scanArenaActivationFiles,
} from './arena-activation-scan.ts';
import {
  type ArenaRunSpec,
  arenaEnvNamesEqual,
  ARENA_OUTPUT_SCAN_MAX_BYTES,
  ARENA_RUN_SPEC_FILE,
  isArenaArtifactRelativePath,
  isArenaCredentialEnvName,
  isArenaRunControlEnvName,
  scanArenaBytesForSecrets,
  scanArenaOutputForSecrets,
  serializeArenaRunSpec,
} from './arena-adapter.ts';
import { inspectArenaContainedPath } from './arena-artifact.ts';
import { ARENA_ARMS, isArenaSlug } from './arena-manifest.ts';
import {
  ARENA_PROCESS_TIMEOUT_MAX_MS,
  arenaInfrastructureExecutable,
  spawnArenaProtocolProcess,
  waitArenaProtocolProcess,
} from './arena-process.ts';
import {
  arenaSha256Schema,
  arenaTextSchema,
  duplicateArenaValues,
  readArenaJsonFile,
  sortedArenaWireIssues,
  zodArenaIssues,
} from './arena-wire.ts';
import {
  ioCreateExclusiveDirectory,
  ioEnsureDirectory,
  ioLstatKind,
  ioPathKind,
  ioReadDirRaw,
  ioReadRegularFileBytes,
  ioRealpath,
  ioWriteArtifactBytes,
  ioWriteBytesIfAbsent,
} from './io.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const ARENA_TREATMENT_METADATA_FILE = 'arena-treatment.json';
export const ARENA_TREATMENT_LAUNCHER = 'bin/arena-treatment';
export const ARENA_ACTIVATION_FILE = 'activation.json';
export const ARENA_TASK_PROMPT_FILE = 'prompt.md';
export const ARENA_TASK_CRITERIA_FILE = 'criteria.json';
export const ARENA_TASK_MAX_BYTES = 4 * 1024 * 1024;
export const ARENA_ACTIVATION_MAX_BYTES = 1024 * 1024;

export interface ArenaIsolationIssue {
  path: string;
  message: string;
}

export type ArenaIsolationErrorCode =
  | 'arena.isolation_invalid'
  | 'arena.treatment_invalid'
  | 'arena.activation_invalid'
  | 'arena.integrity_mismatch'
  | 'arena.bare_ineligible'
  | 'arena.network_ineligible'
  | 'arena.secret_exposure';

export class ArenaIsolationError extends Error {
  readonly code: ArenaIsolationErrorCode;
  readonly issues: readonly ArenaIsolationIssue[];

  constructor(
    code: ArenaIsolationErrorCode,
    message: string,
    issues: readonly ArenaIsolationIssue[] = []
  ) {
    super(message);
    this.name = 'ArenaIsolationError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function issue(path: string, message: string): ArenaIsolationIssue {
  return { path, message };
}

function sortedIssues(issues: readonly ArenaIsolationIssue[]): ArenaIsolationIssue[] {
  return sortedArenaWireIssues(issues);
}

function zodIssues(error: z.ZodError): ArenaIsolationIssue[] {
  return zodArenaIssues(error, issue);
}

function invalid(
  code: ArenaIsolationErrorCode,
  noun: string,
  issues: readonly ArenaIsolationIssue[]
): never {
  const first = sortedIssues(issues).at(0);
  throw new ArenaIsolationError(
    code,
    `${noun} is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    sortedIssues(issues)
  );
}

const textSchema = arenaTextSchema;
const sha256Schema = arenaSha256Schema;
const artifactRelativePathSchema = z
  .string()
  .refine(isArenaArtifactRelativePath, 'must be a relative POSIX path without dot segments');
const adapterKindSchema = z.string().refine(isArenaSlug, 'must be a lowercase adapter-kind slug');

/** Treatment metadata schema 1. Bare has the null treatment and therefore
 *  never has this file. Hashes are artifact identities from the frozen
 *  manifest, not values recomputed at activation time. */
export const arenaTreatmentMetadataSchema = z.strictObject({
  schemaVersion: z.literal(1),
  arm: z.enum(ARENA_ARMS),
  coreArtifactSha256: sha256Schema,
  pluginArtifactSha256: sha256Schema.nullable(),
  supportedAdapterKinds: z.array(adapterKindSchema).min(1),
});
export type ArenaTreatmentMetadata = z.output<typeof arenaTreatmentMetadataSchema>;

function treatmentArmIssues(metadata: ArenaTreatmentMetadata): ArenaIsolationIssue[] {
  if (metadata.arm === 'bare') {
    return [issue('arm', 'bare uses the null treatment and must not carry a treatment image')];
  }
  if (metadata.arm === 'core-only' && metadata.pluginArtifactSha256 !== null) {
    return [issue('pluginArtifactSha256', 'core-only must not name a plugin artifact')];
  }
  if (metadata.arm === 'plugin-under-test' && metadata.pluginArtifactSha256 === null) {
    return [
      issue('pluginArtifactSha256', 'plugin-under-test must name the pinned plugin artifact'),
    ];
  }
  if (
    metadata.arm === 'plugin-under-test' &&
    metadata.pluginArtifactSha256 === metadata.coreArtifactSha256
  ) {
    return [
      issue(
        'pluginArtifactSha256',
        'plugin-under-test artifact must differ from the core artifact'
      ),
    ];
  }
  return [];
}

export function parseArenaTreatmentMetadata(value: unknown): ArenaTreatmentMetadata {
  const parsed = arenaTreatmentMetadataSchema.safeParse(value);
  if (!parsed.success) {
    invalid('arena.treatment_invalid', 'arena treatment metadata', zodIssues(parsed.error));
  }
  const duplicates = duplicateArenaValues(parsed.data.supportedAdapterKinds).map(kind =>
    issue('supportedAdapterKinds', `duplicate adapter kind ${kind}`)
  );
  const issues = [...treatmentArmIssues(parsed.data), ...duplicates];
  if (issues.length > 0) invalid('arena.treatment_invalid', 'arena treatment metadata', issues);
  return parsed.data;
}

function readJsonFile(input: {
  path: string;
  maxBytes: number;
  code: ArenaIsolationErrorCode;
}): unknown {
  return readArenaJsonFile({
    path: input.path,
    maxBytes: input.maxBytes,
    makeIssue: issue,
    invalid: issues => invalid(input.code, input.path, issues),
  });
}

export function readArenaTreatmentMetadata(treatmentRoot: string): ArenaTreatmentMetadata {
  return parseArenaTreatmentMetadata(
    readJsonFile({
      path: join(treatmentRoot, ARENA_TREATMENT_METADATA_FILE),
      maxBytes: ARENA_ACTIVATION_MAX_BYTES,
      code: 'arena.treatment_invalid',
    })
  );
}

const activationWriteSchema = z.strictObject({
  root: z.enum(['workspace', 'home', 'output']),
  path: artifactRelativePathSchema,
});

/** `activation.json` schema 1. `filesWritten` rows declare both root and
 *  root-relative path; without that provenance the runner cannot audit the
 *  activation's three permitted write scopes. */
export const arenaTreatmentActivationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  filesWritten: z.array(activationWriteSchema),
  env: z.record(z.string(), z.string()),
  integrations: z.array(textSchema),
  diagnostics: z.array(textSchema),
});
export type ArenaTreatmentActivation = z.output<typeof arenaTreatmentActivationSchema>;

function secretLikeEnvName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    ['secret', 'token', 'password', 'credential', 'api_key', 'apikey'].some(part =>
      lower.includes(part)
    ) || lower.endsWith('_key')
  );
}

function activationPathValueIssues(value: string): ArenaIsolationIssue[] {
  return value
    .split(delimiter)
    .flatMap((entry, index) =>
      entry !== '' && isAbsolute(entry) && !entry.includes('\0')
        ? []
        : [
            issue(
              `env.PATH.${index}`,
              'activation PATH entries must be absolute, empty-free, and NUL-free'
            ),
          ]
    );
}

function activationEnvGrammarIssue(name: string): ArenaIsolationIssue[] {
  return isArenaCredentialEnvName(name)
    ? []
    : [issue(`env.${name}`, 'environment names must use POSIX variable grammar')];
}

function activationEnvControlIssue(name: string): ArenaIsolationIssue[] {
  return isArenaCredentialEnvName(name) &&
    isArenaRunControlEnvName(name) &&
    !arenaEnvNamesEqual(name, 'PATH')
    ? [issue(`env.${name}`, 'treatments may not rebind isolation or toolchain variables')]
    : [];
}

function activationEnvSecretIssue(name: string): ArenaIsolationIssue[] {
  return isArenaCredentialEnvName(name) && secretLikeEnvName(name)
    ? [issue(`env.${name}`, 'activation env must not carry secret-like credentials')]
    : [];
}

function activationEnvValueIssue(name: string, value: string): ArenaIsolationIssue[] {
  return value.includes('\0')
    ? [issue(`env.${name}`, 'environment values must not contain NUL bytes')]
    : [];
}

function activationEnvEntryIssues(name: string, value: string): ArenaIsolationIssue[] {
  return [
    ...activationEnvGrammarIssue(name),
    ...activationEnvControlIssue(name),
    ...activationEnvSecretIssue(name),
    ...activationEnvValueIssue(name, value),
    ...(arenaEnvNamesEqual(name, 'PATH') ? activationPathValueIssues(value) : []),
  ];
}

export function arenaActivationEnvIssues(env: Record<string, string>): ArenaIsolationIssue[] {
  return Object.entries(env).flatMap(([name, value]) => activationEnvEntryIssues(name, value));
}

export function arenaTreatmentActivationIssues(
  activation: ArenaTreatmentActivation
): ArenaIsolationIssue[] {
  const duplicateWrites = duplicateArenaValues(
    activation.filesWritten.map(row => `${row.root}/${row.path}`)
  ).map(path => issue('filesWritten', `duplicate declared write ${path}`));
  const gitWrites = activation.filesWritten.flatMap(row =>
    row.root === 'workspace' && (row.path === '.git' || row.path.startsWith('.git/'))
      ? [issue(`workspace/${row.path}`, 'activation must not write git metadata or hooks')]
      : []
  );
  return sortedIssues([
    ...duplicateWrites,
    ...gitWrites,
    ...arenaActivationEnvIssues(activation.env),
  ]);
}

export function parseArenaTreatmentActivation(value: unknown): ArenaTreatmentActivation {
  const parsed = arenaTreatmentActivationSchema.safeParse(value);
  if (!parsed.success) {
    invalid('arena.activation_invalid', 'arena treatment activation', zodIssues(parsed.error));
  }
  const issues = arenaTreatmentActivationIssues(parsed.data);
  if (issues.length > 0) invalid('arena.activation_invalid', 'arena treatment activation', issues);
  return parsed.data;
}

export function readArenaTreatmentActivation(path: string): ArenaTreatmentActivation {
  return parseArenaTreatmentActivation(
    readJsonFile({ path, maxBytes: ARENA_ACTIVATION_MAX_BYTES, code: 'arena.activation_invalid' })
  );
}

/** Exact activation argv after the treatment executable. */
export function arenaTreatmentActivationArgs(input: {
  workspaceDir: string;
  homeDir: string;
  hostKind: string;
  outputDir: string;
}): string[] {
  return [
    'activate',
    '--workspace',
    input.workspaceDir,
    '--home',
    input.homeDir,
    '--host-kind',
    input.hostKind,
    '--output',
    input.outputDir,
  ];
}

function isInsidePath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function pathIdentity(path: string): string {
  return ioRealpath(resolve(path));
}

interface ArenaCloneBoundary {
  source: string;
  target: string;
}

function cloneTargetExists(target: string): boolean {
  try {
    ioLstatKind(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    invalid('arena.isolation_invalid', 'arena workspace clone boundary', [
      issue('workspace', 'clone target must remain inspectable without following links'),
    ]);
  }
}

function validateCloneBoundary(sourceDir: string, workspaceDir: string): ArenaCloneBoundary {
  const source = pathIdentity(sourceDir);
  const parent = pathIdentity(dirname(workspaceDir));
  const target = join(parent, basename(workspaceDir));
  const insideSource = source === target || isInsidePath(source, target);
  if (
    [
      insideSource,
      !isInsidePath(parent, target),
      !isAbsolute(source),
      !isAbsolute(target),
      source.startsWith('-'),
      target.startsWith('-'),
    ].some(Boolean)
  ) {
    invalid('arena.isolation_invalid', 'arena workspace clone boundary', [
      issue(
        'workspace',
        'clone target must be a new child of the run root outside the source checkout'
      ),
    ]);
  }
  if (cloneTargetExists(target)) {
    invalid('arena.isolation_invalid', 'arena workspace clone boundary', [
      issue('workspace', 'clone target must be absent before the independent clone is created'),
    ]);
  }
  return { source, target };
}

function isolatedGitEnvironment(workspaceDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: dirname(workspaceDir),
    PATH: process.env.PATH ?? '',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    TMPDIR: dirname(workspaceDir),
    TZ: 'UTC',
  };
  return { ...env, ...platformEssentialEnvironment(process.env) };
}

function gitIsolated(args: string[], workspaceDir: string): string {
  const proc = spawnSync(arenaInfrastructureExecutable('git'), args, {
    encoding: 'utf8',
    env: isolatedGitEnvironment(workspaceDir),
    maxBuffer: 1024 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (proc.error !== undefined || proc.status !== 0) {
    throw new Error(
      `git ${args.at(0) ?? ''} failed while preparing isolated arena workspace: ${(
        proc.stderr.trim() || proc.error?.message || ''
      ).trim()}`
    );
  }
  return proc.stdout;
}

/** Clone the canonical revision into an independent detached workspace.
 *  `--no-hardlinks` plus the absence of alternates is verified because the
 *  object store is part of the isolation boundary, not an implementation
 *  detail. Git receives a scrubbed config environment so credential helpers,
 *  global hooks, templates, and ambient repository configuration cannot ride
 *  into the measured checkout. */
function isFullCommitSha(value: string): boolean {
  const hex = new Set('0123456789abcdef');
  return [40, 64].includes(value.length) && [...value].every(character => hex.has(character));
}

export function cloneArenaWorkspace(input: {
  sourceDir: string;
  workspaceDir: string;
  revision: string;
}): void {
  if (!isFullCommitSha(input.revision)) {
    invalid('arena.isolation_invalid', 'arena workspace revision', [
      issue('revision', 'workspace isolation requires a pinned full lowercase commit SHA'),
    ]);
  }
  const boundary = validateCloneBoundary(input.sourceDir, input.workspaceDir);
  gitIsolated(
    ['clone', '--no-hardlinks', '--no-checkout', '--', boundary.source, boundary.target],
    boundary.target
  );
  gitIsolated(['-C', boundary.target, 'checkout', '--detach', input.revision], boundary.target);
  const actual = gitIsolated(['-C', boundary.target, 'rev-parse', 'HEAD'], boundary.target).trim();
  if (actual !== input.revision) {
    invalid('arena.integrity_mismatch', 'arena workspace', [
      issue('revision', 'checked-out HEAD does not equal the pinned full revision'),
    ]);
  }
  const gitDir = gitIsolated(
    ['-C', boundary.target, 'rev-parse', '--git-dir'],
    boundary.target
  ).trim();
  const objectStore = resolve(boundary.target, gitDir, 'objects');
  if (ioPathKind(join(objectStore, 'info', 'alternates')) !== null) {
    invalid('arena.integrity_mismatch', 'arena workspace', [
      issue('objectStore', 'clone must not share objects through git alternates'),
    ]);
  }
}

export interface ArenaRunLayout {
  root: string;
  inputDir: string;
  taskDir: string;
  workspaceDir: string;
  outputDir: string;
  homeDir: string;
  xdgStateDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  tmpDir: string;
  activationDir: string;
}

function arenaRunLayout(runRoot: string): ArenaRunLayout {
  return {
    root: runRoot,
    inputDir: join(runRoot, 'input'),
    taskDir: join(runRoot, 'input', 'task'),
    workspaceDir: join(runRoot, 'workspace'),
    outputDir: join(runRoot, 'output'),
    homeDir: join(runRoot, 'home'),
    xdgStateDir: join(runRoot, 'home', 'xdg', 'state'),
    xdgConfigDir: join(runRoot, 'home', 'xdg', 'config'),
    xdgCacheDir: join(runRoot, 'home', 'xdg', 'cache'),
    tmpDir: join(runRoot, 'tmp'),
    activationDir: join(runRoot, 'activation'),
  };
}

/** Create the append-only per-run tree exactly once. Reusing any existing
 *  root is an error; later evidence is appended by the adapter/runner and
 *  preparation never rewrites it. */
export function createArenaRunLayout(runRoot: string): ArenaRunLayout {
  ioCreateExclusiveDirectory(runRoot);
  const layout = arenaRunLayout(runRoot);
  for (const dir of [
    layout.inputDir,
    layout.taskDir,
    layout.outputDir,
    layout.homeDir,
    layout.xdgStateDir,
    layout.xdgConfigDir,
    layout.xdgCacheDir,
    layout.tmpDir,
    layout.activationDir,
  ]) {
    ioEnsureDirectory(dir);
  }
  return layout;
}

/** Copy the two runner-owned task files byte-for-byte. The corpus artifact
 *  hash has already proven these bytes; copying only the named contract
 *  files prevents incidental corpus metadata from becoming agent input. */
export function copyArenaTaskPackage(input: { sourceDir: string; taskDir: string }): void {
  for (const name of [ARENA_TASK_PROMPT_FILE, ARENA_TASK_CRITERIA_FILE]) {
    const source = join(input.sourceDir, name);
    const bytes = ioReadRegularFileBytes(source, { maxBytes: ARENA_TASK_MAX_BYTES }).bytes;
    ioWriteArtifactBytes(join(input.taskDir, name), bytes, 0o644);
  }
}

export function writeArenaRunSpecFile(input: { inputDir: string; spec: ArenaRunSpec }): void {
  const bytes = Buffer.from(serializeArenaRunSpec(input.spec), 'utf8');
  if (!ioWriteBytesIfAbsent(join(input.inputDir, ARENA_RUN_SPEC_FILE), bytes, 0o644)) {
    invalid('arena.isolation_invalid', 'arena run spec', [
      issue('run-spec.json', 'append-only input already exists and must never be rewritten'),
    ]);
  }
}

export function assertArenaEmptyOutput(outputDir: string): void {
  if (ioReadDirRaw(outputDir).length !== 0) {
    invalid('arena.isolation_invalid', 'arena adapter output', [
      issue('output', 'adapter output directory must be empty before invocation'),
    ]);
  }
}

function runSpecLayoutIssues(spec: ArenaRunSpec, layout: ArenaRunLayout): ArenaIsolationIssue[] {
  const rows = [
    { key: 'input', expected: layout.inputDir, actual: spec.paths.input },
    { key: 'workspace', expected: layout.workspaceDir, actual: spec.paths.workspace },
    { key: 'output', expected: layout.outputDir, actual: spec.paths.output },
  ];
  return rows.flatMap(row =>
    resolve(row.actual) === resolve(row.expected)
      ? []
      : [issue(`paths.${row.key}`, 'run spec paths must identify this run root exactly')]
  );
}

/** Prepare the complete pre-invocation filesystem contract in one owned
 *  sequence: new append-only root, independent canonical workspace, exact
 *  task package, immutable run spec, and empty output. The adapter is still
 *  absent until `invokeArenaAdapter`; this helper performs no resolution. */
export function prepareArenaAdapterRun(input: {
  runRoot: string;
  sourceDir: string;
  revision: string;
  taskSourceDir: string;
  spec: ArenaRunSpec;
}): ArenaRunLayout {
  const planned = arenaRunLayout(input.runRoot);
  const revisionIssues =
    input.revision === input.spec.revision
      ? []
      : [issue('revision', 'clone revision must be the run-spec revision exactly')];
  const specIssues = [...revisionIssues, ...runSpecLayoutIssues(input.spec, planned)];
  if (specIssues.length > 0) invalid('arena.isolation_invalid', 'arena run spec', specIssues);
  const layout = createArenaRunLayout(input.runRoot);
  cloneArenaWorkspace({
    sourceDir: input.sourceDir,
    workspaceDir: layout.workspaceDir,
    revision: input.revision,
  });
  copyArenaTaskPackage({ sourceDir: input.taskSourceDir, taskDir: layout.taskDir });
  writeArenaRunSpecFile({ inputDir: layout.inputDir, spec: input.spec });
  assertArenaEmptyOutput(layout.outputDir);
  return layout;
}

function baseEnvironment(input: {
  homeDir: string;
  xdgStateDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  tmpDir: string;
  pathValue: string;
}): NodeJS.ProcessEnv {
  return {
    HOME: input.homeDir,
    XDG_STATE_HOME: input.xdgStateDir,
    XDG_CONFIG_HOME: input.xdgConfigDir,
    XDG_CACHE_HOME: input.xdgCacheDir,
    TMPDIR: input.tmpDir,
    ...(process.platform === 'win32' ? { TEMP: input.tmpDir, TMP: input.tmpDir } : {}),
    TZ: 'UTC',
    PATH: input.pathValue,
    LANG: 'C.UTF-8',
  };
}

function platformEssentialEnvironment(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return {};
  const entries = ['SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'PATHEXT'].flatMap(name => {
    const value = Object.getOwnPropertyDescriptor(parentEnv, name)?.value;
    return typeof value === 'string' && value !== '' ? [[name, value] as const] : [];
  });
  return Object.fromEntries(entries);
}

function sortedEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = Object.entries(env)
    .flatMap(([name, value]) => (typeof value === 'string' ? [[name, value] as const] : []))
    .sort(([left], [right]) => comparePathBytes(left, right));
  return Object.fromEntries(entries);
}

function runLocalPathIssues(input: ArenaRunEnvironmentInput): ArenaIsolationIssue[] {
  const rows = [
    { key: 'homeDir', path: input.homeDir },
    { key: 'xdgStateDir', path: input.xdgStateDir },
    { key: 'xdgConfigDir', path: input.xdgConfigDir },
    { key: 'xdgCacheDir', path: input.xdgCacheDir },
    { key: 'tmpDir', path: input.tmpDir },
  ];
  return [
    ...rows.flatMap(row =>
      isAbsolute(row.path) && !row.path.includes('\0')
        ? []
        : [issue(row.key, 'run-local environment paths must be absolute and NUL-free')]
    ),
    ...input.toolchainPaths.flatMap((path, index) =>
      isAbsolute(path) && !path.includes('\0') && !path.includes(delimiter)
        ? []
        : [
            issue(
              `toolchainPaths.${index}`,
              'toolchain PATH entries must be absolute, NUL-free, and representable in PATH'
            ),
          ]
    ),
  ];
}

export interface ArenaRunEnvironmentInput {
  homeDir: string;
  xdgStateDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  tmpDir: string;
  toolchainPaths: readonly string[];
  credentialEnv: readonly string[];
  parentEnv?: NodeJS.ProcessEnv;
  activationEnv?: Record<string, string>;
}

function runEnvironmentCredentialNameIssues(
  credentialEnv: readonly string[]
): ArenaIsolationIssue[] {
  return credentialEnv.flatMap(name => {
    const valid = isArenaCredentialEnvName(name);
    return [
      ...(valid
        ? []
        : [issue(`credentialEnv.${name}`, 'credential names must use POSIX variable grammar')]),
      ...(valid && isArenaRunControlEnvName(name)
        ? [
            issue(
              `credentialEnv.${name}`,
              'credentials must not rebind runner-controlled environment'
            ),
          ]
        : []),
    ];
  });
}

function runEnvironmentInputIssues(input: ArenaRunEnvironmentInput): ArenaIsolationIssue[] {
  const toolchainIssues =
    input.toolchainPaths.length === 0
      ? [issue('toolchainPaths', 'manifested toolchain must provide at least one PATH entry')]
      : [];
  return [
    ...runLocalPathIssues(input),
    ...runEnvironmentCredentialNameIssues(input.credentialEnv),
    ...toolchainIssues,
  ];
}

function missingCredentialNames(input: {
  credentialEnv: readonly string[];
  parentEnv: NodeJS.ProcessEnv;
}): string[] {
  return input.credentialEnv.filter(name => {
    const value = Object.getOwnPropertyDescriptor(input.parentEnv, name)?.value;
    return typeof value !== 'string' || value === '';
  });
}

function activationCredentialOverrideIssues(input: {
  activationEnv: Record<string, string>;
  credentialEnv: readonly string[];
}): ArenaIsolationIssue[] {
  const credentialNames = new Set(
    input.credentialEnv.map(name => (process.platform === 'win32' ? name.toUpperCase() : name))
  );
  const activationName = (name: string) =>
    process.platform === 'win32' ? name.toUpperCase() : name;
  return Object.keys(input.activationEnv)
    .filter(name => credentialNames.has(activationName(name)))
    .map(name => issue(`env.${name}`, 'activation must not replace adapter credential variables'));
}

function activationToolchainPathIssues(input: {
  activationEnv: Record<string, string>;
  toolchainPaths: readonly string[];
}): ArenaIsolationIssue[] {
  const activationPath = Object.entries(input.activationEnv).find(([name]) =>
    arenaEnvNamesEqual(name, 'PATH')
  )?.[1];
  if (typeof activationPath !== 'string') return [];
  const entries = activationPath.split(delimiter);
  return input.toolchainPaths.flatMap(path =>
    entries.includes(path)
      ? []
      : [issue('env.PATH', 'activation PATH must retain every manifested toolchain entry exactly')]
  );
}

function runActivationEnvironmentIssues(input: {
  activationEnv: Record<string, string>;
  credentialEnv: readonly string[];
  toolchainPaths: readonly string[];
}): ArenaIsolationIssue[] {
  return [
    ...arenaActivationEnvIssues(input.activationEnv),
    ...activationCredentialOverrideIssues(input),
    ...activationToolchainPathIssues(input),
  ];
}

function copyDeclaredCredentials(input: {
  credentialEnv: readonly string[];
  parentEnv: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  return Object.fromEntries(
    input.credentialEnv.flatMap(name => {
      const value = Object.getOwnPropertyDescriptor(input.parentEnv, name)?.value;
      return typeof value === 'string' ? [[name, value] as const] : [];
    })
  );
}

/** Construct the complete child environment. Nothing is inherited by
 *  default: platform essentials are explicit, PATH is exactly the frozen
 *  toolchain order, credentials are copied by name only, and activation
 *  entries are applied last after their contract validation. */
export function buildArenaRunEnvironment(input: ArenaRunEnvironmentInput): NodeJS.ProcessEnv {
  const parentEnv = input.parentEnv ?? process.env;
  const inputIssues = runEnvironmentInputIssues(input);
  if (inputIssues.length > 0) {
    invalid('arena.isolation_invalid', 'arena run environment', inputIssues);
  }
  const missing = missingCredentialNames({ credentialEnv: input.credentialEnv, parentEnv });
  if (missing.length > 0) {
    invalid(
      'arena.isolation_invalid',
      'arena run environment',
      missing.map(name =>
        issue(`credentialEnv.${name}`, 'declared credential variable is absent or empty')
      )
    );
  }
  const activationEnv = input.activationEnv ?? {};
  const activationIssues = runActivationEnvironmentIssues({
    activationEnv,
    credentialEnv: input.credentialEnv,
    toolchainPaths: input.toolchainPaths,
  });
  if (activationIssues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation environment', activationIssues);
  }
  return sortedEnvironment({
    ...baseEnvironment({
      homeDir: input.homeDir,
      xdgStateDir: input.xdgStateDir,
      xdgConfigDir: input.xdgConfigDir,
      xdgCacheDir: input.xdgCacheDir,
      tmpDir: input.tmpDir,
      pathValue: input.toolchainPaths.join(delimiter),
    }),
    ...platformEssentialEnvironment(parentEnv),
    ...copyDeclaredCredentials({ credentialEnv: input.credentialEnv, parentEnv }),
    ...activationEnv,
  });
}

export function arenaAdapterSecrets(input: {
  credentialEnv: readonly string[];
  parentEnv?: NodeJS.ProcessEnv;
}): { name: string; value: string }[] {
  const parentEnv = input.parentEnv ?? process.env;
  return input.credentialEnv.flatMap(name => {
    const value = Object.getOwnPropertyDescriptor(parentEnv, name)?.value;
    return typeof value === 'string' && value !== '' ? [{ name, value }] : [];
  });
}

function broLikeProvisionedPath(path: string): boolean {
  return path.split(/[\\/]/).some(segment => {
    const lower = segment.toLowerCase();
    return (
      lower === 'bro' || lower === '.bro' || lower === 'bro.lock' || lower.startsWith('bro.config.')
    );
  });
}

function broExecutableIssues(pathValue: string): ArenaIsolationIssue[] {
  const names = process.platform === 'win32' ? ['bro.exe', 'bro.cmd', 'bro.bat', 'bro'] : ['bro'];
  return pathValue
    .split(delimiter)
    .flatMap((dir, index) =>
      names.flatMap(name =>
        ioPathKind(join(dir, name)) === 'file'
          ? [issue(`PATH.${index}`, 'bare cells must not expose a bro executable')]
          : []
      )
    );
}

/** Eligibility law unique to the bare arm. `provisionedFiles` are files the
 *  runner/host integration is about to provision; repository content already
 *  inside the canonical checkout is task input and is not mislabeled as
 *  provisioning. */
export function arenaBareEligibilityIssues(input: {
  pathValue: string;
  provisionedFiles: readonly string[];
}): ArenaIsolationIssue[] {
  return sortedIssues([
    ...broExecutableIssues(input.pathValue),
    ...input.provisionedFiles.flatMap(path =>
      broLikeProvisionedPath(path)
        ? [issue(path, 'bare cells must not provision bro config, hooks, or instructions')]
        : []
    ),
  ]);
}

export function assertArenaBareEligible(input: {
  pathValue: string;
  provisionedFiles: readonly string[];
}): void {
  const issues = arenaBareEligibilityIssues(input);
  if (issues.length > 0) invalid('arena.bare_ineligible', 'bare arena cell', issues);
}

/** Network enforcement is host-provided, but eligibility is part of the
 *  isolation contract: a frozen offline/allowlist/open policy may enter a
 *  cell only when the runner image explicitly supports the enforcement
 *  mechanism named by the manifest. The host mechanism itself is outside
 *  this portable core module; pretending support here would be measurement
 *  fraud. */
export function arenaNetworkEligibilityIssues(input: {
  policy: { mode: 'offline' | 'allowlist' | 'open'; enforcement: string };
  supportedEnforcements: readonly string[];
}): ArenaIsolationIssue[] {
  return input.supportedEnforcements.includes(input.policy.enforcement)
    ? []
    : [
        issue(
          'networkPolicy.enforcement',
          `host image does not support frozen enforcement ${input.policy.enforcement}`
        ),
      ];
}

export function assertArenaNetworkEligible(input: {
  policy: { mode: 'offline' | 'allowlist' | 'open'; enforcement: string };
  supportedEnforcements: readonly string[];
}): void {
  const issues = arenaNetworkEligibilityIssues(input);
  if (issues.length > 0) invalid('arena.network_ineligible', 'arena network policy', issues);
}

function writeTargetRoot(input: {
  row: { root: 'workspace' | 'home' | 'output' };
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
}): string {
  if (input.row.root === 'workspace') return input.workspaceDir;
  if (input.row.root === 'home') return input.homeDir;
  return input.outputDir;
}

function declaredWriteIssues(input: {
  activation: ArenaTreatmentActivation;
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
}): ArenaIsolationIssue[] {
  return input.activation.filesWritten.flatMap(row => {
    const root = writeTargetRoot({ row, ...input });
    const state = inspectArenaContainedPath(root, row.path);
    const label = `${row.root}/${row.path}`;
    return [
      ...(state.symlink ? [issue(label, 'declared write path must not cross a symlink')] : []),
      ...(!state.symlink && (state.missing || !state.regularFile)
        ? [issue(label, 'declared write must exist as a regular file after activation')]
        : []),
    ];
  });
}

function activationDeclaredSecretScan(input: {
  activation: ArenaTreatmentActivation;
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
  secrets: readonly { name: string; value: string }[];
}): { exposedNames: string[]; issues: ArenaIsolationIssue[] } {
  const rows = [...input.activation.filesWritten].sort((left, right) => {
    const rootOrder = comparePathBytes(left.root, right.root);
    return rootOrder !== 0 ? rootOrder : comparePathBytes(left.path, right.path);
  });
  const exposed: string[] = [];
  const issues: ArenaIsolationIssue[] = [];
  let bytesScanned = 0;
  for (const row of rows) {
    if (row.root === 'output') continue;
    const label = `${row.root}/${row.path}`;
    if (bytesScanned >= ARENA_OUTPUT_SCAN_MAX_BYTES) {
      issues.push(issue(label, 'activation writes exceed the secret-scan byte bound'));
      continue;
    }
    const root = writeTargetRoot({ row, ...input });
    const path = join(root, ...row.path.split('/'));
    try {
      const bytes = ioReadRegularFileBytes(path, {
        maxBytes: ARENA_OUTPUT_SCAN_MAX_BYTES - bytesScanned,
      }).bytes;
      bytesScanned += bytes.length;
      exposed.push(...scanArenaBytesForSecrets({ bytes, secrets: input.secrets }));
    } catch {
      issues.push(issue(label, 'declared activation write must remain readable for secret scan'));
    }
  }
  return {
    exposedNames: [...new Set(exposed)].sort(comparePathBytes),
    issues,
  };
}

interface ActivationWorkspaceChange {
  path: string;
  status: string;
}

function activationWorkspaceChanges(workspaceDir: string): ActivationWorkspaceChange[] {
  const stdout = gitIsolated(
    ['-C', workspaceDir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
    workspaceDir
  );
  const rows = stdout
    .split('\0')
    .filter(row => row.length >= 4)
    .map(row => ({ path: row.slice(3), status: row.slice(0, 2) }));
  const ignored = gitIsolated(
    ['-C', workspaceDir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    workspaceDir
  )
    .split('\0')
    .filter(path => path !== '')
    .map(path => ({ path, status: '!!' }));
  const byPath = new Map<string, ActivationWorkspaceChange>();
  for (const row of [...rows, ...ignored]) {
    byPath.set(row.path, row);
  }
  return [...byPath.values()].sort((left, right) => comparePathBytes(left.path, right.path));
}

function activationRootIssues(input: {
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
}): ArenaIsolationIssue[] {
  const roots = [
    { label: 'workspace', path: input.workspaceDir },
    { label: 'home', path: input.homeDir },
    { label: 'output', path: input.outputDir },
  ];
  return roots.flatMap(root => {
    let kind: ReturnType<typeof ioLstatKind>;
    try {
      kind = ioLstatKind(root.path);
    } catch {
      return [issue(root.label, 'activation root must remain an accessible real directory')];
    }
    return [kind.directory, !kind.symbolicLink].every(Boolean)
      ? []
      : [
          issue(
            root.label,
            'activation root must be a real directory, never a link or replacement'
          ),
        ];
  });
}

function activationTemporaryDirs(env: NodeJS.ProcessEnv): string[] {
  return [
    ...new Set(
      ['TMPDIR', 'TEMP', 'TMP'].flatMap(name => {
        const value = Object.getOwnPropertyDescriptor(env, name)?.value;
        return typeof value === 'string' && value !== '' && isAbsolute(value) ? [value] : [];
      })
    ),
  ].sort(comparePathBytes);
}

function activationTemporaryWriteIssues(env: NodeJS.ProcessEnv): ArenaIsolationIssue[] {
  return activationTemporaryDirs(env).flatMap(path => {
    const scan = scanArenaActivationFiles({ root: path, label: 'tmp' });
    return [
      ...scan.issues,
      ...scan.files.map(file =>
        issue(`tmp/${file}`, 'activation must not leave writes in the run-local temporary tree')
      ),
    ];
  });
}

function activationPristineIssues(input: {
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
  env: NodeJS.ProcessEnv;
}): ArenaIsolationIssue[] {
  const scans = [
    {
      label: 'home' as const,
      scan: scanArenaActivationFiles({ root: input.homeDir, label: 'home' }),
    },
    {
      label: 'output' as const,
      scan: scanArenaActivationFiles({ root: input.outputDir, label: 'output' }),
    },
  ];
  const treeIssues = scans.flatMap(row => [
    ...row.scan.issues,
    ...row.scan.files.map(path =>
      issue(`${row.label}/${path}`, 'activation roots must not contain files before activation')
    ),
  ]);
  const workspaceIssues = activationWorkspaceChanges(input.workspaceDir).map(row =>
    issue(`workspace/${row.path}`, 'workspace must be clean before treatment activation')
  );
  return sortedIssues([
    ...activationRootIssues(input),
    ...treeIssues,
    ...workspaceIssues,
    ...activationTemporaryWriteIssues(input.env),
  ]);
}

function declaredWriteSet(
  activation: ArenaTreatmentActivation,
  root: 'workspace' | 'home' | 'output'
): Set<string> {
  return new Set(activation.filesWritten.flatMap(row => (row.root === root ? [row.path] : [])));
}

function activationWriteScopeIssues(input: {
  activation: ArenaTreatmentActivation;
  workspaceDir: string;
  homeDir: string;
  outputDir: string;
  env: NodeJS.ProcessEnv;
}): ArenaIsolationIssue[] {
  const rootScans = [
    {
      label: 'home' as const,
      declared: declaredWriteSet(input.activation, 'home'),
      scan: scanArenaActivationFiles({ root: input.homeDir, label: 'home' }),
    },
    {
      label: 'output' as const,
      declared: new Set([...declaredWriteSet(input.activation, 'output'), ARENA_ACTIVATION_FILE]),
      scan: scanArenaActivationFiles({ root: input.outputDir, label: 'output' }),
    },
  ];
  const undeclaredTreeIssues = rootScans.flatMap(row => [
    ...row.scan.issues,
    ...row.scan.files.flatMap(path =>
      row.declared.has(path)
        ? []
        : [issue(`${row.label}/${path}`, 'activation write was not declared in filesWritten')]
    ),
  ]);
  const workspaceDeclared = declaredWriteSet(input.activation, 'workspace');
  const workspaceIssues = activationWorkspaceChanges(input.workspaceDir).flatMap(row => {
    const label = `workspace/${row.path}`;
    return [
      ...(row.status.includes('D')
        ? [issue(label, 'activation must not delete canonical workspace content')]
        : []),
      ...(!workspaceDeclared.has(row.path)
        ? [issue(label, 'activation write was not declared in filesWritten')]
        : []),
    ];
  });
  return sortedIssues([
    ...undeclaredTreeIssues,
    ...workspaceIssues,
    ...activationTemporaryWriteIssues(input.env),
  ]);
}

export interface ArenaTreatmentActivationInput {
  treatmentRoot: string;
  workspaceDir: string;
  homeDir: string;
  hostKind: string;
  outputDir: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  secrets: readonly { name: string; value: string }[];
}

function arenaTreatmentLauncher(treatmentRoot: string): string {
  const state = inspectArenaContainedPath(treatmentRoot, ARENA_TREATMENT_LAUNCHER);
  if ([state.missing, state.symlink, !state.regularFile].some(Boolean)) {
    invalid('arena.treatment_invalid', 'arena treatment artifact', [
      issue(ARENA_TREATMENT_LAUNCHER, 'treatment launcher must be a regular artifact file'),
    ]);
  }
  return join(treatmentRoot, ...ARENA_TREATMENT_LAUNCHER.split('/'));
}

function invalidArenaActivationTimeout(timeoutMs: number): boolean {
  return [
    !Number.isInteger(timeoutMs),
    timeoutMs <= 0,
    timeoutMs > ARENA_PROCESS_TIMEOUT_MAX_MS,
  ].some(Boolean);
}

function assertArenaTreatmentPreflight(input: ArenaTreatmentActivationInput): string {
  const metadata = readArenaTreatmentMetadata(input.treatmentRoot);
  if (!metadata.supportedAdapterKinds.includes(input.hostKind)) {
    invalid('arena.treatment_invalid', 'arena treatment metadata', [
      issue('supportedAdapterKinds', 'treatment does not support this adapter kind'),
    ]);
  }
  const launcher = arenaTreatmentLauncher(input.treatmentRoot);
  if (invalidArenaActivationTimeout(input.timeoutMs)) {
    invalid('arena.activation_invalid', 'arena treatment activation', [
      issue('timeoutMs', 'must be a positive integer within the host timer bound'),
    ]);
  }
  const pristineIssues = activationPristineIssues(input);
  if (pristineIssues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation', pristineIssues);
  }
  return launcher;
}

async function runArenaTreatmentActivation(input: ArenaTreatmentActivationInput, launcher: string) {
  const { proc, done } = spawnArenaProtocolProcess({
    executable: launcher,
    args: arenaTreatmentActivationArgs(input),
    cwd: input.workspaceDir,
    env: input.env,
  });
  return waitArenaProtocolProcess({ proc, done, timeoutMs: input.timeoutMs });
}

function pinnedWorkspaceRevision(workspaceDir: string): string {
  return gitIsolated(['-C', workspaceDir, 'rev-parse', 'HEAD'], workspaceDir).trim();
}

function workspaceGitMetadataSnapshot(workspaceDir: string) {
  const gitDir = resolve(
    workspaceDir,
    gitIsolated(['-C', workspaceDir, 'rev-parse', '--git-dir'], workspaceDir).trim()
  );
  return arenaGitMetadataSnapshot({ gitDir });
}

function activationRepositoryStateIssues(
  workspaceDir: string,
  pinnedRevision: string
): ArenaIsolationIssue[] {
  const revisionIssues =
    pinnedWorkspaceRevision(workspaceDir) === pinnedRevision
      ? []
      : [issue('.git/HEAD', 'activation must not move the pinned workspace revision')];
  const flagIssues = gitIsolated(['-C', workspaceDir, 'ls-files', '-v', '-z'], workspaceDir)
    .split('\0')
    .filter(row => row.length > 2)
    .flatMap(row =>
      row.at(0) === 'H'
        ? []
        : [
            issue(
              `.git/index/${row.slice(2)}`,
              'activation must not hide workspace changes with index flags'
            ),
          ]
    );
  return [...revisionIssues, ...flagIssues];
}

function assertActivationOutputSecretClean(input: ArenaTreatmentActivationInput): void {
  const scan = scanArenaOutputForSecrets({ outputDir: input.outputDir, secrets: input.secrets });
  if (scan.exposedNames.length > 0) {
    invalid(
      'arena.secret_exposure',
      'arena treatment activation',
      scan.exposedNames.map(name =>
        issue(name, 'activation output contains exact credential bytes')
      )
    );
  }
}

function assertArenaTreatmentProcess(
  wait: Awaited<ReturnType<typeof waitArenaProtocolProcess>>
): void {
  if ([wait.timedOut, wait.completion.code !== 0].some(Boolean)) {
    invalid('arena.activation_invalid', 'arena treatment activation', [
      issue('exit', wait.timedOut ? 'activation timed out' : 'activation exited nonzero'),
    ]);
  }
}

function activationSecretScan(
  input: ArenaTreatmentActivationInput,
  activation: ArenaTreatmentActivation
) {
  const secrets = input.secrets;
  const scan = scanArenaOutputForSecrets({ outputDir: input.outputDir, secrets });
  const declaredScan = activationDeclaredSecretScan({ activation, ...input, secrets });
  const exposedNames = [...new Set([...scan.exposedNames, ...declaredScan.exposedNames])].sort(
    comparePathBytes
  );
  return { scan, declaredScan, exposedNames };
}

function validateArenaTreatmentEvidence(
  input: ArenaTreatmentActivationInput,
  activation: ArenaTreatmentActivation
): void {
  const writeIssues = declaredWriteIssues({ activation, ...input });
  if (writeIssues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation', writeIssues);
  }
  const { scan, declaredScan, exposedNames } = activationSecretScan(input, activation);
  if (exposedNames.length > 0) {
    invalid(
      'arena.secret_exposure',
      'arena treatment activation',
      exposedNames.map(name => issue(name, 'activation output contains exact credential bytes'))
    );
  }
  const scopeIssues = activationWriteScopeIssues({ activation, ...input });
  const issues = [...scan.issues, ...declaredScan.issues, ...scopeIssues];
  if (issues.length > 0) invalid('arena.activation_invalid', 'arena treatment activation', issues);
}

/** Execute treatment activation before the first model turn. The output
 *  contract is read even when the process exits nonzero because a malformed
 *  contract and a process failure are both activation infrastructure
 *  failures; neither may become agent evidence. */
export async function activateArenaTreatment(
  input: ArenaTreatmentActivationInput
): Promise<ArenaTreatmentActivation> {
  const launcher = assertArenaTreatmentPreflight(input);
  const pinnedRevision = pinnedWorkspaceRevision(input.workspaceDir);
  const gitBefore = workspaceGitMetadataSnapshot(input.workspaceDir);
  if (gitBefore.issues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation', gitBefore.issues);
  }
  const wait = await runArenaTreatmentActivation(input, launcher);
  const rootIssues = activationRootIssues(input);
  if (rootIssues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation', rootIssues);
  }
  assertActivationOutputSecretClean(input);
  assertArenaTreatmentProcess(wait);
  const repositoryIssues = activationRepositoryStateIssues(input.workspaceDir, pinnedRevision);
  const metadataIssues = arenaActivationGitMetadataIssues(
    gitBefore,
    workspaceGitMetadataSnapshot(input.workspaceDir)
  );
  const auditIssues = [...repositoryIssues, ...metadataIssues];
  if (auditIssues.length > 0) {
    invalid('arena.activation_invalid', 'arena treatment activation', auditIssues);
  }
  const activation = readArenaTreatmentActivation(join(input.outputDir, ARENA_ACTIVATION_FILE));
  validateArenaTreatmentEvidence(input, activation);
  return activation;
}
