import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArtifactTarError, extractTarTree } from './artifact-tar.ts';
import { tmpDir } from './testtmp.ts';

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0');
}

function writeChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  const checksum = header.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
  header.write(octal(checksum, 7), 148, 'latin1');
  header[154] = 0;
  header[155] = 0x20;
}

function entry(path: string, type: string, content = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0, 'utf8');
  header.write(octal(0o644, 8), 100, 'latin1');
  header.write(octal(content.length, 12), 124, 'latin1');
  header.fill(0x20, 148, 156);
  header[156] = type.charCodeAt(0);
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  writeChecksum(header);
  const padding = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padding)]);
}

function archive(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function paxLength(recordBytes: number): number {
  let length = recordBytes + 2;
  while (Buffer.byteLength(`${length} `, 'utf8') + recordBytes !== length) length += 1;
  return length;
}

function paxPath(path: string): Buffer {
  const record = `path=${path}\n`;
  const length = paxLength(Buffer.byteLength(record, 'utf8'));
  return entry('PaxHeader', 'x', Buffer.from(`${length} ${record}`, 'utf8'));
}

function rejection(archiveBytes: Buffer): ArtifactTarError {
  const root = tmpDir('bro-tar-reject-');
  try {
    extractTarTree(archiveBytes, root);
  } catch (err) {
    assert.ok(err instanceof ArtifactTarError, `expected ArtifactTarError, got ${err}`);
    return err;
  }
  assert.fail('expected tar extraction to reject the archive');
}

test('tar extraction rejects traversal and absolute paths before any write', () => {
  for (const path of ['../evil.js', '/tmp/evil.js', 'safe/../../evil.js', '..\\evil.js']) {
    const err = rejection(archive(entry(path, '0', Buffer.from('x'))));
    assert.match(err.message, /path/);
  }
});

test('tar extraction rejects links, duplicate files, and file/directory collisions', () => {
  for (const type of ['1', '2']) {
    assert.match(rejection(archive(entry('link', type))).message, /forbidden/);
  }
  assert.match(
    rejection(archive(entry('a.js', '0', Buffer.from('x')), entry('a.js', '0', Buffer.from('y'))))
      .message,
    /duplicated|collides/
  );
  assert.match(
    rejection(archive(entry('a', '0', Buffer.from('x')), entry('a/b.js', '0', Buffer.from('y'))))
      .message,
    /below regular file/
  );
  assert.match(
    rejection(archive(entry('a/b.js', '0', Buffer.from('x')), entry('a', '0', Buffer.from('y'))))
      .message,
    /collides/
  );
});

test('pax path metadata carries long canonical file names', () => {
  const longName = `nested/${'segment-'.repeat(12)}file.js`;
  const root = tmpDir('bro-tar-pax-');
  extractTarTree(archive(paxPath(longName), entry('x', '0', Buffer.from('export {}\n'))), root);
  assert.equal(readFileSync(join(root, ...longName.split('/')), 'utf8'), 'export {}\n');
});

test('pax path metadata carries Unicode filenames by byte-accurate record lengths', () => {
  const path = 'nested/über-.js';
  const root = tmpDir('bro-tar-unicode-pax-');
  extractTarTree(archive(paxPath(path), entry('x', '0', Buffer.from('export {}\n'))), root);
  assert.equal(readFileSync(join(root, ...path.split('/')), 'utf8'), 'export {}\n');
});

test('dot-prefixed tar paths normalize to their canonical tree paths', () => {
  const root = tmpDir('bro-tar-dot-paths-');
  extractTarTree(
    archive(entry('./', '5'), entry('./index.js', '0', Buffer.from('export {}\n'))),
    root
  );
  assert.equal(readFileSync(join(root, 'index.js'), 'utf8'), 'export {}\n');
});

test('implicit parent directories accept one explicit directory entry but duplicates still fail', () => {
  const root = tmpDir('bro-tar-directories-');
  extractTarTree(archive(entry('a/b.js', '0', Buffer.from('x')), entry('a', '5')), root);
  assert.match(rejection(archive(entry('a', '5'), entry('a', '5'))).message, /duplicated|collides/);
});

test('truncated archives and trailing garbage are malformed, not partially extracted', () => {
  assert.match(rejection(entry('a.js', '0')).message, /truncated|trailing/);
  assert.match(
    rejection(Buffer.concat([archive(entry('a.js', '0')), Buffer.from('garbage')])).message,
    /truncated|trailing/
  );
});

function paxRecords(records: string[]): Buffer {
  const text = records
    .map(record => `${paxLength(Buffer.byteLength(record, 'utf8'))} ${record}`)
    .join('');
  return entry('PaxHeader', 'x', Buffer.from(text, 'utf8'));
}

test('pax metadata rejects duplicate keys and malformed self lengths', () => {
  assert.match(
    rejection(archive(paxRecords(['path=a.js\n', 'path=b.js\n']), entry('x', '0'))).message,
    /duplicated/
  );
  const malformed = entry('PaxHeader', 'x', Buffer.from('0 x=\n', 'utf8'));
  assert.match(rejection(archive(malformed, entry('x', '0'))).message, /length/);
});

test('tar extraction rejects over-deep paths before quadratic parent work', () => {
  const path = `${'a/'.repeat(300)}file.js`;
  assert.match(rejection(archive(paxPath(path), entry('x', '0'))).message, /path/);
});

test('tar extraction rejects GNU old-format headers instead of reading metadata as a prefix', () => {
  const gnu = entry('index.js', '0', Buffer.from('x'));
  gnu.write('ustar  \0', 257, 'latin1');
  writeChecksum(gnu);
  assert.match(rejection(archive(gnu)).message, /POSIX ustar/);
});
