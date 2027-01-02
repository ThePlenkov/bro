/** Production act-gate wake/probe integration tests (bro-l42lx.25).
 *  Split from pipeline-run.test.ts: the run command's CLI surface and the
 *  merge gate's host/slot matrix are independent contracts, and keeping
 *  them apart keeps both files below the size budget. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
import {
  createCoordinateFacade,
  machineToken,
  projectId,
  registerConnector,
  unregisterConnector,
} from '@broject/core';
import {
  appendJournalRow,
  loadPipelineFormula,
  pipelineDir,
  readJournalFile,
} from '@broject/pipeline';
import { runPipelineCommand } from './pipeline.ts';
import { cleanEnv, exits } from './command-test-harness.ts';
import { hostFixture, insideAsync, writeHostState } from './testrepo.ts';

const MACHINE_IDENTITY = machineToken(hostname());

describe('bro pipeline wake — production act-gate PR probe (bro-l42lx.25)', () => {
  const PR_WAKE_FORMULA = `version = 1

[limits]
in_flight = 1

[[stages]]
name = "work"
engine = "fleet"
verdicts = ["done"]

[[stages]]
name = "merge"
engine = "act-gate"
verdicts = ["landed", "blocked", "dropped"]

[transitions]
work = { done = "merge" }
merge = { landed = "end", blocked = "work", dropped = "close" }
`;
  const TS = '2026-01-01T00:00:00.000Z';

  const seedPendingMerge = (main: string): { formula: string; journal: string } => {
    const formula = join(main, 'pr-wake-formula.toml');
    writeFileSync(formula, PR_WAKE_FORMULA);
    const sha = loadPipelineFormula(formula).sha;
    const plane = pipelineDir({ dir: main });
    assert.ok(plane !== null);
    mkdirSync(plane, { recursive: true });
    const journal = join(plane, 'run-pr.journal.jsonl');
    const row = {
      run_id: 'run-pr',
      item: 'fx-pr',
      stage: '',
      intent: '',
      seq: 0,
      attempt: 1,
      formula_sha: sha,
      ts: TS,
    };
    appendJournalRow(journal, {
      ...row,
      seq: 1,
      stage: 'work',
      intent: 'spawn',
      verdict: 'done',
      payload: { pr: 7 },
    });
    appendJournalRow(journal, { ...row, seq: 2, stage: 'merge', intent: 'gate' });
    return { formula, journal };
  };

  const wakeReport = async (formula: string): Promise<{ action?: string; detail?: string }> => {
    const r = await exits(() => runPipelineCommand(['wake', '--formula', formula, '--json']));
    assert.equal(r.code, -1, r.err.join('\n'));
    const report = JSON.parse(r.out.join('\n')) as {
      runs: Array<{ action?: string; detail?: string }>;
    };
    return report.runs[0] ?? {};
  };

  const registerWakeHost = async (
    main: string,
    act: Record<string, unknown> = {}
  ): Promise<() => void> => {
    type Connector = Parameters<typeof registerConnector>[0];
    const plugin = (await import(pathToFileURL(join(main, 'fakehost.ts')).href)) as {
      default: { connectors: Connector[] };
    };
    const source = plugin.default.connectors[0];
    assert.ok(source !== undefined);
    const connector = { ...source, name: 'pipewake-host' };
    registerConnector(connector);
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({
        connectors: { reviews: connector.name },
        act: { reviewSettleMinutes: 0, ...act },
      })
    );
    return () => unregisterConnector(connector.name);
  };

  type WakeJournalRow = ReturnType<typeof readJournalFile>[number];
  const mergeVerdictRow = (row: WakeJournalRow): boolean =>
    row.seq === 2 && row.stage === 'merge' && row.verdict !== undefined;

  const assertMergeLanding = (paths: { journal: string; hostState: string }): void => {
    const merge = readJournalFile(paths.journal).find(mergeVerdictRow);
    assert.ok(merge);
    assert.equal(merge.verdict, 'landed');
    const payload = merge.payload as Record<string, unknown>;
    assert.deepEqual(
      {
        pr: payload.pr,
        state: payload.state,
        headSha: payload.headSha,
        mergeSha: payload.mergeSha,
      },
      { pr: 7, state: 'MERGED', headSha: 'abc123', mergeSha: 'merge-abc123' }
    );
    const host = JSON.parse(readFileSync(paths.hostState, 'utf8')) as {
      events: Array<{ merge?: number }>;
      mergeOpts: Array<{ pr: number; opts: Record<string, unknown> }>;
    };
    assert.ok(
      host.events.some(e => e.merge === 7),
      'the green gate performed the merge'
    );
    assert.deepEqual(host.mergeOpts, [
      {
        pr: 7,
        opts: {
          method: 'squash',
          expectedHeadSha: 'abc123',
          deleteBranch: true,
          admin: false,
          autoMerge: 'never',
        },
      },
    ]);
  };

  const writeCachedOpenState = (main: string): string => {
    const dir = join(main, '.git', 'bro', 'act-state');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'o%2Fr-7.json');
    writeFileSync(
      file,
      JSON.stringify({
        fetchedAt: Date.now(),
        state: {
          pr: 7,
          url: 'https://example.test/o/r/pull/7',
          headSha: 'abc123',
          headRef: 'loop/fx-a',
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          mergeState: 'CLEAN',
          openThreads: 0,
          threads: [],
          reopenedThreads: [],
          ciPending: 0,
          ciFailing: 0,
          reviewersPending: 0,
          reviewersFailing: 0,
          sastPending: 0,
          sastUnknown: 0,
          fixRounds: 0,
          maxRounds: 3,
          docsOnly: false,
          alerts: [],
        },
      })
    );
    return file;
  };

  test('a pending merge intent waits while act is settling and resumes when settled', async () => {
    const fx = hostFixture('bro-pipe-wake-pr-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }],
            threads: [],
          });

          const waiting = await wakeReport(seeded.formula);
          assert.equal(waiting.action, 'waiting', JSON.stringify(waiting));
          assert.match(String(waiting.detail), /PR still settling/);
          assert.equal(readJournalFile(seeded.journal).length, 2, 'no blind resume row');

          writeHostState(fx.hostState, { checks: [], threads: [] });
          rmSync(join(fx.main, '.git', 'bro', 'act-state'), { recursive: true, force: true });
          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'woken');
          assertMergeLanding({ journal: seeded.journal, hostState: fx.hostState });
        })
      );
    } finally {
      unregister();
    }
  });

  test('gate drift inside the merge critical section refuses loudly instead of landing blind', async () => {
    const fx = hostFixture('bro-pipe-wake-merge-drift-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [],
            threads: [],
            readQueues: {
              meta: [{ headSha: 'abc123' }, { headSha: 'def456' }],
            },
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'failed', JSON.stringify(woken));
          assert.match(woken.detail ?? '', /gate state moved before the pinned merge/);
          assert.ok(
            readJournalFile(seeded.journal).every(
              row => !(row.stage === 'merge' && row.verdict === 'landed')
            ),
            'a moved head must never read as landed'
          );
          const host = JSON.parse(readFileSync(fx.hostState, 'utf8')) as {
            events?: Array<{ merge?: number }>;
          };
          assert.equal(host.events?.some(e => e.merge === 7) ?? false, false);
        })
      );
    } finally {
      unregister();
    }
  });

  test('a merge refusal fails the wake honestly and never journals landed for an open PR', async () => {
    const fx = hostFixture('bro-pipe-wake-merge-fail-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [],
            threads: [],
            mergeError: 'merge conflict: head moved under the gate',
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'failed', JSON.stringify(woken));
          assert.match(woken.detail ?? '', /merge conflict/);
          assert.ok(
            readJournalFile(seeded.journal).every(
              row => !(row.stage === 'merge' && row.verdict === 'landed')
            ),
            'a failed merge must never read as landed'
          );
          const host = JSON.parse(readFileSync(fx.hostState, 'utf8')) as {
            merges?: number;
            events?: Array<{ merge?: number }>;
            mergeOpts?: unknown[];
            mergeLog?: number[];
          };
          assert.equal(host.merges ?? 0, 0);
          assert.equal(host.events?.some(e => e.merge === 7) ?? false, false);
          assert.equal(host.mergeOpts?.length ?? 0, 0);
          assert.equal(host.mergeLog?.length ?? 0, 0);
        })
      );
    } finally {
      unregister();
    }
  });

  test('an unknown host lifecycle fails loud instead of normalizing to OPEN', async () => {
    const fx = hostFixture('bro-pipe-wake-unknown-state-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'UNKNOWN',
            checks: [],
            threads: [],
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'failed', JSON.stringify(woken));
          assert.match(woken.detail ?? '', /unknown PR state/);
          const host = JSON.parse(readFileSync(fx.hostState, 'utf8')) as {
            events?: Array<{ merge?: number }>;
          };
          assert.equal(host.events?.some(e => e.merge === 7) ?? false, false);
        })
      );
    } finally {
      unregister();
    }
  });

  test('act.ignoreChecks applies to the production merge gate', async () => {
    const fx = hostFixture('bro-pipe-wake-ignore-check-');
    const unregister = await registerWakeHost(fx.main, { ignoreChecks: ['kilo'] });
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [{ name: 'Kilo Code', state: 'PENDING', bucket: 'pending' }],
            threads: [],
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'woken', JSON.stringify(woken));
          assertMergeLanding({ journal: seeded.journal, hostState: fx.hostState });
        })
      );
    } finally {
      unregister();
    }
  });

  test('a terminal preflight invalidates the stale cached OPEN state', async () => {
    const fx = hostFixture('bro-pipe-wake-terminal-cache-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          const cacheFile = writeCachedOpenState(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [],
            threads: [],
            readQueues: {
              meta: [
                { state: 'OPEN', headSha: 'abc123' },
                { state: 'MERGED', headSha: 'abc123', mergeSha: 'merge-abc123' },
                { state: 'MERGED', headSha: 'abc123', mergeSha: 'merge-abc123' },
              ],
            },
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'woken', JSON.stringify(woken));
          const merge = readJournalFile(seeded.journal).find(mergeVerdictRow);
          assert.equal(merge?.verdict, 'landed');
          assert.equal((merge?.payload as { state?: string }).state, 'MERGED');
          const host = JSON.parse(readFileSync(fx.hostState, 'utf8')) as {
            events?: Array<{ merge?: number }>;
          };
          assert.equal(host.events?.some(e => e.merge === 7) ?? false, false);
          assert.equal(existsSync(cacheFile), false, 'terminal proof must drop stale OPEN cache');
        })
      );
    } finally {
      unregister();
    }
  });

  test('a merge slot owned by a dead same-host process is recovered', {
    skip: MACHINE_IDENTITY === '',
  }, async () => {
    const fx = hostFixture('bro-pipe-wake-stale-slot-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, { prState: 'OPEN', checks: [], threads: [] });
          const beadsDir = join(fx.main, '.beads');
          mkdirSync(beadsDir, { recursive: true });
          const coordinate = createCoordinateFacade({ cwd: fx.main, beadsDir });
          const lane = `merge:${projectId(fx.main)}`;
          const deadHolder = `bro-pid|${MACHINE_IDENTITY}|999999|1|dead-owner`;
          const stale = coordinate.commandSync({
            op: 'merge.acquire',
            lane,
            ttlMs: 10 * 365 * 24 * 60 * 60 * 1000,
            actor: { kind: 'agent', id: deadHolder },
          });
          assert.equal(stale.status, 'ok');
          if (stale.status !== 'ok') throw new Error('fixture merge lease did not acquire');
          const projected = coordinate.commandSync({
            op: 'state.put',
            dimension: 'merge-slot',
            key: lane,
            value: {
              holder: deadHolder,
              token: stale.value.token,
              acquiredAt: stale.value.acquiredAt,
              expiresAt: stale.value.expiresAt,
            },
            actor: { kind: 'system', id: 'pipeline-test' },
          });
          assert.equal(projected.status, 'ok');

          // wake runs in-process in these tests, so pin the fixture bd
          // onto the process env explicitly (hostFixture.run only uses
          // its env for spawned CLI paths)
          const savedPath = process.env.PATH;
          const savedDb = process.env.FAKE_BD_DB;
          process.env.PATH = `${join(fx.root, 'bin')}:${savedPath ?? ''}`;
          process.env.FAKE_BD_DB = fx.db;
          let woken: { action?: string; detail?: string };
          try {
            woken = await wakeReport(seeded.formula);
          } finally {
            if (savedPath === undefined) delete process.env.PATH;
            else process.env.PATH = savedPath;
            if (savedDb === undefined) delete process.env.FAKE_BD_DB;
            else process.env.FAKE_BD_DB = savedDb;
          }
          assert.equal(woken.action, 'woken', JSON.stringify(woken));
          assertMergeLanding({ journal: seeded.journal, hostState: fx.hostState });
          const projection = coordinate.commandSync({
            op: 'state.get',
            dimension: 'merge-slot',
            key: lane,
            actor: { kind: 'system', id: 'pipeline-test' },
          });
          assert.equal(projection.status, 'ok');
          if (projection.status === 'ok') {
            assert.equal((projection.value.value as { holder?: unknown }).holder, null);
          }
          const probe = coordinate.commandSync({
            op: 'merge.acquire',
            lane,
            ttlMs: 1_000,
            actor: { kind: 'agent', id: 'pipeline-test-probe' },
          });
          assert.equal(probe.status, 'ok');
          if (probe.status === 'ok') {
            coordinate.commandSync({
              op: 'merge.release',
              lane,
              token: probe.value.token,
              actor: { kind: 'agent', id: 'pipeline-test-probe' },
            });
          }
        })
      );
    } finally {
      unregister();
    }
  });
});
