import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRouterCommand } from './router.ts';

test('router spawn-decide labels both plain surfaces only when in shadow', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-router-spawn-'));
  const cwd = process.cwd();
  const state = process.env['XDG_STATE_HOME'];
  const config = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_STATE_HOME'] = join(dir, 'state');
  process.env['XDG_CONFIG_HOME'] = join(dir, 'config');
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    if (state === undefined) delete process.env['XDG_STATE_HOME'];
    else process.env['XDG_STATE_HOME'] = state;
    if (config === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = config;
    rmSync(dir, { recursive: true, force: true });
  });
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  for (const mode of ['off', 'shadow', 'enforce']) {
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify({ brouter: { spawn: { mode } } }));
    await runRouterCommand(['spawn-decide', '--task', 'Verify a route']);
    const [card, session] = lines.splice(0);
    assert.ok(card?.includes('brouter spawn — fallback'));
    assert.ok(session?.includes('brouter: fallback'));
    assert.equal(card.includes('(shadow)'), mode === 'shadow');
    assert.equal(session.includes(' · shadow'), mode === 'shadow');
  }
});
