import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ProbeResult } from '@broject/guard';
import { liveWorkersProbe } from './guard-probe-live-workers.ts';
import { git, initRepo } from './commands/testrepo.ts';

/** The probe's call signature returns the engine's union; every case in
 *  this file expects the structured verdict, never a bare boolean. */
const run = async (args: Record<string, unknown> | undefined, dir: string): Promise<ProbeResult> =>
  (await liveWorkersProbe(args, dir)) as ProbeResult;

function registryDir(rows: Record<string, unknown>): { main: string; root: string } {
  const repo = initRepo('bro-live-workers-');
  mkdirSync(join(repo.main, '.git', 'bro'), { recursive: true });
  writeFileSync(join(repo.main, '.git', 'bro', 'agents.json'), JSON.stringify(rows));
  return repo;
}

const row = (agentId: string, spawnedAt: string, extra: Record<string, unknown> = {}) => ({
  agentId,
  backend: 'herdr',
  spawnedAt,
  ...extra,
});

const HOUR = 3_600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

describe('liveWorkers guard probe', () => {
  test('fires on a fresh, never-stopped worker row', async () => {
    const { main: dir } = registryDir({
      'adhoc-040b7cd6': row('herdr-b8f386a0', iso(5 * 60_000)),
    });
    const r = await run(undefined, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /adhoc-040b7cd6/);
    assert.match(r.detail ?? '', /herdr-b8f386a0/);
  });

  test('ignores stopped rows and rows past the age floor', async () => {
    const { main: dir } = registryDir({
      done: row('a1', iso(HOUR), { stopped: true }),
      phantom: row('a2', iso(48 * HOUR)),
    });
    const r = await run(undefined, dir);
    assert.equal(r.ok, false);
    assert.match(r.detail ?? '', /no live workers/);
  });

  test('maxAgeHours arg widens the floor', async () => {
    const { main: dir } = registryDir({ long: row('a3', iso(30 * HOUR)) });
    assert.equal((await run(undefined, dir)).ok, false);
    const r = await run({ maxAgeHours: 48 }, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /long/);
  });

  test('lists every live row', async () => {
    const { main: dir } = registryDir({
      'adhoc-a': row('h1', iso(HOUR)),
      'adhoc-b': row('h2', iso(2 * HOUR)),
    });
    const r = await run(undefined, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /2 live worker/);
    assert.match(r.detail ?? '', /adhoc-a/);
    assert.match(r.detail ?? '', /adhoc-b/);
  });

  test('no registry or corrupt registry does not fire — it reports', async () => {
    const empty = initRepo('bro-live-workers-');
    const none = await run(undefined, empty.main);
    assert.equal(none.ok, false);

    const corrupt = initRepo('bro-live-workers-');
    mkdirSync(join(corrupt.main, '.git', 'bro'), { recursive: true });
    writeFileSync(join(corrupt.main, '.git', 'bro', 'agents.json'), '{not json');
    const bad = await run(undefined, corrupt.main);
    assert.equal(bad.ok, false);
    assert.match(bad.detail ?? '', /unreadable registry/);
  });

  test('a linked worktree reads the shared common-dir registry', async () => {
    const repo = registryDir({ live: row('h-linked', iso(5 * 60_000)) });
    const linked = join(repo.root, 'linked');
    git(['worktree', 'add', '--detach', linked], repo.main);
    const r = await run(undefined, linked);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /h-linked/);
  });

  test('a future spawn stamp is clock skew — still live, age zero', async () => {
    const { main: dir } = registryDir({
      skewed: row('h-future', new Date(Date.now() + HOUR).toISOString()),
    });
    const r = await run(undefined, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /h-future/);
  });

  test('a harvested exit row is terminal, not live', async () => {
    const { main: dir } = registryDir({
      exited: row('h-exit', iso(5 * 60_000), { exitStatus: 0 }),
    });
    const r = await run(undefined, dir);
    assert.equal(r.ok, false);
    assert.match(r.detail ?? '', /no live workers/);
  });

  test('a bad maxAgeHours arg reports instead of throwing', async () => {
    const { main: dir } = registryDir({});
    const r = await run({ maxAgeHours: 'oops' }, dir);
    assert.equal(r.ok, false);
    assert.match(r.detail ?? '', /bad maxAgeHours/);
  });
});
