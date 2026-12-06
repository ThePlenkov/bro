/** `engines(dir)` production-map tests (specs/bro-qjji2.10.md §engine
 *  map): the factory binds all seven slots the contract formula uses,
 *  the judge slot is a stageDispatch (invoke + the safe recheck), the
 *  accept/fleet/act-gate/learn seams are the stage factories over their
 *  production deps, and building the map in a bare checkout does not
 *  require a configured judge or review connector (both resolve lazily
 *  on first use). */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  JudgeUnavailable,
  type CheckInfo,
  type PrTarget,
  type ReviewThread,
  registerConnector,
  type ReviewFacade,
  UnknownProviderError,
  unregisterConnector,
  writeAgentRegistry,
} from '@broject/core';
import {
  type ChildOutcome,
  type EngineHandler,
  type EngineMap,
  type FanoutPayload,
  fanoutStage,
  type InceptSlice,
  memoryJournal,
  parsePipelineFormula,
  type PipelineRunView,
  type EvidenceReport,
  runPipeline,
  type StageCall,
} from '@broject/pipeline';
import { parse } from 'smol-toml';
import { git, initRepo, inside, insideAsync } from './commands/testrepo.ts';
import {
  delegatedJudge,
  engines,
  fleetStepRequest,
  landedPr,
  observeAgent,
  productionEvidenceState,
  unresolvedThreadLines,
} from './pipeline-engines.ts';

const SLOTS = ['judge', 'intake', 'fleet', 'e2e', 'accept', 'act-gate', 'learn'] as const;

/** An EngineMap value is an invoke-only EngineFn or an EngineHandler —
 *  normalize to the handler shape for assertions. */
function asHandler(v: EngineMap[keyof EngineMap]): EngineHandler {
  if (typeof v === 'function') {
    return { invoke: v };
  }
  assert.ok(v !== undefined && typeof v === 'object', 'engine slot must be bound');
  return v as EngineHandler;
}

function fanoutEvidenceSlice(): InceptSlice {
  return {
    key: 'S1',
    id: 'bro-o1jcd',
    title: 'slice S1',
    requirements: ['BRO-54#R1'],
    blocked_by: [],
    created: true,
  };
}

function fanoutEvidenceFormula() {
  return parsePipelineFormula(
    parse(`
version = 1
[[stages]]
name = "develop"
engine = "fanout"
verdicts = ["landed"]
[transitions]
develop = { landed = "end" }
`)
  );
}

interface EvidenceIdentity {
  pr: string;
  mergeSha: string;
}

async function runFanoutEvidenceRun(identity: EvidenceIdentity) {
  const slice = fanoutEvidenceSlice();
  const formula = fanoutEvidenceFormula();
  const child = {
    runId: '',
    outcome: 'end',
    stage: 'capture',
    landing: { ...identity },
  } as ChildOutcome;
  const fanout = fanoutStage({
    drive: (_call, driven) => ({ ...child, runId: driven.run }),
    tasks: () => ({ get: () => undefined }),
    workOrder: () => 'review-ahead work order',
  });
  const journal = memoryJournal('parent-l42lx27');
  const result = await runPipeline(formula, 'bro-nl8e8', {
    engines: { fanout },
    journal,
    runId: journal.runId,
    formulaSha: 'f00d',
    ctx: { triage: { slices: [slice] } },
  });
  const journaled = journal.rows().find(r => r.stage === 'develop' && r.verdict === 'landed');
  return {
    payload: result.ctx.develop as FanoutPayload,
    journaled: journaled?.payload as FanoutPayload | undefined,
    call: {
      runId: result.runId,
      item: result.item,
      stage: { name: 'evidence', engine: 'evidence', verdicts: ['proven'] } as never,
      attempt: 1,
      ctx: result.ctx,
      journal,
    } satisfies StageCall,
  };
}

function assertFanoutIdentity(
  run: { payload: FanoutPayload; journaled: FanoutPayload | undefined; call: StageCall },
  identity: EvidenceIdentity
): void {
  assert.deepEqual(run.payload.slices[0]?.landing, identity);
  assert.deepEqual(run.journaled?.slices[0]?.landing, identity);
  assert.deepEqual(landedPr(run.call), identity);
}

function evidenceHost(
  identity: EvidenceIdentity,
  spec?: { pr: string; path: string },
  probe?: { commitChecks?: (sha: string) => CheckInfo[] }
) {
  const { pr, mergeSha } = identity;
  const repo = 'ThePlenkov/bro';
  const reads: PrTarget[] = [];
  const checkShas: string[] = [];
  const closes: PrTarget[] = [];
  const implementationPr = Number(pr.split('/').at(-1));
  const specPr = spec === undefined ? -1 : Number(spec.pr.split('/').at(-1));
  const host = {
    resolveRepo: () => repo,
    parsePrRef: (text: string) => {
      if (text === pr) return { repo, pr: implementationPr };
      return spec !== undefined && text === spec.pr ? { repo, pr: specPr } : null;
    },
    prMeta: (target: PrTarget) => {
      reads.push(target);
      const isSpec = target.pr === specPr;
      return {
        state: isSpec ? 'OPEN' : 'MERGED',
        isDraft: false,
        url: isSpec ? spec?.pr : pr,
        headSha: '3898cef1c25fcc621d8152e2ed16eeb41b02adb1',
        headRef: 'work/bro-o1jcd',
        baseRef: 'main',
        mergeable: 'MERGEABLE',
        mergeState: 'CLEAN',
        ...(isSpec ? {} : { mergeSha }),
      };
    },
    prFiles: (target: PrTarget) =>
      target.pr === implementationPr && spec !== undefined ? [spec.path] : [],
    closePr: (target: PrTarget) => {
      closes.push(target);
    },
    requiredStatusChecks: () => ['build'],
    commitChecks: (_repo: string, sha: string) => {
      checkShas.push(sha);
      return probe?.commitChecks?.(sha) ?? [{ name: 'build', bucket: 'pass', state: 'SUCCESS' }];
    },
  } as unknown as ReviewFacade;
  return { repo, reads, checkShas, closes, host };
}

async function invokeEvidenceInRepo(host: ReviewFacade, call: StageCall) {
  const connector = { name: 'evidence-fixture', reviews: () => host };
  const { root, main } = initRepo('bro-engines-l42lx27-');
  writeFileSync(
    join(main, 'bro.config.json'),
    JSON.stringify({ connectors: { reviews: connector.name } })
  );
  registerConnector(connector);
  try {
    return await insideAsync(main, root, async () =>
      asHandler(engines(main).evidence).invoke(call)
    );
  } finally {
    unregisterConnector(connector.name);
  }
}

describe('fleetStepRequest — the verify→work convergence contract (bro-l42lx.22)', () => {
  test('carries workOrder, notes, fixRound, and pipeline provenance into the production spawn', () => {
    const req = fleetStepRequest({
      molStep: 'bro-s1',
      lane: 'batch',
      provider: 'p',
      model: 'm',
      class: 'default',
      workOrder: 'the review-ahead order',
      notes: 'verify row failed',
      fixRound: 2,
      pipeline: { formula: 'contract.pipeline.toml', formulaSha: 'abc', stage: 'work' },
    });
    assert.equal(req.workOrder, 'the review-ahead order');
    assert.equal(req.notes, 'verify row failed');
    assert.equal(req.fixRound, 2);
    assert.deepEqual(req.pipeline, {
      formula: 'contract.pipeline.toml',
      formulaSha: 'abc',
      stage: 'work',
    });
    assert.equal(req.claimRequired, true);
  });
});

describe('unresolvedThreadLines — merge-gate fix scope (bro-xxn50)', () => {
  test('carries the unresolved thread location, author, and bounded single-line text', () => {
    const thread: ReviewThread = {
      id: 't1',
      resolved: false,
      outdated: false,
      comment: {
        author: 'kody',
        bot: true,
        path: 'packages/pipeline/src/wake.ts',
        line: 42,
        body: 'include the check state\n\tinside the wake input',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };
    const resolved: ReviewThread = { ...thread, id: 't2', resolved: true };
    assert.deepEqual(unresolvedThreadLines([thread, resolved]), [
      'packages/pipeline/src/wake.ts:42 — kody: include the check state inside the wake input',
    ]);
  });
});

describe('production engines(dir)', () => {
  test('binds all seven slots the contract formula uses', () => {
    const { root, main } = initRepo('bro-engines-map-');
    inside(main, root, () => {
      const map = engines(main);
      for (const slot of SLOTS) {
        assert.ok(map[slot] !== undefined, `engine slot "${slot}" must be bound`);
        const h = asHandler(map[slot]);
        assert.equal(typeof h.invoke, 'function', `${slot}.invoke must be a function`);
      }
    });
  });

  test('the judge slot is a stageDispatch — invoke AND the safe recheck', () => {
    const { root, main } = initRepo('bro-engines-judge-');
    inside(main, root, () => {
      const map = engines(main);
      const judge = asHandler(map.judge);
      // stageDispatch always binds recheck — the conservative park for
      // spawn-like intents and bounded re-fire for read intents
      assert.equal(typeof judge.recheck, 'function', 'judge.recheck must be bound');
    });
  });

  test('the single-stage slots are EngineHandlers over their factories', () => {
    const { root, main } = initRepo('bro-engines-slots-');
    inside(main, root, () => {
      const map = engines(main);
      // intake/verify/accept/act-gate/capture stage factories return
      // EngineHandler — invoke present on each
      for (const slot of ['intake', 'e2e', 'accept', 'act-gate', 'learn', 'fleet'] as const) {
        const h = asHandler(map[slot]);
        assert.equal(typeof h.invoke, 'function', `${slot}.invoke must be a function`);
      }
    });
  });

  test('S7: the evidence slot is bound so the drive-tick wake pass resumes ship runs', async () => {
    const { root, main } = initRepo('bro-engines-evidence-');
    await insideAsync(main, root, async () => {
      const h = asHandler(engines(main).evidence);
      assert.equal(typeof h.recheck, 'function', 'evidence.recheck must be bound');
      // no landed PR on the ctx → unverifiable, never green (R9) — and
      // the review host is never resolved for it
      const out = await h.invoke({
        runId: 'r1',
        item: 'bro-1',
        stage: { name: 'evidence', engine: 'evidence', verdicts: ['proven'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('r1'),
      });
      assert.deepEqual(
        typeof out === 'object' && 'verdict' in out ? out.verdict : out,
        'unverifiable'
      );
    });
  });

  test('bro-l42lx.27: a landed child PR+sha reaches parent evidence as the exact PR identity', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1663';
    const mergeSha = '1c77dee8ca52535bb3e5c262f9fb49e7cdc462d1';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    assertFanoutIdentity(run, { pr, mergeSha });

    const fixture = evidenceHost({ pr, mergeSha });
    const out = await invokeEvidenceInRepo(fixture.host, run.call);
    assert.ok(typeof out === 'object' && 'verdict' in out, 'evidence must settle');
    assert.equal(out.verdict, 'proven');
    assert.equal((out.payload as { sha?: string }).sha, mergeSha);
    assert.deepEqual(fixture.reads, [{ repo: fixture.repo, pr: 1663 }]);
    assert.deepEqual(fixture.checkShas, [mergeSha]);
  });

  test('bro-l42lx.31: the production evidence wake probe reads the exact landed commit report', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1669';
    const mergeSha = '268a03c1dc09d7a5ce23030d0277486a840448f8';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    let bucket = 'pending';
    const fixture = evidenceHost({ pr, mergeSha }, undefined, {
      commitChecks: () => [{ name: 'build', bucket, state: bucket.toUpperCase() }],
    });
    const connector = { name: 'evidence-wake-fixture', reviews: () => fixture.host };
    const { root, main } = initRepo('bro-engines-l42lx31-');
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({ connectors: { reviews: connector.name } })
    );
    registerConnector(connector);
    try {
      const probe = productionEvidenceState(main);
      const view = {
        runId: run.call.runId,
        item: run.call.item,
        records: run.call.journal.rows(),
      } as PipelineRunView;
      const first = probe(view) as EvidenceReport;
      assert.equal(first.verdict, 'pending');
      assert.equal(first.sha, mergeSha);

      bucket = 'pass';
      const second = probe(view) as EvidenceReport;
      assert.equal(second.verdict, 'proven');
      assert.notDeepEqual(second.rows, first.rows, 'the settled check changes the wake input');
      assert.deepEqual(fixture.checkShas, [mergeSha, mergeSha]);
    } finally {
      unregisterConnector(connector.name);
    }
  });

  test('bro-l42lx.30: a spec PR never shadows the validated implementation landing', async () => {
    const specPr = 'https://github.com/ThePlenkov/bro/pull/1668';
    const pr = 'https://github.com/ThePlenkov/bro/pull/1669';
    const mergeSha = '268a03c1dc09d7a5ce23030d0277486a840448f8';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    run.call.ctx.pr = specPr;

    assert.deepEqual(landedPr(run.call), { pr, mergeSha });
    const fixture = evidenceHost({ pr, mergeSha });
    const out = await invokeEvidenceInRepo(fixture.host, run.call);
    assert.ok(typeof out === 'object' && 'verdict' in out, 'evidence must settle');
    assert.equal(out.verdict, 'proven');
    assert.equal((out.payload as { sha?: string }).sha, mergeSha);
    assert.deepEqual(fixture.reads, [{ repo: fixture.repo, pr: 1669 }]);
    assert.deepEqual(fixture.checkShas, [mergeSha]);
  });

  test('bro-l42lx.28: proven evidence closes the carried spec PR as superseded and journals it', async () => {
    const specPr = 'https://github.com/ThePlenkov/bro/pull/1668';
    const path = 'specs/BRO-99-example.spec.md';
    const pr = 'https://github.com/ThePlenkov/bro/pull/1669';
    const mergeSha = '268a03c1dc09d7a5ce23030d0277486a840448f8';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    run.call.ctx.spec = { pr: specPr, path };

    const fixture = evidenceHost({ pr, mergeSha }, { pr: specPr, path });
    const out = await invokeEvidenceInRepo(fixture.host, run.call);
    assert.ok(typeof out === 'object' && 'verdict' in out, 'evidence must settle');
    assert.equal(out.verdict, 'proven');
    assert.deepEqual(fixture.closes, [{ repo: fixture.repo, pr: 1668 }]);
    assert.deepEqual((out.payload as { spec_pr_lifecycle?: unknown }).spec_pr_lifecycle, {
      state: 'closed-superseded',
      pr: specPr,
      path,
      implementation_pr: '1669',
    });
  });

  test('landedPr keeps flat ctx.pr as the fast-path fallback only outside a fanout develop payload', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1669';
    const mergeSha = '268a03c1dc09d7a5ce23030d0277486a840448f8';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });

    run.call.ctx = { pr };
    assert.deepEqual(landedPr(run.call), { pr });

    run.call.ctx = { pr, develop: { slices: [{ state: 'moving' }] } };
    assert.equal(landedPr(run.call), undefined);
  });

  test('evidence checks the validated slice mergeSha even when the host answers a stale one', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1663';
    const mergeSha = '1c77dee8ca52535bb3e5c262f9fb49e7cdc462d1';
    const staleSha = '0000000000000000000000000000000000000000';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });

    // the host re-read answers a DIFFERENT merge commit — the validated
    // child identity must still pin the evidence checks
    const fixture = evidenceHost({ pr, mergeSha: staleSha });
    const out = await invokeEvidenceInRepo(fixture.host, run.call);
    assert.ok(typeof out === 'object' && 'verdict' in out, 'evidence must settle');
    assert.equal((out.payload as { sha?: string }).sha, mergeSha);
    assert.deepEqual(fixture.checkShas, [mergeSha]);
  });

  test('a corrupt multi-slice journal fails loud instead of degrading to unverifiable', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1663';
    const mergeSha = '1c77dee8ca52535bb3e5c262f9fb49e7cdc462d1';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    // a second landed slice whose landing is malformed — journal
    // corruption the ambiguity rule must not silently swallow
    run.call.ctx.develop = {
      slices: [
        { state: 'landed', landing: { pr, mergeSha } },
        { state: 'landed', landing: { pr, mergeSha: '' } },
      ],
    };
    assert.throws(() => landedPr(run.call), /malformed merge identity/);
  });

  test('several well-formed landed slices still resolve to no ref — never the wrong merge', async () => {
    const pr = 'https://github.com/ThePlenkov/bro/pull/1663';
    const mergeSha = '1c77dee8ca52535bb3e5c262f9fb49e7cdc462d1';
    const run = await runFanoutEvidenceRun({ pr, mergeSha });
    run.call.ctx.develop = {
      slices: [
        { state: 'landed', landing: { pr, mergeSha } },
        { state: 'landed', landing: { pr: 1664, mergeSha: 'abc123' } },
      ],
    };
    assert.equal(landedPr(run.call), undefined);
  });

  test('building the map needs no judge or review connector configured', () => {
    const { root, main } = initRepo('bro-engines-lazy-');
    inside(main, root, () => {
      // a bare checkout has no connectors.judge/reviews — the lazy seams
      // must not resolve them at map-build time
      assert.doesNotThrow(() => engines(main));
    });
  });

  test('admitIntents and formula provenance options are accepted', () => {
    const { root, main } = initRepo('bro-engines-opts-');
    inside(main, root, () => {
      const map = engines(main, {
        formula: 'test-formula',
        formulaSha: 'abc123',
        admitIntents: ['spawn', 'gate'],
      });
      assert.ok(map.judge !== undefined);
    });
  });
});

describe('delegatedJudge — a misconfigured judge fails loud (BRO-21 R3)', () => {
  test('an unknown provider is a config error — it propagates, never a hand-back', () => {
    const { root, main } = initRepo('bro-engines-deleg-bad-');
    writeFileSync(join(main, 'bro.config.json'), JSON.stringify({ judge: { provider: 'nope' } }));
    // the global layer reads $XDG_CONFIG_HOME/bro — pin it to an empty
    // tmp so an operator's global `providers.nope` cannot resolve it
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'bro-engines-xdg-'));
    try {
      inside(main, root, () => {
        assert.throws(
          () => delegatedJudge(main),
          (e: unknown) => e instanceof UnknownProviderError && !(e instanceof JudgeUnavailable)
        );
      });
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  });
});

describe('observeAgent — the registry→AgentInfo mapping is faithful (bro-l42lx.15)', () => {
  test('a registry entry carrying worktree/provenance propagates every field', () => {
    const { root, main } = initRepo('bro-observe-faithful-');
    inside(main, root, () => {
      // the worktree must be a real linked worktree of THIS repo — the
      // trust boundary forwards only same-repository paths
      const wt = join(root, 'main--bro-w7v7b');
      git(['worktree', 'add', '-q', wt], main);
      writeAgentRegistry(main, {
        'bro-w7v7b': {
          agentId: 'native-9a06d026',
          backend: 'native',
          spawnedAt: new Date().toISOString(),
          runId: 'run-1',
          provider: 'opencode-free',
          model: 'opencode/iceman-free',
          class: 'default',
          matrix: 'batch',
          delegatedBy: 'native-delegator',
          worktree: wt,
          log: '/tmp/x.log',
          stderrLog: '/tmp/x.stderr',
          learnCheck: 'ok',
          learnEvidence: 'bd commit abc',
        },
      });
      const obs = observeAgent(main)({
        runId: 'R1',
        item: 'bro-w7v7b',
        stage: { name: 'work', engine: 'fleet', verdicts: ['done'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('R1'),
      });
      assert.ok(obs !== undefined, 'the registry entry must observe');
      assert.equal(obs.worktree, wt);
      assert.equal(obs.log, '/tmp/x.log');
      assert.equal(obs.stderrLog, '/tmp/x.stderr');
      assert.equal(obs.provider, 'opencode-free');
      assert.equal(obs.model, 'opencode/iceman-free');
      assert.equal(obs.class, 'default');
      assert.equal(obs.matrix, 'batch');
      assert.equal(obs.delegatedBy, 'native-delegator');
      assert.equal(obs.learnCheck, 'ok');
      assert.equal(obs.learnEvidence, 'bd commit abc');
      assert.equal(obs.runId, 'run-1');
      assert.equal(obs.state, 'spawned');
    });
  });

  test('a worktree outside the run repository is never forwarded (registry is worker-writable)', () => {
    const { root, main } = initRepo('bro-observe-foreign-');
    inside(main, root, () => {
      // a tampered registry entry pointing at a FOREIGN repository's
      // checkout — verify/push must never be redirected there
      const foreign = initRepo('bro-observe-foreign-target-').main;
      writeAgentRegistry(main, {
        'bro-x9': {
          agentId: 'native-evil1',
          backend: 'native',
          spawnedAt: new Date().toISOString(),
          runId: 'run-1',
          worktree: foreign,
        },
      });
      const obs = observeAgent(main)({
        runId: 'R1',
        item: 'bro-x9',
        stage: { name: 'work', engine: 'fleet', verdicts: ['done'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('R1'),
      });
      assert.ok(obs !== undefined, 'the entry itself still observes');
      assert.equal(
        obs.worktree,
        undefined,
        'a foreign checkout must be dropped — verify fails loud on the missing worktree'
      );
    });
  });

  test('a nonexistent recorded worktree is dropped, never forwarded', () => {
    const { root, main } = initRepo('bro-observe-nowt-');
    inside(main, root, () => {
      writeAgentRegistry(main, {
        'bro-x8': {
          agentId: 'native-gone1',
          backend: 'native',
          spawnedAt: new Date().toISOString(),
          runId: 'run-1',
          worktree: join(root, 'no-such-worktree'),
        },
      });
      const obs = observeAgent(main)({
        runId: 'R1',
        item: 'bro-x8',
        stage: { name: 'work', engine: 'fleet', verdicts: ['done'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('R1'),
      });
      assert.ok(obs !== undefined);
      assert.equal(obs.worktree, undefined);
    });
  });

  test('an exited entry prefers the harvest-classified cause over the exit-code fallback', () => {
    const { root, main } = initRepo('bro-observe-cause-');
    inside(main, root, () => {
      writeAgentRegistry(main, {
        'bro-x1': {
          agentId: 'native-dead1',
          backend: 'native',
          spawnedAt: '2020-01-01T00:00:00.000Z',
          runId: 'run-9',
          cause: 'rate_limited',
          resetAt: '2030-01-01T00:00:00.000Z',
        },
      });
      // the exit record marks the death — a nonzero rc alone would read 'crash'
      const dir = join(main, '.git', 'bro', 'agents');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'native-dead1.run-9.exit'), '1\n');
      const obs = observeAgent(main)({
        runId: 'R1',
        item: 'bro-x1',
        stage: { name: 'work', engine: 'fleet', verdicts: ['done'] } as never,
        attempt: 1,
        ctx: {},
        journal: memoryJournal('R1'),
      });
      assert.ok(obs !== undefined);
      assert.equal(obs.state, 'exited');
      assert.equal(obs.cause, 'rate_limited');
      assert.equal(obs.resetAt, '2030-01-01T00:00:00.000Z');
    });
  });
});
