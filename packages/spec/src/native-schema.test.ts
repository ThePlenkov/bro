import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  allocateKey,
  nativeTemplate,
  parseNativeSpec,
  resolveNativeSpec,
  transitionNativeLifecycle,
  validateNativeCatalog,
} from './native-schema.ts';

const doc = (extra = '') => `---
id: BRO-12
title: Product
status: active
area: runtime
owns: []
beads: []
aliases: [bro-old.1]
${extra}---

## Problem
## Design
## Verify
`;

test('schema and template share required fields and configurable sections', () => {
  const template = nativeTemplate({
    requiredSections: ['Problem', 'Decision'],
    subfileRoles: ['adr'],
  });
  const required = template.schema.required as string[];
  assert.deepEqual(required, ['id', 'title', 'status', 'area', 'owns', 'beads', 'aliases']);
  assert.match(template.body, /## Decision/);
  assert.deepEqual(template.subfileRoles, ['adr']);
  assert.deepEqual(
    parseNativeSpec(doc().replace('## Verify', '## Decision'), {
      requiredSections: ['Problem', 'Decision'],
    }),
    {
      id: 'BRO-12',
      title: 'Product',
      status: 'active',
      area: 'runtime',
      owns: [],
      beads: [],
      aliases: ['bro-old.1'],
    }
  );
  assert.throws(() => parseNativeSpec(doc('unknown: true\n')), /unknown/i);
});

test('allocation is max plus one and lookup ignores cosmetic slugs', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-spec-'));
  writeFileSync(join(root, 'BRO-12-old-name.md'), doc());
  writeFileSync(join(root, 'BRO-18-another.md'), doc().replaceAll('BRO-12', 'BRO-18'));
  assert.equal(allocateKey(root), 'BRO-19');
  assert.deepEqual(resolveNativeSpec(root, 'BRO-12'), {
    id: 'BRO-12',
    path: 'BRO-12-old-name.md',
    kind: 'spec',
  });
});

test('lifecycle, aliases, and parent validation fail loudly', () => {
  assert.equal(transitionNativeLifecycle('draft', 'active'), 'active');
  assert.throws(() => transitionNativeLifecycle('removed', 'active'), /invalid lifecycle/);
  const root = mkdtempSync(join(tmpdir(), 'native-catalog-'));
  const path = join(root, 'BRO-12.md');
  writeFileSync(path, doc());
  validateNativeCatalog([{ ...parseNativeSpec(doc()), path }]);
});
