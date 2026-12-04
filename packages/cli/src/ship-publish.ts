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

function ensureInside(root: string, rel: string): string {
  const path = resolve(root, rel);
  if (path !== root && !path.startsWith(`${root}/`)) {
    throw new Error(`spec PR path escapes the repo: ${rel}`);
  }
  return path;
}

function copySpecFile(dir: string, worktree: string, rel: string): void {
  const sourceRoot = resolve(dir);
  const targetRoot = resolve(worktree);
  writeContained({
    root: targetRoot,
    path: ensureInside(targetRoot, rel),
    text: readContained({ root: sourceRoot, path: ensureInside(sourceRoot, rel) }),
  });
}

function removeWorktree(git: GitRun, dir: string, worktree: string): void {
  try {
    git(['worktree', 'remove', '--force', worktree], dir);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
}

function pushSpecBranch(dir: string, pr: SpecPullRequest, git: GitRun): void {
  const worktree = mkdtempSync(join(tmpdir(), 'bro-ship-publish-'));
  try {
    git(['worktree', 'add', '--detach', worktree, 'HEAD'], dir);
    copySpecFile(dir, worktree, pr.path);
    git(['add', '--', pr.path], worktree);
    git(['commit', '-m', pr.title], worktree);
    git(['push', 'origin', `HEAD:refs/heads/${pr.branch}`], worktree);
  } finally {
    removeWorktree(git, dir, worktree);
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
