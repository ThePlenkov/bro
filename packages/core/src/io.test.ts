import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { IoFileTooLargeError, ioReadRegularFileBytes, ioWritePrivateTextAtomic } from './io.ts';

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

test('bounded regular-file reads accept the exact boundary and refuse one byte more', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-io-bound-'));
  const target = join(dir, 'input.json');
  writeFileSync(target, 'abc');
  assert.equal(ioReadRegularFileBytes(target, { maxBytes: 3 }).bytes.toString('utf8'), 'abc');
  assert.throws(() => ioReadRegularFileBytes(target, { maxBytes: 2 }), IoFileTooLargeError);
});
