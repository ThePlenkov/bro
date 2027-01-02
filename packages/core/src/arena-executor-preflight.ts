/** arena-executor-preflight — cell availability checks that must happen
 *  before a run root becomes evidence.
 *
 *  These checks never create a ledger row: an unavailable cell is not an
 *  attempt, and inventing one would fabricate measurement evidence. Once this
 *  boundary passes, later failures belong to the retained attempt and are
 *  ledgered as infrastructure/abort evidence. */
import { spawnSync } from 'node:child_process';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  type ArenaAdapterArtifact,
  type ArenaAdapterMetadata,
  arenaTaskPackageIssues,
  isArenaArtifactRelativePath,
  readArenaAdapterArtifact,
} from './arena-adapter.ts';
import type { ArenaCorpusTask } from './arena-corpus.ts';
import { inspectArenaContainedPath } from './arena-artifact.ts';
import {
  ARENA_TREATMENT_LAUNCHER,
  arenaAdapterSecrets,
  arenaBareEligibilityIssues,
  arenaNetworkEligibilityIssues,
  readArenaTreatmentMetadata,
} from './arena-isolation.ts';
import { arenaInfrastructureExecutable } from './arena-process.ts';
import type { ArenaExperimentManifest } from './arena-manifest.ts';
import type { ArenaPlannedRun } from './arena-repetition.ts';
import type { ArenaVerdict } from './arena-scoring.ts';
import type { ArenaWireIssue } from './arena-wire.ts';
import { ioLstatKind, ioPathKind } from './io.ts';

export interface ArenaExecutorIssue extends ArenaWireIssue {
  code: string;
  runId?: string;
  cellId?: string;
  taskId?: string;
  arm?: string;
}

export class ArenaCellUnavailableError extends Error {
  readonly issues: readonly ArenaExecutorIssue[];

  constructor(issues: readonly ArenaExecutorIssue[]) {
    const first = issues.at(0);
    super(`${first?.code ?? 'arena.cell_unavailable'}: ${first?.message ?? 'cell is unavailable'}`);
    this.name = 'ArenaCellUnavailableError';
    this.issues = Object.freeze([...issues]);
  }
}

export interface ArenaRunPreflight {
  adapter: ArenaAdapterArtifact;
  metadata: ArenaAdapterMetadata;
  toolchainPaths: string[];
  secrets: { name: string; value: string }[];
  treatmentRoot: string | null;
  pinnedVerifier?: ArenaVerdict['verifier'];
  verifierLauncherPath?: string;
}

function issue(input: {
  code: string;
  path: string;
  message: string;
  run: ArenaPlannedRun;
}): ArenaExecutorIssue {
  return {
    code: input.code,
    path: input.path,
    message: input.message,
    runId: input.run.runId,
    cellId: input.run.cellId,
    taskId: input.run.taskId,
    arm: input.run.arm,
  };
}

function unavailable(input: {
  code: string;
  path: string;
  message: string;
  run: ArenaPlannedRun;
}): never {
  throw new ArenaCellUnavailableError([issue(input)]);
}

function errorIssues(error: unknown, run: ArenaPlannedRun, code: string): ArenaExecutorIssue[] {
  const rows = (error as { issues?: readonly { path: string; message: string }[] }).issues;
  if (rows !== undefined && rows.length > 0) {
    return rows.map(row => issue({ code, path: row.path, message: row.message, run }));
  }
  return [issue({ code, path: code, message: (error as Error).message, run })];
}

function executableFile(path: string): boolean {
  try {
    const kind = ioLstatKind(path);
    if (!kind.regularFile || kind.symbolicLink) return false;
    // Windows does not preserve POSIX execute bits; spawn is the authority there.
    return process.platform === 'win32' || (kind.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function adapterPreflight(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  run: ArenaPlannedRun;
}): { adapter: ArenaAdapterArtifact; metadata: ArenaAdapterMetadata } {
  const record = input.manifest.agentEnvironments.find(
    row => row.id === input.run.adapterEnvironment
  );
  if (record === undefined) {
    unavailable({
      code: 'arena.adapter_unavailable',
      path: 'agentEnvironments',
      message: 'planned adapter environment is absent from the frozen manifest',
      run: input.run,
    });
  }
  const root = join(input.bundlePath, ...record.adapter.path.split('/'));
  try {
    const adapter = readArenaAdapterArtifact(root);
    if (adapter.metadata.kind !== input.run.adapterKind) {
      unavailable({
        code: 'arena.adapter_unavailable',
        path: 'arena-adapter.json.kind',
        message: 'adapter metadata kind does not match the frozen environment kind',
        run: input.run,
      });
    }
    if (!executableFile(adapter.launcherPath)) {
      unavailable({
        code: 'arena.adapter_unavailable',
        path: 'launcher',
        message: 'adapter launcher is not an executable regular file',
        run: input.run,
      });
    }
    return { adapter, metadata: adapter.metadata };
  } catch (error) {
    if (error instanceof ArenaCellUnavailableError) throw error;
    throw new ArenaCellUnavailableError(errorIssues(error, input.run, 'arena.adapter_unavailable'));
  }
}

function toolchainPaths(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  run: ArenaPlannedRun;
}): string[] {
  return input.manifest.processToolchain.entries.map((entry, index) => {
    const path = isAbsolute(entry.path)
      ? entry.path
      : isArenaArtifactRelativePath(entry.path)
        ? join(input.bundlePath, 'inputs', 'runner', ...entry.path.split('/'))
        : '';
    if (path === '' || ioPathKind(path) !== 'directory') {
      unavailable({
        code: 'arena.toolchain_unavailable',
        path: `processToolchain.entries.${index}.path`,
        message: 'manifested toolchain PATH entry is not an available directory',
        run: input.run,
      });
    }
    return path;
  });
}

function networkPreflight(input: {
  manifest: ArenaExperimentManifest;
  run: ArenaPlannedRun;
  supportedNetworkEnforcements?: readonly string[];
}): void {
  const supported =
    input.supportedNetworkEnforcements ??
    (input.manifest.networkPolicy.mode === 'open' ? ['none', 'unenforced'] : []);
  const issues = arenaNetworkEligibilityIssues({
    policy: input.manifest.networkPolicy,
    supportedEnforcements: supported,
  });
  if (issues.length > 0) {
    throw new ArenaCellUnavailableError(
      issues.map(row =>
        issue({
          code: 'arena.network_ineligible',
          path: row.path,
          message: row.message,
          run: input.run,
        })
      )
    );
  }
}

function credentialPreflight(input: {
  metadata: ArenaAdapterMetadata;
  parentEnv: NodeJS.ProcessEnv;
  run: ArenaPlannedRun;
}): { name: string; value: string }[] {
  const secrets = arenaAdapterSecrets({
    credentialEnv: input.metadata.credentialEnv,
    parentEnv: input.parentEnv,
  });
  if (secrets.length !== input.metadata.credentialEnv.length) {
    const present = new Set(secrets.map(row => row.name));
    const missing = input.metadata.credentialEnv.filter(name => !present.has(name));
    throw new ArenaCellUnavailableError(
      missing.map(name =>
        issue({
          code: 'arena.credentials_unavailable',
          path: `credentialEnv.${name}`,
          message: 'declared adapter credential variable is absent or empty',
          run: input.run,
        })
      )
    );
  }
  return secrets;
}

function barePreflight(input: { run: ArenaPlannedRun; toolchainPaths: readonly string[] }): void {
  if (input.run.arm !== 'bare') return;
  const problems = arenaBareEligibilityIssues({
    pathValue: input.toolchainPaths.join(delimiter),
    provisionedFiles: [],
  });
  if (problems.length > 0) {
    throw new ArenaCellUnavailableError(
      problems.map(row =>
        issue({
          code: 'arena.bare_ineligible',
          path: row.path,
          message: row.message,
          run: input.run,
        })
      )
    );
  }
}

function treatmentArtifactPath(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  run: ArenaPlannedRun;
}): string {
  const row = input.manifest.treatments.find(treatment => treatment.arm === input.run.arm);
  if (row?.artifact == null) {
    unavailable({
      code: 'arena.treatment_unavailable',
      path: `treatments.${input.run.arm}`,
      message: 'required non-bare treatment is absent from the frozen manifest',
      run: input.run,
    });
  }
  return join(input.bundlePath, ...row.artifact.path.split('/'));
}

function assertTreatmentSupportsAdapter(
  metadata: ReturnType<typeof readArenaTreatmentMetadata>,
  run: ArenaPlannedRun
): void {
  if (metadata.supportedAdapterKinds.includes(run.adapterKind)) return;
  unavailable({
    code: 'arena.treatment_unavailable',
    path: 'supportedAdapterKinds',
    message: 'treatment does not support this adapter kind',
    run,
  });
}

function assertTreatmentLauncherAvailable(root: string, run: ArenaPlannedRun): void {
  const state = inspectArenaContainedPath(root, ARENA_TREATMENT_LAUNCHER);
  const launcherPath = join(root, ...ARENA_TREATMENT_LAUNCHER.split('/'));
  if (
    [state.missing, state.symlink, !state.regularFile, !executableFile(launcherPath)].some(Boolean)
  ) {
    unavailable({
      code: 'arena.treatment_unavailable',
      path: ARENA_TREATMENT_LAUNCHER,
      message: 'treatment launcher is not an executable regular file',
      run,
    });
  }
}

function readTreatmentAvailability(root: string, run: ArenaPlannedRun): void {
  try {
    assertTreatmentSupportsAdapter(readArenaTreatmentMetadata(root), run);
    assertTreatmentLauncherAvailable(root, run);
  } catch (error) {
    if (error instanceof ArenaCellUnavailableError) throw error;
    throw new ArenaCellUnavailableError(errorIssues(error, run, 'arena.treatment_unavailable'));
  }
}

function treatmentPreflight(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  run: ArenaPlannedRun;
}): string | null {
  if (input.run.arm === 'bare') return null;
  const root = treatmentArtifactPath(input);
  readTreatmentAvailability(root, input.run);
  return root;
}

function gitCommitExists(repositoryDir: string, revision: string): boolean {
  try {
    const result = spawnSync(
      arenaInfrastructureExecutable('git'),
      ['-C', repositoryDir, 'cat-file', '-e', `${revision}^{commit}`],
      {
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          PATH: process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      }
    );
    return result.status === 0 && result.error === undefined;
  } catch {
    return false;
  }
}

function taskPreflight(input: {
  repositoryDir: string;
  task: ArenaCorpusTask;
  run: ArenaPlannedRun;
}): void {
  if (input.task.verification.mode === 'judge') {
    unavailable({
      code: 'arena.judge_unavailable',
      path: 'verification.mode',
      message:
        'judge-only tasks are unavailable because the blinded judge pipeline is not implemented in v1',
      run: input.run,
    });
  }
  const packageIssues = arenaTaskPackageIssues({
    arms: ['bare', 'core-only', 'plugin-under-test'].map(arm => ({
      arm,
      prompt: input.task.prompt,
      criteria: input.task.criteria,
    })),
  });
  if (packageIssues.length > 0) {
    throw new ArenaCellUnavailableError(
      packageIssues.map(row =>
        issue({
          code: 'arena.task_ineligible',
          path: row.path,
          message: row.message,
          run: input.run,
        })
      )
    );
  }
  if (!gitCommitExists(input.repositoryDir, input.task.revision)) {
    unavailable({
      code: 'arena.revision_unavailable',
      path: 'revision',
      message: 'pinned revision is not a commit reachable from the frozen corpus repository',
      run: input.run,
    });
  }
}

function verifierPreflight(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  task: ArenaCorpusTask;
  run: ArenaPlannedRun;
}): Pick<ArenaRunPreflight, 'pinnedVerifier' | 'verifierLauncherPath'> {
  if (input.task.verification.mode !== 'deterministic') return {};
  const verifierId = input.task.verification.verifierId;
  const record = input.manifest.verifiers.find(row => row.id === verifierId);
  if (record === undefined) {
    unavailable({
      code: 'arena.verifier_unavailable',
      path: 'verification.verifierId',
      message: 'task names a verifier absent from the frozen manifest',
      run: input.run,
    });
  }
  const root = join(input.bundlePath, ...record.artifact.path.split('/'));
  const state = inspectArenaContainedPath(root, 'verify');
  if ([state.missing, state.symlink, !state.regularFile].some(Boolean)) {
    unavailable({
      code: 'arena.verifier_unavailable',
      path: 'verify',
      message: 'deterministic verifier artifact must contain a real verify executable',
      run: input.run,
    });
  }
  const launcherPath = join(root, 'verify');
  if (!executableFile(launcherPath)) {
    unavailable({
      code: 'arena.verifier_unavailable',
      path: 'verify',
      message: 'deterministic verifier is not an executable regular file',
      run: input.run,
    });
  }
  return {
    pinnedVerifier: { id: verifierId, sha256: record.artifact.sha256 },
    verifierLauncherPath: launcherPath,
  };
}

/** Evaluate every availability rule that can be known before attempt
 *  creation. Network support is deliberately explicit: the portable runner
 *  truthfully supports only an open policy whose enforcement is `none` or
 *  `unenforced`. Stronger mechanisms require an explicit host-image
 *  attestation because this module has no portable sandbox primitive and
 *  must never pretend enforcement exists. */
export function preflightArenaRun(input: {
  bundlePath: string;
  manifest: ArenaExperimentManifest;
  repositoryDir: string;
  run: ArenaPlannedRun;
  task: ArenaCorpusTask;
  parentEnv: NodeJS.ProcessEnv;
  /** Enforcement mechanisms attested by the host-specific runner image. The
   *  portable CLI omits this; absent an attestation only open+unenforced
   *  execution is eligible. */
  supportedNetworkEnforcements?: readonly string[];
}): ArenaRunPreflight {
  taskPreflight({ repositoryDir: input.repositoryDir, task: input.task, run: input.run });
  networkPreflight({
    manifest: input.manifest,
    run: input.run,
    ...(input.supportedNetworkEnforcements === undefined
      ? {}
      : { supportedNetworkEnforcements: input.supportedNetworkEnforcements }),
  });
  const { adapter, metadata } = adapterPreflight(input);
  const paths = toolchainPaths(input);
  barePreflight({ run: input.run, toolchainPaths: paths });
  return {
    adapter,
    metadata,
    toolchainPaths: paths,
    secrets: credentialPreflight({
      metadata,
      parentEnv: input.parentEnv,
      run: input.run,
    }),
    treatmentRoot: treatmentPreflight(input),
    ...verifierPreflight(input),
  };
}
