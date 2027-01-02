import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

test('tree copies preserve relocation-safe relative symlinks but refuse indirect escapes', {
  skip: process.platform === 'win32',
}, () => {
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
  mkdirSync(join(escaping, 'nested'), { recursive: true });
  writeFileSync(join(dir, 'outside-root.txt'), 'outside');
  symlinkSync('../../outside-root.txt', join(escaping, 'nested', 'escape'));
  assert.throws(
    () =>
      ioCopyTree({
        sourceDir: escaping,
        targetDir: join(dir, 'escape-copy'),
        maxEntries: 20,
        maxBytes: 1024,
      }),
    /not safely relocation-contained/
  );
});

test('tree copies write through read-only directories and restore their mode', {
  skip: process.platform === 'win32',
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-io-copy-mode-'));
  const source = join(dir, 'source');
  mkdirSync(join(source, 'locked'), { recursive: true });
  writeFileSync(join(source, 'locked', 'child.txt'), 'child');
  chmodSync(join(source, 'locked'), 0o500);
  ioCopyTree({
    sourceDir: source,
    targetDir: join(dir, 'copy'),
    maxEntries: 20,
    maxBytes: 1024,
  });
  assert.equal(
    ioReadRegularFileBytes(join(dir, 'copy', 'locked', 'child.txt')).bytes.toString('utf8'),
    'child'
  );
  assert.equal(statSync(join(dir, 'copy', 'locked')).mode & 0o777, 0o500);
});

test('tree copies refuse symlinked target ancestors and bounded directory overflow', {
  skip: process.platform === 'win32',
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-io-copy-guard-'));
  const source = join(dir, 'source');
  mkdirSync(source);
  const realParent = join(dir, 'real-parent');
  mkdirSync(realParent);
  symlinkSync(realParent, join(dir, 'linked-parent'));
  assert.throws(
    () =>
      ioCopyTree({
        sourceDir: source,
        targetDir: join(dir, 'linked-parent', 'copy'),
        maxEntries: 20,
        maxBytes: 1024,
      }),
    /target ancestor is a symlink/
  );

  mkdirSync(join(dir, 'verification'));
  const trustedAlias = `${dir}-alias`;
  symlinkSync(dir, trustedAlias);
  ioCopyTree({
    sourceDir: source,
    targetDir: join(trustedAlias, 'verification', 'copy'),
    maxEntries: 20,
    maxBytes: 1024,
    trustedAncestorDir: join(trustedAlias, 'verification'),
  });
  assert.deepEqual(readdirSync(join(dir, 'verification', 'copy')), []);

  for (const name of ['a', 'b', 'c']) writeFileSync(join(source, name), name);
  assert.throws(
    () =>
      ioCopyTree({
        sourceDir: source,
        targetDir: join(dir, 'small-copy'),
        maxEntries: 2,
        maxBytes: 1024,
      }),
    /entry bound/
  );
});
