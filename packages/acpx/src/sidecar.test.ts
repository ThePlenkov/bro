import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  gitSidecar,
  readGitSidecar,
  sanitizeSessionKey,
  sidecarCompletesExport,
  sidecarPath,
  writeGitSidecar,
} from './sidecar.ts';

const fixture = (): ReturnType<typeof gitSidecar> =>
  gitSidecar({
    session: 'claude:abc-123',
    backend: 'ahp',
    exportFile: 'claude_abc-123.json',
    worktree: '/repo',
    branch: 'main',
    baseSha: 'base0',
    headSha: 'head1',
    legs: { gitClean: true, unpushed: false, prOpen: false, sessionActive: false },
    blockedBy: [],
    archivedAt: '2026-12-11T00:00:00.000Z',
  });

test('sidecar path sanitizes the session key inside the sidecars namespace', () => {
  assert.equal(
    sidecarPath({ exportDir: '/out', session: 'claude:abc/x' }),
    join('/out', 'sidecars', 'claude%3Aabc%2Fx.git.json')
  );
  assert.equal(sanitizeSessionKey('a:b/c d'), 'a%3Ab%2Fc%20d');
  assert.notEqual(sanitizeSessionKey('a:b_c'), sanitizeSessionKey('a_b:c'));
});

test('sidecar names cannot collide with any export leaf in the archive root', () => {
  const sidecar = sidecarPath({ exportDir: '/out', session: 'claude:x' });
  const siblingExport = join('/out', `${sanitizeSessionKey('claude:x.git')}.json`);
  assert.notEqual(sidecar, siblingExport);
  assert.equal(sidecar.startsWith(join('/out', 'sidecars')), true);
});

test('write then read round-trips the sidecar document', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sidecar-'));
  try {
    const car = fixture();
    const path = writeGitSidecar(dir, car);
    assert.equal(path, sidecarPath({ exportDir: dir, session: 'claude:abc-123' }));
    assert.deepEqual(readGitSidecar(path), car);
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'claude:abc-123' }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing or malformed sidecar fails closed — prune evidence absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sidecar-'));
  try {
    assert.equal(readGitSidecar(sidecarPath({ exportDir: dir, session: 'nope' })), undefined);
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'nope' }), false);
    mkdirSync(join(dir, 'sidecars'), { recursive: true });
    writeFileSync(sidecarPath({ exportDir: dir, session: 'bad' }), 'not json', 'utf8');
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'bad' }), false);
    writeFileSync(
      sidecarPath({ exportDir: dir, session: 'old' }),
      JSON.stringify({ version: 99 }),
      'utf8'
    );
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'old' }), false);
    writeFileSync(
      sidecarPath({ exportDir: dir, session: 'partial' }),
      JSON.stringify({ version: 1, session: 'partial' }),
      'utf8'
    );
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'partial' }), false);
    const wrongSession = { ...fixture(), session: 'someone-else' };
    writeFileSync(
      sidecarPath({ exportDir: dir, session: 'claude:abc-123' }),
      JSON.stringify(wrongSession),
      'utf8'
    );
    assert.equal(sidecarCompletesExport({ exportDir: dir, session: 'claude:abc-123' }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('optional fields drop out of the document instead of serializing undefined', () => {
  const car = gitSidecar({
    session: 's',
    backend: 'jsonl',
    exportFile: 's.json',
    legs: { gitClean: false, unpushed: true, prOpen: false, sessionActive: true },
    blockedBy: ['dirty', 'unpushed', 'active'],
    archivedAt: '2026-12-11T00:00:00.000Z',
  });
  assert.equal('worktree' in car, false);
  assert.equal('pr' in car, false);
  assert.deepEqual(car.blockedBy, ['dirty', 'unpushed', 'active']);
});

test('the optional acpx record binding round-trips and empty bindings fail validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sidecar-record-'));
  try {
    const car = { ...fixture(), acpxRecordId: 'rec-1' };
    const path = writeGitSidecar(dir, car);
    assert.equal(readGitSidecar(path)?.acpxRecordId, 'rec-1');
    writeFileSync(path, JSON.stringify({ ...car, acpxRecordId: '' }), 'utf8');
    assert.equal(readGitSidecar(path), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
