import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  capabilityToken,
  issueIdToken,
  issueLabels,
  replicaAgeMs,
  replicaDir,
  replicaSyncedAtMs,
  shippedIssues,
} from './pull.ts';

describe('replica SQL token validators', () => {
  test('capabilities and issue ids are separate domain tokens', () => {
    assert.equal(capabilityToken('bro-4kvtz'), 'bro-4kvtz');
    assert.equal(issueIdToken('bro-0ykhg.2'), 'bro-0ykhg.2');
    for (const unsafe of ["x' OR 1=1 --", "x\\' OR 1=1 --", '../x', 'a b', '']) {
      assert.equal(capabilityToken(unsafe), null, unsafe);
      assert.equal(issueIdToken(unsafe), null, unsafe);
    }
  });

  test('replica paths and SQL queries reject unsafe tokens before spawning dolt', () => {
    assert.throws(() => replicaDir({ gitCommon: '/tmp/repo', alias: '../x' }), /unsafe peer alias/);
    assert.match(
      shippedIssues({ dir: '/tmp/replica', capability: "x' OR 1=1 --" }).error ?? '',
      /unsafe capability/
    );
    assert.match(issueLabels({ dir: '/tmp/replica', id: '../x' }).error ?? '', /unsafe issue id/);
  });
});

describe('replica sync stamps', () => {
  test('the manifest stamp is carried exactly and age derives from the same capture', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-replica-stamp-'));
    try {
      const manifest = join(dir, '.dolt', 'noms', 'manifest');
      mkdirSync(join(dir, '.dolt', 'noms'), { recursive: true });
      writeFileSync(manifest, 'synced');
      const stamp = 1_700_000_000_000;
      utimesSync(manifest, stamp / 1000, stamp / 1000);
      assert.equal(replicaSyncedAtMs(dir), stamp);
      assert.equal(replicaAgeMs(dir, stamp + 250), 250);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
