/** spec-author's publish seam — the spec's PR is created through the
 *  connector-neutral review host after the branch carrying exactly the
 *  linted spec file is pushed from a private worktree. Idempotence is
 *  by head branch: an externally created PR is found and journaled,
 *  never duplicated or mutated. (BRO-21, bro-l42lx.3) */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ReviewFacade } from '@broject/core';
import type { SpecPullRequest, StageCall } from '@broject/pipeline';
import { gitRun, type GitRun } from './ship-drive.ts';
import { readContained, writeContained } from './spec-io.ts';

function ensureInside({ root, rel }: { root: string; rel: string }): string {
  const path = resolve(root, rel);
  if (path !== root && !path.startsWith(`${root}/`)) {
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
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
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

function pushSpecBranch(dir: string, pr: SpecPullRequest, git: GitRun): void {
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
    git(['add', '--', pr.path], worktree);
    git(['commit', '-m', pr.title], worktree);
    git(['push', 'origin', `HEAD:refs/heads/${pr.branch}`], worktree);
  } finally {
    removeWorktree({ git, dir, worktree });
  }
}

/** The stage's publish seam. A crash between push and PR creation — or
 *  a human creating the PR while the run was parked — resolves through
 *  `prsForBranch` before any mutation is attempted. */
export function publishSpecPr(dir: string, review: ReviewFacade, git: GitRun = gitRun) {
  return (_call: StageCall, pr: SpecPullRequest): { pr: string } => {
    const repo = review.resolveRepo([]);
    const existing = review.prsForBranch(pr.branch).at(0);
    if (existing !== undefined) {
      return { pr: review.prLink(repo, existing) };
    }
    pushSpecBranch(dir, pr, git);
    if (review.createPr === undefined) {
      throw new Error(`review host for ${repo} cannot create pull requests`);
    }
    return { pr: review.createPr({ repo, head: pr.branch, title: pr.title, body: pr.body }).url };
  };
}
