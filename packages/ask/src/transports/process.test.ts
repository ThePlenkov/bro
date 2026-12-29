import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { spawnAdvisor } from './process.ts';

const posix = { skip: process.platform === 'win32', timeout: 8_000 };

function termMarker(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bro-advisor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'term');
}

test('stop gives a ready advisor TERM grace, then kills it if it stays alive', posix, async t => {
  const marker = termMarker(t);
  const script = `
    process.on('SIGTERM', () => require('node:fs').writeFileSync(process.argv[1], 'term'));
    setTimeout(() => process.exit(1), 6000);
    console.log(String(process.pid));
  `;
  let output = '';
  const finished: Array<Error | undefined> = [];
  const proc = spawnAdvisor({
    command: [process.execPath, '-e', script, marker],
    label: 'stubborn',
    output(chunk) {
      output += chunk;
    },
    finish: error => finished.push(error),
  });
  t.after(() => proc.stop());
  await t.waitFor(() => assert.ok(output.endsWith('\n')), { timeout: 3_000 });
  const pid = Number(output);
  assert.ok(Number.isInteger(pid) && pid > 1);
  const timeout = new Error('deadline');
  proc.stop(timeout);
  proc.stop();
  await t.waitFor(() => assert.equal(readFileSync(marker, 'utf8'), 'term'));
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), {
    timeout: 3_500,
  });
  assert.deepEqual(finished, [timeout]);
});

test('a clean wrapper close reaps descendants even when none inherited pipes', posix, async t => {
  const marker = termMarker(t);
  const descendant = `
    process.on('SIGTERM', () => {
      require('node:fs').writeFileSync(process.argv[1], 'term');
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 6000);
    process.send('ready');
  `;
  const wrapper = `
    const child = require('node:child_process').spawn(
      process.execPath, ['-e', process.argv[1], process.argv[2]],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
    );
    child.once('message', () => process.exit(0));
  `;
  const finished: Array<Error | undefined> = [];
  const proc = spawnAdvisor({
    command: [process.execPath, '-e', wrapper, descendant, marker],
    label: 'wrapper',
    output: () => assert.fail('unexpected output'),
    finish: error => finished.push(error),
  });
  t.after(() => proc.stop());
  await t.waitFor(() => assert.deepEqual(finished, [undefined]), { timeout: 3_000 });
  proc.stop();
  await t.waitFor(() => assert.equal(readFileSync(marker, 'utf8'), 'term'));
});
