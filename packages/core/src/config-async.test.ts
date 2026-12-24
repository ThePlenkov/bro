/**
 * loadConfigAsync / loadConfigLayersAsync — the probe-path twins
 * (bro-olc46). The invariant under test is PARITY with the sync scan:
 * same layers, same merge, same precedence, same broken-file fallback —
 * only the IO edge differs.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, loadConfigLayers } from './config.ts';
import { loadConfigAsync, loadConfigLayersAsync } from './config-async.ts';
import { tmpDir } from './testtmp.ts';
import { scrubEnv, testRepoInit } from './testkit.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());
// the global layer reads $XDG_CONFIG_HOME/bro — pin it to an empty tmp
// for the whole file so a dev machine's real user config can't leak in
const XDG = tmpDir('bro-xdg-async-');
const prevXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.on('exit', () => {
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
});

function fixture(files: Record<string, unknown | string>): string {
  const dir = tmpDir('bro-config-async-');
  for (const [name, raw] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof raw === 'string' ? raw : JSON.stringify(raw));
  }
  return dir;
}

describe('loadConfigAsync parity', () => {
  test('no config file → same defaults as the sync load', async () => {
    const dir = fixture({});
    const asyncConfig = await loadConfigAsync(dir);
    assert.deepEqual(asyncConfig.stores, loadConfig(dir).stores);
    assert.deepEqual(asyncConfig.connectors, loadConfig(dir).connectors);
  });

  test('json project layer merges identically to the sync load', async () => {
    const dir = fixture({ 'bro.config.json': { connectors: { reviews: 'gitlab' } } });
    const asyncConfig = await loadConfigAsync(dir);
    const syncConfig = loadConfig(dir);
    assert.equal(asyncConfig.connectors.reviews, 'gitlab');
    assert.deepEqual(asyncConfig, syncConfig);
  });

  test('local layer overrides project on both paths', async () => {
    const dir = fixture({
      'bro.config.json': { connectors: { reviews: 'github', tasks: 'beads' } },
      'bro.config.local.json': { connectors: { reviews: 'gitlab' } },
    });
    const asyncConfig = await loadConfigAsync(dir);
    assert.equal(asyncConfig.connectors.reviews, 'gitlab');
    assert.equal(asyncConfig.connectors.tasks, 'beads');
    assert.deepEqual(asyncConfig, loadConfig(dir));
  });

  test('a .ts config evaluates through the async import path', async () => {
    const dir = fixture({
      'bro.config.ts': 'export default { connectors: { reviews: "ts-pin" } };\n',
    });
    const asyncConfig = await loadConfigAsync(dir);
    assert.equal(asyncConfig.connectors.reviews, 'ts-pin');
  });

  test('a broken config falls back to jsonl-only stores, same as sync', async () => {
    const dir = fixture({ 'bro.config.json': '{ not json' });
    const asyncConfig = await loadConfigAsync(dir);
    assert.deepEqual(asyncConfig.stores, ['jsonl']);
    assert.deepEqual(asyncConfig.stores, loadConfig(dir).stores);
  });

  test('a JSONC project layer parses on the async path too — parity with sync (bro-2dc)', async () => {
    const dir = fixture({
      'bro.config.json': [
        '{',
        '  // team choice',
        '  "connectors": { "reviews": "gitlab" },',
        '}',
      ].join('\n'),
    });
    const asyncConfig = await loadConfigAsync(dir);
    assert.equal(asyncConfig.connectors.reviews, 'gitlab');
    assert.deepEqual(asyncConfig, loadConfig(dir));
  });

  test('a __proto__ key is refused on the async path the same as sync', async () => {
    const dir = fixture({ 'bro.config.json': '{"providers":{"__proto__":"x"}}' });
    const asyncConfig = await loadConfigAsync(dir);
    assert.deepEqual(asyncConfig, loadConfig(dir));
  });

  test('repeated loads replay the layer record cache to the same answer', async () => {
    const dir = fixture({ 'bro.config.json': { connectors: { reviews: 'cached-pin' } } });
    testRepoInit(dir, 'main');
    const first = await loadConfigAsync(dir);
    const second = await loadConfigAsync(dir);
    assert.deepEqual(first, second);
    assert.equal(second.connectors.reviews, 'cached-pin');
  });

  test('a flipped config file invalidates the cached layer record', async () => {
    const dir = fixture({ 'bro.config.json': { connectors: { reviews: 'before' } } });
    testRepoInit(dir, 'main');
    assert.equal((await loadConfigAsync(dir)).connectors.reviews, 'before');
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({ connectors: { reviews: 'after' } })
    );
    assert.equal((await loadConfigAsync(dir)).connectors.reviews, 'after');
  });

  test('a repo scan answers the same on the second (cache-replayed) sweep', async () => {
    const dir = fixture({ 'bro.config.json': { connectors: { reviews: 'github' } } });
    testRepoInit(dir, 'main');
    const cold = await loadConfigLayersAsync(dir);
    const warm = await loadConfigLayersAsync(dir);
    assert.deepEqual(
      warm.layers.map(hit => hit.file),
      cold.layers.map(hit => hit.file)
    );
  });
});

describe('loadConfigLayersAsync parity', () => {
  test('layer hits match the sync scan exactly', async () => {
    const dir = fixture({
      'bro.config.json': { connectors: { reviews: 'github' } },
      'bro.config.local.json': { connectors: { reviews: 'gitlab' } },
    });
    const asyncLayers = await loadConfigLayersAsync(dir);
    const syncLayers = loadConfigLayers(dir);
    assert.deepEqual(
      asyncLayers.layers.map(hit => ({ layer: hit.layer, file: hit.file, raw: hit.raw })),
      syncLayers.layers.map(hit => ({ layer: hit.layer, file: hit.file, raw: hit.raw }))
    );
    assert.deepEqual(asyncLayers.broken, syncLayers.broken);
  });

  test('broken files surface in the same order as the sync scan', async () => {
    const dir = fixture({ 'bro.config.local.json': '{ broken' });
    const asyncLayers = await loadConfigLayersAsync(dir);
    assert.deepEqual(asyncLayers.broken, loadConfigLayers(dir).broken);
    assert.equal(asyncLayers.broken.length, 1);
  });

  test('a deleted worktree still answers defaults rather than throwing', async () => {
    const dir = fixture({});
    rmSync(dir, { recursive: true, force: true });
    const config = await loadConfigAsync(dir);
    assert.ok(Array.isArray(config.stores));
  });
});
