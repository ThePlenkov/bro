import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('sidecar path sanitizes the session key inside the export dir', () => {
  assert.equal(sidecarPath('/out', 'claude:abc/x'), join('/out', 'claude_abc_x.git.json'));
  assert.equal(sanitizeSessionKey('a:b/c d'), 'a_b_c_d');
});

test('write then read round-trips the sidecar document', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sidecar-'));
  try {
    const car = fixture();
    const path = writeGitSidecar(dir, car);
    assert.equal(path, sidecarPath(dir, 'claude:abc-123'));
    assert.deepEqual(readGitSidecar(path), car);
    assert.equal(sidecarCompletesExport(dir, 'claude:abc-123'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing or malformed sidecar fails closed — prune evidence absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-sidecar-'));
  try {
    assert.equal(readGitSidecar(sidecarPath(dir, 'nope')), undefined);
    assert.equal(sidecarCompletesExport(dir, 'nope'), false);
    writeFileSync(sidecarPath(dir, 'bad'), 'not json', 'utf8');
    assert.equal(sidecarCompletesExport(dir, 'bad'), false);
    writeFileSync(sidecarPath(dir, 'old'), JSON.stringify({ version: 99 }), 'utf8');
    assert.equal(sidecarCompletesExport(dir, 'old'), false);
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
