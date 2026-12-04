import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { CreatePrInput, ReviewFacade } from '@broject/core';
import type { SpecPullRequest, StageCall } from '@broject/pipeline';
import type { GitRun } from './ship-drive.ts';
import { publishSpecPr } from './ship-publish.ts';

const call = { ctx: Object.create(null) } as StageCall;
const pr: SpecPullRequest = {
  key: 'BRO-99',
  path: 'specs/BRO-99-x.spec.md',
  branch: 'ship/bro-99-spec',
  title: 'spec(BRO-99): x',
  body: 'body',
};

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bro-ship-publish-'));
  mkdirSync(join(dir, 'specs'), { recursive: true });
  writeFileSync(join(dir, pr.path), '# spec\n');
  return dir;
}

function host(open: number[], created: CreatePrInput[]): ReviewFacade {
  return {
    resolveRepo: () => 'owner/repo',
    prLink: (_repo: string, n: number) => `https://github.test/owner/repo/pull/${n}`,
    prsForBranch: () => open,
    createPr: (input: CreatePrInput) => {
      created.push(input);
      return { pr: 42, url: 'https://github.test/owner/repo/pull/42' };
    },
  } as unknown as ReviewFacade;
}

/** The git a crash-recovery retry sees: the branch is already on the
 *  remote carrying `remoteSpec` — the push a crashed attempt made. */
function crashedRemoteGit(remoteSpec: string, gitCalls: string[][]): GitRun {
  return (args, cwd) => {
    gitCalls.push([...args, `@${cwd}`]);
    if (args[0] === 'ls-remote') return `abc123\trefs/heads/${pr.branch}\n`;
    if (args[0] === 'show') return remoteSpec;
    return '';
  };
}

function verbsOf(gitCalls: string[][]): string[] {
  return gitCalls.map(args => args.slice(0, 2).join(' '));
}

describe('publishSpecPr', () => {
  test('pushes the exact spec file from a private worktree, then creates the PR once', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      const gitCalls: string[][] = [];
      let copied = '';
      const publish = publishSpecPr(dir, host([], created), (args, cwd) => {
        gitCalls.push([...args, `@${cwd}`]);
        if (args[0] === 'commit') copied = readFileSync(join(cwd, pr.path), 'utf8');
        return '';
      });
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/42' });
      assert.equal(created.length, 1);
      assert.equal(created[0]?.head, pr.branch);
      assert.equal(created[0]?.repo, 'owner/repo');
      const verbs = gitCalls.map(args => args.slice(0, 2).join(' '));
      assert.deepEqual(verbs, [
        'worktree add',
        'ls-remote origin',
        'add --',
        'commit -m',
        'push origin',
        'worktree remove',
      ]);
      assert.equal(readFileSync(join(dir, pr.path), 'utf8'), '# spec\n');
      assert.equal(copied, '# spec\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a retry after a crash between push and PR creation reuses the remote branch — no re-commit, no non-fast-forward push', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      const gitCalls: string[][] = [];
      const publish = publishSpecPr(dir, host([], created), crashedRemoteGit('# spec\n', gitCalls));
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/42' });
      assert.equal(created.length, 1);
      const verbs = verbsOf(gitCalls);
      assert.ok(!verbs.includes('commit -m'), `no re-commit: ${verbs.join(', ')}`);
      assert.ok(
        !gitCalls.some(args => args[0] === 'push'),
        `no push of any shape: ${verbs.join(', ')}`
      );
      assert.ok(verbs.includes('ls-remote origin'), `remote state checked: ${verbs.join(', ')}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a remote branch whose spec content differs fails loud — never mutated, never force-pushed', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      const gitCalls: string[][] = [];
      const publish = publishSpecPr(
        dir,
        host([], created),
        crashedRemoteGit('# unrelated\n', gitCalls)
      );
      assert.throws(() => publish(call, pr), /already exists with different content/);
      assert.equal(created.length, 0);
      assert.ok(
        !gitCalls.some(args => args[0] === 'push'),
        `no push of any shape (incl. --force): ${verbsOf(gitCalls).join(', ')}`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an externally created PR for the branch is found — no push, no duplicate create', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      let gitCalls = 0;
      const publish = publishSpecPr(dir, host([17], created), () => {
        gitCalls += 1;
        return '';
      });
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/17' });
      assert.equal(gitCalls, 0);
      assert.equal(created.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
