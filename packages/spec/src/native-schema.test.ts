import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import {
  allocateKey,
  KEY_ID,
  LEGACY_ID,
  nativeFrontmatterSchema,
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

test('legacy id validation matches the legacy regex at edge cases', () => {
  const generated: string[] = [];
  const alphabet = ['a', '0', '-', '.', 'é'];
  const generate = (prefix: string, remaining: number): void => {
    if (remaining === 0) {
      generated.push(prefix);
      return;
    }
    for (const character of alphabet) generate(prefix + character, remaining - 1);
  };
  for (let length = 0; length <= 4; length += 1) generate('', length);
  generated.push(
    'a',
    'a.',
    'a.1',
    'a.12345678901234567890',
    'a.123456789012345678901',
    'a.b',
    'a.b.1',
    'a..1',
    '1abc',
    `${'a'.repeat(4096)}`,
    `${'a'.repeat(4097)}`,
    `a.${'1'.repeat(20)}`,
    `a.${'1'.repeat(21)}`
  );

  for (const value of generated) {
    const oldSemantics =
      value.length <= 4096 &&
      LEGACY_ID.test(value) &&
      (value.lastIndexOf('.') < 0 || value.length - value.lastIndexOf('.') - 1 <= 20);
    const result = nativeFrontmatterSchema().safeParse({
      id: 'BRO-1',
      title: 'Product',
      status: 'active',
      area: 'runtime',
      owns: [],
      beads: [value],
      aliases: [],
    }).success;
    assert.equal(result, oldSemantics, `legacy id mismatch for ${JSON.stringify(value)}`);
  }
});

test('key ids keep their bounded practical limits', () => {
  assert.equal(KEY_ID.test(`A${'B'.repeat(99)}-1`), true);
  assert.equal(KEY_ID.test(`A${'B'.repeat(100)}-1`), false);
  assert.equal(KEY_ID.test(`A-1${'2'.repeat(18)}`), true);
  assert.equal(KEY_ID.test(`A-1${'2'.repeat(19)}`), false);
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

test('allocation reserves the candidate itself, without a lock directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-spec-reservation-'));
  assert.equal(allocateKey(root), 'BRO-1');
  assert.equal(allocateKey(root), 'BRO-2');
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
