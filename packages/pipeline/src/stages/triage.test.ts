/**
 * triage — duplicates against the open backlog + the static conflict
 * probe (specs/BRO-21-ship.spec.md §Molecule, slice S5 AC: a seeded
 * duplicate parks with the link/proceed choices; overlapping paths
 * produce a proposed `blocks` edge — R6).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { JudgeAnswer, TaskDepEdge, TaskFilter, TaskRow } from '@broject/core';
import { parse } from 'smol-toml';
import type { AnswerFeed } from '../customer.ts';
import { parsePipelineFormula } from '../formula.ts';
import { memoryJournal, type JournalRow, type PipelineJournal } from '../journal.ts';
import { resumePipeline, runPipeline, type StageCall } from '../runner.ts';
import { choice, judge, row } from '../testkit.ts';
import type { InceptSlice } from './incept.ts';
import {
  conflictQuestionId,
  duplicateQuestionId,
  judgeDuplicates,
  type LiveClaim,
  type OpenPr,
  ownedPathsOverlap,
  pathsOverlap,
  TriageError,
  type TriagePayload,
  type TriageTasks,
  triageStage,
} from './triage.ts';

const ITEM = 'ship-5';
const CUSTOMER = 'customer-1';
const RUN = 'run1';

const MOLECULE = parsePipelineFormula(
  parse(`
version = 1
[[stages]]
name = "triage"
engine = "triage"
verdicts = ["clear", "duplicate", "conflict", "superseded", "abandon"]
[transitions]
triage = { clear = "end", duplicate = "park", conflict = "park", superseded = "close", abandon = "abandon" }
`)
);

/** An in-memory TaskStore slice — rows, dep edges, closes. */
function memoryTasks(
  seed: TaskRow[],
  seedEdges: TaskDepEdge[] = [],
  failCloseOn?: string
): TriageTasks & {
  rows: TaskRow[];
  edges: TaskDepEdge[];
  writes: string[];
  failure: { closeOn: string | undefined };
} {
  const rows = seed.map(r => ({ ...r }));
  const edges: TaskDepEdge[] = seedEdges.map(e => ({ ...e }));
  const writes: string[] = [];
  const failure = { closeOn: failCloseOn };
  const matches = (r: TaskRow, f?: TaskFilter): boolean =>
    (f?.status === undefined || r.status === f.status) &&
    (f?.labels ?? []).every(l => r.labels?.includes(l)) &&
    (f?.excludeLabels ?? []).every(l => !r.labels?.includes(l));
  return {
    rows,
    edges,
    writes,
    failure,
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    list: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] => {
      const matched = rows.filter(r => matches(r, f));
      const cap = f?.limit !== undefined && f.limit > 0 ? f.limit : matched.length;
      return matched.slice(0, cap) as T[];
    },
    ready: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] =>
      rows.filter(r => r.status === 'open' && matches(r, f)) as T[],
    deps: <T = TaskDepEdge>(ids: string[]): T[] =>
      edges.filter(e => ids.includes(e.issue_id) || ids.includes(e.depends_on_id)) as T[],
    link: (from: string, to: string, rel?: string): void => {
      writes.push(`link ${from} ${rel ?? 'related'} ${to}`);
      edges.push({ issue_id: from, depends_on_id: to, type: rel ?? 'related' });
    },
    close: (id: string, reason?: string): void => {
      if (id === failure.closeOn) {
        throw Object.assign(new Error(`bd close ${id} failed (1)`), {
          stderr: 'backend refused the close with stderr detail',
        });
      }
      const blockers = edges
        .filter(e => e.type === 'blocked' && e.issue_id === id)
        .map(e => rows.find(x => x.id === e.depends_on_id))
        .filter((x): x is TaskRow => x !== undefined && x.status !== 'closed')
        .map(x => x.id);
      if (blockers.length > 0) {
        throw Object.assign(new Error(`bd close ${id} failed (1)`), {
          stderr: `cannot close blocked issue: ${id} is blocked by [${blockers.join(', ')}]`,
        });
      }
      writes.push(`close ${id}`);
      const r = rows.find(x => x.id === id);
      if (r !== undefined) {
        r.status = 'closed';
        r.close_reason = reason;
      }
    },
    forceClose: (id: string, reason?: string): void => {
      if (id === failure.closeOn) {
        throw Object.assign(new Error(`bd close ${id} failed (1)`), {
          stderr: 'backend refused the close with stderr detail',
        });
      }
      writes.push(`force-close ${id}`);
      const r = rows.find(x => x.id === id);
      if (r !== undefined) {
        r.status = 'closed';
        r.close_reason = reason;
      }
    },
  };
}

interface SliceSeed {
  key: string;
  id: string;
  blocked_by?: string[];
}

const slice = (seed: SliceSeed): InceptSlice => ({
  key: seed.key,
  id: seed.id,
  title: `slice ${seed.key}`,
  requirements: ['R6'],
  blocked_by: seed.blocked_by ?? [],
  created: true,
});

const SLICES = [
  slice({ key: 'S1', id: 'bro-1' }),
  slice({ key: 'S2', id: 'bro-2', blocked_by: ['bro-1'] }),
];

/** The run's own slice beads plus the open backlog. */
const seedRows = (): TaskRow[] => [
  row('bro-1', { title: 'ship triage duplicates', labels: [`ship:${RUN}`] }),
  row('bro-2', { title: 'ship triage conflict probe', labels: [`ship:${RUN}`] }),
  row('bro-7', { title: 'triage duplicates against the backlog' }),
  row('bro-9', { title: 'unrelated pipeline work' }),
];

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

interface Over {
  dup?: Record<string, JudgeAnswer>;
  low?: string[];
  paths?: Record<string, string[]>;
  prs?: OpenPr[];
  claims?: LiveClaim[];
  rows?: TaskRow[];
  edges?: TaskDepEdge[];
  failCloseOn?: string;
  ctx?: Record<string, unknown>;
}

const harness = (over: Over = {}) => {
  const tasks = memoryTasks(over.rows ?? seedRows(), over.edges ?? [], over.failCloseOn);
  const j = judge(over.dup ?? { dup_of: choice('none') }, over.low ?? []);
  const answers: unknown[] = [];
  const state = { claims: over.claims ?? [], prs: over.prs ?? [] };
  const claimQueries: string[][] = [];
  const stage = triageStage({
    tasks: () => tasks,
    duplicateOf: judgeDuplicates(j.facade),
    paths: (_c, s) => over.paths?.[s.key] ?? [],
    openPrs: () => state.prs,
    claims: (_c, paths) => {
      claimQueries.push([...paths]);
      return state.claims.filter(c => pathsOverlap(paths, [c.resource]));
    },
    answers: feedOf(answers),
  });
  const opts = (journal: PipelineJournal) => ({
    engines: { triage: stage },
    journal,
    runId: journal.runId,
    formulaSha: 'f00d',
    customer: CUSTOMER,
    ctx: over.ctx ?? { incept: { slices: SLICES } },
  });
  return {
    tasks,
    judge: j,
    answers,
    state,
    claimQueries,
    stage,
    run: (jr: PipelineJournal) => runPipeline(MOLECULE, ITEM, opts(jr)),
    resume: (jr: PipelineJournal) => resumePipeline(MOLECULE, ITEM, jr, opts(jr)),
    answer: (picks: Record<string, string>) =>
      answers.push({ kind: 'answer', item: ITEM, answers: picks }),
  };
};

const payloadOf = (ctx: Record<string, unknown>): TriagePayload => ctx.triage as TriagePayload;

const callOf = (ctx: Record<string, unknown>, runId = RUN): StageCall => ({
  runId,
  item: ITEM,
  stage: MOLECULE.stages[0] as StageCall['stage'],
  attempt: 1,
  ctx,
  journal: memoryJournal(runId),
});

const optionIds = (p: TriagePayload, qid: string): string[] =>
  (p.questions ?? []).find(q => q.id === qid)?.options.map(o => o.id) ?? [];

describe('triage — clear (BRO-21 S5, R6)', () => {
  test('no duplicate and no overlap → clear; the slices pass through', async () => {
    const h = harness();
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'clear');
    const p = payloadOf(r.ctx);
    assert.deepEqual(p.slices, SLICES);
    assert.deepEqual(p.questions, undefined);
    assert.deepEqual(h.tasks.writes, []);
  });

  test('dedup is classify’s dup_of choice over the open backlog, the run’s own beads excluded', async () => {
    const h = harness();
    await h.run(memoryJournal(RUN));
    assert.equal(h.judge.calls.length, 2);
    const asked = h.judge.calls[0]?.questions.dup_of;
    assert.equal(asked?.type, 'choice');
    const criteria = Object.keys((asked as { criteria: Record<string, string> }).criteria);
    assert.deepEqual(criteria.sort(), ['bro-7', 'bro-9', 'none']);
  });

  test('the run item and beads the intent names are never offered as duplicate peers', async () => {
    const rows = [
      ...seedRows(),
      row(ITEM, { title: 'ship triage duplicates' }),
      row('ship-9', { title: 'the bead this free-text run ships' }),
      row('ship-9-alpha', { title: 'a hyphenated bead this free-text run ships' }),
    ];
    const h = harness({
      rows,
      ctx: {
        intent: 'Fix ship-9 and ship-9-alpha: triage duplicate self-match',
        incept: { slices: SLICES },
      },
    });
    await h.run(memoryJournal(RUN));
    const offered = h.judge.calls.flatMap(c =>
      Object.keys((c.questions.dup_of as { criteria: Record<string, string> }).criteria)
    );
    assert.ok(!offered.includes(ITEM), 'the run item is the work itself');
    assert.ok(!offered.includes('ship-9'), 'the bead the intent ships is the work itself');
    assert.ok(
      !offered.includes('ship-9-alpha'),
      'a hyphenated bead the intent ships is the work itself'
    );
    assert.ok(offered.includes('bro-7'), 'foreign backlog work stays a peer');
  });

  test('run-labelled rows cannot starve foreign backlog peers out of the candidate cap', async () => {
    const crowd = Array.from({ length: 24 }, (_, i) =>
      row(`bro-c${i}`, { title: 'ship triage crowd', labels: [`ship:${RUN}`] })
    );
    const h = harness({ rows: [...seedRows(), ...crowd] });
    await h.run(memoryJournal(RUN));
    const offered = h.judge.calls.flatMap(c =>
      Object.keys((c.questions.dup_of as { criteria: Record<string, string> }).criteria)
    );
    assert.ok(offered.includes('bro-7'), 'foreign backlog work survives the peer cap');
    assert.ok(!offered.includes('bro-c0'), 'same-run rows are excluded before the cap');
  });
});

describe('triage — duplicates (§Failure: ask link-and-close · proceed · judge)', () => {
  const dupS1 = (): Over => ({ dup: { dup_of: choice('bro-7') } });

  test('a seeded duplicate parks with the link/proceed choices; nothing is written', async () => {
    const h = harness(dupS1());
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'duplicate');
    const p = payloadOf(r.ctx);
    assert.deepEqual(optionIds(p, duplicateQuestionId('S1')), ['link', 'proceed', 'judge']);
    assert.ok(p.duplicates.some(d => d.slice === 'S1' && d.dupOf === 'bro-7'));
    assert.deepEqual(h.tasks.writes, []);
  });

  test('`link` closes the new bead as a duplicate of the backlog bead → clear', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'proceed' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    const p = payloadOf(r.ctx);
    assert.deepEqual(h.tasks.writes, ['link bro-1 duplicates bro-7', 'close bro-1']);
    assert.deepEqual(
      p.slices.map(s => s.key),
      ['S2']
    );
    assert.deepEqual(p.closed, [{ key: 'S1', id: 'bro-1', dupOf: 'bro-7' }]);
    assert.equal(p.decisions.length, 2);
  });

  test('`proceed` keeps both beads → clear, nothing written', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'proceed', [duplicateQuestionId('S2')]: 'proceed' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(h.tasks.writes, []);
    assert.equal(payloadOf(r.ctx).slices.length, 2);
  });

  test('linking every slice settles terminal superseded — never clear with zero slices', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'link' });
    const r = await h.resume(j);
    assert.equal(r.outcome, 'close');
    assert.equal(r.verdict, 'superseded');
    const p = payloadOf(r.ctx);
    assert.equal(p.verdict, 'superseded');
    assert.deepEqual(p.slices, []);
    assert.deepEqual(
      p.closed.map(c => c.key),
      ['S1', 'S2']
    );
    assert.ok(p.closed.every(c => c.dupOf === 'bro-7'));
  });

  test('a closure triage did not duplicate-link never settles superseded', async () => {
    const rows = seedRows().map(r => (r.id === 'bro-1' ? { ...r, status: 'closed' } : r));
    const h = harness({ ...dupS1(), rows });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S2')]: 'link' });
    const r = await h.resume(j);
    assert.equal(r.outcome, 'abandon');
    assert.equal(r.verdict, 'abandon');
    const p = payloadOf(r.ctx);
    assert.equal(p.verdict, 'abandon');
    assert.match(p.reason ?? '', /without a triage duplicate settle/);
    assert.deepEqual(p.slices, []);
    assert.deepEqual(p.closed.find(c => c.key === 'S1')?.dupOf, undefined);
    assert.equal(p.closed.find(c => c.key === 'S2')?.dupOf, 'bro-7');
  });

  test('a partial answer stays parked on the unanswered question', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'duplicate');
    assert.deepEqual(
      payloadOf(r.ctx).questions?.map(q => q.id),
      [duplicateQuestionId('S2')]
    );
    assert.deepEqual(h.tasks.writes, []);
  });

  test('a low-confidence dup_of is no duplicate — classify’s rule', async () => {
    const h = harness({ dup: { dup_of: choice('bro-7', 0.3) }, low: ['dup_of'] });
    assert.equal((await h.run(memoryJournal(RUN))).verdict, 'clear');
  });

  test('applying `link` is idempotent — an existing edge and a closed bead are not rewritten', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    await h.run(j);
    h.tasks.link('bro-1', 'bro-7', 'duplicates');
    h.tasks.close('bro-1');
    h.tasks.writes.length = 0;
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'proceed' });
    assert.equal((await h.resume(j)).verdict, 'clear');
    assert.deepEqual(h.tasks.writes, []);
  });

  test('link-and-close of a blocked chain closes blockers first — every bead closes', async () => {
    const chain = [
      slice({ key: 'S1', id: 'bro-1', blocked_by: ['bro-2'] }),
      slice({ key: 'S2', id: 'bro-2' }),
    ];
    const edges = [{ issue_id: 'bro-1', depends_on_id: 'bro-2', type: 'blocked' }];
    const h = harness({ ...dupS1(), edges, ctx: { incept: { slices: chain } } });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'link' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'superseded');
    assert.deepEqual(h.tasks.writes, [
      'link bro-2 duplicates bro-7',
      'close bro-2',
      'link bro-1 duplicates bro-7',
      'close bro-1',
    ]);
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-1')?.status, 'closed');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-2')?.status, 'closed');
  });

  test('link-and-close of a mid-chain duplicate closes even when its surviving blocker stays open', async () => {
    const chain = [
      slice({ key: 'S2', id: 'bro-2' }),
      slice({ key: 'S3', id: 'bro-3', blocked_by: ['bro-2'] }),
    ];
    const rows = [...seedRows(), row('bro-3', { labels: [`ship:${RUN}`] })];
    const edges = [{ issue_id: 'bro-3', depends_on_id: 'bro-2', type: 'blocked' }];
    const h = harness({ ...dupS1(), rows, edges, ctx: { incept: { slices: chain } } });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S2')]: 'proceed', [duplicateQuestionId('S3')]: 'link' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(h.tasks.writes, ['link bro-3 duplicates bro-7', 'force-close bro-3']);
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-3')?.status, 'closed');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-2')?.status, 'open');
  });

  test('a settle write failure parks a retry/abandon question instead of a terminal alert', async () => {
    const h = harness({ ...dupS1(), failCloseOn: 'bro-1' });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'proceed' });
    const failed = await h.resume(j);
    assert.equal(failed.outcome, 'park');
    assert.equal(failed.alert, undefined);
    assert.equal(failed.verdict, 'duplicate');
    const p = payloadOf(failed.ctx);
    const q = p.questions?.find(x => x.id === 'triage-settle-write');
    assert.ok(q, 'the customer sees the settle repair question');
    assert.deepEqual(
      q.options.map(o => o.id),
      ['retry', 'abandon', 'judge']
    );
    assert.match(p.settle_failure ?? '', /stderr detail/);

    h.tasks.failure.closeOn = undefined;
    h.answer({ 'triage-settle-write': 'retry' });
    const resumed = await h.resume(j);
    assert.equal(resumed.verdict, 'clear');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-1')?.status, 'closed');
  });

  test('choosing abandon closes every still-open slice bead — a terminal run leaves no open work', async () => {
    const h = harness({ ...dupS1(), failCloseOn: 'bro-1' });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'proceed' });
    const failed = await h.resume(j);
    assert.equal(failed.outcome, 'park');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-2')?.status, 'open');

    h.tasks.failure.closeOn = undefined; // the backend is repaired
    h.answer({ 'triage-settle-write': 'abandon' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'abandon');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-1')?.status, 'closed');
    assert.equal(h.tasks.rows.find(x => x.id === 'bro-2')?.status, 'closed');
    const p = payloadOf(r.ctx);
    assert.deepEqual(
      p.closed.map(c => c.id).sort(),
      ['bro-1', 'bro-2'],
      'the payload reports the closures the abandon effected'
    );
    assert.deepEqual(p.slices, []);
  });

  test('a partial duplicate settle resumes from journaled decisions without re-answering', async () => {
    const h = harness({ ...dupS1(), failCloseOn: 'bro-2' });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'link' });
    const failed = await h.resume(j);
    assert.equal(failed.alert, undefined);
    assert.equal(failed.verdict, 'duplicate');
    assert.deepEqual(h.tasks.writes, [
      'link bro-1 duplicates bro-7',
      'close bro-1',
      'link bro-2 duplicates bro-7',
    ]);
    assert.ok(j.rows().some(r => r.observe === 'triage-decision'));

    h.tasks.failure.closeOn = undefined;
    h.answer({ 'triage-settle-write': 'retry' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'superseded');
    assert.deepEqual(h.tasks.writes.slice(3), ['close bro-2']);
    assert.equal(payloadOf(r.ctx).decisions.length, 3);
    assert.ok(payloadOf(r.ctx).decisions.some(a => a.question === 'triage-settle-write'));
  });

  interface ForeignRow {
    question: string;
    runId: string;
    item: string;
  }

  const foreignDecision = (ns: ForeignRow): JournalRow => ({
    run_id: ns.runId,
    item: ns.item,
    seq: 1,
    stage: 'triage',
    intent: 'triage',
    attempt: 1,
    formula_sha: 'f00d',
    ts: new Date().toISOString(),
    observe: 'triage-decision',
    payload: {
      decision: { question: ns.question, option: 'link', label: 'link', decided_by: 'customer' },
    },
  });

  test('a journaled decision from another run or item never suppresses this run’s question', async () => {
    const h = harness(dupS1());
    const j = memoryJournal(RUN);
    // A shared/injected journal may carry rows for other run ids AND
    // items (runner recordsOf applies the same namespace rule) — a
    // foreign `link` decision must never authorize this run's writes.
    j.append(
      foreignDecision({ question: duplicateQuestionId('S1'), runId: 'other-run', item: ITEM })
    );
    j.append(
      foreignDecision({
        question: duplicateQuestionId('S2'),
        runId: 'other-run',
        item: 'other-item',
      })
    );
    const r = await h.run(j);
    assert.equal(r.verdict, 'duplicate', 'both questions are still asked');
    assert.deepEqual(h.tasks.writes, [], 'no foreign decision authorizes a close');
    const ids = payloadOf(r.ctx).questions?.map(q => q.id) ?? [];
    assert.ok(ids.includes(duplicateQuestionId('S1')));
    assert.ok(ids.includes(duplicateQuestionId('S2')));
  });

  test('decision rows are stamped with this run’s namespace, never a foreign intent row’s', async () => {
    const h = harness(dupS1());
    const first = await h.run(memoryJournal(RUN));
    const parked = payloadOf(first.ctx);
    // Direct stage invocation over a journal whose ONLY pending intent
    // row belongs to another run — the observation base must ignore it.
    const j = memoryJournal(RUN);
    j.append({
      run_id: 'other-run',
      item: ITEM,
      seq: 9,
      stage: 'triage',
      intent: 'triage',
      attempt: 1,
      formula_sha: 'f00d',
      ts: new Date().toISOString(),
    });
    h.answer({ [duplicateQuestionId('S1')]: 'link', [duplicateQuestionId('S2')]: 'proceed' });
    const ctx = { incept: { slices: SLICES }, triage: parked };
    const out = await h.stage.invoke({ ...callOf(ctx), journal: j });
    const settled = typeof out === 'object' && 'verdict' in out ? out.verdict : undefined;
    assert.equal(settled, 'clear', 'the settle consumed the answers');
    const stamps = j.rows().filter(r => r.observe === 'triage-decision');
    assert.ok(stamps.length > 0, 'the settle journaled its consumed decisions');
    assert.ok(
      stamps.every(r => r.run_id === RUN && r.item === ITEM),
      'no decision row inherits the foreign intent row’s namespace'
    );
  });
});

describe('triage — the static conflict probe (§Failure: propose a blocks edge or ask)', () => {
  const PR: OpenPr = {
    ref: 'https://github.com/o/r/pull/9',
    files: ['packages/pipeline/src/stages/triage.ts'],
    bead: 'bro-9',
  };

  test('overlapping paths with an open PR propose a `blocks` edge and park', async () => {
    const h = harness({ paths: { S2: ['packages/pipeline/src/stages/'] }, prs: [PR] });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'conflict');
    const p = payloadOf(r.ctx);
    const c = p.conflicts.find(x => x.slice === 'S2');
    assert.deepEqual(c?.proposed, [{ from: 'bro-2', to: 'bro-9', rel: 'blocked' }]);
    assert.deepEqual(c?.hits, [
      {
        kind: 'pr',
        ref: PR.ref,
        bead: 'bro-9',
        paths: ['packages/pipeline/src/stages/triage.ts'],
      },
    ]);
    const q = p.questions?.find(x => x.id === conflictQuestionId('S2'));
    assert.deepEqual(
      q?.options.map(o => o.id),
      ['serialize', 'proceed', 'judge']
    );
    assert.equal(q?.default, 'serialize');
    assert.deepEqual(h.tasks.writes, []);
  });

  test('a generic docs ownership entry does not conflict with unrelated docs PRs', async () => {
    const docsPr: OpenPr = {
      ref: 'https://github.com/o/r/pull/1038',
      files: ['docs/pi-plugin-spec.md'],
      bead: 'bro-9',
    };
    const h = harness({ paths: { S2: ['docs'] }, prs: [docsPr] });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(payloadOf(r.ctx).conflicts, []);
  });

  test('`serialize` writes the proposed edge and the slice waits on it → clear', async () => {
    const h = harness({ paths: { S2: ['packages/pipeline/src/stages/'] }, prs: [PR] });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [conflictQuestionId('S2')]: 'serialize' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(h.tasks.writes, ['link bro-2 blocked bro-9']);
    const s2 = payloadOf(r.ctx).slices.find(s => s.key === 'S2');
    assert.deepEqual(s2?.blocked_by, ['bro-1', 'bro-9']);
  });

  test('`proceed` develops in parallel — no edge', async () => {
    const h = harness({ paths: { S2: ['packages/pipeline/src/stages/'] }, prs: [PR] });
    const j = memoryJournal(RUN);
    await h.run(j);
    h.answer({ [conflictQuestionId('S2')]: 'proceed' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(h.tasks.writes, []);
  });

  test('a live claim with no bead asks recheck/proceed; a recheck after release clears', async () => {
    const claim: LiveClaim = { resource: 'packages/cli/src/', holder: 'host:sid-2' };
    const h = harness({ paths: { S1: ['packages/cli/src/commands/ship.ts'] }, claims: [claim] });
    const j = memoryJournal(RUN);
    const first = await h.run(j);
    assert.equal(first.verdict, 'conflict');
    const p = payloadOf(first.ctx);
    assert.deepEqual(optionIds(p, conflictQuestionId('S1')), ['recheck', 'proceed', 'judge']);
    assert.deepEqual(p.conflicts[0]?.proposed, []);
    assert.equal(p.conflicts[0]?.hits[0]?.holder, 'host:sid-2');
    h.answer({ [conflictQuestionId('S1')]: 'recheck' });
    const still = await h.resume(j);
    assert.equal(still.verdict, 'conflict', 'the claim is still live — asked again');
    h.state.claims = [];
    h.answer({ [conflictQuestionId('S1')]: 'recheck' });
    const r = await h.resume(j);
    assert.equal(r.verdict, 'clear');
    assert.deepEqual(payloadOf(r.ctx).decisions, []);
  });

  test('the run’s own beads are never a conflict', async () => {
    const own: OpenPr = { ref: 'pr/1', files: ['specs/BRO-21-ship.spec.md'], bead: 'bro-1' };
    const h = harness({ paths: { S2: ['specs/'] }, prs: [own] });
    assert.equal((await h.run(memoryJournal(RUN))).verdict, 'clear');
  });

  test('a duplicate outranks a conflict in the park verdict; both are asked', async () => {
    const h = harness({
      dup: { dup_of: choice('bro-7') },
      paths: { S2: ['packages/pipeline/src/stages/'] },
      prs: [PR],
    });
    const r = await h.run(memoryJournal(RUN));
    assert.equal(r.verdict, 'duplicate');
    const ids = payloadOf(r.ctx).questions?.map(q => q.id) ?? [];
    assert.ok(ids.includes(conflictQuestionId('S2')));
  });

  test('the claim probe is asked with each slice’s declared paths', async () => {
    const h = harness({ paths: { S1: ['a/b.ts'], S2: ['c/'] } });
    await h.run(memoryJournal(RUN));
    assert.deepEqual(h.claimQueries, [['a/b.ts'], ['c/']]);
  });
});

describe('triage — path overlap is segment-aware', () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ['packages/cli/src/a.ts', 'packages/cli/src/a.ts', true],
    ['packages/cli/', 'packages/cli/src/a.ts', true],
    ['packages/cli', 'packages/cli/src/a.ts', true],
    ['packages/cli', 'packages/cli2/a.ts', false],
    ['packages/cli/src/a.ts', 'packages/cli/', true],
    ['a.ts', 'b.ts', false],
  ];
  for (const [a, b, want] of cases) {
    test(`${a} ∩ ${b} → ${want}`, () => {
      assert.equal(pathsOverlap([a], [b]), want);
    });
  }
});

describe('triage — ownership pathspecs keep exact scope exact', () => {
  const cases: readonly (readonly [string, string, boolean])[] = [
    ['docs', 'docs/pi-plugin-spec.md', false],
    ['documentation', 'documentation/gascity-ownership.md', false],
    ['docs', 'docs', true],
    ['docs/', 'docs/pi-plugin-spec.md', true],
    ['site/content/docs/commands/merge.md', 'site/content/docs/commands/merge.md', true],
    ['site/content/docs/commands/merge.md', 'site/content/docs/commands/meta.json', false],
    ['packages/**', 'packages/pipeline/src/stages/triage.ts', true],
    ['packages/*/src', 'packages/pipeline/src', true],
    ['packages/*/src', 'packages/pipeline/src/triage.ts', false],
  ];
  for (const [owns, file, want] of cases) {
    test(`${owns} owns ${file} → ${want}`, () => {
      assert.equal(ownedPathsOverlap([owns], [file]), want);
    });
  }
});

describe('triage — invalid input fails loud', () => {
  test('a malformed run is refused before any probe or write', async () => {
    const cases: [string, Record<string, unknown>, string?][] = [
      ['no incept payload', {}],
      ['slices not an array', { incept: { slices: 'S1' } }],
      ['slice without id', { incept: { slices: [{ key: 'S1', title: 't' }] } }],
      ['empty slice list', { incept: { slices: [] } }],
      ['slice bead missing', { incept: { slices: [slice({ key: 'S1', id: 'bro-404' })] } }],
      ['unsafe run id', { incept: { slices: SLICES } }, 'a,b'],
    ];
    for (const [name, ctx, runId] of cases) {
      const h = harness();
      await assert.rejects(async () => h.stage.invoke(callOf(ctx, runId)), TriageError, name);
      assert.equal(h.judge.calls.length, 0, name);
      assert.deepEqual(h.tasks.writes, [], name);
    }
  });

  test('a slice path outside the repo is refused', async () => {
    for (const bad of ['/etc/passwd', '\\srv\\x', 'C:/x', '../x', 'a/../../b', '']) {
      const h = harness({ paths: { S1: [bad] } });
      await assert.rejects(
        async () => h.stage.invoke(callOf({ incept: { slices: SLICES } })),
        TriageError,
        bad
      );
    }
  });
});
