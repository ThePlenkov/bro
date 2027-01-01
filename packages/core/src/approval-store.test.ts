import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  APPROVAL_STORE_SCHEMA,
  grantApproval,
  isSha256Hex,
  readApprovalStore,
  serializeApprovalStore,
  validRfc3339,
} from './approval-store.ts';
import { acquireFileLock } from './filelock.ts';
import {
  activeQueryInput,
  distilledPlugin,
  makeResolutionArtifact as makeArtifact,
} from './resolution-testkit.ts';
import { resolveBroLock } from './resolution.ts';
import { SetupResolutionError } from './setup-error.ts';
import { TEST_QUERY_CONTRACT as QUERY } from './test-contracts.ts';
import { hashPluginTree } from './tree-manifest.ts';
import { ioWriteArtifactBytes } from './io.ts';
import { tmpDir } from './testtmp.ts';

function storePath(prefix: string): string {
  return join(tmpDir(prefix), 'approved-distilled.json');
}

function grantInput(sha256: string, path: string, extra: Record<string, unknown> = {}) {
  return {
    sha256,
    approvedBy: 'operator@example.com',
    source: 'distillation-run-1',
    approvedAt: '2026-01-01T00:00:00Z',
    path,
    ...extra,
  };
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError, `expected SetupResolutionError, got ${err}`);
    return err.diagnostics[0]?.code ?? '';
  }
  assert.fail('expected a structured error');
}

const SHA256_A = 'a'.repeat(64);
const SHA256_B = 'b'.repeat(64);

test('grant writes the owned schema-tagged shape and consume round-trips the record', () => {
  const path = storePath('bro-store-roundtrip-');
  const result = grantApproval(grantInput(SHA256_A, path));
  assert.equal(result.record.approvedBy, 'operator@example.com');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(raw.schema, APPROVAL_STORE_SCHEMA);
  assert.deepEqual(raw.approvals[SHA256_A], {
    approvedAt: '2026-01-01T00:00:00Z',
    approvedBy: 'operator@example.com',
    source: 'distillation-run-1',
  });
  const store = readApprovalStore(path);
  assert.equal(store.malformed, false);
  assert.equal(store.approved.get(SHA256_A)?.source, 'distillation-run-1');
});

test('the store file is mode 0600 on create and after re-approval', () => {
  const path = storePath('bro-store-mode-');
  grantApproval(grantInput(SHA256_A, path));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  grantApproval(grantInput(SHA256_A, path, { approvedAt: '2026-02-01T00:00:00Z' }));
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('re-approval of the same hash upserts the record and keeps sibling approvals', () => {
  const path = storePath('bro-store-upsert-');
  grantApproval(grantInput(SHA256_A, path));
  grantApproval(grantInput(SHA256_B, path));
  grantApproval(grantInput(SHA256_A, path, { source: 'distillation-run-2' }));
  const store = readApprovalStore(path);
  assert.equal(store.approved.size, 2);
  assert.equal(store.approved.get(SHA256_A)?.source, 'distillation-run-2');
  assert.equal(store.approved.get(SHA256_B)?.source, 'distillation-run-1');
});

test('grant preserves unknown top-level keys already present in the store', () => {
  const path = storePath('bro-store-forward-');
  writeFileSync(
    path,
    JSON.stringify({
      schema: APPROVAL_STORE_SCHEMA,
      approvals: {
        [SHA256_B]: { approvedAt: '2026-01-01T00:00:00Z', approvedBy: 'u', source: 's' },
      },
      futureField: { nested: [1, 2, 3] },
    })
  );
  grantApproval(grantInput(SHA256_A, path));
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(raw.futureField, { nested: [1, 2, 3] });
  assert.equal(Object.keys(raw.approvals).length, 2);
  assert.equal(readApprovalStore(path).malformed, false);
});

test('grant input validation rejects malformed hashes, identities, and timestamps', () => {
  const path = storePath('bro-store-input-');
  for (const bad of [
    { sha256: 'not-a-hash' },
    { sha256: 'A'.repeat(64) },
    { sha256: 'g'.repeat(64) },
    { approvedBy: '' },
    { source: '' },
    { approvedAt: 'not-a-timestamp' },
    { approvedAt: '2024-02-30T00:00:00Z' },
  ]) {
    assert.equal(
      errorCode(() => grantApproval(grantInput(SHA256_A, path, bad))),
      'trust.approval_invalid',
      JSON.stringify(bad)
    );
  }
  assert.equal(readApprovalStore(path).approved.size, 0);
});

test('grant defaults approvedAt to the current time when omitted', () => {
  const path = storePath('bro-store-now-');
  const input = grantInput(SHA256_A, path);
  delete (input as { approvedAt?: string }).approvedAt;
  const before = Date.now();
  grantApproval(input);
  const approvedAt = readApprovalStore(path).approved.get(SHA256_A)?.approvedAt ?? '';
  assert.ok(validRfc3339(approvedAt));
  assert.ok(new Date(approvedAt).getTime() >= before - 1000);
});

test('a malformed existing store is never overwritten: grant fails loudly as tamper evidence', () => {
  const path = storePath('bro-store-tamper-');
  for (const content of [
    'not json at all',
    JSON.stringify({ schema: 'wrong.schema', approvals: {} }),
    JSON.stringify({ schema: APPROVAL_STORE_SCHEMA, approvals: { [SHA256_A]: null } }),
    JSON.stringify({ schema: APPROVAL_STORE_SCHEMA, approvals: [] }),
  ]) {
    writeFileSync(path, content);
    assert.equal(
      errorCode(() => grantApproval(grantInput(SHA256_A, path))),
      'trust.approval_store_invalid',
      content
    );
    assert.equal(readFileSync(path, 'utf8'), content, 'tampered bytes are preserved');
  }
});

test('consume treats missing stores as empty and malformed stores as zero-approval evidence', () => {
  const missing = readApprovalStore(storePath('bro-store-missing-'));
  assert.equal(missing.malformed, false);
  assert.equal(missing.approved.size, 0);
  const path = storePath('bro-store-corrupt-');
  writeFileSync(path, '{"schema": incomplete');
  const corrupt = readApprovalStore(path);
  assert.equal(corrupt.malformed, true);
  assert.equal(corrupt.approved.size, 0);
});

test('readers tolerate unknown keys everywhere in a valid store', () => {
  const path = storePath('bro-store-tolerant-');
  writeFileSync(
    path,
    JSON.stringify({
      schema: APPROVAL_STORE_SCHEMA,
      futureTopLevel: true,
      approvals: {
        [SHA256_A]: {
          approvedAt: '2026-01-01T00:00:00Z',
          approvedBy: 'u',
          source: 's',
          futureRecordField: 42,
        },
      },
    })
  );
  const store = readApprovalStore(path);
  assert.equal(store.malformed, false);
  assert.equal(store.approved.size, 1);
});

test('serialized output orders keys by byte order at every depth', () => {
  const text = serializeApprovalStore({
    schema: APPROVAL_STORE_SCHEMA,
    approvals: {
      [SHA256_B]: { source: 's', approvedBy: 'u', approvedAt: '2026-01-01T00:00:00Z' },
      [SHA256_A]: { source: 's', approvedBy: 'u', approvedAt: '2026-01-01T00:00:00Z' },
    },
  });
  const lines = text.split('\n');
  const approvalsAt = lines.findIndex(line => line.trim() === '"approvals": {');
  const schemaAt = lines.findIndex(line => line.trim().startsWith('"schema":'));
  assert.ok(approvalsAt >= 0 && schemaAt > approvalsAt, text);
  const hashA = lines.findIndex(line => line.trim() === `"${SHA256_A}": {`);
  const hashB = lines.findIndex(line => line.trim() === `"${SHA256_B}": {`);
  assert.ok(hashA >= 0 && hashB > hashA, text);
  const inner = lines.slice(hashA, hashB);
  const at = inner.findIndex(line => line.trim().startsWith('"approvedAt"'));
  const by = inner.findIndex(line => line.trim().startsWith('"approvedBy"'));
  const src = inner.findIndex(line => line.trim().startsWith('"source"'));
  assert.ok(at < by && by < src, inner.join('\n'));
});

test('isSha256Hex accepts exactly lowercase 64-hex digests', () => {
  assert.equal(isSha256Hex(SHA256_A), true);
  assert.equal(isSha256Hex('A'.repeat(64)), false);
  assert.equal(isSha256Hex('a'.repeat(63)), false);
  assert.equal(isSha256Hex('a'.repeat(65)), false);
  assert.equal(isSha256Hex(42), false);
});

test('quarantine transitions: unapproved distilled is quarantined, exact-hash grant activates it', () => {
  const artifact = makeArtifact('lifecycle-distilled');
  const path = storePath('bro-store-quarantine-');
  const p = distilledPlugin('@broject/distilled-lifecycle', artifact);

  const before = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.equal(before.lock.slots[QUERY.id]?.active.length, 0);
  assert.equal(before.lock.slots[QUERY.id]?.disabled[0]?.code, 'trust.distilled_quarantined');

  grantApproval(grantInput(artifact.treeHash, path));
  const after = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.deepEqual(after.lock.slots[QUERY.id]?.active, [p.ref]);
  assert.deepEqual(after.diagnostics, []);
});

test('a one-byte re-distillation re-quarantines because the new exact hash is unapproved', () => {
  const artifact = makeArtifact('redistilled', { 'index.js': 'export {}\n' });
  const path = storePath('bro-store-redistill-');
  grantApproval(grantInput(artifact.treeHash, path));

  // one byte changes anywhere in the tree produce a new exact hash.
  ioWriteArtifactBytes(join(artifact.path, 'index.js'), Buffer.from('export {};\n', 'utf8'), 0o644);
  const redistilled = hashPluginTree(artifact.path).treeHash;
  assert.notEqual(redistilled, artifact.treeHash);

  const p = distilledPlugin('@broject/distilled-redistilled', {
    path: artifact.path,
    treeHash: redistilled,
  });
  const result = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.equal(result.diagnostics[0]?.code, 'trust.distilled_quarantined');
  assert.deepEqual(result.lock.slots[QUERY.id]?.active, []);

  grantApproval(grantInput(redistilled, path));
  const approved = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.deepEqual(approved.lock.slots[QUERY.id]?.active, [p.ref]);
});

test('a tampered store re-quarantines previously approved artifacts with a loud warning', () => {
  const artifact = makeArtifact('tamper-distilled');
  const path = storePath('bro-store-revoke-');
  const p = distilledPlugin('@broject/distilled-tamper', artifact);
  grantApproval(grantInput(artifact.treeHash, path));
  const active = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.deepEqual(active.lock.slots[QUERY.id]?.active, [p.ref]);

  // tamper: flip the identity inside the approval record — the owned shape
  // violation revokes every approval rather than silently trusting bytes.
  writeFileSync(
    path,
    JSON.stringify({
      schema: APPROVAL_STORE_SCHEMA,
      approvals: { [artifact.treeHash]: { approvedAt: 'now', approvedBy: '', source: 's' } },
    })
  );
  const tampered = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.equal(tampered.diagnostics[0]?.code, 'trust.approval_store_invalid');
  assert.equal(tampered.diagnostics[1]?.code, 'trust.distilled_quarantined');
  assert.deepEqual(tampered.lock.slots[QUERY.id]?.active, []);
});

test('quarantined artifacts are treated as absent: the slot falls back to unfilled, never partially active', () => {
  const artifact = makeArtifact('absent-distilled');
  const path = storePath('bro-store-absent-');
  const p = distilledPlugin('@broject/distilled-absent', artifact);
  const result = resolveBroLock(activeQueryInput(p), { approvalStorePath: path });
  assert.equal(result.summary.slotsUnfilled, 1);
  assert.equal(result.summary.slotsFilled, 0);
  // the artifact stays present and pinned in the lock — quarantine is
  // recorded, not erased.
  assert.equal(result.lock.plugins[p.ref]?.treeHash, artifact.treeHash);
  assert.equal(result.lock.plugins[p.ref]?.trustTier, 'distilled');
});

test('an unreadable store is never overwritten: grant refuses and consume reports malformation', () => {
  const path = storePath('bro-store-unreadable-');
  // a directory squatting on the store path makes every read fail with
  // EISDIR — present but unreadable, exactly the overwrite-hazard shape.
  mkdirSync(path, { recursive: true });
  assert.equal(
    errorCode(() => grantApproval(grantInput(SHA256_A, path))),
    'trust.approval_store_unreadable'
  );
  const consumed = readApprovalStore(path);
  assert.equal(consumed.malformed, true);
  assert.equal(consumed.approved.size, 0);
});

test('re-approval preserves unknown record fields written by a newer version', () => {
  const path = storePath('bro-store-record-forward-');
  writeFileSync(
    path,
    JSON.stringify({
      schema: APPROVAL_STORE_SCHEMA,
      approvals: {
        [SHA256_A]: {
          approvedAt: '2026-01-01T00:00:00Z',
          approvedBy: 'u',
          source: 's',
          futureProvenance: { chain: 'of-custody' },
        },
      },
    })
  );
  grantApproval(grantInput(SHA256_A, path, { approvedAt: '2026-02-01T00:00:00Z' }));
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(raw.approvals[SHA256_A].futureProvenance, { chain: 'of-custody' });
  assert.equal(raw.approvals[SHA256_A].approvedAt, '2026-02-01T00:00:00Z');
});

test('byte ordering holds at every depth even for integer-like keys', () => {
  const text = serializeApprovalStore({
    schema: APPROVAL_STORE_SCHEMA,
    approvals: {},
    future: { '10': 'ten', '2': 'two' },
  });
  const two = text.indexOf('"2"');
  const ten = text.indexOf('"10"');
  assert.ok(ten >= 0 && two >= 0 && ten < two, text);
});

test('overlapping grants in one process both land — the lock serializes read-merge-write', () => {
  const path = storePath('bro-store-overlap-');
  grantApproval(grantInput(SHA256_A, path));
  grantApproval(grantInput(SHA256_B, path));
  const store = readApprovalStore(path);
  assert.equal(store.approved.size, 2);
});

test('a grant in a second process waits for the lock holder, then merges — nothing is dropped', async () => {
  const path = storePath('bro-store-contention-');
  grantApproval(grantInput(SHA256_A, path));
  // a child process performing a real grant while this process holds the
  // lock: without the lock the child would write immediately and the
  // absence assertion below could never hold.
  const fixture = join(tmpDir('bro-grant-fixture-'), 'grant.ts');
  writeFileSync(
    fixture,
    [
      `import { grantApproval } from ${JSON.stringify(new URL('approval-store.ts', import.meta.url).pathname)};`,
      'grantApproval({',
      `  sha256: ${JSON.stringify(SHA256_B)},`,
      `  approvedBy: 'child',`,
      `  source: 'contention-test',`,
      `  path: ${JSON.stringify(path)},`,
      '});',
    ].join('\n')
  );
  const release = acquireFileLock(`${path}.lock`);
  const child = spawn(process.execPath, ['--import', 'tsx', fixture], { stdio: 'ignore' });
  try {
    // the lock is held for the whole probe window: the store must not gain
    // the child's approval while a contender owns the critical section.
    for (let probe = 0; probe < 10; probe++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(
        readApprovalStore(path).approved.has(SHA256_B),
        false,
        'grant wrote under a held lock'
      );
    }
  } finally {
    release();
  }
  const exit = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(exit, 0);
  const store = readApprovalStore(path);
  assert.equal(store.approved.get(SHA256_B)?.approvedBy, 'child');
  assert.equal(store.approved.size, 2, 'both approvals survive the serialized grants');
});
