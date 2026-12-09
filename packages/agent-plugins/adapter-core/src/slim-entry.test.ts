import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { callHookDetailed, type Command } from './core.ts';

/** The hook spawn argv contract, proven through the real spawn: a fixture
 *  CLI whose index.js logs the argv it was invoked with (process.argv
 *  without node and the script path). The regression this pins: the slim
 *  sibling (dist/hooks.js) takes the event as its FIRST argument — an
 *  inserted `hooks` token is read as the event name and the hook silently
 *  never runs (hook.hooks@4ms vs hook.post-tool@127ms).
 *
 *  Only the file-backed tier can slim down (its last arg IS the entry
 *  path); the PATH and npx tiers keep the full CLI by construction, so
 *  they have no argv shape to pin here. */
describe('the hook spawn argv', () => {
  const fakeControl = "console.log('{}');\n";
  const argvLogger = `const fs = require('node:fs');
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`;

  test('a file-backed entry slims down: the event rides directly, no hooks token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'slim-entry-'));
    const argvLog = join(root, 'argv.log');
    try {
      const dist = join(root, 'dist');
      mkdirSync(dist, { recursive: true });
      writeFileSync(join(dist, 'index.js'), argvLogger + fakeControl);
      writeFileSync(join(dist, 'hooks.js'), argvLogger + fakeControl);
      const command: Command = { cmd: process.execPath, args: [join(dist, 'index.js')] };
      await callHookDetailed(command, {
        event: 'post-tool',
        payload: { hook_event_name: 'post-tool' },
        cwd: root,
        timeoutMs: 10_000,
        extraEnv: { ARGV_LOG: argvLog },
      });
      const logged =
        readFileSync(argvLog, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line) as string[])
          .at(-1) ?? [];
      assert.ok(
        !logged.includes('hooks'),
        `the hooks token must not reach the slim entry: ${logged.join(' ')}`
      );
      assert.ok(logged.includes('post-tool'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
