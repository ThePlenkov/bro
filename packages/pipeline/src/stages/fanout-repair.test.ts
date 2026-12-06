/**
 * fanout repair — the journaled legacy-slice repair path
 * (specs/BRO-21-ship.spec.md §Failure and compensation, bead
 * bro-l42lx.12). The round-10 repro: a pre-fix run's slice bead
 * lacked the DoR/AC sections the round-9 incept fix writes, its child
 * closed at `intake:declined`, fanout asked wait/rescope/abandon and
 * the standing judge delegation chose abandon before any repair could
 * happen — the run became incapable of proving the spec. The repair
 * option is offered BEFORE abandon, performs the enrichment through
 * incept's own contract, journals it, and starts the slice's next
 * generation — at most once per slice per run.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  type DecideResult,
  type JudgeQuestion,
  type TaskRow,
  type TaskStore,
  taskSpecFacade,
  type TaskInput,
} from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type PipelineJournal } from '../journal.ts';
import { resumePipeline, runPipeline } from '../runner.ts';
import {
  ABANDON_SLICE,
  type ChildOutcome,
  childRunId,
  type FanoutChild,
  FanoutError,
  type FanoutPayload,
  fanoutStage,
  REPAIR,
  RESCOPE,
  sliceQuestionId,
  WAIT,
} from './fanout.ts';
import type { QuestionDelegate } from './asked.ts';
import { enrichSliceRow, type InceptSlice, repairSectionsOf } from './incept.ts';

const ITEM = 'ship-12';
const RUN = 'run12';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "develop"
engine = "fanout"
verdicts = ["landed", "partial", "abandon"]
[transitions]
develop = { landed = "end", partial = "park", abandon = "abandon" }
`)
);

const slice = (key: string, id: string, blocked_by: string[] = []): InceptSlice => ({
  key,
  id,
  title: `slice ${key}`,
  requirements: ['R1'],
  blocked_by,
  created: true,
});

const end = (runId: string): ChildOutcome => ({
  runId,
  outcome: 'end',
  stage: 'capture',
  landing: { pr: 42, mergeSha: 'merge-sha-42' },
});

/** The exact round-10 journal shape — the child close fanout read as
 *  `dropped` at `close@intake:declined` (5de0b5f5 seq 5). */
const declinedAtIntake = (runId: string): ChildOutcome => ({
  runId,
  outcome: 'close',
  stage: 'intake',
  verdict: 'declined',
});

type Script = (child: FanoutChild, n: number) => ChildOutcome;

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

/** The judge decision shape the repair tests share — a high-confidence
 *  pick of the repair option. */
function repairDecision(qid: string): DecideResult {
  return {
    answers: {
      [qid]: {
        type: 'choice',
        choice: REPAIR,
        probabilities: {},
        confidence: 0.95,
        decidedBy: 'systemone',
      },
    },
    model: 'typesafe/jev-1.13',
    latencyMs: 1,
    lowConfidence: [],
  };
}

/** A QuestionDelegate whose judge always picks repair — the channel rows
 *  and the per-decide criteria probe are the tests' own. */
function repairChoosingJudge(
  channel: () => unknown[],
  probe: (criteria: string[]) => void
): QuestionDelegate {
  return {
    resolve: () => ({
      confidence: 0.8,
      judge: {
        decide: async (_state: unknown, questions: Record<string, JudgeQuestion>) => {
          const qid = Object.keys(questions)[0] ?? '';
          const q = questions[qid];
          probe(q?.type === 'choice' ? Object.keys(q.criteria) : []);
          return repairDecision(qid);
        },
      },
    }),
    channel,
  };
}

/** An in-memory bead store the real taskSpec facade can write through
 *  — the same shape incept's intake-readiness tests use. */
function memoryTasks(rows: TaskRow[]) {
  return {
    rows,
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    update: (id: string, patch: Record<string, string | number>): void => {
      const row = rows.find(r => r.id === id);
      if (row !== undefined && typeof patch.description === 'string') {
        row.description = patch.description;
      }
    },
    list: <T extends TaskRow = TaskRow>(): T[] => rows as T[],
    create: <T extends TaskRow = TaskRow>(i: TaskInput): T => {
      const row: TaskRow = { id: `bro-n${rows.length}`, title: i.title, status: 'open' };
      rows.push(row);
      return row as T;
    },
    deps: (): never[] => [],
    link: (): void => undefined,
  };
}

interface Over {
  script?: Record<string, Script>;
  slices?: InceptSlice[];
  repair?: (slice: InceptSlice) => { appended: string[] };
  repairCalls?: InceptSlice[];
}

const harness = (over: Over = {}) => {
  const driven: FanoutChild[] = [];
  const counts = new Map<string, number>();
  const answers: unknown[] = [];
  const repairCalls: InceptSlice[] = over.repairCalls ?? [];
  const stage = fanoutStage({
    drive: (_call, child) => {
      driven.push(child);
      const n = (counts.get(child.slice.key) ?? 0) + 1;
      counts.set(child.slice.key, n);
      const script = over.script?.[child.slice.key];
      return script === undefined ? end(child.run) : script(child, n);
    },
    tasks: () => ({ get: () => undefined }),
    workOrder: (_call, s) => `order for ${s.key}`,
    answers: feedOf(answers),
    ...(over.repair !== undefined
      ? {
          repair: (_c: unknown, s: InceptSlice) => {
            repairCalls.push(s);
            const seam = over.repair;
            return seam === undefined ? { appended: [] } : seam(s);
          },
        }
      : {}),
  });
  const opts = (journal: PipelineJournal) => ({
    engines: { fanout: stage },
    journal,
    runId: journal.runId,
    formulaSha: 'f00d',
    customer: 'customer-1',
    ctx: { triage: { slices: over.slices ?? [slice('S1', 'bro-1')] } },
  });
  return {
    driven,
    repairCalls,
    run: (jr: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(jr)),
    resume: (jr: PipelineJournal) => resumePipeline(MOLECULE, ITEM, jr, opts(jr)),
    answer: (picks: Record<string, string>) =>
      answers.push({ kind: 'answer', item: ITEM, answers: picks }),
  };
};

const payloadOf = (ctx: Record<string, unknown>): FanoutPayload => ctx.develop as FanoutPayload;

/** The round-10 repro opener: the child closes at intake:declined. */
const reproScript: Record<string, Script> = { S1: c => declinedAtIntake(c.run) };

/** The wake repro's scripted drive — generation 0 declines at intake
 *  (the pre-fix bead), every later generation lands. */
function declineThenLand(counts: Map<string, number>) {
  return (_c: unknown, child: FanoutChild): ChildOutcome => {
    const n = (counts.get(child.slice.key) ?? 0) + 1;
    counts.set(child.slice.key, n);
    return n === 1 ? declinedAtIntake(child.run) : end(child.run);
  };
}

/** The wake repro's base seams — no answers ever arrive; the standing
 *  delegation alone settles open questions. */
function wakeBase(counts: Map<string, number>) {
  return {
    drive: declineThenLand(counts),
    tasks: () => ({ get: () => undefined }),
    workOrder: () => 'order',
    answers: feedOf([]),
  };
}

/** The standing delegation row the repro run carries — unsigned label
 *  mode, exactly the round-10 `--delegate judge` authority grant. */
const STANDING_DELEGATION = {
  kind: 'delegation',
  item: ITEM,
  delegate: 'judge',
  by: 'customer-1',
  ts: '2026-12-05T00:00:00.000Z',
};

interface WakeRun {
  j: PipelineJournal;
  opts: (stage: ReturnType<typeof fanoutStage>) => {
    engines: { fanout: ReturnType<typeof fanoutStage> };
    journal: PipelineJournal;
    runId: string;
    formulaSha: string;
    customer: string;
    ctx: { triage: { slices: InceptSlice[] } };
  };
}

/** One shared journal + runner options over the repro's single slice. */
function wakeRun(): WakeRun {
  const j = memoryJournal(RUN);
  const ctx = { triage: { slices: [slice('S1', 'bro-1')] } };
  return {
    j,
    opts: stage => ({
      engines: { fanout: stage },
      journal: j,
      runId: RUN,
      formulaSha: 'f00d',
      customer: 'customer-1',
      ctx,
    }),
  };
}

describe('fanout repair — the legacy-slice ask (bro-l42lx.12)', () => {
  test('a child closed at intake:declined is asked with repair BEFORE rescope and abandon', async () => {
    const h = harness({ script: reproScript, repair: () => ({ appended: ['DoR'] }) });
    const r = await h.run(memoryJournal(RUN));
    const p = payloadOf(r.ctx);
    assert.equal(p.slices[0]?.state, 'dropped');
    assert.equal(p.slices[0]?.at, 'close@intake:declined');
    const q = p.questions?.find(x => x.id === sliceQuestionId('S1'));
    assert.deepEqual(
      q?.options.map(o => o.id),
      [WAIT, REPAIR, RESCOPE, ABANDON_SLICE, 'judge'],
      'repair is offered before rescope and abandon — a delegation never faces a repair-less ask'
    );
    assert.equal(q?.default, WAIT, 'the non-destructive default is unchanged');
    assert.match(
      q?.options.find(o => o.id === REPAIR)?.consequence ?? '',
      /no manual edit needed/,
      'the consequence tells the judge the repair is performed, not delegated back'
    );
  });

  test('an unbound repair seam keeps the legacy option set', async () => {
    const h = harness({ script: reproScript });
    const r = await h.run(memoryJournal(RUN));
    const q = payloadOf(r.ctx).questions?.find(x => x.id === sliceQuestionId('S1'));
    assert.deepEqual(
      q?.options.map(o => o.id),
      [WAIT, RESCOPE, ABANDON_SLICE, 'judge']
    );
  });

  test('a repair answer enriches through the seam, journals it, and starts the next generation', async () => {
    const h = harness({
      script: { S1: (c, n) => (n === 1 ? declinedAtIntake(c.run) : end(c.run)) },
      repair: () => ({ appended: ['Acceptance', 'DoR', 'DoD', 'Scenarios'] }),
    });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [sliceQuestionId('S1')]: REPAIR });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'landed', 'the repaired slice lands and the run completes');
    assert.equal(h.repairCalls.length, 1, 'the repair seam ran exactly once');
    assert.equal(h.repairCalls[0]?.key, 'S1');
    assert.equal(h.repairCalls[0]?.id, 'bro-1');
    const runs = h.driven.filter(c => c.slice.key === 'S1').map(c => c.run);
    assert.deepEqual(
      runs,
      [childRunId(RUN, 'S1', 0), childRunId(RUN, 'S1', 1)],
      'the fresh child is the next generation over the repaired bead'
    );
    const p = payloadOf(r.ctx);
    assert.deepEqual(p.repaired, ['S1']);
    assert.deepEqual(p.repairs, [
      { key: 'S1', id: 'bro-1', appended: ['Acceptance', 'DoR', 'DoD', 'Scenarios'] },
    ]);
    assert.deepEqual(
      p.decisions.map(d => [d.question, d.option, d.decided_by]),
      [[sliceQuestionId('S1'), REPAIR, 'customer']]
    );
  });

  test('repair is offered at most once per slice — a second drop asks without it', async () => {
    const h = harness({
      script: { S1: c => declinedAtIntake(c.run) },
      repair: () => ({ appended: [] }),
    });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [sliceQuestionId('S1')]: REPAIR });
    await h.resume(j);
    const again = await h.resume(j);
    const q = payloadOf(again.ctx).questions?.find(x => x.id === sliceQuestionId('S1'));
    assert.deepEqual(
      q?.options.map(o => o.id),
      [WAIT, RESCOPE, ABANDON_SLICE, 'judge'],
      'the deterministic repair is never re-offered — no repair loop'
    );
    assert.equal(h.repairCalls.length, 1, 'the enrichment write does not re-fire on a wake');
  });

  test('a delegated judge can settle on repair — the round-10 delegation is no longer abandon-trapped', async () => {
    // the round-10 shape: the customer hands the question to the judge,
    // and the judge — now facing a repair option — settles on it.
    const repairCalls: InceptSlice[] = [];
    const counts = new Map<string, number>();
    const answers: unknown[] = [
      { kind: 'answer', item: ITEM, answers: { [sliceQuestionId('S1')]: 'judge' } },
    ];
    const repairingJudge = repairChoosingJudge(
      () => [],
      () => undefined
    );
    const stage = fanoutStage({
      drive: (_c, child) => {
        const n = (counts.get(child.slice.key) ?? 0) + 1;
        counts.set(child.slice.key, n);
        return n === 1 ? declinedAtIntake(child.run) : end(child.run);
      },
      tasks: () => ({ get: () => undefined }),
      workOrder: () => 'order',
      answers: feedOf(answers),
      repair: (_c, s: InceptSlice) => {
        repairCalls.push(s);
        return { appended: ['Acceptance'] };
      },
      delegate: repairingJudge,
    });
    const j = memoryJournal(RUN);
    const opts = (jr: PipelineJournal) => ({
      engines: { fanout: stage },
      journal: jr,
      runId: jr.runId,
      formulaSha: 'f00d',
      customer: 'customer-1',
      ctx: { triage: { slices: [slice('S1', 'bro-1')] } },
    });
    await runPipeline(MOLECULE, ITEM, opts(j));
    const r = await resumePipeline(MOLECULE, ITEM, j, opts(j));
    assert.equal(r.verdict, 'landed');
    assert.equal(repairCalls.length, 1, 'the judge-chosen repair enriched the bead');
    const p = payloadOf(r.ctx);
    assert.deepEqual(
      p.decisions.map(d => [d.option, d.decided_by]),
      [[REPAIR, 'judge']],
      'the delegation settles on the repair path, never on a repair-less abandon'
    );
  });

  test('the round-10 wake: a pre-fix parked question is refreshed BEFORE the standing delegation settles it', async () => {
    // Phase 1 — the pre-fix binary: no repair seam exists, the child
    // closes at intake:declined, and the run parks on a question whose
    // options are exactly the journaled 5de0b5f5 seq-5 shape.
    const counts = new Map<string, number>();
    const { j, opts } = wakeRun();
    const parked = await runPipeline(MOLECULE, ITEM, opts(fanoutStage({ ...wakeBase(counts) })));
    const stale = payloadOf(parked.ctx).questions?.find(q => q.id === sliceQuestionId('S1'));
    assert.deepEqual(
      stale?.options.map(o => o.id),
      [WAIT, RESCOPE, ABANDON_SLICE, 'judge'],
      'the pre-fix journal shape — no repair anywhere'
    );

    // Phase 2 — the fixed binary resumes the same journal: the repair
    // seam is bound and the run carries a STANDING delegation (no fresh
    // answer record — the delegation alone settles open questions).
    const seen: string[][] = [];
    const repairCalls: InceptSlice[] = [];
    const fixedStage = fanoutStage({
      ...wakeBase(counts),
      repair: (_c, s: InceptSlice) => {
        repairCalls.push(s);
        return { appended: ['Acceptance', 'DoR', 'DoD', 'Scenarios'] };
      },
      delegate: repairChoosingJudge(
        () => [STANDING_DELEGATION],
        criteria => seen.push(criteria)
      ),
    });
    const r = await resumePipeline(MOLECULE, ITEM, j, opts(fixedStage));
    assert.equal(r.verdict, 'landed', 'the run repairs and lands instead of abandoning');
    assert.ok(
      seen[0]?.includes(REPAIR),
      `the delegation decided over the REFRESHED option set, got ${JSON.stringify(seen[0])}`
    );
    const repairAt = (seen[0] ?? []).indexOf(REPAIR);
    assert.ok(
      repairAt !== -1 && repairAt < (seen[0] ?? []).indexOf(ABANDON_SLICE),
      'repair is offered before abandon'
    );
    assert.equal(repairCalls.length, 1, 'the journaled repair path ran before any abandon');
    const p = payloadOf(r.ctx);
    assert.deepEqual(p.repaired, ['S1']);
    assert.deepEqual(
      p.decisions.map(d => [d.option, d.decided_by]),
      [[REPAIR, 'judge']]
    );
  });

  test('a malformed seam report fails loud — nothing is silently journaled', async () => {
    const h = harness({
      script: reproScript,
      repair: () => ({ appended: 'DoR' }) as never,
    });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [sliceQuestionId('S1')]: REPAIR });
    await assert.rejects(h.resume(j), (e: unknown) => {
      assert.ok(e instanceof FanoutError);
      assert.match(e.message, /repair seam's report for slice S1 is malformed/);
      return true;
    });
  });
});

/** The BRO-31 requirement-only spec shape the round-9/10 dogfood ran. */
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
  '## Requirements',
  '',
  '- R1: printUsage in packages/core/src/exits.ts emits the usage text through exactly one mechanism.',
  '',
  '## Verify',
  '',
  'run the regression test',
].join('\n');

describe('fanout repair — the production composition over real incept primitives', () => {
  test('a pre-fix legacy bead becomes intake-ready through repairSectionsOf + enrichSliceRow', async () => {
    // the round-10 bead: pre-fix incept wrote provenance prose and no
    // TaskSpec sections, so intake's DoR read declined it.
    const legacy: TaskRow = {
      id: 'bro-1',
      title: 'BRO-31 S1 — printUsage single mechanism',
      status: 'open',
      labels: [`ship:${RUN}`],
      description: [
        'spec: BRO-31#R1',
        '',
        'Slice S1 of BRO-31 (`specs/BRO-31.spec.md`) — planned by ship run 5de0b5f5.',
      ].join('\n'),
    };
    const store = memoryTasks([legacy]);
    // the production seam's exact composition (ship-engines.fanoutRepair):
    // re-read the spec, re-derive the slice's sections, append the absent ones.
    const repairSeam = (s: InceptSlice) => {
      const sections = repairSectionsOf({
        key: 'BRO-31',
        path: 'specs/BRO-31.spec.md',
        text: BRO31_TEXT,
        slice: s.key,
      });
      const row = store.get(s.id);
      assert.ok(row !== undefined);
      return { appended: enrichSliceRow(store, row, sections) };
    };
    const h = harness({
      slices: [slice('S1', 'bro-1')],
      script: { S1: (c, n) => (n === 1 ? declinedAtIntake(c.run) : end(c.run)) },
      repair: repairSeam,
    });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [sliceQuestionId('S1')]: REPAIR });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'landed');

    // the journaled repair names every section the enrichment appended
    const p = payloadOf(r.ctx);
    assert.deepEqual(p.repairs?.[0]?.appended.sort(), ['Acceptance', 'DoD', 'DoR', 'Scenarios']);

    // the bead now passes the canonical intake TaskSpec read — the exact
    // contract the round-9 incept fix writes and intake judges.
    const spec = taskSpecFacade(store as unknown as TaskStore).spec('bro-1');
    assert.ok(spec !== undefined);
    assert.ok(
      spec.acceptance?.some(a => a.includes('BRO-31#R1')),
      'the requirement-derived acceptance row landed'
    );
    assert.match(spec.dor ?? '', /Outcome:/);
    assert.match(spec.dor ?? '', /Scope: BRO-31/);
    assert.match(spec.dod ?? '', /verified with evidence/);
    assert.ok((spec.scenarios?.length ?? 0) > 0);
    // provenance prose is never rewritten
    assert.match(legacy.description ?? '', /planned by ship run 5de0b5f5/);
  });

  test('repairSectionsOf fails loud when the spec no longer carries the slice', () => {
    assert.throws(
      () =>
        repairSectionsOf({
          key: 'BRO-31',
          path: 'specs/BRO-31.spec.md',
          text: BRO31_TEXT,
          slice: 'S9',
        }),
      /carries no slice S9/
    );
  });

  test('enrichSliceRow appends only absent sections and reports what landed', () => {
    const row: TaskRow = {
      id: 'bro-1',
      title: 't',
      status: 'open',
      description: 'prose\n\n## DoR\n\nOutcome: already here.',
    };
    const store = memoryTasks([row]);
    const sections = repairSectionsOf({
      key: 'BRO-31',
      path: 'specs/BRO-31.spec.md',
      text: BRO31_TEXT,
      slice: 'S1',
    });
    const appended = enrichSliceRow(store, row, sections);
    assert.ok(!appended.includes('DoR'), 'a present section is never duplicated');
    assert.ok(appended.includes('Acceptance'));
    assert.match(row.description ?? '', /## DoR\n\nOutcome: already here\./);
    assert.equal(
      row.description?.match(/## DoR/g)?.length,
      1,
      'the existing DoR survives verbatim, unrevised'
    );
  });
});
