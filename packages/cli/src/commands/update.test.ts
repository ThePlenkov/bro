/** `bro update` — self-update (spec: specs/bro-update.spec.md). The
 *  contracts pinned here: the step sequence, the fail-closed JFrog
 *  contract (a red install never reaches the global install), dry-run
 *  executing nothing, the clients selection, and the source-repo
 *  resolution. The real npm/git flow rides the injected deps. */
import assert from 'node:assert/strict';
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

  test('unset falls back to the sibling bro-stable of the cwd parent', () => {
    const parent = tempDir('bro-upd-rig-');
    const stable = join(parent, 'bro-stable');
    const dev = join(parent, 'bro');
    mkdirSync(stable, { recursive: true });
    mkdirSync(dev, { recursive: true });
    assert.equal(resolveSourceRepo(dev, undefined), stable);
    // no sibling → the config hint, not a silent guess
    assert.throws(() => resolveSourceRepo(tempDir('bro-upd-lone-'), undefined), /update\.repo/);
  });
});

describe('update clients selection', () => {
  test('installed and stale global clients refresh; absent and local never do', () => {
    const rows = [
      { client: 'claude', scope: 'global', status: 'installed' },
      { client: 'opencode', scope: 'global', status: 'stale' },
      { client: 'kilo', scope: 'global', status: 'absent' },
      { client: 'pi', scope: 'local', status: 'stale' },
      { client: 'claude', scope: 'local', status: 'stale' },
    ];
    assert.deepEqual(refreshableClientsFrom(rows), ['claude', 'opencode']);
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
      },
    };
  }

  test('executes the full sequence and refreshes clients through the new entry', async () => {
    const calls: Calls = [];
    const src = tempDir('bro-upd-run-');
    await runUpdate(['--clients', 'claude,pi'], recordingDeps(calls));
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

  test('dry run prints the plan and executes nothing', async () => {
    const calls: Calls = [];
    await runUpdate(['--dry-run'], recordingDeps(calls));
    assert.deepEqual(calls, [], 'a dry run is read-only');
  });

  test('--clients restricts the refresh set', async () => {
    const calls: Calls = [];
    const src = tempDir('bro-upd-clients-');
    await runUpdate(['--clients', 'claude'], recordingDeps(calls));
    const refreshes = calls.filter(c => c[0] === 'refresh');
    assert.deepEqual(
      refreshes.map(c => c[2]),
      ['claude']
    );
  });
});
