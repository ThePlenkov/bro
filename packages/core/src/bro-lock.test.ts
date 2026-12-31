import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type BroLock,
  canonicalLockJson,
  createEmptyLock,
  readBroLock,
  serializeBroLock,
  writeBroLockAtomic,
} from './bro-lock.ts';
import { tmpDir } from './testtmp.ts';

test('a zero-plugin resolution produces a valid empty lockfile', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  assert.equal(lock.lockVersion, 1);
  assert.deepEqual(lock.plugins, {});
  assert.deepEqual(lock.slots, {});
  assert.deepEqual(lock.hooks, {});
  assert.deepEqual(lock.aliases, {});
  assert.deepEqual(lock.configHashes, {});
  assert.equal(lock.projectConfigTrusted, false);
  assert.deepEqual(lock.projections, {});
});

test('serializeBroLock is canonical — key insertion order does not matter', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  const reordered = {
    projections: {},
    generatedAt: lock.generatedAt,
    lockVersion: 1,
    coreVersion: '0.3.4',
    aliases: {},
    hooks: {},
    slots: {},
    plugins: {},
    configHashes: {},
    projectConfigTrusted: false,
  } as BroLock;
  assert.equal(serializeBroLock(lock), serializeBroLock(reordered));
  assert.ok(serializeBroLock(lock).endsWith('\n'));
});

test('canonicalLockJson excludes volatile generatedAt but keeps everything else', () => {
  const a = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  const b = createEmptyLock('0.3.4', '2027-06-06T06:06:06.000Z');
  // byte-identity is defined over content with generatedAt excluded —
  // two setups of identical inputs at different times compare equal
  assert.equal(canonicalLockJson(a), canonicalLockJson(b));
  assert.equal(canonicalLockJson(a).includes('generatedAt'), false);
  // but the written file still carries the timestamp
  assert.equal(serializeBroLock(a).includes('"generatedAt"'), true);
  // and a content difference still shows
  const c = createEmptyLock('0.9.9', '2026-01-01T00:00:00.000Z');
  assert.notEqual(canonicalLockJson(a), canonicalLockJson(c));
});

test('writeBroLockAtomic writes through a temp rename and round-trips', () => {
  const dir = tmpDir('bro-lock-atomic-');
  const path = join(dir, '.bro', 'bro.lock');
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.slots['search.provider'] = {
    mode: 'multi',
    active: ['@broject/bro-search'],
    disabled: [{ plugin: '@x/y', code: 'resolve.semver_disabled', reason: 'major mismatch' }],
  };
  writeBroLockAtomic(path, lock);
  assert.equal(existsSync(path), true);
  const back = readBroLock(path);
  assert.deepEqual(back, JSON.parse(serializeBroLock(lock)));
  // no temp debris remains after the rename
  assert.equal(existsSync(`${path}.tmp-${process.pid}`), false);
});

test('writeBroLockAtomic replaces an existing lockfile atomically', () => {
  const dir = tmpDir('bro-lock-replace-');
  const path = join(dir, 'bro.lock');
  writeFileSync(path, '{"old":true}\n', 'utf8');
  writeBroLockAtomic(path, createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z'));
  const content = readFileSync(path, 'utf8');
  assert.equal(content.includes('"old"'), false);
  assert.equal(content.includes('"lockVersion": 1'), true);
});

test('readBroLock returns null for missing or malformed files — never a crash', () => {
  const dir = tmpDir('bro-lock-read-');
  assert.equal(readBroLock(join(dir, 'absent.lock')), null);
  const junk = join(dir, 'junk.lock');
  writeFileSync(junk, 'not json at all', 'utf8');
  assert.equal(readBroLock(junk), null);
  const wrongVersion = join(dir, 'v2.lock');
  writeFileSync(wrongVersion, '{"lockVersion":2}', 'utf8');
  assert.equal(readBroLock(wrongVersion), null);
});

test('projections survive verbatim in the canonical serialization', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.projections['bro-68.priorityTable'] = {
    rows: [
      ['a', 1],
      ['b', 2],
    ],
  };
  lock.projections['bro-99.unknownFuture'] = 'preserved verbatim';
  const roundTripped = readBroLockFromString(serializeBroLock(lock));
  assert.deepEqual(roundTripped.projections, lock.projections);
});

test('the serializer orders non-ASCII keys by UTF-8 bytes, not UTF-16 code units', () => {
  // across the BMP boundary the orderings disagree: '￿' (U+FFFF,
  // UTF-8 EF BF BF) precedes astral '𐀀' (U+10000, UTF-8 F0 90 80 80) in
  // byte order, but follows it in UTF-16 code units (0xFFFF > 0xD800).
  // The spec's byte-identity contract needs byte order so independent
  // implementations agree regardless of language runtime.
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.projections['𐀀'] = 1;
  lock.projections['￿'] = 2;
  const text = serializeBroLock(lock);
  assert.equal(text.indexOf('￿') < text.indexOf('𐀀'), true);
});

test('the serializer keeps integer-like keys in UTF-8 byte order', () => {
  const lock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z');
  lock.aliases['2'] = '@broject/two';
  lock.aliases['10'] = '@broject/ten';
  const text = serializeBroLock(lock);
  const aliases = text.slice(text.indexOf('"aliases"'));
  assert.equal(aliases.indexOf('"10"') < aliases.indexOf('"2"'), true);
});

function readBroLockFromString(text: string): BroLock {
  return JSON.parse(text) as BroLock;
}
