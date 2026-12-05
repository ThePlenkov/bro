/**
 * compensation (specs/BRO-21-ship.spec.md §Failure and compensation,
 * S7) — `bro ship abandon` closes only the run's `ship:<run>` work,
 * closes open PRs without deleting their branches, and keeps merged
 * code; an abandoned slice's bead closes with the reason and its
 * requirement keeps a deferred bead (R10 — nothing drops silently).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TaskDepEdge, TaskFilter, TaskInput, TaskRow } from '@broject/core';
import type { JournalRow } from '../journal.ts';
import { row } from '../testkit.ts';
import {
  type AbandonPrs,
  abandonShipRun,
  abandonSlice,
  CompensationError,
  deferredLabel,
  type PrRef,
  runPrRefs,
  SHIP_ABANDONED_ALERT,
} from './compensation.ts';

const RUN = 'ship-run-1';

function openBlockers(
  rows: readonly TaskRow[],
  edges: readonly TaskDepEdge[],
  id: string
): string[] {
  return edges
    .filter(e => e.type === 'blocked' && e.issue_id === id)
    .map(e => rows.find(x => x.id === e.depends_on_id))
    .filter((x): x is TaskRow => x !== undefined && x.status !== 'closed')
    .map(x => x.id);
}

interface CloseRowInput {
  rows: TaskRow[];
  edges: readonly TaskDepEdge[];
  writes: string[];
  id: string;
  reason?: string;
}

function closeRow(input: CloseRowInput): void {
  const blockers = openBlockers(input.rows, input.edges, input.id);
  if (blockers.length > 0) {
    throw new Error(
      `cannot close blocked issue: ${input.id} is blocked by [${blockers.join(', ')}]`
    );
  }
  input.writes.push(`close ${input.id}`);
  const r = input.rows.find(x => x.id === input.id);
  if (r !== undefined) {
    r.status = 'closed';
    r.close_reason = input.reason;
  }
}

function memoryTasks(seed: TaskRow[], seedEdges: TaskDepEdge[] = []) {
  const rows = seed.map(r => ({ ...r }));
  const edges = seedEdges.map(e => ({ ...e }));
  const writes: string[] = [];
  const matches = (r: TaskRow, f?: TaskFilter): boolean =>
    (f?.status === undefined || r.status === f.status) &&
    (f?.labels ?? []).every(l => r.labels?.includes(l));
  return {
    rows,
    writes,
    get: <T extends TaskRow = TaskRow>(id: string): T | undefined =>
      rows.find(r => r.id === id) as T | undefined,
    list: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] =>
      rows.filter(r => matches(r, f)) as T[],
    deps: <T = TaskDepEdge>(ids: string[]): T[] =>
      edges.filter(e => ids.includes(e.issue_id) || ids.includes(e.depends_on_id)) as T[],
    create: <T extends TaskRow = TaskRow>(t: TaskInput): T => {
      const r = row(`bro-new${rows.length}`, {
        title: t.title,
        labels: t.labels ?? [],
        priority: t.priority,
      });
      rows.push(r);
      writes.push(`create ${r.id}`);
      return r as T;
    },
    close: (id: string, reason?: string): void => {
      closeRow({ rows, edges, writes, id, ...(reason === undefined ? {} : { reason }) });
    },
  };
}

type State = 'OPEN' | 'MERGED' | 'CLOSED';
function memoryPrs(states: Record<string, State>): AbandonPrs & { closed: string[] } {
  const closed: string[] = [];
  const key = (ref: PrRef): string => (typeof ref === 'object' ? JSON.stringify(ref) : String(ref));
  return {
    closed,
    state: (ref: PrRef) => {
      const s = states[key(ref)];
      return s === undefined ? undefined : { state: s, branch: `br-${key(ref)}` };
    },
    close: (ref: PrRef) => {
      closed.push(key(ref));
    },
  };
}

const label = `ship:${RUN}`;
const seed = (): TaskRow[] => [
  row('bro-1', { labels: [label] }),
  row('bro-2', { labels: [label, 'regression'] }),
  row('bro-3', { labels: [label], status: 'closed' }),
  row('bro-7', { labels: ['ship:other-run'] }),
  row('bro-9'),
];

describe('abandonShipRun (BRO-21 S7, R10)', () => {
  test('closes only the open ship:<run> beads, with the reason', async () => {
    const tasks = memoryTasks(seed());
    const r = await abandonShipRun(
      { run: RUN, reason: 'customer withdrew', prs: [] },
      { tasks, prs: memoryPrs({}) }
    );
    assert.deepEqual(r.closed, ['bro-1', 'bro-2']);
    assert.deepEqual(tasks.writes, ['close bro-1', 'close bro-2']);
    assert.match(tasks.rows[0]?.close_reason ?? '', /customer withdrew/);
    assert.equal(tasks.rows.find(x => x.id === 'bro-7')?.status, 'open');
    assert.equal(tasks.rows.find(x => x.id === 'bro-9')?.status, 'open');
    assert.equal(r.spec, 'draft');
  });

  test('a backend that ignores the label filter never closes foreign work', async () => {
    const tasks = memoryTasks(seed());
    const leaky = { ...tasks, list: <T extends TaskRow = TaskRow>(): T[] => tasks.rows as T[] };
    const r = await abandonShipRun(
      { run: RUN, reason: 'stop', prs: [] },
      { tasks: leaky, prs: memoryPrs({}) }
    );
    assert.deepEqual(r.closed, ['bro-1', 'bro-2']);
  });

  test('blocked ship beads close blockers first, even when listed leaf-first', async () => {
    const chain = [row('bro-2', { labels: [label] }), row('bro-1', { labels: [label] })];
    const edges = [{ issue_id: 'bro-2', depends_on_id: 'bro-1', type: 'blocked' }];
    const tasks = memoryTasks(chain, edges);
    const r = await abandonShipRun(
      { run: RUN, reason: 'stop', prs: [] },
      { tasks, prs: memoryPrs({}) }
    );
    assert.deepEqual(r.closed, ['bro-1', 'bro-2']);
    assert.deepEqual(tasks.writes, ['close bro-1', 'close bro-2']);
    assert.equal(tasks.rows.find(x => x.id === 'bro-2')?.status, 'closed');
  });

  test('a store without dependency reads still closes the run in input order', async () => {
    const base = memoryTasks(seed());
    const tasks = {
      ...base,
      deps: <T = TaskDepEdge>(): T[] => {
        throw new Error('gitlab tasks: deps not supported');
      },
    };
    const r = await abandonShipRun(
      { run: RUN, reason: 'stop', prs: [] },
      { tasks, prs: memoryPrs({}) }
    );
    assert.deepEqual(r.closed, ['bro-1', 'bro-2']);
    assert.deepEqual(base.writes, ['close bro-1', 'close bro-2']);
  });

  test('a dependency read failure other than capability absence still fails loud', async () => {
    const base = memoryTasks(seed());
    const tasks = {
      ...base,
      deps: <T = TaskDepEdge>(): T[] => {
        throw new Error('database unavailable');
      },
    };
    await assert.rejects(
      abandonShipRun({ run: RUN, reason: 'stop', prs: [] }, { tasks, prs: memoryPrs({}) }),
      /database unavailable/
    );
    assert.deepEqual(base.writes, []);
  });

  test('open PRs close (branch kept); merged PRs stay merged and are reported', async () => {
    const prs = memoryPrs({ '11': 'OPEN', '12': 'MERGED', '13': 'CLOSED' });
    const r = await abandonShipRun(
      { run: RUN, reason: 'stop', prs: [11, 12, 13, 11, 99] },
      { tasks: memoryTasks([]), prs }
    );
    assert.deepEqual(prs.closed, ['11']);
    assert.deepEqual(
      r.prs.map(p => [p.ref, p.action]),
      [
        [11, 'closed'],
        [12, 'kept-merged'],
        [13, 'already-closed'],
        [99, 'unresolved'],
      ]
    );
    assert.deepEqual(r.branches, ['br-11']);
  });

  test('a blank reason or an unsafe run id fails loud', async () => {
    const deps = { tasks: memoryTasks([]), prs: memoryPrs({}) };
    await assert.rejects(
      abandonShipRun({ run: RUN, reason: '  ', prs: [] }, deps),
      CompensationError
    );
    await assert.rejects(
      abandonShipRun({ run: 'a b', reason: 'x', prs: [] }, deps),
      CompensationError
    );
  });
});

const jr = (over: Partial<JournalRow>): JournalRow => ({
  formula_sha: 'f00d',
  ts: '2026-01-01T00:00:00.000Z',
  run_id: RUN,
  item: 'bro-l42lx',
  seq: 1,
  stage: 's',
  intent: 'verify',
  attempt: 1,
  ...over,
});

describe('runPrRefs', () => {
  test('collects every payload pr and the fanout child runs, deduped', () => {
    const r = runPrRefs([
      jr({ seq: 1, verdict: 'drafted', payload: { pr: 'https://h/o/r/pull/5' } }),
      jr({ seq: 2, verdict: 'merged', payload: { pr: 7 } }),
      jr({ seq: 3, verdict: 'merged', payload: { pr: 7 } }),
      jr({ seq: 4, verdict: 'x', admit: true, payload: { pr: 8 } }),
      jr({
        seq: 5,
        verdict: 'partial',
        payload: { slices: [{ key: 'S1', run: 'child-1' }, { key: 'S2' }] },
      }),
    ]);
    assert.deepEqual(r.prs, ['https://h/o/r/pull/5', 7]);
    assert.deepEqual(r.children, ['child-1']);
  });

  test('the abandon alert is a stable name', () => {
    assert.equal(SHIP_ABANDONED_ALERT, 'ship-abandoned');
  });
});

describe('abandonSlice (BRO-21 S7 — develop slice abandoned)', () => {
  const slice = { key: 'S2', id: 'bro-2', title: 'slice two', requirements: ['R6', 'R7'] };
  test('closes the slice bead with the reason and files one deferred bead', () => {
    const tasks = memoryTasks(seed());
    const a = abandonSlice(tasks, { run: RUN, slice, reason: 'customer: abandon slice' });
    assert.equal(a.closed, 'bro-2');
    assert.match(tasks.rows.find(x => x.id === 'bro-2')?.close_reason ?? '', /abandon slice/);
    const deferred = tasks.rows.find(x => x.id === a.deferred);
    assert.ok(deferred?.labels?.includes(deferredLabel(RUN, 'S2')));
    assert.ok(!deferred?.labels?.includes(label), 'deferred work outlives the run');
    const again = abandonSlice(tasks, { run: RUN, slice, reason: 'again' });
    assert.equal(again.deferred, a.deferred);
    assert.equal(again.closed, undefined);
    assert.equal(tasks.writes.filter(w => w.startsWith('create')).length, 1);
  });

  test('deferred labels are canonical — no bare-concat collisions', () => {
    assert.notEqual(deferredLabel('a.b', 'c'), deferredLabel('a', 'b.c'));
  });
});
