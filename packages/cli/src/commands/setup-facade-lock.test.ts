import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CommandError, hashPluginTree } from '@broject/core';
import { runSetupCommand } from './setup.ts';
import { initRepo, insideAsync, tmpDir } from './testrepo.ts';

async function insideFacadeRepo<T>(dir: string, root: string, fn: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  process.env.HOME = tmpDir('bro-facade-home-');
  try {
    return await insideAsync(dir, root, fn);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
}

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

test('bro setup --facade-lock writes a valid zero-plugin lock without legacy gh/bd prerequisites', async () => {
  const { root, main } = initRepo('bro-facade-lock-zero-');
  await insideFacadeRepo(main, root, async () => {
    await quiet(() => runSetupCommand(['--facade-lock']));
    const path = join(main, '.bro', 'bro.lock');
    assert.equal(existsSync(path), true);
    const lock = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal(lock.lockVersion, 1);
    assert.deepEqual(lock.plugins, {});
    assert.deepEqual(lock.slots, {});
    // the same invocation in check mode compares canonical content while
    // ignoring only generatedAt — and must not trip legacy skill-lock semantics
    await quiet(() => runSetupCommand(['--facade-lock', '--check']));
  });
});

test('bro setup --facade-lock input resolves a real pinned local plugin tree', async () => {
  const { root, main } = initRepo('bro-facade-lock-input-');
  await insideFacadeRepo(main, root, async () => {
    const artifact = join(main, 'artifact');
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(artifact, 'index.js'), 'export {}\n');
    const inputPath = join(main, 'resolution.json');
    writeFileSync(
      inputPath,
      JSON.stringify({
        contracts: [
          {
            shape: 'query',
            id: '@broject/search.provider',
            semver: '2.0.0',
            supportedModes: ['multi'],
            merge: 'tagged-union',
            timeoutMs: 1000,
            onError: 'fail-open-with-provenance',
          },
        ],
        plugins: [
          {
            ref: '@broject/search-local',
            version: '1.0.0',
            origin: { type: 'file', path: 'artifact', treeHash: hashPluginTree(artifact).treeHash },
            implements: [{ slot: '@broject/search.provider', semver: '^2' }],
          },
        ],
        slots: {
          '@broject/search.provider': { mode: 'multi', active: ['@broject/search-local'] },
        },
      })
    );
    await quiet(() => runSetupCommand(['--facade-lock', 'resolution.json']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      plugins: Record<string, { trustTier: string }>;
      slots: Record<string, { active: string[] }>;
    };
    assert.equal(lock.plugins['@broject/search-local']?.trustTier, 'local');
    assert.deepEqual(lock.slots['@broject/search.provider']?.active, ['@broject/search-local']);
  });
});

test('bare --facade-lock consumes BRO-64 layer hashes without executing untrusted project config', async () => {
  const { root, main } = initRepo('bro-facade-lock-config-', checkout => {
    writeFileSync(join(checkout, '.gitignore'), '.bro/\n');
  });
  await insideFacadeRepo(main, root, async () => {
    writeFileSync(join(main, 'bro.config.ts'), 'throw new Error("untrusted project executed")\n');
    mkdirSync(join(main, '.bro'), { recursive: true });
    writeFileSync(join(main, '.bro', 'bro.local.config.ts'), 'export default {}\n');
    await quiet(() => runSetupCommand(['--facade-lock']));
    const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
      configHashes: Record<string, string>;
      projectConfigTrusted: boolean;
    };
    assert.match(lock.configHashes.project ?? '', /^[0-9a-f]{64}$/);
    assert.match(lock.configHashes.local ?? '', /^[0-9a-f]{64}$/);
    assert.equal(lock.projectConfigTrusted, false);
  });
});

test('bare --facade-lock rejects layered slots against the zero-plugin input with a named diagnostic', async () => {
  const { root, main } = initRepo('bro-facade-lock-unknown-slot-', checkout => {
    writeFileSync(join(checkout, '.gitignore'), '.bro/\n');
  });
  await insideFacadeRepo(main, root, async () => {
    mkdirSync(join(main, '.bro'), { recursive: true });
    writeFileSync(
      join(main, '.bro', 'bro.local.config.ts'),
      'export default { slots: { "@broject/search.provider": { mode: "multi", active: [] } } }\n'
    );
    const stderr: string[] = [];
    const original = console.error;
    console.error = (line?: unknown) => stderr.push(String(line));
    try {
      await assert.rejects(() => runSetupCommand(['--facade-lock']), CommandError);
    } finally {
      console.error = original;
    }
    assert.match(stderr.join('\n'), /config\.unknown_slot/);
  });
});

test('--dry-run reports the resolution plan without touching the lock path', async () => {
  const { root, main } = initRepo('bro-facade-lock-dry-');
  await insideFacadeRepo(main, root, async () => {
    await quiet(() => runSetupCommand(['--facade-lock', '--dry-run']));
    assert.equal(existsSync(join(main, '.bro', 'bro.lock')), false);
  });
});
