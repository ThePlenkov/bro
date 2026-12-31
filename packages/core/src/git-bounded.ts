/**
 * git-bounded — synchronous git execution for setup-time integrity reads.
 *
 * The advisory probes in git.ts optimize for hook-path latency and broad
 * compatibility. This twin is for content that feeds a security decision:
 * every call has a byte bound and a caller-owned timeout, stdout remains
 * available as raw bytes for exact length measurement, and user-controlled
 * output is decoded through one UTF-8 TextDecoder with `ignoreBOM: true`.
 */
import { spawnSync } from 'node:child_process';
import { assertGitArgs, gitBin } from './git.ts';

export interface GitTryBoundedOptions {
  timeoutMs?: number;
  /** Maximum bytes accepted on either output stream before the child is
   *  terminated. Callers that consume repository-controlled content must
   *  pass an explicit domain bound. */
  maxOutputBytes?: number;
  /** Additional child-environment overrides for one security-sensitive
   *  invocation. Repo-variable deletion below still applies when `-C` selects
   *  a repository. */
  env?: Record<string, string>;
}

export interface GitTryBoundedResult {
  code: number;
  out: string;
  err: string;
  /** Raw stdout bytes before diagnostic decoding. The byte length is the
   *  bounded-input measurement; decoded text length is not. */
  stdout: Buffer;
  outputLimited: boolean;
}

const DEFAULT_GIT_OUTPUT_MAX_BYTES = 1024 * 1024;
let gitOutputDecoder: TextDecoder | undefined;

function decodeGitOutput(bytes: Buffer): string {
  gitOutputDecoder ??= new TextDecoder('utf-8', { ignoreBOM: true });
  return gitOutputDecoder.decode(bytes);
}

/** The same `git -C` environment boundary as git.ts: inherited GIT_DIR and
 *  worktree variables must never retarget a repository-selected subprocess.
 *  The fixed deletions mirror GIT_REPO_ENV without computed object access. */
function boundedRepoEnv(
  args: string[],
  overrides: Record<string, string> | undefined
): NodeJS.ProcessEnv | undefined {
  if (!args.includes('-C') && overrides === undefined) return undefined;
  const env = { ...process.env, ...overrides };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function rejectedArgsResult(err: unknown): GitTryBoundedResult {
  return {
    code: 128,
    out: '',
    err: err instanceof Error ? err.message : String(err),
    stdout: Buffer.alloc(0),
    outputLimited: false,
  };
}

/** Bounded synchronous git invocation. `gitBin()` resolves the executable
 *  against PATH once per call, keeping the process target explicit while
 *  preserving bro's user-git contract; arguments still pass through the
 *  shared command-runner rejection list before any spawn. */
export function gitTryBounded(
  args: string[],
  options: GitTryBoundedOptions = {}
): GitTryBoundedResult {
  try {
    assertGitArgs(args);
  } catch (err) {
    return rejectedArgsResult(err);
  }
  const proc = spawnSync(gitBin(), args, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'buffer',
    env: boundedRepoEnv(args, options.env),
    timeout: options.timeoutMs,
    maxBuffer: options.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_MAX_BYTES,
  });
  const stdout = Buffer.isBuffer(proc.stdout) ? proc.stdout : Buffer.alloc(0);
  const stderrBytes = Buffer.isBuffer(proc.stderr) ? proc.stderr : Buffer.alloc(0);
  const stderr = decodeGitOutput(stderrBytes);
  const errorText = proc.error?.message ?? '';
  return {
    code: proc.status === null ? 128 : proc.status,
    out: decodeGitOutput(stdout),
    err: (stderr === '' ? errorText : stderr).trim(),
    stdout,
    outputLimited: (proc.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS',
  };
}
