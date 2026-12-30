import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ioWritePrivateTextAtomic } from './io.ts';

test('atomic private writes remove their temporary file when replacement fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-io-atomic-'));
  const target = join(dir, 'state.json');
  mkdirSync(target);
  assert.throws(() => ioWritePrivateTextAtomic({ path: target, content: '{}\n' }));
  assert.deepEqual(
    readdirSync(dir).filter(entry => entry.includes('.tmp.')),
    []
  );
});
