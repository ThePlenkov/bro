/**
 * Spec-side bindings of the ship molecule (specs/BRO-21-ship.spec.md
 * slice S3): KEY-N allocation reachable from the CLI (`bro spec key`)
 * and the AC that a drafted spec passes `bro spec lint` (R4 keeps the
 * stage from asking anything the repo answers — the lint is the repo
 * answering for the draft).
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { renderSpec, type SpecDraft, type StageCall, specPath } from '@broject/pipeline';
import { runSpecCommand } from './commands/spec.ts';
import { capture, git, initRepo } from './commands/testrepo.ts';
import { allocateSpecKey, findingsFor, SpecKeyError, specWorkspace } from './spec-engines.ts';

const EXISTING = `---
template: brotocol/spec@2
id: BRO-7
title: Existing
status: active
area: core
owns:
  - src/a.ts
beads: []
aliases: []
---

# BRO-7 — Existing

## Problem

p

## Design

d

## Verify

v
`;

/** A repo with one spec (BRO-7) owning src/a.ts, plus an unowned-by-
 *  draft src/b.ts for the new spec to claim. */
const repo = (): string =>
  initRepo('bro-spec-key-', main => {
    mkdirSync(join(main, 'specs'), { recursive: true });
    mkdirSync(join(main, 'src'), { recursive: true });
    writeFileSync(join(main, 'specs', 'BRO-7-existing.spec.md'), EXISTING);
    writeFileSync(join(main, 'src', 'a.ts'), 'export {};\n');
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ sdd: { dir: 'specs' } }));
  }).main;

const draft = (owns: string[]): SpecDraft => ({
  title: 'Allocate: spec keys',
  area: 'spec',
  owns,
  problem: 'Keys are allocated by hand.',
  design: 'Wrap allocateKey.',
  requirements: ['`bro spec key` prints the next KEY-N.'],
  verify: 'Run it.',
  openPoints: [{ id: 'perf', point: 'Is the scan fast?', disposition: 'spike' }],
});

const CALL = {} as StageCall;

describe('KEY-N allocation (BRO-21 S3)', () => {
  test('allocates past every key in the tree and never hands one out twice', () => {
    const main = repo();
    assert.equal(allocateSpecKey(main), 'BRO-8');
    assert.equal(allocateSpecKey(main), 'BRO-9');
    assert.equal(allocateSpecKey(main, 'OPS'), 'OPS-1');
  });

  test('an invalid namespace fails loud', () => {
    assert.throws(() => allocateSpecKey(repo(), 'bro; rm'), SpecKeyError);
  });

  test('`bro spec key --json` prints the reserved key', async () => {
    const main = repo();
    const cwd = process.cwd();
    process.chdir(main);
    try {
      const r = await capture(async () => runSpecCommand(['key', '--json']));
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.out.join('\n')), { key: 'BRO-8' });
      const plain = await capture(async () => runSpecCommand(['key', '--namespace', 'OPS']));
      assert.deepEqual(plain.out, ['OPS-1']);
      const stray = await capture(async () => runSpecCommand(['key', 'extra']));
      assert.equal(stray.code, 2);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('spec-author workspace × bro spec lint (BRO-21 S3 AC)', () => {
  test('a drafted spec passes bro spec lint', () => {
    const main = repo();
    writeFileSync(join(main, 'src', 'b.ts'), 'export {};\n');
    git(['add', '-A'], main);
    git(['commit', '-qm', 'b'], main);
    const ws = specWorkspace(main);
    const key = ws.allocate(CALL) as string;
    const path = specPath(ws.dir ?? 'specs', key, draft(['src/b.ts']).title);
    ws.write(CALL, { path, text: renderSpec(key, draft(['src/b.ts']), []) });
    assert.deepEqual(ws.lint(CALL, path), []);
    assert.match(
      readFileSync(join(main, path), 'utf8'),
      /^---\ntemplate: brotocol\/spec@2\nid: BRO-8\n/
    );
  });

  test('a draft overlapping an existing owner gets the finding naming it', () => {
    const main = repo();
    const ws = specWorkspace(main);
    const path = specPath('specs', 'BRO-8', 'x');
    ws.write(CALL, { path, text: renderSpec('BRO-8', draft(['src/a.ts']), []) });
    const codes = (ws.lint(CALL, path) as { code: string }[]).map(f => f.code);
    assert.deepEqual(codes, ['overlapping-ownership']);
  });

  test('a write outside the spec root fails loud', () => {
    const ws = specWorkspace(repo());
    assert.throws(() => ws.write(CALL, { path: '../escape.md', text: 'x' }), SpecKeyError);
    assert.throws(() => ws.write(CALL, { path: 'src/x.spec.md', text: 'x' }), SpecKeyError);
  });

  test('only findings the new spec causes count', () => {
    const findings = [
      { code: 'unowned-path', message: 'no spec owns z.ts', path: 'z.ts' },
      { code: 'overlapping-ownership', message: 'a.ts is owned by BRO-7, BRO-8', path: 'a.ts' },
      { code: 'overlapping-ownership', message: 'c.ts is owned by BRO-7, BRO-80', path: 'c.ts' },
    ];
    assert.deepEqual(
      findingsFor(findings, 'specs/BRO-8-x.spec.md', 'BRO-8').map(f => f.path),
      ['a.ts']
    );
  });
});
