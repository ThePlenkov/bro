/** `bro update` — self-update (spec: specs/bro-update.spec.md). The
 *  contracts pinned here: the step sequence, the fail-closed JFrog
 *  contract (a red install never reaches the global install), dry-run
 *  executing nothing (and spawning no discovery), the clients selection
 *  (state field, absent-host skip, --clients intersection), and the
 *  source-repo resolution. The real npm/git flow rides the injected
 *  deps. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  buildPlan,
  refreshableClientsFrom,
  resolveSourceRepo,
  runUpdate,
  type UpdateDeps,
} from './update.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('update source repo resolution', () => {
  test('configured repo wins and must exist', () => {
    const dir = tempDir('bro-upd-src-');
    assert.equal(resolveSourceRepo(tempDir('bro-upd-'), dir), dir);
    assert.throws(
      () => resolveSourceRepo(tempDir('bro-upd-'), join(tempDir('bro-upd-missing-'), 'nope')),
      /does not exist — fix the config/
    );
  });

  test('unset falls back to the sibling bro-stable of the repo root parent', () => {
    const parent = tempDir('bro-upd-rig-');
    const stable = join(parent, 'bro-stable');
    const dev = join(parent, 'bro');
    mkdirSync(stable, { recursive: true });
    mkdirSync(dev, { recursive: true });
    // the sibling anchors on the caller's REPO ROOT — a real git repo
    // the ambient GIT_* env (a host repo's hooks, identity pins) must
    // not leak into the fixture's git children — scrub like testrepo.ts
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    };
    spawnSync('git', ['init', '-q'], { cwd: dev, env: gitEnv });
    spawnSync('git', ['commit', '--allow-empty', '-qm', 'init'], { cwd: dev, env: gitEnv });
    const prevCwd = process.cwd();
    process.chdir(dev); // the sibling anchors on the caller's repo root
    try {
      assert.equal(resolveSourceRepo(join(dev, 'nested', 'deep'), undefined), stable);
    } finally {
      process.chdir(prevCwd);
    }
    // no sibling → the config hint, not a silent guess (the cwd anchors
    // outside any repo whose parent could carry a bro-stable sibling)
    const lone = tempDir('bro-upd-lone-');
    const prev = process.cwd();
    process.chdir(lone);
    try {
      assert.throws(() => resolveSourceRepo(lone, undefined), /update\.repo/);
    } finally {
      process.chdir(prev);
    }
  });
});

describe('update clients selection', () => {
  test('the state field drives the verdict; installed and stale global refresh', () => {
    const rows = [
      { client: 'claude', scope: 'global', state: 'installed' },
      { client: 'opencode', scope: 'global', state: 'stale' },
      { client: 'kilo', scope: 'global', state: 'absent' },
      { client: 'pi', scope: 'local', state: 'stale' },
      // the legacy status spelling still counts (compat)
      { client: 'codex', scope: 'global', status: 'installed' },
      { client: 'cursor', scope: 'global', status: 'stale' },
    ];
    assert.deepEqual(refreshableClientsFrom(rows), ['claude', 'opencode', 'codex', 'cursor']);
  });

  test('absent and local never refresh even with the legacy spelling', () => {
    const rows = [
      { client: 'kilo', scope: 'global', status: 'absent' },
      { client: 'pi', scope: 'local', status: 'stale' },
      { client: 'omp', scope: 'global', state: 'absent' },
    ];
    assert.deepEqual(refreshableClientsFrom(rows), []);
  });
});

describe('update plan', () => {
  test('steps in order; skip-clients drops the refresh; full pins npm ci', () => {
    const base = {
      repo: '/src',
      full: false,
      dryRun: false,
      skipClients: false,
      clients: ['claude'],
      clientsDeferred: false,
    };
    assert.deepEqual(buildPlan(base), [
      'pull --ff-only /src',
      'npm install /src',
      'build /src',
      'pack + global install /src',
      'refresh client claude',
    ]);
    assert.ok(buildPlan({ ...base, full: true })[1].includes('npm ci'));
    assert.deepEqual(buildPlan({ ...base, skipClients: true }).length, 4);
  });

  test('a deferred refresh set prints the run-time discovery note', () => {
    const steps = buildPlan({
      repo: '/src',
      full: false,
      dryRun: false,
      skipClients: false,
      clients: [],
      clientsDeferred: true,
    });
    assert.ok(steps.at(-1)?.includes('discovered at run time'));
  });
});

describe('bro update execution', () => {
  type Calls = Array<[string, ...string[]]>;

  function recordingDeps(calls: Calls, opts: { failInstall?: boolean } = {}): UpdateDeps {
    const note = (step: string, ...rest: string[]): void => {
      calls.push([step, ...rest]);
    };
    const src = tempDir('bro-upd-src-');
    return {
      sourceRepo() {
        return src;
      },
      pull(dir) {
        note('pull', dir);
      },
      installDeps(dir, full) {
        note(full ? 'npm ci' : 'npm install', dir);
        if (opts.failInstall === true) {
          throw new Error('E403 — JFrog mirror declined the tarball');
        }
      },
      build(dir) {
        note('build', dir);
      },
      pack(dir) {
        note('pack', dir);
        return join(dir, 'packages/cli', 'broject-bro-0.3.4-abc.tgz');
      },
      installGlobal(tarball) {
        note('installGlobal', tarball);
      },
      globalEntry() {
        return '/global/bro/dist/index.js';
      },
      refreshableClients() {
        return ['claude', 'pi'];
      },
      refreshClient(entry, client) {
        note('refresh', entry, client);
        return [{ client, scope: 'global', action: 'installed', path: `/installed/${client}` }];
      },
    };
  }

  test('executes the full sequence and refreshes clients through the new entry', async () => {
    const calls: Calls = [];
    await runUpdate([], recordingDeps(calls));
    assert.deepEqual(
      calls.map(c => c[0]),
      ['pull', 'npm install', 'build', 'pack', 'installGlobal', 'refresh', 'refresh']
    );
    assert.equal(calls[5][1], '/global/bro/dist/index.js');
    assert.deepEqual([calls[5][2], calls[6][2]], ['claude', 'pi']);
  });

  test('a red npm install fails loudly and never reaches the global install', () => {
    const calls: Calls = [];
    assert.throws(
      () => runUpdate([], recordingDeps(calls, { failInstall: true })),
      (e: unknown) => e instanceof Error && /JFrog mirror declined/.test(e.message)
    );
    assert.deepEqual(
      calls.map(c => c[0]),
      ['pull', 'npm install'],
      'the pinned install is untouched (the JFrog 403 contract)'
    );
  });

  test('dry run prints the plan, executes nothing, spawns no discovery', async () => {
    const calls: Calls = [];
    await runUpdate(['--dry-run'], recordingDeps(calls));
    assert.deepEqual(calls, [], 'a dry run is read-only — no git, npm, or clients-list spawn');
  });

  test('--clients intersects with the installed set', async () => {
    const calls: Calls = [];
    await runUpdate(['--clients', 'claude,pi,absent-host'], recordingDeps(calls));
    const refreshes = calls.filter(c => c[0] === 'refresh');
    assert.deepEqual(
      refreshes.map(c => c[2]),
      ['claude', 'pi'],
      'absent hosts never install'
    );
  });

  test('--skip-clients names the requested set but runs no refresh', async () => {
    const calls: Calls = [];
    await runUpdate(['--skip-clients', '--clients', 'claude'], recordingDeps(calls));
    assert.deepEqual(
      calls.filter(c => c[0] === 'refresh'),
      [],
      'the leg is off'
    );
  });
});
