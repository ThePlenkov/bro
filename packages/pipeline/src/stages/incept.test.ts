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
import {
  parseTaskSpecBody,
  type TaskDepEdge,
  type TaskFilter,
  type TaskInput,
  type TaskRow,
  type TaskSpec,
  type TaskStore,
  taskSpecFacade,
} from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { resumePipeline, runPipeline, type StageCall } from '../runner.ts';
import { settled } from '../testkit.ts';
import {
  BUDGET_QUESTION,
  InceptError,
  type InceptPayload,
  type InceptTasks,
  inceptStage,
  sliceContentLabel,
} from './incept.ts';
import { type IntakePayload, intakeStage } from './intake.ts';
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

const BRO31_REQUIREMENT =
  'printUsage in packages/core/src/exits.ts emits the usage text through exactly one mechanism.';

/** The requirement-only spec shape round 9 dogfooded: no Slices list,
 *  one requirement, one owned path. */
const BRO31_TEXT = [
  '---',
  'template: brotocol/spec@2',
  'id: BRO-31',
  'title: "CLI: single render site for --help usage"',
  'status: draft',
  'area: cli',
  'owns:',
  '  - "packages/core/src/exits.ts"',
  'beads: []',
  'aliases: []',
  '---',
  '',
  '# BRO-31 — CLI: single render site for --help usage',
  '',
  '## Problem',
  '',
  'help prints twice',
  '',
  '## Design',
  '',
  'render once',
  '',
  '## Requirements',
  '',
  `- R1: ${BRO31_REQUIREMENT}`,
  '',
  '## Verify',
  '',
  'run the regression test',
].join('\n');

/** The regression shape for bro-sfn6p: several acceptance facets of one
 *  tiny fix, with no authored Slices list. They are not independently
 *  landable work and must not become a serialized chain. */
const TINY_FIX_TEXT = BRO31_TEXT.replace(
  `- R1: ${BRO31_REQUIREMENT}`,
  [
    `- R1: ${BRO31_REQUIREMENT}`,
    '- R2: The usage renderer has one output call.',
    '- R3: CommandError text keeps its existing prefix.',
    '- R4: The --help output ends once.',
    '- R5: The regression test fails before the fix.',
    '- R6: The regression test passes after the fix.',
  ].join('\n')
);

const includesText = (text: string | undefined, part: string): boolean =>
  text?.includes(part) === true;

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
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    update: (id: string, patch: Record<string, string | number>): void => {
      const row = rows.find(r => r.id === id);
      if (row === undefined) return;
      if (typeof patch.description === 'string') row.description = patch.description;
      const add = patch['add-label'];
      if (typeof add === 'string' && !(row.labels ?? []).includes(add)) {
        row.labels = [...(row.labels ?? []), add];
      }
    },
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

/** Drive one incepted bead through the production intake engine shape:
 *  real `taskSpecFacade` parse, real `intakeStage` fingerprinting, and
 *  only the worker's final judgment stubbed (the seam boundary). */
async function intakeBead(
  tasks: ReturnType<typeof memoryTasks>,
  item: string
): Promise<{ fingerprint: IntakePayload['spec']; spec: TaskSpec }> {
  const seen: TaskSpec[] = [];
  const result = settled(
    await intakeStage({
      taskSpec: taskSpecFacade(tasks as unknown as TaskStore),
      intake: (_call, spec) => {
        seen.push(spec);
        return { verdict: 'accepted' };
      },
    }).invoke({ ...callOf({}, 'child-run'), item })
  );
  const spec = seen[0];
  if (spec === undefined) throw new Error('intake seam was not called');
  return { fingerprint: (result.payload as IntakePayload).spec, spec };
}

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

  test("an incepted slice bead passes intake's real taskSpec DoR read path", async () => {
    const { h, p } = await planned();
    const slice = p.slices[0];
    assert.ok(slice !== undefined);
    const { fingerprint, spec } = await intakeBead(h.tasks, slice.id);
    assert.deepEqual(
      { ...fingerprint, sha: '<sha>' },
      { sha: '<sha>', acceptance: 4, scenarios: 1, dod: true, dor: true, body: true }
    );
    const sliceAc =
      'a fake host with green post-merge checks yields `proven`; red checks yield `red` and ' +
      'exit 1. A landed missing check with no usable tree-identical PR-head proof keeps the ' +
      'missing-check wait and then yields `unverifiable`; when the trees are identical, an ' +
      'inherited PR-head pass yields `proven`, an inherited genuine failure yields `red`, and ' +
      'either settled row carries the `tree-identical-inherit` provenance naming check, PR-head ' +
      'sha, landed sha, and tree sha. A direct landed row is never overridden by inheritance, ' +
      'even when the inherited row is greener. The bundle quotes verbatim gate lines';
    assert.deepEqual(spec.acceptance, [
      'BRO-21#R8 — Merges land only through the act gate on the evaluated head sha. ' +
        'No ship path bypasses or arms a blind merge.',
      'BRO-21#R9 — `end` requires `evidence: proven`. Unknown evidence is `unverifiable`, ' +
        'never green, and red post-merge evidence opens a regression bead and asks.',
      'BRO-21#R11 — The `<target>` forms, `--dry-run` and the exit codes match §CLI surface, ' +
        'and `--dry-run` writes nothing.',
      `Slice S1 AC — ${sliceAc}`,
    ]);
    assert.ok(includesText(spec.dor, 'Outcome: Adds `bro ship <PR>`,'));
    assert.ok(includesText(spec.dor, '- packages/pipeline/src/stages/evidence.ts'));
    assert.ok(includesText(spec.dod, 'Every acceptance criterion above is verified with evidence'));
    assert.deepEqual(spec.scenarios, [`Prove slice S1: ${sliceAc}`]);
  });

  test('a requirement-only spec slice — the round-9 dogfood shape — is intake-ready', async () => {
    const h = harness({
      text: BRO31_TEXT,
      ctx: { key: 'BRO-31', path: 'specs/BRO-31-cli-single-render-site-for-help.spec.md' },
    });
    const r = await h.run(memoryJournal('run1'));
    const slice = payloadOf(r.ctx).slices[0];
    assert.ok(slice !== undefined);
    const { fingerprint, spec } = await intakeBead(h.tasks, slice.id);
    assert.deepEqual(
      { ...fingerprint, sha: '<sha>' },
      { sha: '<sha>', acceptance: 1, scenarios: 1, dod: true, dor: true, body: true }
    );
    assert.deepEqual(spec.acceptance, [`BRO-31#R1 — ${BRO31_REQUIREMENT}`]);
    assert.ok(includesText(spec.dor, 'Outcome: printUsage in packages/core/src/exits.ts emits'));
    assert.ok(includesText(spec.dor, '- packages/core/src/exits.ts'));
    assert.deepEqual(spec.scenarios, [`Demonstrate BRO-31#R1 — ${BRO31_REQUIREMENT}`]);
  });

  test('a tiny multi-requirement fix materializes exactly one unblocked slice', async () => {
    const h = harness({
      text: TINY_FIX_TEXT,
      ctx: { key: 'BRO-31', path: 'specs/BRO-31-cli-single-render-site-for-help.spec.md' },
    });
    const r = await h.run(memoryJournal('run1'));
    assert.equal(r.verdict, 'planned');
    const slices = payloadOf(r.ctx).slices;
    assert.equal(slices.length, 1);
    assert.deepEqual(slices[0]?.requirements, ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    assert.deepEqual(slices[0]?.blocked_by, []);
    assert.equal(h.tasks.rows.length, 1);
    assert.deepEqual(h.tasks.edges, []);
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
    for (const row of tasks.rows) {
      assert.ok(row.labels?.includes('ship:run1'), row.id);
      assert.ok(row.labels?.includes('ship:run2'), row.id);
    }
  });

  test('a re-run repairs a legacy slice bead without rewriting its provenance', async () => {
    const tasks = memoryTasks();
    await harness({ tasks }).run(memoryJournal('run1'));
    const legacy = new Map<string, string>();
    for (const row of tasks.rows) {
      const head = row.description?.split('\n## Acceptance')[0] ?? '';
      row.description = head;
      legacy.set(row.id, head);
    }
    await harness({ tasks }).run(memoryJournal('run2'));
    assert.equal(tasks.creates, 8);
    for (const row of tasks.rows) {
      const head = legacy.get(row.id);
      assert.ok(head !== undefined);
      assert.ok(row.description?.startsWith(head), row.id);
      assert.equal(row.description?.split('\n').filter(l => l === '## Acceptance').length, 1);
      const spec = parseTaskSpecBody(row.description);
      assert.ok((spec.acceptance?.length ?? 0) > 0, row.id);
      assert.ok(spec.dor !== undefined, row.id);
      assert.ok(spec.dod !== undefined, row.id);
      assert.ok((spec.scenarios?.length ?? 0) > 0, row.id);
    }
    const first = tasks.rows[0];
    assert.ok(first !== undefined);
    const { fingerprint } = await intakeBead(tasks, first.id);
    assert.equal(fingerprint.acceptance, 4);
    assert.equal(fingerprint.scenarios, 1);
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

  test('empty requirement text fails loud before materializing', async () => {
    const cases = ['## Requirements\n\n- R1:\n', '## Requirements\n\n- R1:   \n'];
    for (const text of cases) {
      const h = harness({
        text,
        slice: () => [{ key: 'S1', title: 'a', requirements: ['R1'] }],
      });
      await assert.rejects(
        async () => h.stage.invoke(callOf({ key: 'BRO-21' })),
        /requirement R1 has no text/
      );
      assert.equal(h.tasks.rows.length, 0);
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
