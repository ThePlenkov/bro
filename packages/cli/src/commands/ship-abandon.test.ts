/**
 * `bro ship abandon <run> --reason <text>` (specs/BRO-21-ship.spec.md
 * S7). AC: abandon closes only `ship:<run>` work and keeps unmerged
 * branches (R10) — the open PR closes without a branch delete, a merged
 * PR stays merged, foreign beads are untouched, and the run is
 * journaled terminal so no wake resumes it.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { PrMeta, PrTarget, TaskDepEdge, TaskFilter, TaskRow } from '@broject/core';
import {
  type AbandonPrs,
  appendJournalRow,
  type JournalRow,
  type PrRef,
  pipelineJournalPath,
  readJournalFile,
  SHIP_ABANDONED_ALERT,
} from '@broject/pipeline';
import { type AbandonCliDeps, runShipAbandon } from './ship-abandon.ts';
import { hostAbandonPrs } from './ship-observe.ts';
import { shipRoot } from './ship-store.ts';

const RUN = 'run-s7';
const CHILD = 'run-s7.S1.abc123def456';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ship-abandon-'));
  execFileSync('git', ['init', '-q', dir]);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const jrow = (runId: string, seq: number, over: Partial<JournalRow>): JournalRow => ({
  run_id: runId,
  item: 'bro-l42lx',
  seq,
  stage: 'develop',
  intent: 'spawn',
  attempt: 1,
  formula_sha: 'f00d',
  ts: '2026-01-01T00:00:00.000Z',
  ...over,
});

const journalOf = (runId: string): string => {
  const p = pipelineJournalPath({ dir, runId });
  assert.ok(p !== null);
  return p;
};

/** Parent drafted spec PR 5, fanned out child CHILD that opened PR 6;
 *  PR 4 (an earlier slice) already merged. */
const seedJournals = (): void => {
  appendJournalRow(
    journalOf(RUN),
    jrow(RUN, 1, { stage: 'spec', intent: 'spec', verdict: 'drafted', payload: { pr: 5 } })
  );
  appendJournalRow(
    journalOf(RUN),
    jrow(RUN, 2, {
      verdict: 'partial',
      payload: { slices: [{ key: 'S1', id: 'bro-1', run: CHILD }] },
    })
  );
  appendJournalRow(
    journalOf(CHILD),
    jrow(CHILD, 1, { stage: 'merge', intent: 'gate', verdict: 'merged', payload: { pr: 4 } })
  );
  appendJournalRow(
    journalOf(CHILD),
    jrow(CHILD, 2, { stage: 'merge', intent: 'gate', payload: { pr: 6 } })
  );
};

const harness = () => {
  const rows: TaskRow[] = [
    { id: 'bro-1', status: 'open', labels: [`ship:${RUN}`] },
    { id: 'bro-2', status: 'in_progress', labels: [`ship:${RUN}`, 'regression'] },
    { id: 'bro-8', status: 'open', labels: ['ship:someone-else'] },
    { id: 'bro-9', status: 'open' },
  ];
  const states = new Map<string, { state: 'OPEN' | 'MERGED' | 'CLOSED'; branch: string }>([
    ['4', { state: 'MERGED', branch: 'slice-s0' }],
    ['5', { state: 'OPEN', branch: 'spec/bro-21' }],
    ['6', { state: 'OPEN', branch: 'slice-s1' }],
  ]);
  const closedPrs: string[] = [];
  const prs: AbandonPrs = {
    state: (ref: PrRef) => states.get(String(ref)),
    close: (ref: PrRef) => {
      closedPrs.push(String(ref));
    },
  };
  const out: string[] = [];
  const log: string[] = [];
  const deps: AbandonCliDeps = {
    dir,
    tasks: {
      list: <T extends TaskRow = TaskRow>(f?: TaskFilter): T[] =>
        rows.filter(r => (f?.labels ?? []).every(l => r.labels?.includes(l))) as T[],
      deps: <T = TaskDepEdge>(): T[] => [] as T[],
      close: (id: string, reason?: string) => {
        const r = rows.find(x => x.id === id);
        if (r !== undefined) Object.assign(r, { status: 'closed', close_reason: reason });
      },
    },
    prs,
    now: () => Date.parse('2026-02-01T00:00:00.000Z'),
    out: l => out.push(l),
    log: l => log.push(l),
  };
  return { rows, closedPrs, out, log, deps };
};

const usageCode = (err: unknown): boolean => (err as { code?: number }).code === 2;

describe('bro ship abandon (BRO-21 S7, R10)', () => {
  test('closes only ship:<run> work, closes open PRs, keeps their branches', async () => {
    seedJournals();
    const h = harness();
    const report = await runShipAbandon([RUN, '--reason', 'customer withdrew', '--json'], h.deps);
    assert.deepEqual(report.closed, ['bro-1', 'bro-2']);
    assert.equal(h.rows.find(r => r.id === 'bro-8')?.status, 'open');
    assert.equal(h.rows.find(r => r.id === 'bro-9')?.status, 'open');
    assert.deepEqual(h.closedPrs.sort(), ['5', '6']);
    assert.deepEqual(report.branches.sort(), ['slice-s1', 'spec/bro-21']);
    assert.deepEqual(report.prs.find(p => p.ref === 4)?.action, 'kept-merged');
    assert.equal(report.spec, 'draft');
    const line = JSON.parse(h.out[0] ?? '{}') as { verdict: string; closed: string[] };
    assert.equal(line.verdict, 'abandoned');
  });

  test('journals a terminal abandon alert on the run and its children', async () => {
    seedJournals();
    await runShipAbandon([RUN, '--reason=stop'], harness().deps);
    for (const runId of [RUN, CHILD]) {
      const tail = readJournalFile(journalOf(runId)).at(-1);
      assert.equal(tail?.alert, SHIP_ABANDONED_ALERT, runId);
      assert.match(tail?.detail ?? '', /stop/);
    }
    const root = shipRoot(dir);
    assert.ok(root !== null);
    const rec = JSON.parse(readFileSync(join(root, RUN, 'abandon.json'), 'utf8')) as {
      reason: string;
    };
    assert.equal(rec.reason, 'stop');
  });

  test('a fanout child is terminal even when the parent parked before journaling its payload', async () => {
    appendJournalRow(
      journalOf(RUN),
      jrow(RUN, 1, { stage: 'develop', intent: 'spawn' }) // pending fanout: no slices payload yet
    );
    appendJournalRow(
      journalOf(CHILD),
      jrow(CHILD, 1, { stage: 'merge', intent: 'gate', payload: { pr: 6 } })
    );
    const h = harness();
    await runShipAbandon([RUN, '--reason=stop'], h.deps);
    const tail = readJournalFile(journalOf(CHILD)).at(-1);
    assert.equal(tail?.alert, SHIP_ABANDONED_ALERT);
    assert.deepEqual(h.closedPrs, ['6']);
  });

  test('a re-run is idempotent — nothing left to close, one alert per run', async () => {
    seedJournals();
    const h = harness();
    await runShipAbandon([RUN, '--reason', 'stop'], h.deps);
    const again = await runShipAbandon([RUN, '--reason', 'stop'], h.deps);
    assert.deepEqual(again.closed, []);
    const alerts = readJournalFile(journalOf(RUN)).filter(r => r.alert === SHIP_ABANDONED_ALERT);
    assert.equal(alerts.length, 1);
  });

  test('usage: --reason is required, one run id, no unknown flags', async () => {
    const h = harness();
    await assert.rejects(runShipAbandon([RUN], h.deps), usageCode);
    await assert.rejects(runShipAbandon([RUN, '--reason'], h.deps), usageCode);
    await assert.rejects(runShipAbandon([RUN, '--reason', '  '], h.deps), usageCode);
    await assert.rejects(runShipAbandon(['--reason', 'x'], h.deps), usageCode);
    await assert.rejects(runShipAbandon([RUN, 'x', '--reason', 'y'], h.deps), usageCode);
    await assert.rejects(runShipAbandon([RUN, '--reason', 'y', '--force'], h.deps), usageCode);
    await assert.rejects(runShipAbandon(['../escape', '--reason', 'y'], h.deps), usageCode);
  });

  test('an unknown run fails loud — never an empty success', async () => {
    await assert.rejects(
      runShipAbandon(['no-such-run', '--reason', 'x'], harness().deps),
      /no ship run/
    );
  });
});

describe('hostAbandonPrs — the review-host PR surface', () => {
  const host = (states: Record<number, string>, closed?: PrTarget[]) => ({
    resolveRepo: () => 'o/r',
    parsePrRef: (): PrTarget | null => null,
    prMeta: (t: PrTarget) =>
      ({ state: states[t.pr] ?? 'weird', headRef: `b${t.pr}`, baseRef: 'main' }) as PrMeta,
    ...(closed !== undefined ? { closePr: (t: PrTarget) => closed.push(t) } : {}),
  });

  test('host states normalize onto the lifecycle; others are unresolved', () => {
    const prs = hostAbandonPrs(host({ 1: 'open', 2: 'MERGED' }));
    assert.deepEqual(prs.state(1), { state: 'OPEN', branch: 'b1' });
    assert.deepEqual(prs.state({ repo: 'x/y', number: 2 }), { state: 'MERGED', branch: 'b2' });
    assert.equal(prs.state(3), undefined, 'an unknown host state is not guessed');
    assert.equal(prs.state('not-a-pr'), undefined);
  });

  test('close targets the resolved PR; a host without closePr fails loud', () => {
    const closed: PrTarget[] = [];
    hostAbandonPrs(host({}, closed)).close('#7');
    assert.deepEqual(closed, [{ repo: 'o/r', pr: 7 }]);
    assert.throws(() => hostAbandonPrs(host({})).close(7), /cannot close/);
    assert.throws(() => hostAbandonPrs(host({}, closed)).close('nope'), /no PR target/);
  });
});
