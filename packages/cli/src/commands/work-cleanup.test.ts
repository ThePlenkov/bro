import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { procStat } from '@broject/core';
import { git, initRepo, inside } from './testrepo.ts';
import { removeMergedWorktree } from './work.ts';

interface CleanupPaths {
  root: string;
  main: string;
  target: string;
}

interface FixtureNames {
  prefix: string;
  leaf: string;
}

interface RegistryWrite {
  main: string;
  target: string;
  over: Record<string, unknown>;
}

const fixture = (names: FixtureNames): CleanupPaths => {
  const { root, main } = initRepo(names.prefix);
  const target = join(root, names.leaf);
  git(['worktree', 'add', target, '-b', 'work/live'], main);
  return { root, main, target };
};

const writeRegistry = (input: RegistryWrite): void => {
  mkdirSync(join(input.main, '.git', 'bro'), { recursive: true });
  writeFileSync(
    join(input.main, '.git', 'bro', 'agents.json'),
    JSON.stringify({
      'bead-1': {
        agentId: 'agent-1',
        backend: 'native',
        spawnedAt: new Date().toISOString(),
        runId: 'r1',
        worktree: input.target,
        ...input.over,
      },
    })
  );
};

const removeMerged = (paths: CleanupPaths): boolean => {
  const prev = process.cwd();
  try {
    return removeMergedWorktree(
      paths.target,
      {
        path: paths.target,
        head: git(['rev-parse', 'HEAD'], paths.target),
        branch: 'work/live',
        bare: false,
        detached: false,
      },
      {
        path: paths.main,
        head: git(['rev-parse', 'HEAD'], paths.main),
        branch: 'main',
        bare: false,
        detached: false,
      }
    );
  } finally {
    process.chdir(prev);
  }
};

const expectRemoved = (paths: CleanupPaths): void => {
  assert.equal(removeMerged(paths), true);
  assert.equal(existsSync(paths.target), false);
};

const expectKept = (paths: CleanupPaths): void => {
  assert.equal(removeMerged(paths), false);
  assert.equal(existsSync(paths.target), true);
};

describe('merged worktree cleanup registry liveness', () => {
  test('removes a checkout whose registry occupant pid is dead', () => {
    const paths = fixture({ prefix: 'bro-stale-registry-cleanup-', leaf: 'stale' });
    inside(paths.main, paths.root, () => {
      const dead = spawnSync('true').pid ?? 2_000_000_000;
      writeRegistry({ main: paths.main, target: paths.target, over: { pid: dead } });
      expectRemoved(paths);
    });
  });

  test('removes a checkout whose registry occupant has exit proof', () => {
    const paths = fixture({ prefix: 'bro-exited-registry-cleanup-', leaf: 'exited' });
    inside(paths.main, paths.root, () => {
      writeRegistry({ main: paths.main, target: paths.target, over: {} });
      const agentsHome = join(paths.main, '.git', 'bro', 'agents');
      mkdirSync(agentsHome, { recursive: true });
      writeFileSync(join(agentsHome, 'agent-1.r1.exit'), '0');
      expectRemoved(paths);
    });
  });

  test('keeps a checkout whose registry occupant is live', () => {
    const paths = fixture({ prefix: 'bro-live-registry-cleanup-', leaf: 'live-registry' });
    inside(paths.main, paths.root, () => {
      const stat = procStat(process.pid);
      assert.ok(stat);
      writeRegistry({
        main: paths.main,
        target: paths.target,
        over: { pid: process.pid, pidStart: stat.start },
      });
      expectKept(paths);
    });
  });
});
