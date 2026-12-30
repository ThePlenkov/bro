import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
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
  const lines: string[] = [];
  console.error = (line?: unknown) => lines.push(String(line));
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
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
      const approved = await captureStderr(() => runTrustCommand(['--ci']));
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
