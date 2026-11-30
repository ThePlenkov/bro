import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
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
  assert.throws(
    () => nativeTemplate({ extensions: { id: z.string() } }),
    /cannot replace native fields/
  );
});

test('allocation is max plus one and lookup ignores cosmetic slugs', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-spec-'));
  writeFileSync(join(root, 'BRO-12-old-name.md'), doc());
  writeFileSync(join(root, 'BRO-18-another.md'), doc().replaceAll('BRO-12', 'BRO-18'));
  assert.equal(allocateKey(root), 'BRO-19');
  assert.equal(allocateKey(root, { key: 'SPEC' }), 'SPEC-1');
  assert.deepEqual(resolveNativeSpec(root, 'BRO-12'), {
    id: 'BRO-12',
    path: 'BRO-12-old-name.md',
    kind: 'spec',
  });
  assert.throws(() => resolveNativeSpec(root, 'BRO-12/../secret'), /invalid subfile name/);
});

test('allocation removes an abandoned lock before acquiring it', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-spec-stale-lock-'));
  const lock = join(root, '.sverka-key-allocation.lock');
  mkdirSync(lock);
  const stale = new Date(Date.now() - 60_000);
  utimesSync(lock, stale, stale);

  assert.equal(allocateKey(root), 'BRO-1');
});

test('allocation gives up when a fresh lock remains held', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-spec-held-lock-'));
  mkdirSync(join(root, '.sverka-key-allocation.lock'));

  assert.throws(() => allocateKey(root), /spec key allocation lock held too long \(2000ms\)/);
});

test('lifecycle, aliases, and parent validation fail loudly', () => {
  assert.equal(transitionNativeLifecycle('draft', 'active'), 'active');
  assert.throws(() => transitionNativeLifecycle('removed', 'active'), /invalid lifecycle/);
  const root = mkdtempSync(join(tmpdir(), 'native-catalog-'));
  const path = join(root, 'BRO-12.md');
  writeFileSync(path, doc());
  validateNativeCatalog([{ ...parseNativeSpec(doc()), path }]);
  assert.throws(
    () =>
      validateNativeCatalog([
        { ...parseNativeSpec(doc()), path },
        { ...parseNativeSpec(doc()), path },
      ]),
    /duplicate product id/
  );
  assert.throws(() => {
    const invalidPath = join(root, 'BRO-99-parent.md');
    writeFileSync(invalidPath, doc('parent: BRO-99\n'));
    validateNativeCatalog([{ ...parseNativeSpec(doc('parent: BRO-99\n')), path: invalidPath }]);
  }, /unknown BRO-99/);
});

test('catalog uses configured parsing and rejects alias and supersession collisions', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-catalog-config-'));
  const first = join(root, 'SPEC-1.md');
  const second = join(root, 'SPEC-2.md');
  const config = { key: 'SPEC', requiredSections: ['Problem'], extensions: { tier: z.number() } };
  const content = doc('tier: 1\n').replace('BRO-12', 'SPEC-1').replace('bro-old.1', 'SPEC-2');
  writeFileSync(first, content);
  writeFileSync(
    second,
    content.replaceAll('SPEC-1', 'SPEC-2').replace('aliases: [SPEC-2]', 'aliases: [old-spec]')
  );
  const items = [
    { ...parseNativeSpec(content, config), path: first },
    { ...parseNativeSpec(content.replaceAll('SPEC-1', 'SPEC-2'), config), path: second },
  ];
  assert.throws(() => validateNativeCatalog(items, config), /duplicate product id|alias collision/);
});

test('catalog rejects paths outside its configured root', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-catalog-root-'));
  const outside = mkdtempSync(join(tmpdir(), 'native-catalog-outside-'));
  const path = join(outside, 'BRO-12.md');
  writeFileSync(path, doc());
  assert.throws(
    () => validateNativeCatalog([{ ...parseNativeSpec(doc()), path }], { root }),
    /catalog path escapes root/
  );
});
