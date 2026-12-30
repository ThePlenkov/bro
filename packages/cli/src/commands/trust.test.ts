import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CommandError } from '@broject/core';
import { runSetupCommand } from './setup.ts';
import { initRepo, insideAsync, tmpDir } from './testrepo.ts';
import { runTrustCommand } from './trust.ts';

async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previous;
    }
  }
}

async function captureStderr<T>(fn: () => T | Promise<T>): Promise<{ result: T; lines: string[] }> {
  const original = console.error;
  const originalWrite = process.stderr.write;
  const lines: string[] = [];
  console.error = (line?: unknown) => lines.push(String(line));
  process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
    lines.push(String(chunk));
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
    process.stderr.write = originalWrite;
  }
}

type TrustEntries = Record<string, { sha256: string; approvedAt: string }>;

function storeEntries(home: string): TrustEntries {
  const path = join(home, '.local', 'state', 'bro', 'trusted-configs.json');
  if (!existsSync(path)) return {};
  return (JSON.parse(readFileSync(path, 'utf8')) as { entries: TrustEntries }).entries;
}

test('bro trust --ci approves byte-level content, setup consumes it, and --revoke removes it', async () => {
  const { root, main } = initRepo('bro-trust-command-', checkout => {
    writeFileSync(
      join(checkout, 'bro.config.ts'),
      'process.env.BRO64_TRUST_EXECUTED = "yes"\nexport default {}\n'
    );
  });
  const home = tmpDir('bro-trust-command-home-');
  await withHome(home, async () => {
    await insideAsync(main, root, async () => {
      const approved = await captureStderr(() => runTrustCommand(['--ci', '--', main]));
      const sha256 = approved.lines.join('\n').trim();
      assert.match(sha256, /^[0-9a-f]{64}$/);
      assert.equal(process.env.BRO64_TRUST_EXECUTED, undefined);
      const entries = storeEntries(home);
      assert.equal(Object.keys(entries).length, 1);
      assert.equal(Object.values(entries)[0]?.sha256, sha256);

      await captureStderr(() => runSetupCommand(['--facade-lock']));
      const lock = JSON.parse(readFileSync(join(main, '.bro', 'bro.lock'), 'utf8')) as {
        projectConfigTrusted: boolean;
      };
      assert.equal(lock.projectConfigTrusted, true);
      assert.equal(process.env.BRO64_TRUST_EXECUTED, 'yes');
      delete process.env.BRO64_TRUST_EXECUTED;

      await captureStderr(() => runTrustCommand(['--revoke']));
      assert.deepEqual(storeEntries(home), {});
      await captureStderr(() => runTrustCommand(['--revoke']));
      assert.deepEqual(storeEntries(home), {});
    });
  });
});

test('the real CLI reaches bro trust without executing project config during startup', () => {
  const { main } = initRepo('bro-trust-entrypoint-', checkout => {
    writeFileSync(join(checkout, 'bro.config.ts'), 'process.exit(42)\nexport default {}\n');
  });
  const home = tmpDir('bro-trust-entrypoint-home-');
  const cli = fileURLToPath(new URL('../index.ts', import.meta.url));
  const tsx = createRequire(import.meta.url).resolve('tsx');
  const result = spawnSync(process.execPath, ['--import', tsx, cli, 'trust', '--ci'], {
    cwd: main,
    env: { ...process.env, HOME: home, BRO_TELEMETRY: '0', BRO_LOG_TIMESTAMP: '1' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr.trim(), /^[0-9a-f]{64}$/);
  assert.equal(Object.keys(storeEntries(home)).length, 1);
});

test('trust usage rejects unknown short options, extra paths, and an explicitly empty path', () => {
  const invalid = [['-x'], ['--unknown'], ['repo', 'other'], [''], ['--', '']];
  for (const argv of invalid) {
    assert.throws(
      () => runTrustCommand(argv),
      err => err instanceof CommandError && err.code === 2
    );
  }
});
