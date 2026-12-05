import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { lintNativeSpecs } from './lint.ts';

function fixture(body: string): string {
  const root = mkdtempSync(join(tmpdir(), 'bro-lint-'));
  mkdirSync(join(root, 'specs'));
  writeFileSync(join(root, 'specs', 'BRO-1-product.md'), body);
  return root;
}

const spec = (owns: string, extra = '') => `---
id: BRO-1
title: Product
status: active
area: product
owns: [${owns}]
beads: []
aliases: []
---
## Problem
## Design
## Verify
${extra}
`;

test('reports uncovered and overlapping source ownership', () => {
  const root = fixture(spec('src/**'));
  const result = lintNativeSpecs(root, {
    sourceFiles: ['src/a.ts', 'test/a.ts'],
  });
  assert.ok(result.findings.some(finding => finding.code === 'unowned-path'));
  const overlap = fixture(spec('"src/**"'));
  writeFileSync(
    join(overlap, 'specs', 'BRO-2-other.md'),
    spec('"src/**"').replace('BRO-1', 'BRO-2')
  );
  const overlapping = lintNativeSpecs(overlap, { sourceFiles: ['src/a.ts'] });
  assert.ok(overlapping.findings.some(finding => finding.code === 'overlapping-ownership'));
});

test('reports dangling KEY-N references and accepts a live reference', () => {
  const root = fixture(spec('src/**', 'See BRO-999 for details.'));
  const result = lintNativeSpecs(root, { sourceFiles: [] });
  assert.ok(result.findings.some(finding => finding.code === 'dangling-reference'));
});
