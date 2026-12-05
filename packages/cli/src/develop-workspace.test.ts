/**
 * The develop workspace (specs/BRO-21-ship.spec.md slice S6, R7): the
 * work order reads the incepted spec's requirements and the repo's
 * REVIEW.md; `ship.prePush` comes from bro.config; commands run argv
 * split, no shell, in the given cwd.
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type InceptSlice, memoryJournal, type StageCall } from '@broject/pipeline';
import { initRepo } from './commands/testrepo.ts';
import { commandRunner, developWorkspace, shipConfigOf } from './develop-workspace.ts';

const SPEC = `---
template: brotocol/spec@2
id: BRO-9
title: Guarded
status: draft
area: core
owns: []
beads: []
aliases: []
---

# BRO-9 — Guarded

## Requirements

- **R1** — guards gate every push.
- **R2** — two.

## Verify

v
`;

const REVIEW = `# Review policy

<!-- BEGIN bro:sdd -->
- code ahead of the spec is critical
<!-- END bro:sdd -->
`;

const repo = (ship: unknown): string =>
  initRepo('bro-develop-', main => {
    mkdirSync(join(main, 'specs'), { recursive: true });
    writeFileSync(join(main, 'specs', 'BRO-9-guarded.spec.md'), SPEC);
    writeFileSync(join(main, 'REVIEW.md'), REVIEW);
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ sdd: { dir: 'specs' }, ship }));
  }).main;

const slice: InceptSlice = {
  key: 'S1',
  id: 'bro-1',
  title: 'push guards',
  requirements: ['R1'],
  blocked_by: [],
  created: true,
};

const callOf = (ctx: Record<string, unknown>): StageCall => ({
  runId: 'r1',
  item: 'ship-1',
  stage: { name: 'develop', engine: 'fanout', verdicts: ['landed', 'partial', 'abandon'] },
  attempt: 1,
  ctx,
  journal: memoryJournal('r1'),
});

describe('develop workspace (BRO-21 S6, R7)', () => {
  test('the work order quotes the requirement, the sdd gate and the configured guards', async () => {
    const dir = repo({ prePush: ['npm run check:sast'] });
    const ws = developWorkspace(dir);
    assert.deepEqual(ws.prePush, ['npm run check:sast']);
    const order = await ws.workOrder(callOf({ incept: { key: 'BRO-9' } }), slice);
    assert.match(order, /BRO-9#R1 — guards gate every push\./);
    assert.match(order, /code ahead of the spec is critical/);
    assert.match(order, /- `npm run check:sast`/);
  });

  test('a run without an incepted spec fails loud', async () => {
    const ws = developWorkspace(repo({}));
    await assert.rejects(async () => ws.workOrder(callOf({}), slice), /no incepted spec/);
  });

  test('a bypassing guard in config fails loud', () => {
    assert.throws(
      () => shipConfigOf(repo({ prePush: ['git push --no-verify'] })),
      /bypasses hooks/
    );
  });

  test('commands run without a shell in the given cwd; exit codes pass through', () => {
    const dir = repo({});
    const ok = commandRunner(`${process.execPath} -e "process.stdout.write(process.cwd())"`, dir);
    assert.equal(ok.code, 0);
    assert.ok(ok.output.endsWith(dir.split('/').pop() ?? ''));
    assert.equal(commandRunner(`${process.execPath} -e "process.exit(3)"`, dir).code, 3);
    const noShell = commandRunner(
      `${process.execPath} -e "process.stdout.write('a')" ; echo b`,
      dir
    );
    assert.equal(noShell.output.includes('b\n'), false);
    assert.throws(() => commandRunner('definitely-not-a-binary-xyz', dir), /did not run/);
  });

  test('a command outliving its budget is a red exit naming the kill — never an indefinite block', () => {
    const dir = repo({});
    const hung = commandRunner(`${process.execPath} -e "setInterval(()=>{},100)"`, dir, 200);
    assert.notEqual(hung.code, 0);
    assert.match(hung.output, /killed by SIGTERM/);
    // a child that never started still fails loud — only budget kills go red
    assert.throws(() => commandRunner('definitely-not-a-binary-xyz', dir, 200), /did not run/);
  });
});
