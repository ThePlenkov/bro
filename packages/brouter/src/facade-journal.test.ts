import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFacadeJournal, facadeJournalPath } from './facade-journal.ts';

test('path derivation honors XDG_STATE_HOME and names the facade session', () => {
  const p = facadeJournalPath('sess-123', { XDG_STATE_HOME: '/xdg', HOME: '/home/u' });
  assert.equal(p, '/xdg/brouter/sessions/sess-123.events.jsonl');
  const fallback = facadeJournalPath('sess-123', { HOME: '/home/u' });
  assert.equal(fallback, '/home/u/.local/state/brouter/sessions/sess-123.events.jsonl');
});

test('rows append as jsonl, the directory is created lazily', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fj-'));
  try {
    const j = createFacadeJournal('abc', { XDG_STATE_HOME: dir });
    j.write({ kind: 'prompt', ts: '2025-01-01T00:00:00Z', text: 'hello' });
    j.write({ kind: 'turn', ts: '2025-01-01T00:00:01Z', phase: 'start' });
    const lines = readFileSync(j.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]).kind, 'prompt');
    assert.deepEqual(JSON.parse(lines[1]).phase, 'start');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a write failure is dropped, never thrown — journaling is advisory', () => {
  // a path inside a file (not a directory) makes every write fail
  const dir = mkdtempSync(join(tmpdir(), 'fj-'));
  try {
    const blocker = join(dir, 'blocked');
    writeFileSync(blocker, 'x');
    const j = createFacadeJournal('abc', { XDG_STATE_HOME: join(blocker, 'sub') });
    assert.doesNotThrow(() => j.write({ kind: 'prompt', ts: 't', text: 'x' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
