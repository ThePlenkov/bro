import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scrubEnv } from '@broject/core';
import { clearHandoff, listHandoffs, readHandoff, writeHandoff } from './handoff.ts';
import { tmpDir } from './testtmp.ts';

after(scrubEnv());

/** A pinned state root — BRO_STATE_DIR makes stateCommonDir resolve
 *  the sandbox regardless of any git dir, so no fixture repo needed. */
function stateRoot(): { dir: string; root: string } {
  const root = tmpDir('bro-handoff-');
  const dir = join(root, 'checkout');
  mkdirSync(dir, { recursive: true });
  process.env.BRO_STATE_DIR = join(root, 'state');
  return { dir, root };
}

test('write + read round-trips owner, blockers and note', () => {
  const { dir } = stateRoot();
  const path = writeHandoff(dir, 42, { owner: 'petr', blockers: ['ci failing'], note: 'see log' });
  assert.ok(path !== null);
  const rec = readHandoff(dir, 42);
  assert.equal(rec?.owner, 'petr');
  assert.deepEqual(rec?.blockers, ['ci failing']);
  assert.equal(rec?.note, 'see log');
  assert.equal(rec?.pr, 42);
  assert.ok(typeof rec?.recordedAt === 'number' && rec.recordedAt > 0);
});

test('an absent record reads null; a corrupt record reads null, never a throw', () => {
  const { dir, root } = stateRoot();
  assert.equal(readHandoff(dir, 7), null);
  const store = join(root, 'state', 'bro', 'handoffs');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, '7.json'), '{not json');
  assert.equal(readHandoff(dir, 7), null);
});

test('a record carrying the wrong pr number is not coverage', () => {
  const { dir, root } = stateRoot();
  const store = join(root, 'state', 'bro', 'handoffs');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, '9.json'), JSON.stringify({ pr: 10, owner: 'x', recordedAt: 1 }));
  assert.equal(readHandoff(dir, 9), null);
});

test('an empty owner never writes', () => {
  const { dir } = stateRoot();
  assert.equal(writeHandoff(dir, 5, { owner: '' }), null);
  assert.equal(readHandoff(dir, 5), null);
});

test('write supersedes; clear removes; list inventories the store', () => {
  const { dir } = stateRoot();
  writeHandoff(dir, 1, { owner: 'a' });
  writeHandoff(dir, 1, { owner: 'b', blockers: ['x'] });
  writeHandoff(dir, 2, { owner: 'c' });
  assert.equal(readHandoff(dir, 1)?.owner, 'b');
  assert.deepEqual(
    listHandoffs(dir)
      .map(h => h.pr)
      .sort(),
    [1, 2]
  );
  clearHandoff(dir, 1);
  assert.equal(readHandoff(dir, 1), null);
  assert.deepEqual(
    listHandoffs(dir).map(h => h.pr),
    [2]
  );
  // clearing an absent record is a no-op, not a throw
  clearHandoff(dir, 99);
});

test('BRO_STATE_DIR=0 means no store: writes report null, reads are null', () => {
  const { dir } = stateRoot();
  process.env.BRO_STATE_DIR = '0';
  assert.equal(writeHandoff(dir, 3, { owner: 'a' }), null);
  assert.equal(readHandoff(dir, 3), null);
  assert.deepEqual(listHandoffs(dir), []);
});
