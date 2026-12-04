import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { CreatePrInput, ReviewFacade } from '@broject/core';
import type { SpecPullRequest, StageCall } from '@broject/pipeline';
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
      });
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/42' });
      assert.equal(created.length, 1);
      assert.equal(created[0]?.head, pr.branch);
      assert.equal(created[0]?.repo, 'owner/repo');
      const verbs = gitCalls.map(args => args.slice(0, 2).join(' '));
      assert.deepEqual(verbs, [
        'worktree add',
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

  test('an externally created PR for the branch is found — no push, no duplicate create', () => {
    const dir = repo();
    try {
      const created: CreatePrInput[] = [];
      let gitCalls = 0;
      const publish = publishSpecPr(dir, host([17], created), () => {
        gitCalls += 1;
      });
      assert.deepEqual(publish(call, pr), { pr: 'https://github.test/owner/repo/pull/17' });
      assert.equal(gitCalls, 0);
      assert.equal(created.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
