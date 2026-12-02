import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { applySpecMigration, inventorySpecMigration } from './spec-migrate.ts';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bro-migrate-'));
  dirs.push(dir);
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'test']);
  return dir;
}

function commit(dir: string): void {
  execFileSync('git', ['-C', dir, 'add', '.']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'fixture']);
}

test('dry-run inventories legacy layouts without mutating them', () => {
  const dir = repo();
  mkdirSync(join(dir, 'specs', '001-login'), { recursive: true });
  mkdirSync(join(dir, 'openspec', 'changes', 'checkout'), { recursive: true });
  writeFileSync(join(dir, 'specs', '001-login', 'spec.md'), '## Must require MFA\n');
  writeFileSync(join(dir, 'openspec', 'changes', 'checkout', 'proposal.md'), '## Must be atomic\n');
  commit(dir);
  const report = inventorySpecMigration(dir);
  assert.equal(report.entries.length, 2);
  assert.equal(existsSync(join(dir, 'specs', '001-login', 'spec.md')), true);
  assert.equal(new Set(report.entries.map(entry => entry.source)).size, 2);
});

test('dry-run leaves enduring native product specs in place', () => {
  const dir = repo();
  mkdirSync(join(dir, 'specs'), { recursive: true });
  writeFileSync(
    join(dir, 'specs', 'BRO-1-product.spec.md'),
    '---\ntemplate: brotocol/spec@2\nid: BRO-1\ntitle: Product\nstatus: active\narea: core\nowns: []\nbeads: []\naliases: []\n---\n\n## Problem\n\n## Design\n\n## Verify\n'
  );
  writeFileSync(join(dir, 'specs', 'bro-legacy.md'), '## legacy\n');
  commit(dir);
  const report = inventorySpecMigration(dir);
  assert.deepEqual(
    report.entries.map(entry => entry.source),
    ['specs/bro-legacy.md']
  );
});

test('apply preserves requirements, deletes only after validation, and safely retries', () => {
  const dir = repo();
  mkdirSync(join(dir, 'specs'), { recursive: true });
  const source = join(dir, 'specs', 'legacy.md');
  writeFileSync(source, '## Normative requirement\nThe system MUST retain citations.\n');
  commit(dir);
  const report = inventorySpecMigration(dir);
  const entry = report.entries[0];
  assert.ok(entry);
  applySpecMigration(dir, {
    ...report,
    entries: [entry],
    targets: { [entry.target]: `${readFileSync(source, 'utf8')}\n# Product spec\n` },
  });
  assert.equal(existsSync(source), false);
  assert.match(readFileSync(join(dir, entry.target), 'utf8'), /MUST retain citations/);
  applySpecMigration(dir, {
    ...report,
    entries: [entry],
    targets: { [entry.target]: `${readFileSync(join(dir, entry.target), 'utf8')}` },
  });
});

test('apply rejects a changed revision before mutation', () => {
  const dir = repo();
  mkdirSync(join(dir, 'specs'), { recursive: true });
  writeFileSync(join(dir, 'specs', 'legacy.md'), 'requirement\n');
  commit(dir);
  const report = inventorySpecMigration(dir);
  writeFileSync(join(dir, 'specs', 'legacy.md'), 'new requirement\n');
  assert.throws(() => applySpecMigration(dir, report), /clean worktree|source revision changed/);
  assert.equal(existsSync(join(dir, 'specs', 'legacy.md')), true);
});
