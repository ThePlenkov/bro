/** spec-author's publish seam — the spec's PR is created through the
 *  connector-neutral review host after the branch carrying exactly the
 *  linted spec file is pushed from a private worktree. Idempotence is
 *  by head branch: an externally created PR is found and journaled,
 *  never duplicated or mutated. (BRO-21, bro-l42lx.3) */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ReviewFacade } from '@broject/core';
import type { SpecPullRequest, StageCall } from '@broject/pipeline';
import { alignWorktreeIdentity, guardWorkBranchPush, type PushGuard } from './git-host-identity.ts';
import { gitRun, type GitRun } from './ship-drive.ts';
import { readContained, writeContained } from './spec-io.ts';

function escapesRoot(inside: string): boolean {
  if (inside === '..') return true;
  if (inside.startsWith(`..${sep}`)) return true;
  return isAbsolute(inside);
}

function ensureInside({ root, rel }: { root: string; rel: string }): string {
  const base = resolve(root);
  const path = resolve(base, rel);
  if (escapesRoot(relative(base, path))) {
    throw new Error(`spec PR path escapes the repo: ${rel}`);
  }
  return path;
}

function copySpecFile({
  dir,
  worktree,
  rel,
}: {
  dir: string;
  worktree: string;
  rel: string;
}): void {
  const sourceRoot = resolve(dir);
  const targetRoot = resolve(worktree);
  writeContained({
    root: targetRoot,
    path: ensureInside({ root: targetRoot, rel }),
    text: readContained({ root: sourceRoot, path: ensureInside({ root: sourceRoot, rel }) }),
  });
}

function removeWorktree({
  git,
  dir,
  worktree,
}: {
  git: GitRun;
  dir: string;
  worktree: string;
}): void {
  try {
    git(['worktree', 'remove', '--force', worktree], dir);
  } catch {
    // cleanup must not mask the publish failure — when `worktree add`
    // itself failed there is no registered worktree for git to remove
  }
  rmSync(worktree, { recursive: true, force: true });
}

interface BranchProbe {
  git: GitRun;
  cwd: string;
  pr: SpecPullRequest;
}

/** The remote branch's tip sha, or undefined when the branch does not
 *  exist yet — the probe a crash-recovering retry runs before deciding
 *  whether the push already happened. */
function remoteBranchTip({ git, cwd, pr }: BranchProbe): string | undefined {
  const out = git(['ls-remote', 'origin', `refs/heads/${pr.branch}`], cwd);
  const line = out.split('\n').find(entry => entry.trim().length > 0);
  return line?.split(/\s/).at(0);
}

/** The spec file's content on the fetched remote tip — the verification
 *  that the branch a crashed attempt pushed carries exactly this spec. */
function pushedSpecContent({ git, cwd, pr }: BranchProbe): string | undefined {
  git(['fetch', 'origin', `refs/heads/${pr.branch}`], cwd);
  try {
    return git(['show', `FETCH_HEAD:${pr.path}`], cwd);
  } catch {
    return undefined;
  }
}

/** The host-identity seams publish uses. Alignment runs before the
 *  temporary worktree's commit; the guard runs after it but before the
 *  network push. Both are injectable because publish tests script a fake
 *  git and must never probe a real host CLI. */
export interface PublishIdentitySeams {
  readonly align: (cwd: string, remote: string) => string | undefined;
  readonly guard: PushGuard;
}

const REAL_PUBLISH_IDENTITY: PublishIdentitySeams = {
  align: alignWorktreeIdentity,
  guard: guardWorkBranchPush,
};

/** Publish diagnostics are operator-facing stderr, never the stage's
 *  machine-readable stdout payload. */
function reportIdentityOutcome(line: string | undefined): void {
  if (line !== undefined) {
    console.error(line);
  }
}

/** A publish refusal needs publish-specific recovery context: the generic
 *  guard remedy names a worktree that cleanup deliberately removes, and its
 *  plain HEAD push is not the spec branch refspec. The guard text stays
 *  attached because its SHAs and identity-conversion command are still the
 *  evidence the operator needs in the publishing checkout. */
interface PublishGuardFailure {
  readonly detail: string;
  readonly branch: string;
}

function publishGuardError(failure: PublishGuardFailure): Error {
  const remedy =
    'the temporary publish worktree is removed during cleanup — apply any identity or history conversion ' +
    `in the publishing checkout, then retry the publish (destination refs/heads/${failure.branch}); ` +
    'do not run the generic push remedy in the deleted worktree';
  return new Error(
    [
      'spec publish stopped before the network push: the identity guard found commits the host would decline',
      remedy,
      'guard detail:',
      failure.detail,
    ].join('\n')
  );
}

function pushSpecBranch(
  dir: string,
  pr: SpecPullRequest,
  git: GitRun,
  identity: PublishIdentitySeams
): void {
  const worktree = mkdtempSync(join(tmpdir(), 'bro-ship-publish-'));
  try {
    git(['worktree', 'add', '--detach', worktree, 'HEAD'], dir);
    copySpecFile({ dir, worktree, rel: pr.path });
    if (remoteBranchTip({ git, cwd: dir, pr }) !== undefined) {
      // A previous attempt crashed after its push: the branch already
      // exists, and an ordinary push of a fresh commit is rejected as
      // non-fast-forward. Reuse it when it carries exactly this spec —
      // never mutate it when it does not.
      const pushed = pushedSpecContent({ git, cwd: worktree, pr });
      const local = readContained({
        root: resolve(dir),
        path: ensureInside({ root: resolve(dir), rel: pr.path }),
      });
      if (pushed === local) return;
      throw new Error(
        `remote branch ${pr.branch} already exists with different content than ${pr.path} — ` +
          'refusing to mutate it; reconcile the branch or the spec before publishing again'
      );
    }
    reportIdentityOutcome(identity.align(worktree, 'origin'));
    git(['add', '--', pr.path], worktree);
    git(['commit', '-m', pr.title], worktree);
    const refused = identity.guard(worktree, 'origin');
    if (refused !== undefined) {
      throw publishGuardError({ detail: refused, branch: pr.branch });
    }
    git(['push', 'origin', `HEAD:refs/heads/${pr.branch}`], worktree);
  } finally {
    removeWorktree({ git, dir, worktree });
  }
}

/** The stage's publish seam. A crash between push and PR creation — or
 *  a human creating the PR while the run was parked — resolves through
 *  `prsForBranch` before any mutation is attempted. */
export function publishSpecPr(
  dir: string,
  review: ReviewFacade,
  git: GitRun = gitRun,
  identity: PublishIdentitySeams = REAL_PUBLISH_IDENTITY
) {
  return (_call: StageCall, pr: SpecPullRequest): { pr: string } => {
    const repo = review.resolveRepo([]);
    if (review.createPr === undefined) {
      throw new Error(`review host for ${repo} cannot create pull requests`);
    }
    const input = { repo, head: pr.branch, title: pr.title, body: pr.body };
    // createPr is idempotent on head: when the externally-created PR is
    // already there this same call finds it and returns its bare URL.
    if (review.prsForBranch(pr.branch).length > 0) {
      return { pr: review.createPr(input).url };
    }
    pushSpecBranch(dir, pr, git, identity);
    return { pr: review.createPr(input).url };
  };
}
