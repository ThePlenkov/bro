import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { armGuardFlag, clearGuardFlag, guardFlagPath } from './act-wait.ts';

test('the guard flag arms with the pr number and clears for its own pr', () => {
  const dir = join(tmpdir(), `bro-guard-${Date.now()}-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true });
    armGuardFlag(dir, 42);
    const path = guardFlagPath(dir);
    assert.equal(existsSync(path), true);
    assert.equal(readFileSync(path, 'utf8').trim(), '42');

    // another watcher's flag survives a mismatched clear
    clearGuardFlag(dir, 7);
    assert.equal(existsSync(path), true);

    // an empty flag file belongs to whoever clears first
    writeFileSync(path, '\n');
    clearGuardFlag(dir, 42);
    assert.equal(existsSync(path), false);

    // clearing an absent flag is a no-op
    clearGuardFlag(dir, 42);
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
