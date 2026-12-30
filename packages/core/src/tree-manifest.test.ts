import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmpDir } from './testtmp.ts';
import {
  PluginTreeError,
  comparePathBytes,
  hashPluginTree,
  manifestLine,
  serializeManifest,
  treeHashOf,
} from './tree-manifest.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function makeTree(): string {
  const root = tmpDir('bro-tree-manifest-');
  mkdirSync(join(root, 'sub', 'deep'), { recursive: true });
  writeFileSync(join(root, 'index.js'), 'export {}\n');
  writeFileSync(join(root, 'sub', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(root, 'sub', 'deep', 'data.json'), '{}\n');
  return root;
}

test('hashPluginTree covers every regular file recursively, sorted by byte order', () => {
  const { entries } = hashPluginTree(makeTree());
  assert.deepEqual(
    entries.map(e => e.path),
    ['index.js', 'sub/deep/data.json', 'sub/run.sh']
  );
  const index = entries.find(e => e.path === 'index.js');
  assert.equal(index?.sha256, sha256('export {}\n'));
  assert.equal(index?.mode, '644');
  const script = entries.find(e => e.path === 'sub/run.sh');
  assert.equal(script?.mode, '755');
});

test('hashPluginTree is deterministic — two runs produce the same treeHash', () => {
  const root = makeTree();
  const a = hashPluginTree(root);
  const b = hashPluginTree(root);
  assert.equal(a.treeHash, b.treeHash);
  assert.deepEqual(a.entries, b.entries);
});

test('treeHash is the sha256 of concatenated canonical lines', () => {
  const { entries, treeHash } = hashPluginTree(makeTree());
  const lines = entries.map(e => manifestLine(e)).join('');
  assert.equal(treeHash, createHash('sha256').update(lines, 'utf8').digest('hex'));
  assert.equal(treeHash, treeHashOf(entries));
  // the line format is exactly `<sha256> <mode> <path>\n` — no JSON
  assert.match(lines, /^[0-9a-f]{64} 644 index\.js\n/);
});

test('serializeManifest sorts by byte order of the path, not utf-16 units', () => {
  // byte order and UTF-16 code-unit order disagree across the BMP
  // boundary: '￿' (U+FFFF) sorts after astral '𐀀' (U+10000) in UTF-16
  // code units, but its UTF-8 encoding (EF BF BF) sorts before the
  // astral plane's (F0 90 80 80) in byte order.
  const entries = [
    { path: '￿', sha256: 'a'.repeat(64), mode: '644' as const },
    { path: '𐀀', sha256: 'b'.repeat(64), mode: '644' as const },
  ];
  const serialized = serializeManifest(entries);
  assert.equal(serialized.indexOf('￿') < serialized.indexOf('𐀀'), true);
  assert.equal(comparePathBytes('￿', '𐀀') < 0, true);
});

test('a symlink anywhere in the tree fails setup with plugin.symlink', () => {
  const root = makeTree();
  symlinkSync(join(root, 'index.js'), join(root, 'sub', 'link.js'));
  assert.throws(
    () => hashPluginTree(root),
    (err: unknown) => {
      assert.ok(err instanceof PluginTreeError);
      assert.equal(err.code, 'plugin.symlink');
      assert.equal(err.treePath, 'sub/link.js');
      return true;
    }
  );
});

test('a delimiter byte in a path fails setup with plugin.path_invalid', () => {
  const root = tmpDir('bro-tree-badpath-');
  writeFileSync(join(root, 'ok.txt'), 'x');
  writeFileSync(join(root, 'evil\nname.txt'), 'x');
  assert.throws(
    () => hashPluginTree(root),
    (err: unknown) => {
      assert.ok(err instanceof PluginTreeError);
      assert.equal(err.code, 'plugin.path_invalid');
      return true;
    }
  );
});

test('a lone filename with invalid UTF-8 bytes fails setup before any decoding', () => {
  const root = tmpDir('bro-tree-badbytes-');
  writeFileSync(join(root, 'ok.txt'), 'x');
  // POSIX filenames are raw bytes — 0xFF is never valid UTF-8. The walk
  // must reject it on the bytes; lossy decoding would hide the defect.
  writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff, 0x2e, 0x74])]), 'x');
  assert.throws(
    () => hashPluginTree(root),
    (err: unknown) => {
      assert.ok(err instanceof PluginTreeError);
      assert.equal(err.code, 'plugin.path_invalid');
      // provenance carries the raw bytes hex — the name has no string form
      assert.equal(err.treePath.includes('invalid-utf8:ff2e74'), true);
      return true;
    }
  );
});

test('an invalid-UTF-8 name beside its U+FFFD sibling still fails — no collapse', () => {
  const root = tmpDir('bro-tree-fffd-');
  // the genuine U+FFFD file is legitimate UTF-8 (EF BF BD) and must not
  // shadow the invalid 0xFF byte — lossy decoding makes both the same
  // string, hashing the sibling twice and skipping the invalid file.
  writeFileSync(join(root, '\uFFFD'), 'genuine');
  writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]), 'impostor');
  assert.throws(
    () => hashPluginTree(root),
    (err: unknown) => {
      assert.ok(err instanceof PluginTreeError);
      assert.equal(err.code, 'plugin.path_invalid');
      return true;
    }
  );
  // and the genuine sibling alone hashes fine — U+FFFD is valid UTF-8
  const clean = tmpDir('bro-tree-fffd-clean-');
  writeFileSync(join(clean, '\uFFFD'), 'genuine');
  assert.equal(hashPluginTree(clean).entries.length, 1);
});

test('an empty tree produces an empty manifest with a well-defined hash', () => {
  const root = tmpDir('bro-tree-empty-');
  mkdirSync(join(root, 'empty-dir'), { recursive: true });
  const { entries, treeHash } = hashPluginTree(root);
  assert.deepEqual(entries, []);
  // empty directories are not represented; the hash is sha256 of zero lines
  assert.equal(treeHash, createHash('sha256').update('', 'utf8').digest('hex'));
});
test('a leading U+FEFF is part of the filename, not a stripped BOM', () => {
  const root = tmpDir('bro-tree-bom-');
  writeFileSync(join(root, 'module.js'), 'plain');
  writeFileSync(join(root, '\uFEFFmodule.js'), 'prefixed');
  const { entries } = hashPluginTree(root);
  const paths = entries.map((e) => e.path).sort();
  assert.deepEqual(paths, ['module.js', '\uFEFFmodule.js']);
});
