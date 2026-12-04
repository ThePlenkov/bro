/**
 * The incept workspace × `bro spec check` (specs/BRO-21-ship.spec.md
 * slice S4 AC): slices read by KEY-N under the spec root become beads
 * `bro spec check` reports as `link`, chained in slice order (R5).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { SpecStore, TaskDepEdge, TaskInput, TaskRow, TaskStore } from '@broject/core';
import { type InceptPayload, inceptStage, type StageCall } from '@broject/pipeline';
import { specState } from './commands/spec.ts';
import { initRepo } from './commands/testrepo.ts';
import { inceptWorkspace } from './incept-workspace.ts';
import { SpecKeyError } from './spec-engines.ts';
import { ContainedReadError } from './spec-io.ts';

/** A three-slice spec in brotocol/spec@2 shape. */
const SLICED = `---
template: brotocol/spec@2
id: BRO-9
title: Sliced
status: draft
area: core
owns: []
beads: []
aliases: []
---

# BRO-9 — Sliced

## Requirements

- **R1** — one.
- **R2** — two.

### Slices (ordered)

1. **S1 — first.** AC: one holds (R1).
2. **S2 — second.** AC: two holds (R2).
3. **S3 — third.** AC: both hold (R1, R2).

## Verify

v
`;

/** A repo whose spec root holds BRO-9. */
const repo = (): string =>
  initRepo('bro-incept-', main => {
    mkdirSync(join(main, 'specs'), { recursive: true });
    writeFileSync(join(main, 'specs', 'BRO-9-sliced.spec.md'), SLICED);
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ sdd: { dir: 'specs' } }));
  }).main;

/** The incept seam over rows in memory — the facade's write surface. */
function rowsStore(): Pick<TaskStore, 'list' | 'create' | 'deps' | 'link' | 'get' | 'update'> & {
  rows: TaskRow[];
  edges: TaskDepEdge[];
} {
  const rows: TaskRow[] = [];
  const edges: TaskDepEdge[] = [];
  return {
    rows,
    edges,
    list: <T extends TaskRow = TaskRow>(f?: { labels?: string[] }): T[] =>
      rows.filter(r => (f?.labels ?? []).every(l => r.labels?.includes(l))) as T[],
    create: <T extends TaskRow = TaskRow>(i: TaskInput): T => {
      const row: TaskRow = {
        id: `bro-${rows.length + 1}`,
        title: i.title,
        description: i.description,
        issue_type: i.type,
        labels: i.labels,
      };
      rows.push(row);
      return row as T;
    },
    deps: <T = TaskDepEdge>(): T[] => edges as T[],
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    update: (id: string, patch: Record<string, string | number>): void => {
      const row = rows.find(r => r.id === id);
      if (row !== undefined && typeof patch.description === 'string') {
        row.description = patch.description;
      }
    },
    link: (from, to, rel) => {
      edges.push({ issue_id: from, depends_on_id: to, type: rel ?? 'related' });
    },
  };
}

const CALL = {} as StageCall;
const NO_SPECS = { hasSpec: () => false, policy: () => '' } as unknown as SpecStore;

describe('incept workspace × bro spec check (BRO-21 S4 AC)', () => {
  test('slices read by KEY-N become beads bro spec check reports as link', async () => {
    const store = rowsStore();
    const stage = inceptStage({ read: inceptWorkspace(repo()).read, tasks: () => store });
    const call = {
      runId: 'r1',
      item: 'ship-1',
      stage: { name: 'incept', engine: 'incept', verdicts: ['planned', 'questions'] },
      attempt: 1,
      ctx: { key: 'BRO-9' },
    } as unknown as StageCall;
    const out = await stage.invoke(call);
    assert.ok(typeof out === 'object' && 'verdict' in out && out.verdict === 'planned');
    assert.equal((out.payload as InceptPayload).path, join('specs', 'BRO-9-sliced.spec.md'));
    assert.deepEqual(
      store.rows.map(r => specState(r, NO_SPECS)),
      ['link', 'link', 'link']
    );
    assert.deepEqual(
      store.rows.map(r => r.description?.split('\n')[0]),
      ['spec: BRO-9#R1', 'spec: BRO-9#R2', 'spec: BRO-9#R1']
    );
    const [a, b, c] = store.rows.map(r => r.id);
    assert.deepEqual(store.edges, [
      { issue_id: b, depends_on_id: a, type: 'blocked' },
      { issue_id: c, depends_on_id: b, type: 'blocked' },
    ]);
  });

  test('an unknown key and an escaping path fail loud', () => {
    const ws = inceptWorkspace(repo());
    assert.throws(() => ws.read(CALL, { key: 'BRO-404' }), SpecKeyError);
    assert.throws(() => ws.read(CALL, { key: 'BRO-9', path: '../x.md' }), SpecKeyError);
  });

  test('a spec symlinked out of the spec root is refused', () => {
    const main = repo();
    const outside = join(mkdtempSync(join(tmpdir(), 'bro-incept-out-')), 'BRO-5-leak.spec.md');
    writeFileSync(outside, SLICED);
    symlinkSync(outside, join(main, 'specs', 'BRO-5-leak.spec.md'));
    const ws = inceptWorkspace(main);
    assert.throws(
      () => ws.read(CALL, { key: 'BRO-5', path: join('specs', 'BRO-5-leak.spec.md') }),
      ContainedReadError
    );
  });
});
