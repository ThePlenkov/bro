import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { CreatePrInput, ReviewFacade } from '@broject/core';
import type { SpecPullRequest, StageCall } from '@broject/pipeline';
import type { GitRun } from './ship-drive.ts';
import { publishSpecPr, type PublishIdentitySeams } from './ship-publish.ts';

const call = { ctx: Object.create(null) } as StageCall;
const NOOP_IDENTITY: PublishIdentitySeams = {
  align: () => undefined,
  guard: () => undefined,
};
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
  const url = (n: number): string => `https://github.test/owner/repo/pull/${n}`;
  return {
    resolveRepo: () => 'owner/repo',
    // the real facade's user-facing link shape — publish must not leak it
    // into the machine-readable stage payload
    prLink: (_repo: string, n: number) => `[#${n}](${url(n)})`,
    prsForBranch: () => open,
    createPr: (input: CreatePrInput) => {
      const existing = open[0];
      if (existing !== undefined) return { pr: existing, url: url(existing) };
      created.push(input);
      return { pr: 42, url: url(42) };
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
      const publish = publishSpecPr(
        dir,
        host([], created),
        (args, cwd) => {
          gitCalls.push([...args, `@${cwd}`]);
          if (args[0] === 'commit') copied = readFileSync(join(cwd, pr.path), 'utf8');
          return '';
        },
        NOOP_IDENTITY
      );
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
      const publish = publishSpecPr(
        dir,
        host([], created),
        crashedRemoteGit('# spec\n', gitCalls),
        NOOP_IDENTITY
      );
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
        crashedRemoteGit('# unrelated\n', gitCalls),
        NOOP_IDENTITY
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

  test('a worktree-add failure surfaces itself — cleanup does not mask it', () => {
    const dir = repo();
    try {
      const publish = publishSpecPr(
        dir,
        host([], []),
        args => {
          if (args[0] === 'worktree' && args[1] === 'add') throw new Error('add exploded');
          if (args[0] === 'worktree' && args[1] === 'remove') {
            throw new Error('fatal: not a working tree');
          }
          return '';
        },
        NOOP_IDENTITY
      );
      assert.throws(() => publish(call, pr), /add exploded/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a host without createPr fails before any push mutation', () => {
    const dir = repo();
    try {
      const incapable = { ...host([], []), createPr: undefined } as ReviewFacade;
      let gitCalls = 0;
      const publish = publishSpecPr(
        dir,
        incapable,
        () => {
          gitCalls += 1;
          return '';
        },
        NOOP_IDENTITY
      );
      assert.throws(() => publish(call, pr), /cannot create pull requests/);
      assert.equal(gitCalls, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an externally created PR for the branch is found — no push, no duplicate create', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      let gitCalls = 0;
      const publish = publishSpecPr(
        dir,
        host([17], created),
        () => {
          gitCalls += 1;
          return '';
        },
        NOOP_IDENTITY
      );
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/17' });
      assert.equal(gitCalls, 0);
      assert.equal(created.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aligns the temporary worktree before committing and guards before pushing', () => {
    const dir = repo();
    try {
      const events: string[] = [];
      const publish = publishSpecPr(
        dir,
        host([], []),
        args => {
          events.push(`git:${args[0]}`);
          return '';
        },
        {
          align: () => {
            events.push('align');
            return undefined;
          },
          guard: () => {
            events.push('guard');
            return undefined;
          },
        }
      );
      publish(call, pr);
      assert.deepEqual(events, [
        'git:worktree',
        'git:ls-remote',
        'align',
        'git:add',
        'git:commit',
        'guard',
        'git:push',
        'git:worktree',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an identity-guard refusal stops the publish before the network push', () => {
    const dir = repo();
    try {
      const events: string[] = [];
      const publish = publishSpecPr(
        dir,
        host([], []),
        args => {
          events.push(`git:${args[0]}`);
          return '';
        },
        {
          align: () => undefined,
          guard: () => 'push refused by the identity guard',
        }
      );
      assert.throws(
        () => publish(call, pr),
        err => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /push refused by the identity guard/);
          assert.match(err.message, /publishing checkout/);
          assert.match(err.message, /refs\/heads\/ship\/bro-99-spec/);
          assert.match(err.message, /do not run the generic push remedy/);
          return true;
        }
      );
      assert.ok(!events.includes('git:push'), `no push: ${events.join(', ')}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
