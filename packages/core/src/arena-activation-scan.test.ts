import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { arenaGitMetadataSnapshot, scanArenaActivationFiles } from './arena-activation-scan.ts';

function withTemp<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-scan-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('activation scan rejects a replaced root without following it', {
  skip: process.platform === 'win32',
}, () => {
  withTemp(root => {
    const outside = join(root, 'outside');
    const scanned = join(root, 'tmp');
    mkdirSync(outside);
    mkdirSync(scanned);
    writeFileSync(join(outside, 'outside.txt'), 'outside\n');
    rmSync(scanned, { recursive: true, force: true });
    symlinkSync(outside, scanned, 'dir');
    assert.deepEqual(scanArenaActivationFiles({ root: scanned, label: 'tmp' }), {
      files: [],
      issues: [
        {
          path: 'tmp',
          message: 'activation write root must be a real directory, never a link or replacement',
        },
      ],
    });
  });
});

test('git metadata audit carries one entry budget into nested control trees', () => {
  withTemp(root => {
    const gitDir = join(root, '.git');
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'config'), '[core]\n');
    writeFileSync(join(gitDir, 'info', 'one'), 'one\n');
    const snapshot = arenaGitMetadataSnapshot({
      gitDir,
      scanBudget: { entriesSeen: 19_998, overflowed: false },
    });
    assert.equal(snapshot.rows.has('config'), true);
    assert.equal(snapshot.rows.has('info/one'), false);
    assert.deepEqual(snapshot.issues, [
      { path: '.git', message: 'git metadata exceeds the audit entry bound' },
    ]);
  });
});
