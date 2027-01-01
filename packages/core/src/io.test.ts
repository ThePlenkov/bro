import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  IoFileTooLargeError,
  ioCopyTree,
  ioReadRegularFileBytes,
  ioWritePrivateTextAtomic,
} from './io.ts';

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

test(
  'tree copies preserve contained relative symlinks but refuse root escapes',
  { skip: process.platform === 'win32' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-io-copy-tree-'));
    const source = join(dir, 'source');
    mkdirSync(join(source, 'nested'), { recursive: true });
    writeFileSync(join(source, 'target.txt'), 'target');
    symlinkSync('../target.txt', join(source, 'nested', 'contained-link'));
    ioCopyTree({
      sourceDir: source,
      targetDir: join(dir, 'copy'),
      maxEntries: 20,
      maxBytes: 1024,
    });
    assert.equal(readlinkSync(join(dir, 'copy', 'nested', 'contained-link')), '../target.txt');
    assert.equal(
      ioReadRegularFileBytes(join(dir, 'copy', 'target.txt')).bytes.toString('utf8'),
      'target'
    );

    const escaping = join(dir, 'escaping');
    mkdirSync(escaping);
    symlinkSync('../outside.txt', join(escaping, 'escape'));
    assert.throws(
      () =>
        ioCopyTree({
          sourceDir: escaping,
          targetDir: join(dir, 'escape-copy'),
          maxEntries: 20,
          maxBytes: 1024,
        }),
      /escapes its source root/
    );
  }
);
