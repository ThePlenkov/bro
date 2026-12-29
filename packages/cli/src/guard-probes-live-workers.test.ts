import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { liveWorkersProbe } from './guard-probes.ts';

function registryDir(rows: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'bro-live-workers-'));
  mkdirSync(join(dir, '.git', 'bro'), { recursive: true });
  writeFileSync(join(dir, '.git', 'bro', 'agents.json'), JSON.stringify(rows));
  return dir;
}

const HOUR = 3_600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

describe('liveWorkers guard probe', () => {
  test('fires on a fresh, never-stopped worker row', async () => {
    const dir = registryDir({
      'adhoc-040b7cd6': { agentId: 'herdr-b8f386a0', spawnedAt: iso(5 * 60_000) },
    });
    const r = await liveWorkersProbe(undefined, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /adhoc-040b7cd6/);
    assert.match(r.detail ?? '', /herdr-b8f386a0/);
  });

  test('ignores stopped rows and rows past the age floor', async () => {
    const dir = registryDir({
      done: { agentId: 'a1', spawnedAt: iso(HOUR), stopped: true },
      phantom: { agentId: 'a2', spawnedAt: iso(48 * HOUR) },
    });
    const r = await liveWorkersProbe(undefined, dir);
    assert.equal(r.ok, false);
    assert.match(r.detail ?? '', /no live workers/);
  });

  test('maxAgeHours arg widens the floor', async () => {
    const dir = registryDir({ long: { agentId: 'a3', spawnedAt: iso(30 * HOUR) } });
    assert.equal((await liveWorkersProbe(undefined, dir)).ok, false);
    const r = await liveWorkersProbe({ maxAgeHours: 48 }, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /long/);
  });

  test('lists every live row', async () => {
    const dir = registryDir({
      'adhoc-a': { agentId: 'h1', spawnedAt: iso(HOUR) },
      'adhoc-b': { agentId: 'h2', spawnedAt: iso(2 * HOUR) },
    });
    const r = await liveWorkersProbe(undefined, dir);
    assert.equal(r.ok, true);
    assert.match(r.detail ?? '', /2 live worker/);
    assert.match(r.detail ?? '', /adhoc-a/);
    assert.match(r.detail ?? '', /adhoc-b/);
  });

  test('no registry or corrupt registry does not fire — it reports', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'bro-live-workers-'));
    mkdirSync(join(empty, '.git'));
    const none = await liveWorkersProbe(undefined, empty);
    assert.equal(none.ok, false);

    const corrupt = mkdtempSync(join(tmpdir(), 'bro-live-workers-'));
    mkdirSync(join(corrupt, '.git', 'bro'), { recursive: true });
    writeFileSync(join(corrupt, '.git', 'bro', 'agents.json'), '{not json');
    const bad = await liveWorkersProbe(undefined, corrupt);
    assert.equal(bad.ok, false);
    assert.match(bad.detail ?? '', /unreadable registry/);
  });
});
