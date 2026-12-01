import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeStatuses, resolveNativeStatus } from './status.ts';

const doc = (id: string, status = 'active', aliases = '[]', beads = '[]'): string =>
  `---\nid: ${id}\ntitle: Product ${id}\nstatus: ${status}\narea: test\nowns: []\nbeads: ${beads}\naliases: ${aliases}\n---\n\n## Problem\n\n## Design\n\n## Verify\n`;

test('status resolves cosmetic slugs, aliases and parts independently', () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-status-'));
  mkdirSync(join(root, 'BRO-12-renamed'), { recursive: true });
  writeFileSync(join(root, 'BRO-12-renamed', 'spec.md'), doc('BRO-12', 'active', '["old-bead"]'));
  writeFileSync(join(root, 'BRO-12-renamed', 'cache.md'), 'cache');
  writeFileSync(join(root, 'README.md'), 'See BRO-12/cache and old-bead');
  assert.deepEqual(resolveNativeStatus(root, 'old-bead/cache')?.part, 'cache');
  const row = nativeStatuses(root, {
    beads: [{ id: 'old-bead', status: 'closed' }],
    beadBackend: 'bd',
  })[0]!;
  assert.equal(row.id, 'BRO-12');
  assert.equal(row.readiness.state, 'ready');
  assert.deepEqual(row.reachability.citations, ['README.md']);
});

test('missing bead backend is unknown, not ready', () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-status-'));
  writeFileSync(join(root, 'BRO-1-product.md'), doc('BRO-1', 'draft', '[]', '["bro-99"]'));
  const row = nativeStatuses(root)[0]!;
  assert.equal(row.readiness.state, 'unknown');
  assert.equal(row.capabilities.beads.available, false);
});

test('status uses supplied evidence instead of commit recency', () => {
  const root = mkdtempSync(join(tmpdir(), 'bro-status-'));
  writeFileSync(join(root, 'BRO-2-product.md'), doc('BRO-2'));
  const row = nativeStatuses(root, {
    conformance: { specAhead: false, codeAhead: true },
  })[0]!;
  assert.equal(row.conformance.assessment, 'code-ahead');
  assert.match(row.conformance.evidence.join(' '), /always a defect/);
});
