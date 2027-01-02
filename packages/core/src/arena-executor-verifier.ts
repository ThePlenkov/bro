/** arena-executor-verifier — deterministic verifier process invocation.
 *
 *  Verification runs only after adapter termination, in a separate copy of
 *  the final workspace, with fresh runner-created HOME/XDG/tmp directories.
 *  The verifier receives no adapter credentials or activation environment. */
import { join } from 'node:path';
import { verdictCopyIssues } from './arena-executor-evidence.ts';
import type { ArenaRunPreflight } from './arena-executor-preflight.ts';
import { type ArenaRunLayout, buildArenaRunEnvironment } from './arena-isolation.ts';
import { spawnArenaProtocolProcess, waitArenaProtocolProcess } from './arena-process.ts';
import {
  ioCopyTree,
  ioCreateExclusiveDirectory,
  ioLstatKind,
  ioReadDirRawBounded,
  ioWriteArtifactBytes,
} from './io.ts';

export const ARENA_VERIFICATION_COPY_MAX_ENTRIES = 100_000;
export const ARENA_VERIFICATION_COPY_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export interface ArenaVerifierProcessResult {
  aborted: boolean;
  issues: { path: string; message: string }[];
}

export interface InvokeArenaPinnedVerifierInput {
  layout: ArenaRunLayout;
  criteria: Buffer;
  revision: string;
  timeoutMs: number;
  abort: {
    requested(): boolean;
    pollMs: number;
  };
  parentEnv: NodeJS.ProcessEnv;
  preflight: Pick<ArenaRunPreflight, 'toolchainPaths' | 'verifierLauncherPath'>;
}

function assertEmptyRealDirectory(path: string, label: string): void {
  const kind = ioLstatKind(path);
  if (kind.symbolicLink || !kind.directory) {
    throw new Error(`${label} is not a runner-created real directory`);
  }
  const entries = ioReadDirRawBounded(path, 1);
  if (entries.overflowed || entries.entries.length > 0) {
    throw new Error(`${label} was modified before verification preparation`);
  }
}

export function arenaVerifierOutputDir(runRoot: string): string {
  return join(runRoot, 'verification', 'output');
}

function prepareVerificationWorkspace(input: { layout: ArenaRunLayout; criteria: Buffer }): {
  workspaceDir: string;
  outputDir: string;
  criteriaPath: string;
} {
  const verificationRoot = join(input.layout.root, 'verification');
  const workspaceDir = join(verificationRoot, 'workspace');
  const outputDir = arenaVerifierOutputDir(input.layout.root);
  const criteriaPath = join(verificationRoot, 'criteria.json');
  // The verification root is outside the agent workspace but inside the
  // attempt root. It must still be the empty runner-created directory: an
  // agent process is not OS-sandboxed, so pre-created entries here are
  // verification infrastructure tampering rather than a contract input.
  assertEmptyRealDirectory(verificationRoot, 'verification root');
  ioCopyTree({
    sourceDir: input.layout.workspaceDir,
    targetDir: workspaceDir,
    maxEntries: ARENA_VERIFICATION_COPY_MAX_ENTRIES,
    maxBytes: ARENA_VERIFICATION_COPY_MAX_BYTES,
    trustedAncestorDir: input.layout.root,
  });
  ioCreateExclusiveDirectory(outputDir);
  // Criteria are runner-owned bytes captured from the verified corpus before
  // agent start. Rewriting them after agent termination prevents workspace
  // tampering from selecting a different verification contract.
  ioWriteArtifactBytes(criteriaPath, input.criteria, 0o644);
  return { workspaceDir, outputDir, criteriaPath };
}

function verifierArgs(input: {
  revision: string;
  criteriaPath: string;
  workspaceDir: string;
  outputDir: string;
}): string[] {
  return [
    '--revision',
    input.revision,
    '--criteria',
    input.criteriaPath,
    '--workspace',
    input.workspaceDir,
    '--output',
    input.outputDir,
  ];
}

function verifierWaitIssues(wait: {
  timedOut: boolean;
  completion: { code: number | null; error?: Error };
}): { path: string; message: string }[] {
  const failed = [
    wait.timedOut,
    wait.completion.code !== 0,
    wait.completion.error !== undefined,
  ].some(Boolean);
  if (!failed) return [];
  return [
    {
      path: 'verifier.exit',
      message: wait.timedOut
        ? 'verifier execution timed out'
        : 'verifier execution failed or exited nonzero',
    },
  ];
}

function createVerifierRuntimeDirs(verificationRoot: string): {
  homeDir: string;
  xdgStateDir: string;
  xdgConfigDir: string;
  xdgCacheDir: string;
  tmpDir: string;
} {
  const homeDir = join(verificationRoot, 'home');
  const xdgDir = join(homeDir, 'xdg');
  const xdgStateDir = join(xdgDir, 'state');
  const xdgConfigDir = join(xdgDir, 'config');
  const xdgCacheDir = join(xdgDir, 'cache');
  const tmpDir = join(verificationRoot, 'tmp');
  for (const directory of [homeDir, xdgDir, xdgStateDir, xdgConfigDir, xdgCacheDir, tmpDir]) {
    ioCreateExclusiveDirectory(directory);
  }
  return { homeDir, xdgStateDir, xdgConfigDir, xdgCacheDir, tmpDir };
}

function verifierEnvironment(input: InvokeArenaPinnedVerifierInput): NodeJS.ProcessEnv {
  const dirs = createVerifierRuntimeDirs(join(input.layout.root, 'verification'));
  return buildArenaRunEnvironment({
    ...dirs,
    toolchainPaths: input.preflight.toolchainPaths,
    credentialEnv: [],
    parentEnv: input.parentEnv,
  });
}

type VerifierStart =
  | { started: true; spawned: ReturnType<typeof spawnArenaProtocolProcess> }
  | { started: false; result: ArenaVerifierProcessResult };

function startPinnedVerifier(
  input: InvokeArenaPinnedVerifierInput,
  paths: ReturnType<typeof prepareVerificationWorkspace>
): VerifierStart {
  const launcher = input.preflight.verifierLauncherPath;
  if (launcher === undefined) throw new TypeError('deterministic verifier preflight is missing');
  try {
    return {
      started: true,
      spawned: spawnArenaProtocolProcess({
        executable: launcher,
        args: verifierArgs({
          revision: input.revision,
          criteriaPath: paths.criteriaPath,
          workspaceDir: paths.workspaceDir,
          outputDir: paths.outputDir,
        }),
        cwd: paths.workspaceDir,
        env: verifierEnvironment(input),
      }),
    };
  } catch (error) {
    return {
      started: false,
      result: {
        aborted: false,
        issues: [
          {
            path: 'verification.spawn',
            message: `verifier execution could not start: ${(error as Error).message}`,
          },
        ],
      },
    };
  }
}

export async function invokeArenaPinnedVerifier(
  input: InvokeArenaPinnedVerifierInput
): Promise<ArenaVerifierProcessResult> {
  let paths: ReturnType<typeof prepareVerificationWorkspace>;
  try {
    paths = prepareVerificationWorkspace({ layout: input.layout, criteria: input.criteria });
  } catch (error) {
    return {
      aborted: false,
      issues: [
        {
          path: 'verification.prepare',
          message: `verification workspace preparation failed: ${(error as Error).message}`,
        },
      ],
    };
  }
  const start = startPinnedVerifier(input, paths);
  if (!start.started) return start.result;
  const { proc, done } = start.spawned;
  const wait = await waitArenaProtocolProcess({
    proc,
    done,
    timeoutMs: input.timeoutMs,
    abort: input.abort,
  });
  if (wait.aborted) return { aborted: true, issues: [] };
  const copyIssues = verdictCopyIssues({ runRoot: input.layout.root });
  return { aborted: false, issues: [...copyIssues, ...verifierWaitIssues(wait)] };
}
