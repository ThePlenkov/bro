/**
 * git-bytes — raw-byte git stdout for NUL-framed plumbing. The text helper
 * in git.ts is correct for ordinary output, but filenames are bytes on
 * POSIX: decoding before the NUL-frame parse would replace invalid UTF-8
 * before the caller has a chance to reject it. This seam keeps the same
 * argv validation, repo-environment scrub, and no-shell process contract
 * while preserving stdout as bytes.
 */
import { spawnSync } from 'node:child_process';
import { assertGitArgs, GIT_REPO_ENV, gitBin } from './git.ts';

const ERROR_TEXT = new TextDecoder('utf-8', { ignoreBOM: true });

function scrubbedRepoEnv(): NodeJS.ProcessEnv {
  const pinned = new Set<string>(GIT_REPO_ENV);
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !pinned.has(key))
  ) as NodeJS.ProcessEnv;
}

/** Run validated git argv and return raw stdout bytes. stderr is decoded
 *  only for the error message; path payloads remain bytes for their caller. */
export function gitBytes(args: string[]): Buffer {
  assertGitArgs(args);
  const proc = spawnSync(gitBin(), args, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: scrubbedRepoEnv(),
  });
  if (proc.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${ERROR_TEXT.decode(proc.stderr).trim()}`);
  }
  return proc.stdout;
}
