/**
 * incept — spec → slice beads through the TaskStore seam
 * (specs/BRO-21-ship.spec.md §Molecule, slice S4 AC: re-running
 * creates no duplicates; every slice bead carries a `spec:` link
 * `bro spec check` reports as `link`; the dep edges match the slice
 * order — R5).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import type { TaskDepEdge, TaskFilter, TaskInput, TaskRow } from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { resumePipeline, runPipeline, type StageCall } from '../runner.ts';
import {
  BUDGET_QUESTION,
  InceptError,
  type InceptPayload,
  type InceptTasks,
  inceptStage,
  sliceContentLabel,
} from './incept.ts';
import type { SliceDraft } from './spec-slices.ts';

const ITEM = 'ship-4';
const CUSTOMER = 'customer-1';
/** `bro spec check`'s link rule (packages/cli/src/spec-drift.ts). */
const SPEC_LINK = /\bspec:\s*\S+/i;

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "incept"
engine = "incept"
verdicts = ["planned", "questions"]
[transitions]
incept = { planned = "end", questions = "park" }
`)
);

const BRO_21 = readFileSync(
  new URL('../../../../specs/BRO-21-ship.spec.md', import.meta.url),
  'utf8'
);

/** An in-memory TaskStore slice — create / list-by-label / deps / link. */
function memoryTasks(): InceptTasks & {
  rows: TaskRow[];
  edges: TaskDepEdge[];
  creates: number;
  links: number;
} {
  const rows: TaskRow[] = [];
  const edges: TaskDepEdge[] = [];
  const store = {
    rows,
    edges,
    creates: 0,
    links: 0,
    list: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] =>
      rows.filter(r => (f?.labels ?? []).every(l => r.labels?.includes(l))) as T[],
    create: <T extends TaskRow = TaskRow>(i: TaskInput): T => {
      store.creates++;
      const row: TaskRow = {
        id: `bro-${rows.length + 1}`,
        title: i.title,
        description: i.description,
        issue_type: i.type,
        labels: i.labels ?? [],
        status: 'open',
      };
      rows.push(row);
      return row as T;
    },
    deps: <T = TaskDepEdge>(ids: string[]): T[] =>
      edges.filter(e => ids.includes(e.issue_id) || ids.includes(e.depends_on_id)) as T[],
    link: (from: string, to: string, rel?: string): void => {
      store.links++;
      edges.push({ issue_id: from, depends_on_id: to, type: rel ?? 'related' });
    },
  };
  return store;
}

const feedOf = (rows: unknown[]) => {
  let drained = 0;
  return (): AnswerFeed => {
    const upto = rows.length;
    return {
      records: rows.slice(drained, upto),
      consume: () => {
        drained = upto;
      },
    };
  };
};

const harness = (
  over: {
    text?: string;
    slice?: (text: string) => SliceDraft[];
    maxSlices?: number;
    tasks?: ReturnType<typeof memoryTasks>;
    ctx?: Record<string, unknown>;
  } = {}
) => {
  const tasks = over.tasks ?? memoryTasks();
  const reads: { key: string; path?: string }[] = [];
  const answers: unknown[] = [];
  const stage = inceptStage({
    read: (_c, ref) => {
      reads.push(ref);
      return {
        path: ref.path ?? 'specs/BRO-21-ship.spec.md',
        text: over.text ?? BRO_21,
      };
    },
    tasks: () => tasks,
    slice: over.slice,
    maxSlices: over.maxSlices,
    answers: feedOf(answers),
  });
  const opts = (journal: PipelineJournal) => ({
    engines: { incept: stage },
    journal,
    runId: journal.runId,
    formulaSha: 'f00d',
    customer: CUSTOMER,
    ctx: over.ctx ?? { key: 'BRO-21', path: 'specs/BRO-21-ship.spec.md' },
  });
  return {
    tasks,
    reads,
    answers,
    stage,
    run: (j: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(j)),
    resume: (j: PipelineJournal) => resumePipeline(MOLECULE, ITEM, j, opts(j)),
  };
};

/** A direct stage call — the fail-loud cases never reach the runner. */
const callOf = (ctx: Record<string, unknown>, runId = 'run1'): StageCall => ({
  runId,
  item: ITEM,
  stage: MOLECULE.stages[0] as StageCall['stage'],
  attempt: 1,
  ctx,
  journal: memoryJournal(runId),
});

const payloadOf = (ctx: Record<string, unknown>): InceptPayload => ctx.incept as InceptPayload;

/** A fresh run over the BRO-21 fixture — the harness and its payload. */
async function planned(): Promise<{
  h: ReturnType<typeof harness>;
  p: InceptPayload;
  verdict: string | undefined;
}> {
  const h = harness();
  const r = await h.run(memoryJournal('run1'));
  return { h, p: payloadOf(r.ctx), verdict: r.verdict };
}

/** The bead the payload's `i`-th slice names. */
const rowOf = (h: ReturnType<typeof harness>, p: InceptPayload, i: number): TaskRow | undefined =>
  h.tasks.rows.find(row => row.id === p.slices[i]?.id);

describe('incept — spec → slice beads (BRO-21 S4, R5)', () => {
  test('one bead per slice, each with spec: KEY-N#Rn, ship:<run> and a task type', async () => {
    const { h, p, verdict } = await planned();
    assert.equal(verdict, 'planned');
    assert.equal(p.key, 'BRO-21');
    assert.equal(p.slices.length, 8);
    assert.equal(h.tasks.rows.length, 8);
    const s4 = rowOf(h, p, 3);
    assert.equal(s4?.title, 'BRO-21 S4 — incept');
    assert.match(s4?.description ?? '', /^spec: BRO-21#R5$/m);
    assert.ok(s4?.labels?.includes('ship:run1'));
    assert.equal(s4?.issue_type, 'task');
    assert.ok(p.slices.every(s => s.created));
  });

  test('a slice citing several requirements gets one link line each', async () => {
    const { h, p } = await planned();
    const lines = (rowOf(h, p, 0)?.description ?? '')
      .split('\n')
      .filter(l => l.startsWith('spec: '));
    assert.deepEqual(lines, ['spec: BRO-21#R8', 'spec: BRO-21#R9', 'spec: BRO-21#R11']);
  });

  test('every slice bead declares spec: — a slice citing nothing links the spec', async () => {
    const { h, p } = await planned();
    assert.match(rowOf(h, p, 7)?.description ?? '', /^spec: BRO-21$/m);
    for (const row of h.tasks.rows) assert.ok(SPEC_LINK.test(row.description ?? ''), row.id);
  });

  test('the blocks edges follow the slice order', async () => {
    const h = harness();
    const r = await h.run(memoryJournal('run1'));
    const ids = payloadOf(r.ctx).slices.map(s => s.id);
    const want = ids.slice(1).map((id, i) => ({
      issue_id: id,
      depends_on_id: ids[i],
      type: 'blocked',
    }));
    assert.deepEqual(h.tasks.edges, want);
    assert.deepEqual(payloadOf(r.ctx).slices[0]?.blocked_by, []);
    assert.deepEqual(payloadOf(r.ctx).slices[1]?.blocked_by, [ids[0]]);
  });

  test('a re-run creates no duplicate beads and no duplicate edges', async () => {
    const tasks = memoryTasks();
    const first = await harness({ tasks }).run(memoryJournal('run1'));
    const again = await harness({ tasks }).run(memoryJournal('run2'));
    assert.equal(tasks.creates, 8);
    assert.equal(tasks.links, 7);
    assert.deepEqual(
      payloadOf(again.ctx).slices.map(s => s.id),
      payloadOf(first.ctx).slices.map(s => s.id)
    );
    assert.ok(payloadOf(again.ctx).slices.every(s => !s.created));
  });

  test('a partial create resumes: the missing beads and edges are filled in', async () => {
    const tasks = memoryTasks();
    const real = tasks.create;
    let budget = 3;
    tasks.create = <T extends TaskRow = TaskRow>(i: TaskInput): T => {
      if (budget-- <= 0) throw new Error('store went away');
      return real<T>(i);
    };
    await assert.rejects(harness({ tasks }).run(memoryJournal('run1')));
    assert.equal(tasks.rows.length, 3);
    tasks.create = real;
    const r = await harness({ tasks }).run(memoryJournal('run1b'));
    assert.equal(r.verdict, 'planned');
    assert.equal(tasks.rows.length, 8);
    assert.equal(tasks.edges.length, 7);
    const created = payloadOf(r.ctx).slices.map(s => s.created);
    assert.deepEqual(created, [false, false, false, true, true, true, true, true]);
  });

  test('the content key is the (spec sha, slice key) pair, canonically encoded', () => {
    assert.notEqual(sliceContentLabel('ab', 'c'), sliceContentLabel('a', 'bc'));
    assert.equal(sliceContentLabel('ab', 'c'), sliceContentLabel('ab', 'c'));
    assert.match(sliceContentLabel('ab', 'c'), /^ship-slice:[0-9a-f]{16}$/);
  });

  test('an edited spec is a new content key — the old beads are not reused', async () => {
    const tasks = memoryTasks();
    await harness({ tasks }).run(memoryJournal('run1'));
    await harness({ tasks, text: `${BRO_21}\n` }).run(memoryJournal('run2'));
    assert.equal(tasks.rows.length, 16);
  });

  test('an explicit `after` overrides the order; [] is an independent slice', async () => {
    const slice = (): SliceDraft[] => [
      { key: 'S1', title: 'a', requirements: ['R1'] },
      { key: 'S2', title: 'b', requirements: ['R2'], after: [] },
      { key: 'S3', title: 'c', requirements: ['R3'], after: ['S1', 'S2'] },
    ];
    const h = harness({ slice });
    const r = await h.run(memoryJournal('run1'));
    const [a, b, c] = payloadOf(r.ctx).slices.map(s => s.id);
    assert.deepEqual(h.tasks.edges, [
      { issue_id: c, depends_on_id: a, type: 'blocked' },
      { issue_id: c, depends_on_id: b, type: 'blocked' },
    ]);
  });

  test('the spec ref comes from ctx — a KEY-N entry without a path reads by key', async () => {
    const h = harness({ ctx: { key: 'BRO-21' } });
    await h.run(memoryJournal('run1'));
    assert.deepEqual(h.reads, [{ key: 'BRO-21' }]);
  });

  test('invalid input fails loud — nothing is written', async () => {
    const cases: [string, Parameters<typeof harness>[0]][] = [
      ['no key', { ctx: {} }],
      ['bad key', { ctx: { key: 'bro-21' } }],
      ['no slices', { text: '# X\n\n## Problem\n\np\n' }],
      ['unknown requirement', { slice: () => [{ key: 'S1', title: 'a', requirements: ['R99'] }] }],
      [
        'duplicate slice key',
        {
          slice: () => [
            { key: 'S1', title: 'a', requirements: ['R1'] },
            { key: 'S1', title: 'b', requirements: ['R2'] },
          ],
        },
      ],
      [
        'forward after',
        {
          slice: () => [
            { key: 'S1', title: 'a', requirements: ['R1'], after: ['S2'] },
            { key: 'S2', title: 'b', requirements: ['R2'] },
          ],
        },
      ],
      ['unsafe slice key', { slice: () => [{ key: 'S 1', title: 'a', requirements: ['R1'] }] }],
      ['empty title', { slice: () => [{ key: 'S1', title: ' ', requirements: ['R1'] }] }],
      ['bad budget', { maxSlices: 0 }],
    ];
    for (const [name, over] of cases) {
      const h = harness(over);
      await assert.rejects(
        async () => h.stage.invoke(callOf(over?.ctx ?? { key: 'BRO-21' })),
        InceptError,
        name
      );
      assert.equal(h.tasks.rows.length, 0, name);
    }
  });

  test('an unsafe run id is refused before any bead is written', async () => {
    const h = harness();
    await assert.rejects(async () => h.stage.invoke(callOf({ key: 'BRO-21' }, 'a,b')), InceptError);
    assert.equal(h.tasks.rows.length, 0);
  });
});

describe('incept — the ship.maxSlices budget (§Interview case 6)', () => {
  test('over budget parks with the budget question; nothing is created', async () => {
    const h = harness({ maxSlices: 3 });
    const r = await h.run(memoryJournal('run1'));
    assert.equal(r.verdict, 'questions');
    const p = payloadOf(r.ctx);
    assert.equal(p.questions?.[0]?.id, BUDGET_QUESTION);
    assert.ok(p.questions?.[0]?.options.some(o => o.id === 'judge'));
    assert.equal(h.tasks.rows.length, 0);
  });

  const answered: readonly (readonly [option: string, rows: number])[] = [
    ['cap', 3],
    ['all', 8],
  ];
  for (const [option, rows] of answered) {
    test(`an answer of \`${option}\` plans ${rows} of the 8 slices`, async () => {
      const h = harness({ maxSlices: 3 });
      const j = memoryJournal('run1');
      await h.run(j);
      h.answers.push({ kind: 'answer', item: ITEM, answers: { [BUDGET_QUESTION]: option } });
      const r = await h.resume(j);
      assert.equal(r.verdict, 'planned');
      assert.equal(h.tasks.rows.length, rows);
      assert.equal(payloadOf(r.ctx).decisions?.[0]?.option, option);
    });
  }

  test('within budget never asks', async () => {
    const h = harness({ maxSlices: 8 });
    assert.equal((await h.run(memoryJournal('run1'))).verdict, 'planned');
  });
});
