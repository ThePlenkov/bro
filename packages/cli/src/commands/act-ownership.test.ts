import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  actCommandWorkingDirs,
  actOwnershipVerbsInCommand,
  cachedOpenPrForBranch,
  claimActResolutions,
  gitPushTargetsCurrentBranch,
  gitPushWorkingDir,
  recordActExecution,
  takeActExecution,
} from './act-ownership.ts';
import { git, initRepo, inside } from './testrepo.ts';

const PUSH_BRANCH_FORMS: ReadonlyArray<readonly [string, boolean]> = [
  ['git push', true],
  ['git push origin', true],
  ['git push origin HEAD:main', true],
  ['git push origin release HEAD', true],
  ['git push origin release other', false],
  ['git push origin tag main', false],
  ['git push -o ci.skip origin HEAD', true],
  ['git push --push-option ci.skip origin HEAD', true],
  ['git push --push-option=ci.skip origin HEAD', true],
  ['git push --receive-pack custom-receive origin HEAD', true],
  ['git push -u origin HEAD', true],
  ['git push -uo ci.skip origin HEAD', true],
  ['git push -nf origin HEAD', false],
  ['git push origin &', false],
  ['git push origin && echo done', true],
  ['git push origin || true', false],
  ['git push origin | cat', false],
  ['git push; true', false],
  ['git push >', false],
  ['git push # >', true],
  ['false && cd ../feature-worktree; git push', false],
  ['git push $remote HEAD', false],
  ['git push --repo origin HEAD', false],
  ['git push origin > /tmp/push.log', true],
  ['git push origin>/tmp/push.log', true],
  ['git push origin 2> /tmp/push.log', true],
  ['git push origin 2>&1', true],
  ['git push origin < /dev/null', false],
  ['(cd ../feature-worktree && git push origin)', false],
  ['git push origin +HEAD:main', true],
  ['git push origin refs/heads/main', true],
  ['git push origin other:main', false],
  ['git push origin HEAD:other', false],
  ['git push origin main:other', false],
  ['git push --dry-run', false],
  ['git push --delete origin main', false],
  ['git push --tags', false],
  ['git push --all', false],
  ['git push --mirror', false],
  ["git push origin 'other:other'", false],
  ['git push origin "HEAD:main"', false],
];

describe('act ownership command evidence (bro-1854)', () => {
  test('ownership verbs keep duplicates and ignore quoted payloads', () => {
    assert.deepEqual(actOwnershipVerbsInCommand('bro act wait && bro act wait'), ['wait', 'wait']);
    assert.deepEqual(actOwnershipVerbsInCommand('echo "bro act wait"; bro act reply'), ['reply']);
    assert.deepEqual(actOwnershipVerbsInCommand('echo bro act wait; bro act reply'), ['reply']);
    assert.deepEqual(actOwnershipVerbsInCommand('npx -y @broject/bro review act defer 7'), [
      'defer',
    ]);
    assert.deepEqual(actOwnershipVerbsInCommand('bro act status'), []);
  });

  test('the push working directory follows only plainly spelled cd builtins', () => {
    const startDir = '/repo/main';
    assert.equal(gitPushWorkingDir({ command: 'git push', startDir }), startDir);
    assert.equal(
      gitPushWorkingDir({ command: 'cd ../feature-worktree && git push', startDir }),
      '/repo/feature-worktree'
    );
    assert.equal(
      gitPushWorkingDir({ command: 'cd /tmp/review-checkout && git push origin', startDir }),
      '/tmp/review-checkout'
    );
    assert.equal(
      gitPushWorkingDir({ command: "cd '../feature-worktree' && git push", startDir }),
      null
    );
    assert.equal(gitPushWorkingDir({ command: 'git push; cd ../neutral', startDir }), null);
    assert.equal(
      gitPushWorkingDir({ command: 'git push && git checkout neutral', startDir }),
      null
    );
    assert.equal(
      gitPushWorkingDir({ command: 'git push && GIT_TRACE=1 git switch neutral', startDir }),
      null
    );
    assert.equal(
      gitPushWorkingDir({ command: 'git push && git branch -M neutral', startDir }),
      null
    );
    assert.equal(
      gitPushWorkingDir({ command: 'cd ../feature-worktree && git push >/tmp/push.log', startDir }),
      '/repo/feature-worktree'
    );
    assert.equal(
      gitPushWorkingDir({ command: '(cd ../feature-worktree && git push origin)', startDir }),
      null
    );
    assert.equal(gitPushWorkingDir({ command: 'pushd ../x && git push', startDir }), null);
    assert.equal(
      gitPushWorkingDir({ command: 'git push; cd ../other && git push', startDir }),
      null
    );
  });

  test('current-branch push forms are conservative', () => {
    for (const [command, expected] of PUSH_BRANCH_FORMS) {
      assert.equal(gitPushTargetsCurrentBranch({ command, branch: 'main' }), expected, command);
    }
    assert.equal(
      gitPushTargetsCurrentBranch({
        command: 'git push origin',
        branch: 'main',
        allowImplicit: false,
      }),
      false
    );
    assert.equal(
      gitPushTargetsCurrentBranch({
        command: 'git push origin HEAD:main',
        branch: 'main',
        allowImplicit: false,
      }),
      true
    );
  });

  test('push association reads the pinned state store', () => {
    const { root, main } = initRepo('bro-act-own-state-');
    inside(main, root, () => {
      git(['remote', 'add', 'origin', 'https://github.com/o/r'], main);
      const pin = join(root, 'pinned-state');
      const cache = join(pin, 'bro', 'act-state');
      mkdirSync(cache, { recursive: true });
      writeFileSync(
        join(cache, 'O%2FR-7.json'),
        JSON.stringify({
          fetchedAt: Date.now(),
          state: { pr: 7, headRef: 'main', state: 'OPEN' },
        })
      );
      writeFileSync(
        join(cache, 'x%2Fforeign-99.json'),
        JSON.stringify({
          fetchedAt: Date.now() + 1,
          state: { pr: 99, headRef: 'main', state: 'OPEN' },
        })
      );
      process.env.BRO_STATE_DIR = pin;
      try {
        assert.equal(cachedOpenPrForBranch({ dir: main, branch: 'main' }), 7);
      } finally {
        delete process.env.BRO_STATE_DIR;
      }
    });
  });

  test('ownership command working directories follow plainly spelled cd builtins', () => {
    const startDir = '/repo/main';
    assert.deepEqual(actCommandWorkingDirs({ command: 'bro act wait', startDir }), [startDir]);
    assert.deepEqual(
      actCommandWorkingDirs({ command: 'cd ../feature-a && bro act wait', startDir }),
      ['/repo/feature-a']
    );
    assert.deepEqual(
      actCommandWorkingDirs({
        command: 'cd ../feature-a && bro act wait && cd ../feature-b && bro act reply',
        startDir,
      }),
      ['/repo/feature-a', '/repo/feature-b']
    );
    assert.equal(
      actCommandWorkingDirs({ command: "cd '../feature-a' && bro act wait", startDir }),
      null
    );
    assert.equal(actCommandWorkingDirs({ command: '# wait\nbro act wait', startDir }), null);
    assert.equal(
      actCommandWorkingDirs({ command: 'cd ../feature-* && bro act wait', startDir }),
      null
    );
    assert.equal(actCommandWorkingDirs({ command: 'cd feature && bro act wait', startDir }), null);
    assert.equal(
      actCommandWorkingDirs({ command: 'FOO=bar cd ../feature-a && bro act wait', startDir }),
      null
    );
    assert.equal(
      actCommandWorkingDirs({ command: 'env -C ../feature-a bro act wait', startDir }),
      null
    );
  });

  test('execution contexts key host call ids and exact claims honor visible invocation counts', () => {
    const { root, main } = initRepo('bro-act-own-execution-');
    inside(main, root, () => {
      const base = { sessionId: 's1', cwd: main, command: 'bro act wait' };
      recordActExecution({ ...base, toolUseId: 'one' });
      recordActExecution({ ...base, toolUseId: 'two' });
      assert.notEqual(takeActExecution({ ...base, toolUseId: 'one' }), null);
      assert.notEqual(takeActExecution({ ...base, toolUseId: 'two' }), null);

      const journal = join(main, '.git', 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      const at = Date.now();
      for (const [offset, pr] of [
        [0, 7],
        [1, 8],
      ] as const) {
        writeFileSync(
          join(journal, `${at + offset}-1-1.json`),
          JSON.stringify({
            v: 1,
            at: at + offset,
            pid: process.pid,
            cwd: main,
            verb: 'wait',
            repo: 'o/r',
            pr,
            source: 'branch',
          })
        );
      }
      const query = { dir: main, verbs: ['wait'], cwd: main, claimer: 'test', since: at - 1 };
      const first = claimActResolutions(query);
      const second = claimActResolutions(query);
      assert.equal(first.length, 1);
      assert.equal(second.length, 1);
      assert.deepEqual([...first, ...second].sort(), [7, 8]);
    });
  });

  test('exact cwd evidence canonicalizes a symlinked worktree path', () => {
    const { root, main } = initRepo('bro-act-own-symlink-');
    inside(main, root, () => {
      const real = join(root, 'feature-real');
      const link = join(root, 'feature-link');
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      const at = Date.now();
      writeFileSync(
        join(journal, `${at}-1-1.json`),
        JSON.stringify({
          v: 1,
          at,
          pid: process.pid,
          cwd: real,
          verb: 'wait',
          repo: 'o/r',
          pr: 7,
          source: 'branch',
        })
      );
      assert.deepEqual(
        claimActResolutions({
          dir: main,
          verbs: ['wait'],
          cwd: main,
          claimer: 'test',
          since: at - 1,
          executionCwds: [link],
        }),
        [7]
      );
    });
  });

  test('fallback locality keeps a dotdot-prefixed child directory local', () => {
    const { root, main } = initRepo('bro-act-own-dotdot-');
    inside(main, root, () => {
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      const at = Date.now();
      writeFileSync(
        join(journal, `${at}-1-1.json`),
        JSON.stringify({
          v: 1,
          at,
          pid: process.pid,
          cwd: join(main, '..foo'),
          verb: 'wait',
          repo: 'o/r',
          pr: 7,
          source: 'branch',
        })
      );
      assert.deepEqual(
        claimActResolutions({ dir: main, verbs: ['wait'], cwd: main, claimer: 'test' }),
        [7]
      );
    });
  });

  test('fallback locality canonicalizes a missing child through a symlinked prefix', () => {
    const { root, main } = initRepo('bro-act-own-linkdot-');
    inside(main, root, () => {
      // macOS temp roots symlink /var to /private/var: the hook cwd
      // realpaths through the symlink while a journal entry cwd naming
      // a missing dot-prefixed child stays lexical unless the missing
      // basename canonicalizes through its nearest existing ancestor.
      const link = join(root, 'link');
      symlinkSync(main, link, process.platform === 'win32' ? 'junction' : 'dir');
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      const at = Date.now();
      const entry = { v: 1, at, pid: process.pid, verb: 'wait', repo: 'o/r', pr: 7 };
      writeFileSync(
        join(journal, `${at}-1-1.json`),
        JSON.stringify({ ...entry, cwd: join(link, '..foo'), source: 'branch' })
      );
      assert.deepEqual(
        claimActResolutions({ dir: main, verbs: ['wait'], cwd: main, claimer: 'test' }),
        [7]
      );
    });
  });

  test('exact windows accept sibling-worktree cwd while fallback keeps locality', () => {
    const { root, main } = initRepo('bro-act-own-journal-');
    inside(main, root, () => {
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      mkdirSync(journal, { recursive: true });
      const at = Date.now();
      const entry = {
        v: 1,
        at,
        pid: process.pid,
        cwd: join(root, 'sibling-worktree'),
        verb: 'wait',
        repo: 'o/r',
        pr: 7,
        source: 'branch',
      };
      writeFileSync(join(journal, `${at}-1-1.json`), JSON.stringify(entry));
      const query = { dir: main, verbs: ['wait'], cwd: main, claimer: 'test' };
      assert.deepEqual(claimActResolutions(query), []);
      assert.deepEqual(claimActResolutions({ ...query, since: at - 1 }), [7]);

      writeFileSync(join(journal, `${at + 1}-1-2.json`), JSON.stringify({ ...entry, at: at + 1 }));
      writeFileSync(
        join(journal, `${at + 2}-1-3.json`),
        JSON.stringify({ ...entry, at: at + 2, cwd: main, pr: 8 })
      );
      assert.deepEqual(
        claimActResolutions({
          ...query,
          since: at - 1,
          executionCwds: [join(root, 'sibling-worktree')],
        }),
        [7]
      );
      assert.deepEqual(
        claimActResolutions({ ...query, since: at - 1, executionCwds: [main] }),
        [8]
      );
    });
  });
});
