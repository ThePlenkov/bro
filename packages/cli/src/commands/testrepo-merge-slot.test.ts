import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { hostFixture } from './testrepo.ts';

const execFileAsync = promisify(execFile);
const WIN32 = process.platform === 'win32';

test('fake bd serializes concurrent merge-slot acquires', { skip: WIN32 }, async () => {
  const fx = hostFixture('bro-fake-bd-slot-race-');
  const bd = join(fx.root, 'bin', 'bd');
  const env = { ...process.env, FAKE_BD_DB: fx.db };
  const acquire = async (holder: string): Promise<{ acquired?: boolean }> => {
    const { stdout } = await execFileAsync(
      bd,
      ['merge-slot', 'acquire', '--json', '--holder', holder],
      { env }
    );
    return JSON.parse(stdout) as { acquired?: boolean };
  };
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, index) => acquire(`holder-${index}`))
  );
  assert.equal(results.filter(result => result.acquired === true).length, 1);
  assert.equal(results.length, 8);
});
