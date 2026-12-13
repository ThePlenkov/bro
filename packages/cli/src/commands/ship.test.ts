/**
 * `bro ship <PR>` fast path (specs/BRO-21-ship.spec.md S1) against a fake
 * review host and a scripted merge cycle. AC: green post-merge checks →
 * `proven`; red or missing checks → `red` / `unverifiable` (exit 1);
 * the bundle quotes verbatim gate lines (R8, R9, R11).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ExitGate, PrActState } from '@broject/act';
import type { CheckInfo, PrMeta, PrTarget } from '@broject/core';
import { gateLines } from './act-report.ts';
import type { MergeObserver } from './merge.ts';
import { runShip, runShipStatus, type ShipDeps, type ShipHost } from './ship.ts';
import { shipSection } from './ship-config.ts';
import { parseEvidenceBundle, parseShipRun } from './ship-store.ts';

const REPO = 'acme/widgets';
const MERGE_SHA = 'f'.repeat(40);
const TREE_SHA = 'b'.repeat(40);

const state: PrActState = {
  pr: 7,
  url: 'https://example.test/acme/widgets/pull/7',
  headSha: 'a'.repeat(40),
  headRef: 'feat/example',
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  openThreads: 0,
  threads: [],
  ciPending: 0,
  ciFailing: 0,
  reviewersPending: 0,
  reviewersFailing: 0,
  sastPending: 0,
  sastUnknown: 0,
  fixRounds: 1,
  maxRounds: 3,
  docsOnly: false,
  alerts: [],
  reopenedThreads: [],
};

const gate: ExitGate = {
  ok: true,
  blockers: [],
  alerts: [],
  open_threads: 0,
  ci_pending: 0,
  ci_failing: 0,
  reviewers_pending: 0,
  reviewers_failing: 0,
  sast_pending: 0,
  sast_unknown: 0,
  is_draft: false,
  fix_rounds: 1,
  max_rounds: 3,
  docs_only: false,
  rebase_needed: false,
  reopened_threads: 0,
};

interface HostScript {
  required?: string[];
  /** ruleset app pins — the host's requiredStatusCheckSpecs answer */
  specs?: { name: string; app?: string }[];
  /** one answer per evidence read — the last repeats */
  checks?: CheckInfo[][];
  /** PR-head check answers for the tree-identical inheritance probe */
  headChecks?: CheckInfo[];
  landedTree?: string;
  headTree?: string;
  mergeSha?: string;
  noCommitChecks?: boolean;
  commitChecksThrows?: string;
}

function fakeHost(script: HostScript, reads: { n: number }): ShipHost {
  const meta = (): PrMeta =>
    ({
      state: 'MERGED',
      isDraft: false,
      url: state.url,
      headSha: state.headSha,
      headRef: state.headRef,
      baseRef: 'main',
      mergeable: 'UNKNOWN',
      mergeState: 'UNKNOWN',
      ...(script.mergeSha === '' ? {} : { mergeSha: script.mergeSha ?? MERGE_SHA }),
    }) as PrMeta;
  const host: ShipHost = {
    resolveRepo: () => REPO,
    parsePrRef: (text: string): PrTarget | null => {
      const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(text);
      return m ? { repo: m[1] ?? '', pr: Number(m[2]) } : null;
    },
    prLink: (repo: string, pr: number) => `[#${pr}](https://example.test/${repo}/pull/${pr})`,
    prMeta: meta,
    requiredStatusChecks: () => script.required ?? ['ci', 'lint'],
  };
  if (script.specs !== undefined) {
    const specs = script.specs;
    host.requiredStatusCheckSpecs = () => specs;
  }
  if (script.noCommitChecks !== true) {
    host.commitChecks = (repo: string, sha: string): CheckInfo[] => {
      assert.equal(repo, REPO);
      if (sha === state.headSha && script.headChecks !== undefined) return script.headChecks;
      assert.equal(sha, MERGE_SHA);
      if (script.commitChecksThrows !== undefined) throw new Error(script.commitChecksThrows);
      const answers = script.checks ?? [[]];
      const i = Math.min(reads.n, answers.length - 1);
      reads.n += 1;
      return answers[i] ?? [];
    };
  }
  if (script.landedTree !== undefined || script.headTree !== undefined) {
    host.commitTree = (repo: string, sha: string): string | undefined => {
      assert.equal(repo, REPO);
      if (sha === MERGE_SHA) return script.landedTree;
      if (sha === state.headSha) return script.headTree;
      return undefined;
    };
  }
  return host;
}

const green: CheckInfo[] = [
  { name: 'ci', state: 'SUCCESS', bucket: 'pass' },
  { name: 'lint', state: 'SUCCESS', bucket: 'pass' },
];

let dir = '';
beforeEach(() => {
  // realpath: on macOS tmpdir() is /var/folders/… but git (and so the
  // shipped evidence paths) report the canonical /private/var/… — the
  // same fix serve-ensure.test.ts and claim-conflicts.test.ts carry
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'bro-ship-')));
  execFileSync('git', ['init', '-q', dir]);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  deps: ShipDeps;
  out: string[];
  log: string[];
  mergeArgv: string[][];
  reads: { n: number };
  slept: number[];
}

function harness(
  script: HostScript,
  opts: { lands?: boolean; timeoutMin?: number; mergeThrows?: string } = {}
): Harness {
  const out: string[] = [];
  const log: string[] = [];
  const mergeArgv: string[][] = [];
  const reads = { n: 0 };
  const slept: number[] = [];
  let clock = Date.parse('2026-03-01T10:00:00.000Z');
  const deps: ShipDeps = {
    dir,
    rev: fakeHost(script, reads),
    merge: async (argv: string[], observer: MergeObserver) => {
      mergeArgv.push(argv);
      if (opts.mergeThrows !== undefined) throw new Error(opts.mergeThrows);
      observer.onGate?.({ state, gate });
      if (opts.lands !== false) observer.onLanded?.({ ...state, state: 'MERGED' });
      else process.exitCode = 1;
    },
    config: shipSection({ evidence: { timeoutMin: opts.timeoutMin ?? 1 } }),
    now: () => clock,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    pollMs: 20_000,
    out: line => {
      out.push(line);
    },
    log: line => {
      log.push(line);
    },
  };
  return { deps, out, log, mergeArgv, reads, slept };
}

const shipDir = (): string => join(dir, '.git', 'bro', 'ship');
const onlyRun = (): string => {
  const runs = readdirSync(shipDir());
  assert.equal(runs.length, 1);
  return runs[0] ?? '';
};
const bundleOf = (run: string) => {
  const b = parseEvidenceBundle(
    JSON.parse(readFileSync(join(shipDir(), run, 'evidence.json'), 'utf8'))
  );
  assert.ok(b);
  return b;
};
const runOf = (run: string) => {
  const r = parseShipRun(JSON.parse(readFileSync(join(shipDir(), run, 'run.json'), 'utf8')));
  assert.ok(r);
  return r;
};

describe('bro ship <PR> — evidence fast path', () => {
  test('green required checks on the landed commit → proven, bundle quotes the gate verbatim', async () => {
    const h = harness({ checks: [green] });
    const verdict = await runShip(['7', '--json'], h.deps);
    assert.equal(verdict, 'proven');
    // composes bro merge on the same PR — the act gate lands it (R8)
    assert.deepEqual(h.mergeArgv, [['7']]);
    const run = onlyRun();
    const bundle = bundleOf(run);
    assert.equal(bundle.verdict, 'proven');
    const slice = bundle.slices[0];
    assert.ok(slice);
    assert.equal(slice.pr, '[#7](https://example.test/acme/widgets/pull/7)');
    assert.equal(slice.mergedSha, MERGE_SHA);
    assert.equal(slice.branch, 'main');
    assert.equal(slice.checks.sha, MERGE_SHA);
    // R9 + §Evidence contract: verbatim `exit_gate=` / `mergeable=` lines
    // and their timestamp — the same text `bro review act status` prints
    assert.deepEqual(slice.gate?.lines, gateLines(state, gate));
    assert.ok(slice.gate?.lines.includes('exit_gate=OK'));
    assert.ok(
      slice.gate?.lines.includes(
        'mergeable=MERGEABLE merge_state=CLEAN draft=false rebase_needed=false'
      )
    );
    assert.ok(!Number.isNaN(Date.parse(slice.gate?.capturedAt ?? '')));
    assert.deepEqual(
      slice.verify.map(v => [v.ac, v.verdict, v.proof.kind]),
      [
        ['required check ci green on main', 'proven', 'commit-check'],
        ['required check lint green on main', 'proven', 'commit-check'],
      ]
    );
    const rec = runOf(run);
    assert.equal(rec.verdict, 'proven');
    assert.deepEqual(
      rec.stages.map(s => [s.stage, s.status]),
      [
        ['merge', 'done'],
        ['evidence', 'done'],
      ]
    );
    // --json: one line on stdout naming the verdict and the bundle
    assert.equal(h.out.length, 1);
    const line = JSON.parse(h.out[0] ?? '{}') as Record<string, unknown>;
    assert.equal(line.verdict, 'proven');
    assert.equal(line.run, run);
    assert.equal(line.bundle, join(shipDir(), run, 'evidence.json'));
  });

  test('a red required check → red, never shipped', async () => {
    const h = harness({
      checks: [[{ name: 'ci', state: 'FAILURE', bucket: 'fail' }, green[1] as CheckInfo]],
    });
    assert.equal(await runShip(['7'], h.deps), 'red');
    const bundle = bundleOf(onlyRun());
    assert.equal(bundle.verdict, 'red');
    assert.deepEqual(bundle.slices[0]?.checks.reasons, ['ci: fail']);
  });

  test('a required check that never reports → waits the budget, then unverifiable', async () => {
    const h = harness({ checks: [[green[0] as CheckInfo]] }, { timeoutMin: 1 });
    assert.equal(await runShip(['7'], h.deps), 'unverifiable');
    // waited on the pending read until ship.evidence.timeoutMin, no longer
    assert.deepEqual(h.slept, [20_000, 20_000, 20_000]);
    const bundle = bundleOf(onlyRun());
    assert.equal(bundle.verdict, 'unverifiable');
    assert.deepEqual(bundle.slices[0]?.checks.reasons, ['lint: never reported']);
    assert.equal(bundle.slices[0]?.checks.polls, 4);
  });

  test('a PR-scoped check absent on the landed commit inherits tree-identical PR-head proof', async () => {
    const h = harness({
      checks: [[green[0] as CheckInfo]],
      headChecks: green,
      landedTree: TREE_SHA,
      headTree: TREE_SHA,
    });
    assert.equal(await runShip(['7'], h.deps), 'proven');
    // the inherited proof settles immediately — no thirty-minute park
    assert.deepEqual(h.slept, []);
    const run = onlyRun();
    const bundle = bundleOf(run);
    assert.equal(bundle.verdict, 'proven');
    const slice = bundle.slices[0];
    assert.ok(slice);
    assert.deepEqual(slice.checks.rows[1]?.proof, {
      kind: 'tree-identical-inherit',
      prHeadSha: state.headSha,
      landedSha: MERGE_SHA,
      treeSha: TREE_SHA,
    });
    const proof = slice.verify[1]?.proof;
    assert.equal(proof?.kind, 'tree-identical-inherit');
    const detail = `tree=${TREE_SHA} pr-head=${state.headSha} landed=${MERGE_SHA} check=lint`;
    assert.equal(proof?.ref, detail);

    const shown = harness({});
    assert.equal(runShipStatus([run], shown.deps), true);
    const rendered = shown.log.join('\n');
    assert.ok(rendered.includes(`proof=tree-identical-inherit ${detail}`), rendered);
  });

  test("an app-pinned required check inherits the pinned app's PR-head row only", async () => {
    const pinned: CheckInfo[] = [
      { name: 'ci', state: 'SUCCESS', bucket: 'pass', app: '12345' },
      { name: 'lint', state: 'SUCCESS', bucket: 'pass', app: '12345' },
    ];
    const h = harness({
      specs: [
        { name: 'ci', app: '12345' },
        { name: 'lint', app: '12345' },
      ],
      checks: [[pinned[0] as CheckInfo]],
      headChecks: pinned,
      landedTree: TREE_SHA,
      headTree: TREE_SHA,
    });
    assert.equal(await runShip(['7'], h.deps), 'proven');
    assert.deepEqual(h.slept, []);
    assert.equal(
      bundleOf(onlyRun()).slices[0]?.checks.rows[1]?.proof?.kind,
      'tree-identical-inherit'
    );
  });

  test("an app-pinned required check never inherits another app's same-named row", async () => {
    const foreign: CheckInfo[] = [
      { name: 'ci', state: 'SUCCESS', bucket: 'pass', app: '12345' },
      { name: 'lint', state: 'SUCCESS', bucket: 'pass', app: '99999' },
    ];
    const h = harness(
      {
        specs: [
          { name: 'ci', app: '12345' },
          { name: 'lint', app: '12345' },
        ],
        checks: [[foreign[0] as CheckInfo]],
        headChecks: foreign,
        landedTree: TREE_SHA,
        headTree: TREE_SHA,
      },
      { timeoutMin: 1 }
    );
    assert.equal(await runShip(['7'], h.deps), 'unverifiable');
    assert.deepEqual(h.slept, [20_000, 20_000, 20_000]);
    const bundle = bundleOf(onlyRun());
    assert.equal(bundle.slices[0]?.checks.rows[1]?.proof, undefined);
    assert.deepEqual(bundle.slices[0]?.checks.reasons, ['lint: never reported']);
  });

  test('a missing check with a different landed tree keeps the unverifiable wait semantics', async () => {
    const h = harness(
      {
        checks: [[green[0] as CheckInfo]],
        headChecks: green,
        landedTree: 'c'.repeat(40),
        headTree: TREE_SHA,
      },
      { timeoutMin: 1 }
    );
    assert.equal(await runShip(['7'], h.deps), 'unverifiable');
    assert.deepEqual(h.slept, [20_000, 20_000, 20_000]);
    const bundle = bundleOf(onlyRun());
    assert.equal(bundle.slices[0]?.checks.rows[1]?.proof, undefined);
    assert.deepEqual(bundle.slices[0]?.checks.reasons, ['lint: never reported']);
  });

  test('a pending check that turns green inside the budget → proven', async () => {
    const pending: CheckInfo[] = [
      green[0] as CheckInfo,
      { name: 'lint', state: 'IN_PROGRESS', bucket: 'pending' },
    ];
    const h = harness({ checks: [pending, green] }, { timeoutMin: 5 });
    assert.equal(await runShip(['7'], h.deps), 'proven');
    assert.equal(h.reads.n, 2);
  });

  test('a host without commit checks, or one that errors → unverifiable, never green', async () => {
    const bare = harness({ noCommitChecks: true });
    assert.equal(await runShip(['7'], bare.deps), 'unverifiable');
    rmSync(shipDir(), { recursive: true, force: true });
    const down = harness({ commitChecksThrows: 'gh: HTTP 502' });
    assert.equal(await runShip(['7'], down.deps), 'unverifiable');
    assert.deepEqual(bundleOf(onlyRun()).slices[0]?.checks.reasons, ['gh: HTTP 502']);
  });

  test('a merged PR without a merge sha → unverifiable', async () => {
    const h = harness({ mergeSha: '', checks: [green] });
    assert.equal(await runShip(['7'], h.deps), 'unverifiable');
    assert.deepEqual(bundleOf(onlyRun()).slices[0]?.checks.reasons, ['no merged sha']);
  });

  test('a merge that does not land parks the run — no evidence, no bundle', async () => {
    const h = harness({ checks: [green] }, { lands: false });
    const prev = process.exitCode;
    assert.equal(await runShip(['7'], h.deps), 'parked');
    // merge's own exit code never leaks into ship's verdict
    assert.equal(process.exitCode, prev);
    const run = onlyRun();
    assert.equal(existsSync(join(shipDir(), run, 'evidence.json')), false);
    assert.equal(runOf(run).verdict, 'parked');
    assert.equal(runOf(run).stage, 'merge');
    assert.equal(h.reads.n, 0);
  });

  test('a merge that throws parks the run on record before propagating', async () => {
    const h = harness({ checks: [green] }, { mergeThrows: 'boom' });
    await assert.rejects(runShip(['7'], h.deps), /boom/);
    const rec = runOf(onlyRun());
    assert.equal(rec.verdict, 'parked');
    assert.deepEqual(rec.stages.at(-1)?.reasons, ['boom']);
  });

  test('a PR link resolves to the same fast path', async () => {
    const h = harness({ checks: [green] });
    assert.equal(await runShip(['https://github.com/acme/widgets/pull/7'], h.deps), 'proven');
    assert.deepEqual(h.mergeArgv, [['7']]);
  });

  test('--dry-run prints the entry stage and plan, writes nothing (R11)', async () => {
    const h = harness({ checks: [green] });
    assert.equal(await runShip(['7', '--dry-run', '--json'], h.deps), 'dry-run');
    assert.equal(existsSync(shipDir()), false);
    assert.equal(h.mergeArgv.length, 0);
    const line = JSON.parse(h.out[0] ?? '{}') as Record<string, unknown>;
    assert.equal(line.entry, 'merge');
    assert.deepEqual(line.stages, ['merge', 'evidence']);
  });

  test('usage errors exit 2 — --admin, unknown flags, foreign links, missing target (R8, R11)', async () => {
    const cases: string[][] = [
      ['7', '--admin'],
      ['7', '--squash'],
      [],
      ['7', '8'],
      ['not-a-pr'],
      ['0'],
      ['https://github.com/other/repo/pull/7'],
    ];
    for (const argv of cases) {
      const h = harness({ checks: [green] });
      await assert.rejects(
        runShip(argv, h.deps),
        (err: unknown) => (err as { code?: number }).code === 2,
        JSON.stringify(argv)
      );
      assert.equal(h.mergeArgv.length, 0, JSON.stringify(argv));
    }
    assert.equal(existsSync(shipDir()), false);
  });
});

describe('bro ship status', () => {
  test('lists runs newest first and shows one run with its bundle', async () => {
    const first = harness({ checks: [green] });
    await runShip(['7'], first.deps);
    const second = harness({ checks: [[{ name: 'ci', state: 'FAILURE', bucket: 'fail' }]] });
    second.deps.now = () => Date.parse('2026-03-02T10:00:00.000Z');
    await runShip(['7'], second.deps);

    const list = harness({});
    assert.equal(runShipStatus(['--json'], list.deps), true);
    const runs = (JSON.parse(list.out[0] ?? '{}') as { runs: { verdict: string; run: string }[] })
      .runs;
    assert.deepEqual(
      runs.map(r => r.verdict),
      ['red', 'proven']
    );

    const one = harness({});
    assert.equal(runShipStatus([runs[1]?.run ?? ''], one.deps), true);
    assert.ok(one.log.some(l => l.includes('verdict=proven')));
    assert.ok(one.log.some(l => l.trim() === 'exit_gate=OK'));

    const missing = harness({});
    assert.equal(runShipStatus(['ship-9-000000000000'], missing.deps), false);
    assert.throws(
      () => runShipStatus(['../escape'], missing.deps),
      (err: unknown) => (err as { code?: number }).code === 2
    );
  });

  test('lists and shows a pipeline-journal ship run that never minted a PR-fast-path record', () => {
    const pipeline = join(dir, '.git', 'bro', 'pipeline');
    mkdirSync(pipeline, { recursive: true });
    const row = {
      run_id: 'run-text-1',
      item: 'bro-intent',
      seq: 1,
      stage: 'interview',
      intent: 'interview',
      attempt: 1,
      verdict: 'questions',
      formula_sha: 'ship-formula-sha',
      ts: '2026-03-03T10:00:00.000Z',
    };
    writeFileSync(join(pipeline, 'run-text-1.journal.jsonl'), `${JSON.stringify(row)}\n`);

    const list = harness({});
    assert.equal(runShipStatus(['--json'], list.deps), true);
    const runs = (JSON.parse(list.out[0] ?? '{}') as { runs: Array<Record<string, unknown>> }).runs;
    assert.equal(runs.length, 1);
    assert.deepEqual(
      {
        source: runs[0]?.source,
        run: runs[0]?.run,
        item: runs[0]?.item,
        stage: runs[0]?.stage,
        verdict: runs[0]?.verdict,
      },
      {
        source: 'pipeline',
        run: 'run-text-1',
        item: 'bro-intent',
        stage: 'interview',
        verdict: 'parked',
      }
    );

    const one = harness({});
    assert.equal(runShipStatus(['run-text-1', '--json'], one.deps), true);
    const shown = JSON.parse(one.out[0] ?? '{}') as { run?: { run?: string; verdict?: string } };
    assert.equal(shown.run?.run, 'run-text-1');
    assert.equal(shown.run?.verdict, 'parked');
  });

  test('no runs yet → an empty list, exit 0', () => {
    const h = harness({});
    assert.equal(runShipStatus([], h.deps), true);
    assert.deepEqual(h.log, ['ship status: no runs']);
  });
});

function captureConsoleErrors(run: () => void): string[] {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  try {
    run();
  } finally {
    console.error = originalError;
  }
  return errors;
}

describe('ship config section', () => {
  test('defaults and loud rejection of an invalid wait budget', () => {
    assert.deepEqual(shipSection(undefined), {
      evidence: { timeoutMin: 30 },
      prePush: [],
      delegate: {},
    });
    assert.deepEqual(shipSection({ evidence: { timeoutMin: 5 } }), {
      evidence: { timeoutMin: 5 },
      prePush: [],
      delegate: {},
    });
    assert.throws(() => shipSection({ evidence: { timeoutMin: -1 } }), /timeoutMin/);
    assert.throws(() => shipSection({ evidence: { timeoutMin: 1.5 } }), /must be an integer/);
    assert.throws(() => shipSection({ evidence: { timeoutMin: '5' } }), /timeoutMin/);
  });

  test('delegate: provider/model pin validates as a pair with the provider', () => {
    assert.deepEqual(
      shipSection({ delegate: { provider: ' orcarouter ', model: ' orcarouter/free ' } }).delegate,
      { provider: 'orcarouter', model: 'orcarouter/free' }
    );
    const errors = captureConsoleErrors(() => {
      assert.deepEqual(shipSection({ delegate: { model: 'm' } }).delegate, {});
      assert.deepEqual(shipSection({ delegate: { provider: '' } }).delegate, {});
    });
    assert.equal(errors.length, 2);
    assert.match(errors[0] ?? '', /ship\.delegate.*requires/);
    assert.match(errors[1] ?? '', /ship\.delegate.*provider/);
  });

  test('delegate timeoutSec validates as a positive bounded wait budget', () => {
    assert.deepEqual(shipSection({ delegate: { timeoutSec: 300 } }).delegate, {
      timeoutSec: 300,
    });
    assert.deepEqual(
      shipSection({ delegate: { provider: 'p', model: 'm', timeoutSec: 1.5 } }).delegate,
      { provider: 'p', model: 'm', timeoutSec: 1.5 }
    );

    const errors = captureConsoleErrors(() => {
      assert.deepEqual(shipSection({ delegate: { timeoutSec: 0 } }).delegate, {});
      assert.deepEqual(shipSection({ delegate: { timeoutSec: 86_401 } }).delegate, {});
      assert.deepEqual(shipSection({ delegate: { timeoutSec: Number.NaN } }).delegate, {});
    });
    assert.equal(errors.length, 3);
    assert.ok(errors.every(line => line.includes('ship.delegate.timeoutSec')));
  });

  test('a bad delegate pin does not discard valid prePush guards', () => {
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const got = shipSection({
        delegate: { model: 'm-without-provider' },
        prePush: ['npm run check:sast', 'npm test'],
      });
      assert.deepEqual(got.prePush, ['npm run check:sast', 'npm test']);
      assert.deepEqual(got.delegate, {});
    } finally {
      console.error = originalError;
    }
  });

  test('delegate jsonSchema rejects model without provider and accepts the pair', () => {
    const root = shipSection.jsonSchema as unknown as {
      properties: { delegate: object };
    };
    const validate = new Ajv2020().compile(root.properties.delegate);
    assert.equal(validate({ model: 'm' }), false);
    assert.equal(validate({ provider: 'p', model: 'm' }), true);
    assert.equal(validate({ provider: 'p' }), true);
    assert.equal(validate({ timeoutSec: 300 }), true);
    assert.equal(validate({ provider: 'p', model: 'm', timeoutSec: 300 }), true);
    assert.equal(validate({ timeoutSec: 0 }), false);
    assert.equal(validate({}), true);
  });

  test('prePush: ordered guard commands; malformed or bypassing ones fail loud (S6, R7)', () => {
    assert.deepEqual(shipSection({ prePush: ['npm run check:sast', ' npm test '] }).prePush, [
      'npm run check:sast',
      'npm test',
    ]);
    assert.throws(() => shipSection({ prePush: 'npm test' }), /must be an array/);
    assert.throws(() => shipSection({ prePush: [''] }), /prePush\[0\]/);
    assert.throws(() => shipSection({ prePush: ['npm test', ''] }), /prePush\[1\]/);
    assert.throws(
      () => shipSection({ prePush: ['a', 'b', 'git push --no-verify'] }),
      /prePush\[2\].*bypasses hooks/
    );
    assert.throws(() => shipSection({ prePush: ['git push --no-verify'] }), /bypasses hooks/);
  });
});
