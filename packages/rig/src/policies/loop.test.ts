/** `loopPolicy` FSM tests — the lifecycle verbs over injected deps,
 *  no repo/backend/spawns (bro-u6fp5.1). Moved from
 *  `commands/loop.test.ts`: `wallWaitUntil`/`loopWatch` are policy
 *  internals now, and the member/queue describes drive the policy
 *  through a scripted `LoopDeps` — no CLI imports, no `process.exit`. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { SpawnError, type ReviewFacade, type TaskStore } from '@broject/core';
import type { PrActState, PrStateCache } from '@broject/act';
import { DEFAULT_LOOP_CONFIG, type LoopConfig, type LoopItem } from '@broject/loop';
import type { ReadyBead } from '../ready.ts';
import {
  freshLoopQueue,
  autoMergeArmedForMember,
  findPrForReattach,
  loopPolicy,
  loopWatch,
  pushLine,
  topFillers,
  wallWaitUntil,
  type LoopCtx,
  type LoopDeps,
  type LoopLane,
  type LoopMember,
} from './loop.ts';

describe('auto-merge lifecycle decisions', () => {
  test('keeps the decision recorded when requireApproval changes', () => {
    assert.equal(autoMergeArmedForMember(true, true, true), true);
    assert.equal(autoMergeArmedForMember(false, true, false), false);
  });

  test('legacy members use the current config only when no decision was recorded', () => {
    assert.equal(autoMergeArmedForMember(undefined, true, false), true);
    assert.equal(autoMergeArmedForMember(undefined, true, true), false);
  });

  test('reattach lookup falls back to landed PRs after open-only lookup is empty', () => {
    const rev = {
      prsForBranch: (_branch: string, state?: 'open' | 'all') => (state === 'all' ? [42] : []),
    } as unknown as ReviewFacade;
    assert.equal(findPrForReattach(rev, 'loop/bro-x'), 42);
  });
});

// --- wallWaitUntil — the wall settle's wait clock (spec bro-36bhc) -------------

describe('wallWaitUntil — the provider wall wait (bro-36bhc)', () => {
  const now = Date.parse('2026-10-20T12:00:00Z');

  test('a rate_limited death with a future reset waits the provider clock', () => {
    assert.equal(
      wallWaitUntil('rate_limited', '2026-10-20T12:15:00Z', now),
      Date.parse('2026-10-20T12:15:00Z')
    );
  });

  test('a stale reset still waits — on a floor that escalates per wall death, capped', () => {
    const stale = '2026-10-20T11:59:00Z';
    assert.equal(wallWaitUntil('rate_limited', stale, now), now + 30_000);
    assert.equal(wallWaitUntil('rate_limited', stale, now, 2), now + 60_000);
    assert.equal(wallWaitUntil('rate_limited', stale, now, 3), now + 120_000);
    // a provider lying about its reset every time can never spin the
    // loop back into the respawn-burn — the floor saturates at 15m
    assert.equal(wallWaitUntil('rate_limited', stale, now, 20), now + 15 * 60_000);
  });

  test('non-waitable causes and unusable resets are never a wait', () => {
    // quota/auth park — they are walls with no honest clock; a
    // rate_limited death whose provider reported no (or garbage)
    // reset is indefinite — the same park the blocked state gives it
    assert.equal(wallWaitUntil('quota', '2026-10-20T12:15:00Z', now), undefined);
    assert.equal(wallWaitUntil('auth', '2026-10-20T12:15:00Z', now), undefined);
    assert.equal(wallWaitUntil('crash', '2026-10-20T12:15:00Z', now), undefined);
    assert.equal(wallWaitUntil('rate_limited', undefined, now), undefined);
    assert.equal(wallWaitUntil('rate_limited', 'not-a-time', now), undefined);
    assert.equal(wallWaitUntil(undefined, '2026-10-20T12:15:00Z', now), undefined);
  });
});

describe('loopWatch — the member watch payload (bro-0aa87)', () => {
  test('claims merge+cleanup supervision and bounds the TTL to the item budget', () => {
    const w = loopWatch(7, '[#7](https://x/pull/7)', '/wt/bro--bro-x', DEFAULT_LOOP_CONFIG);
    assert.equal(w.pr, 7);
    assert.equal(w.merge, true);
    assert.equal(w.cleanup, true);
    assert.equal(w.workdir, '/wt/bro--bro-x');
    // (stall 45 + merge 45) × (fixRounds 3 + 1) — the worst-case item minutes
    assert.equal(w.timeoutMin, (45 + 45) * (3 + 1));
    const scaled = loopWatch(7, 'l', '/wt', { stallMin: 1, mergeTimeoutMin: 2, fixRounds: 0 });
    assert.equal(scaled.timeoutMin, 3);
  });
});

// --- the FSM over a scripted LoopDeps ----------------------------------------

const NOW = Date.parse('2026-10-20T12:00:00Z');

const bead = (id: string, over: Partial<ReadyBead> = {}): ReadyBead => ({
  id,
  title: `bead ${id}`,
  status: 'open',
  priority: 1,
  issue_type: 'task',
  created_at: '2026-10-20T00:00:00Z',
  ...over,
});

const item = (dir: string): LoopItem => ({
  branch: 'loop/bro-x',
  worktreeDir: dir,
  promptFile: join(dir, 'prompt.md'),
});

const member = (beads: ReadyBead[], dir: string, over: Partial<LoopMember> = {}): LoopMember => ({
  beads,
  item: item(dir),
  lane: {} as LoopLane,
  marker: null,
  since: NOW,
  rounds: 0,
  fetchErrors: 0,
  serviceErrors: 0,
  ...over,
});

interface World {
  ctx: LoopCtx;
  said: string[];
  errored: string[];
  updates: { id: string; patch: Record<string, unknown> }[];
  endRuns: string[];
  failDefer: { value: boolean };
  statuses: Map<string, string>;
  /** scripted claimCandidates answers — shifted per call, last repeats */
  candidates: { candidates: ReadyBead[]; foreign: number }[];
  root: string;
}

const inertLoopDeps: Pick<
  LoopDeps,
  | 'mergePr'
  | 'disableAutoMerge'
  | 'settleSessions'
  | 'reportOutcome'
  | 'syncStackLines'
  | 'stackSlotFor'
  | 'stackLockPath'
  | 'recordStackEdge'
  | 'defaultBranch'
  | 'worktrees'
  | 'openFleetPrs'
  | 'finishAudit'
> = {
  mergePr: async () => {},
  disableAutoMerge: () => {},
  settleSessions: () => {},
  reportOutcome: async () => {},
  syncStackLines: () => [],
  stackSlotFor: () => undefined,
  stackLockPath: () => null,
  recordStackEdge: () => {},
  defaultBranch: () => 'main',
  worktrees: () => null,
  openFleetPrs: () => [],
  finishAudit: () => {},
};

function world(over: Partial<LoopCtx> = {}, cfgOver: Partial<LoopConfig> = {}): World {
  const root = mkdtempSync(join(tmpdir(), 'bro-loop-policy-'));
  const said: string[] = [];
  const errored: string[] = [];
  const updates: World['updates'] = [];
  const endRuns: string[] = [];
  const failDefer = { value: false };
  const statuses = new Map<string, string>();
  const candidates: World['candidates'] = [];
  const tasks = {
    get: (id: string) => {
      const s = statuses.get(id);
      return s === undefined ? undefined : { id, status: s };
    },
    getMany: (ids: string[]) =>
      ids.filter(id => statuses.has(id)).map(id => ({ id, status: statuses.get(id) })),
    update: (id: string, patch: Record<string, unknown>) => {
      updates.push({ id, patch });
      if (failDefer.value && ('defer' in patch || patch.status === 'deferred')) {
        throw new Error('defer failed');
      }
    },
  } as unknown as TaskStore;
  const deps: LoopDeps = {
    tasks,
    rev: {} as ReviewFacade,
    stateCache: null,
    specHas: () => false,
    say: m => said.push(m),
    error: m => errored.push(m),
    out: () => {},
    emitJson: () => {},
    now: () => NOW,
    sleepMs: async () => {},
    reapRuns: () => {},
    beginRun: () => {},
    endRun: slug => endRuns.push(slug),
    runLog: () => null,
    projectScope: () => ({ kind: 'test' }),
    claimCandidates: () => {
      const next = candidates.length > 1 ? candidates.shift() : candidates[0];
      return next ?? { candidates: [], foreign: 0 };
    },
    claimUpTo: () => [],
    laneFor: async () => ({}) as LoopLane,
    matrixHold: () => false,
    spawnWorker: async () => {},
    spawnTemplate: async () => 0,
    admitTemplate: () => ({ reservation: undefined, crossKind: [] }),
    providerWall: () => undefined,
    bootstrap: () => ({ status: 0, signal: null }),
    ...inertLoopDeps,
  };
  const ctx: LoopCtx = {
    deps,
    cfg: { ...DEFAULT_LOOP_CONFIG, ...cfgOver },
    act: {},
    intervalS: 60,
    json: false,
    backend: 'beads',
    repo: 'o/r',
    root,
    tails: [],
    stage: 'test',
    mirrorPolicy: { labels: [], excludeLabels: [], types: [], specLinked: true },
    q: freshLoopQueue(),
    ...over,
  };
  return { ctx, said, errored, updates, endRuns, failDefer, statuses, candidates, root };
}

function watchedNoteFacade(sha: string, onRead: () => void): ReviewFacade {
  return {
    prLink: () => '[#7](https://github.com/o/r/pull/7)',
    prMeta: () => ({
      state: 'OPEN',
      isDraft: false,
      url: 'https://github.com/o/r/pull/7',
      headSha: sha,
      headRef: 'loop/bro-x',
      baseRef: 'main',
      mergeable: 'MERGEABLE',
      mergeState: 'CLEAN',
    }),
    reviewThreads: async () => [],
    checks: () => [],
    checkAnnotations: () => new Map(),
    reviewedShas: () => [sha],
    labels: () => [],
    reviewNotes: async () => {
      onRead();
      return [
        {
          id: 'n1',
          author: 'svc-reconciler',
          bot: false,
          body: '2 Not met',
          createdAt: '2026-01-02T00:00:00Z',
        },
      ];
    },
    commitTimeAsync: async () => '2026-01-01T00:00:00Z',
  } as unknown as ReviewFacade;
}

function captureStateCache(write: (state: PrActState) => void): PrStateCache {
  return {
    read: () => null,
    write: (_target, state) => write(state),
    invalidate: () => {},
    invalidateAll: () => {},
    acquire: () => null,
    acquireAsync: async () => null,
  };
}

describe('loopPolicy.onGate — watched-note propagation (bro-1597)', () => {
  test('serviceGate enforces configured noteReviewers and applies botPatterns', async () => {
    const w = world();
    let noteReads = 0;
    let written: PrActState | undefined;
    w.ctx.deps.rev = watchedNoteFacade('a'.repeat(40), () => {
      noteReads += 1;
    });
    w.ctx.deps.stateCache = captureStateCache(state => {
      written = state;
    });
    w.ctx.act = {
      botPatterns: ['^svc[.-]'],
      noteReviewers: [
        {
          author: 'svc-reconciler',
          mode: 'advisory',
          blockPattern: String.raw`\b[1-9][0-9]*\s+Not met\b`,
        },
      ],
    };

    const verdict = await loopPolicy.onGate(w.ctx, member([bead('bro-x')], w.root, { pr: 7 }));

    assert.equal(verdict, 'parked');
    assert.equal(noteReads, 1);
    assert.equal(written?.noteReviewers?.[0]?.latest?.bot, true);
    assert.match(w.updates.map(u => JSON.stringify(u.patch)).join('\n'), /svc-reconciler/);
  });
});

describe('loopPolicy.select — the claim pick', () => {
  test('a drained queue selects nothing', () => {
    const w = world();
    w.candidates.push({ candidates: [], foreign: 0 });
    assert.equal(loopPolicy.select(w.ctx), undefined);
  });

  test('ceiling hold does not drain a queue while the gate stack is settling', async () => {
    const w = world({}, { maxOpenTotal: 1 });
    let open = true;
    w.ctx.deps.openFleetPrs = () => (open ? [{ pr: 1, headRef: 'loop/held', state: 'OPEN' }] : []);
    w.ctx.q.stack.push(member([], w.root));
    w.candidates.push({ candidates: [], foreign: 0 });

    assert.equal(await loopPolicy.tryClaim(w.ctx), false);
    assert.equal(w.ctx.q.drained, false);

    // The gate landing frees the stack and the ceiling; the next tick must
    // get a fresh readiness verdict instead of inheriting the held tick's
    // premature drain marker.
    w.ctx.q.stack.length = 0;
    open = false;
    assert.equal(await loopPolicy.tryClaim(w.ctx), false);
    assert.equal(w.ctx.q.drained, true);
  });

  test('a foreign-only remainder reports and selects nothing', () => {
    const w = world();
    w.candidates.push({ candidates: [], foreign: 3 });
    assert.equal(loopPolicy.select(w.ctx), undefined);
    assert.deepEqual(w.said, [
      'loop: 3 foreign-scope bead(s) remain — not claimable in this project',
    ]);
  });
});

describe('loopPolicy.select — parallel-mode disjointness (bro-5z43f)', () => {
  // object params — a bare string pair is exactly the generic-typing
  // shape the string-arguments rule exists to catch
  const keyed = (k: { id: string; label: string }): ReadyBead =>
    bead(k.id, { labels: [k.label], priority: 3 });
  const keyless = (k: { id: string }): ReadyBead => bead(k.id, { priority: 3 });
  // bead fixtures bind once — the truth table references the bindings
  // instead of repeating string arguments per row
  const flyCli = keyed({ id: 'bro-fly', label: 'area:cli' });
  const collideCli = keyed({ id: 'bro-collide', label: 'area:cli' });
  const freeWeb = keyed({ id: 'bro-free', label: 'area:web' });
  const freeCore = keyed({ id: 'bro-free', label: 'area:core' });
  const keylessBead = keyless({ id: 'bro-keyless' });
  const aCli = keyed({ id: 'bro-a', label: 'area:cli' });
  const bWeb = keyed({ id: 'bro-b', label: 'area:web' });

  const claimingWorld = (cfgOver: Partial<LoopConfig> = { parallel: 3 }): World => {
    const w = world({}, cfgOver);
    w.ctx.deps.claimUpTo = beads => beads.slice(0, 1);
    // rigNext's dep-gate probes store.neighbors — an empty edge set
    // reads actionable; the base harness omits the method entirely
    (w.ctx.deps.tasks as { neighbors?: unknown }).neighbors = () => [];
    // rigNext's ladder probes the store row — default every bead to an
    // open, unclaimed row so the pick reads 'step' without per-bead setup
    const tasks = w.ctx.deps.tasks as { get: (id: string) => unknown };
    const origGet = tasks.get;
    tasks.get = (id: string) => origGet.call(tasks, id) ?? { id, status: 'open' };
    return w;
  };

  /** One clustering case — the in-flight fleet, the ready queue, and
   *  the pick expectation. Data-driven: the clustering truth table IS
   *  the spec, so the table carries it row by row. */
  interface ParallelCase {
    name: string;
    flying: ReadyBead[][];
    ready: ReadyBead[];
    cfg?: Partial<LoopConfig>;
    pick?: string;
    held?: boolean;
  }

  const CASES: ParallelCase[] = [
    {
      name: 'a candidate colliding with an in-flight domain is never co-scheduled',
      flying: [[flyCli]],
      ready: [collideCli, freeWeb],
      pick: 'bro-free',
    },
    {
      name: 'every candidate colliding holds the queue — collision is not a drain',
      flying: [[flyCli]],
      ready: [collideCli],
      held: true,
    },
    {
      name: 'serial fallback — a keyless bead claims onto an empty fleet',
      flying: [],
      ready: [keylessBead],
      pick: 'bro-keyless',
    },
    {
      name: 'serial fallback — a keyless bead cannot join a keyed fleet',
      flying: [[flyCli]],
      ready: [keylessBead],
      held: true,
    },
    {
      name: 'a keyless occupant serializes the fleet — even keyed beads hold',
      flying: [[keyless({ id: 'bro-keyless-fly' })]],
      ready: [freeWeb],
      held: true,
    },
    {
      name: 'cap enforcement — a fleet at the parallel width admits nothing',
      flying: [
        [keyed({ id: 'bro-a', label: 'area:cli' })],
        [keyed({ id: 'bro-b', label: 'area:web' })],
      ],
      ready: [freeCore],
      cfg: { parallel: 2, maxOpen: 2 },
      held: true,
    },
    {
      name: 'parallel off — the legacy pick pays no collision attention',
      flying: [[flyCli]],
      ready: [collideCli],
      cfg: { parallel: 1 },
      pick: 'bro-collide',
    },
  ];

  for (const c of CASES) {
    test(c.name, () => {
      const w = claimingWorld(c.cfg ?? { parallel: 3 });
      for (const clump of c.flying) {
        w.ctx.q.stack.push(member(clump, w.root));
      }
      w.candidates.push({ candidates: c.ready, foreign: 0 });
      const picked = loopPolicy.select(w.ctx);
      // the fleet is observation-only — a pick never lands or parks
      assert.equal(w.ctx.q.stack.length, c.flying.length);
      assert.equal(w.ctx.q.drained, false);
      assert.equal(w.ctx.q.claimed, 0);
      if (c.pick !== undefined) {
        assert.equal(picked?.[0]?.id, c.pick);
        assert.equal(picked?.length, 1);
      } else {
        assert.equal(picked, undefined);
        assert.equal(w.ctx.q.parallelHeld, c.held === true ? true : undefined);
      }
    });
  }

  test('a raced admitted candidate is an inconclusive tick, never a drain', async () => {
    const w = claimingWorld({ parallel: 2, maxOpen: 2, maxOpenTotal: 0, diskMinSlots: 0 });
    w.ctx.q.stack.push(member([flyCli], w.root));
    w.candidates.push({ candidates: [freeWeb], foreign: 0 });
    // the candidate passes the disjointness proof but loses the claim
    // race inside pickLead — the queue still owes another probe
    w.ctx.deps.claimUpTo = () => [];

    assert.equal(await loopPolicy.tryClaim(w.ctx), false);
    assert.equal(w.ctx.q.drained, false);
  });
});

describe('pushLine — the operator-visible gate capacity', () => {
  test('parallel mode reports the lifted parallelCap denominator', () => {
    const w = world({}, { maxOpen: 1, parallel: 3 });
    assert.equal(
      pushLine(w.ctx, undefined, ['bro-a'], 1),
      'loop: bro-a pushed — worker pending (gate 1/3)'
    );
  });

  test('serial mode keeps maxOpen as the denominator', () => {
    const w = world({}, { maxOpen: 2, parallel: 1 });
    assert.equal(
      pushLine(w.ctx, undefined, ['bro-a'], 1),
      'loop: bro-a pushed — worker pending (gate 1/2)'
    );
  });
});

describe('loopPolicy.onPark — the park transition', () => {
  test('defers open beads with the wake stamp and leaves parked', () => {
    const w = world({}, { parkedWakeMin: 30 });
    w.statuses.set('b1', 'in_progress');
    const m = member([bead('b1')], w.root);
    const result = loopPolicy.onPark(w.ctx, m, 'loop: test park', NOW + 60_000);
    assert.equal(result, 'parked');
    // noteBead + the defer patch — the wake stamp overrides the cooldown
    const defer = w.updates.find(u => u.id === 'b1' && 'defer' in u.patch);
    assert.ok(defer !== undefined, 'expected a defer update for b1');
    assert.equal(defer.patch.defer, new Date(NOW + 60_000).toISOString());
    assert.equal(defer.patch.assignee, '');
    assert.ok(w.updates.some(u => u.id === 'b1' && typeof u.patch.notes === 'string'));
  });

  test('the default cooldown derives the wake from parkedWakeMin', () => {
    const w = world({}, { parkedWakeMin: 45 });
    w.statuses.set('b1', 'in_progress');
    const m = member([bead('b1')], w.root);
    loopPolicy.onPark(w.ctx, m, 'loop: test park');
    const defer = w.updates.find(u => u.id === 'b1' && 'defer' in u.patch);
    assert.equal(defer?.patch.defer, new Date(NOW + 45 * 60_000).toISOString());
  });
});

describe('loopPolicy.serviceMember — cadence and wall waits', () => {
  test('retains custody when a spawn refusal cannot defer the bead', async () => {
    const w = world();
    w.failDefer.value = true;
    w.statuses.set('b1', 'in_progress');
    w.ctx.deps.spawnWorker = async () => {
      throw new SpawnError('spawn refused', 'input');
    };
    const m = member([bead('b1')], w.root, { wallWaitUntil: NOW - 1 });

    assert.equal(await loopPolicy.serviceMember(w.ctx, m), 'parked');
    assert.deepEqual(w.endRuns, []);
    assert.ok(w.said.some(message => message.includes('custody retained')));
  });

  test('a member inside its wall wait is kept and re-polls at expiry', async () => {
    const w = world();
    const until = NOW + 120_000;
    const m = member([bead('b1')], w.root, { wallWaitUntil: until });
    const v = await loopPolicy.serviceMember(w.ctx, m);
    assert.equal(v, 'kept');
    assert.equal(m.nextPollAt, until);
    assert.equal(m.wallWaitUntil, until);
  });

  test('a member inside nextPollAt backoff is kept without dispatch', async () => {
    const w = world();
    const m = member([bead('b1')], w.root, {
      pr: 7,
      nextPollAt: NOW + 30_000,
    });
    const v = await loopPolicy.serviceMember(w.ctx, m);
    assert.equal(v, 'kept');
    // the backoff stamp survives — the member re-polls AT it, not before
    assert.equal(m.nextPollAt, NOW + 30_000);
  });
});

// --- topFillers — the breach edge's "what filled it" report (spec bro-v96mp) --

describe('topFillers — the filler report on a breach edge (bro-v96mp)', () => {
  const withDir = (fn: (dir: string) => void): void => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-fillers-'));
    try {
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('prefix-groups top consumers — tmp-* ×N names the leak family', () => {
    withDir(dir => {
      for (const n of ['tmp-11-aa', 'tmp-22-bb']) {
        mkdirSync(join(dir, n));
        writeFileSync(join(dir, n, 'blob'), Buffer.alloc(2 * 1024 * 1024));
      }
      mkdirSync(join(dir, 'node-compile-cache'));
      writeFileSync(join(dir, 'node-compile-cache', 'x'), Buffer.alloc(512 * 1024));
      const out = topFillers(dir);
      assert.match(out, /tmp-\* ×2 4M/);
      assert.match(out, /node-\* 1M/);
    });
  });

  test('nested sizes count toward the top-level group', () => {
    withDir(dir => {
      mkdirSync(join(dir, 'big', 'nested', 'deep'), { recursive: true });
      writeFileSync(join(dir, 'big', 'nested', 'deep', 'f'), Buffer.alloc(3 * 1024 * 1024));
      mkdirSync(join(dir, 'small'));
      writeFileSync(join(dir, 'small', 'f'), Buffer.alloc(1024));
      const out = topFillers(dir);
      assert.match(out, /^big 3M/);
      assert.match(out, /small 1M/);
    });
  });

  test('top 3 plus +more; an unlistable root answers empty', () => {
    withDir(dir => {
      for (const n of ['a-', 'b-', 'c-', 'd-']) {
        mkdirSync(join(dir, `${n}x`));
        writeFileSync(join(dir, `${n}x`, 'f'), Buffer.alloc(1024));
      }
      const out = topFillers(dir);
      assert.match(out, /\+more/);
    });
    assert.equal(topFillers('/nonexistent/bro-fillers'), '');
  });

  test('a tiny node budget truncates and says so', () => {
    withDir(dir => {
      mkdirSync(join(dir, 'deep', 'deeper'), { recursive: true });
      writeFileSync(join(dir, 'deep', 'deeper', 'f'), Buffer.alloc(1024));
      const out = topFillers(dir, { nodes: 1, ms: 60_000 });
      assert.match(out, /…/);
    });
  });

  test('the top-level listing itself is budget-bounded — a fat dir stops early', () => {
    withDir(dir => {
      // 40 same-family dirs; a 5-node budget must stop the enumeration
      // long before all 40 are even listed (the streamed opendir read
      // charges nodes as it goes — a readdirSync would see all 40 first)
      for (let i = 0; i < 40; i++) {
        mkdirSync(join(dir, `z-${String(i).padStart(3, '0')}`));
      }
      const out = topFillers(dir, { nodes: 5, ms: 60_000 });
      const m = /z-\* ×(\d+)/.exec(out);
      assert.ok(m !== null, `expected a z-* group, got: ${out}`);
      assert.ok(Number(m[1]) < 40, `listing ran past the budget: ${out}`);
      assert.match(out, /…/);
    });
  });

  test('a mount point on another device is neither descended nor counted', () => {
    withDir(dir => {
      // mnt/ is a top-level mount, big/inner a nested one — the stat
      // seam fakes a foreign st_dev for both subtrees (a real
      // bind-mount needs privileges the test doesn't have)
      mkdirSync(join(dir, 'mnt'));
      writeFileSync(join(dir, 'mnt', 'blob'), Buffer.alloc(3 * 1024 * 1024));
      mkdirSync(join(dir, 'big', 'inner'), { recursive: true });
      writeFileSync(join(dir, 'big', 'f'), Buffer.alloc(1024 * 1024));
      writeFileSync(join(dir, 'big', 'inner', 'x'), Buffer.alloc(5 * 1024 * 1024));
      const foreignRoots = [join(dir, 'mnt'), join(dir, 'big', 'inner')];
      const foreignStat = (p: string) => {
        const s = statSync(p);
        return foreignRoots.some(r => p === r || p.startsWith(`${r}/`))
          ? { dev: s.dev + 1, size: s.size }
          : s;
      };
      const out = topFillers(dir, { nodes: 60_000, ms: 1500 }, foreignStat);
      // big keeps only its own device's bytes — not inner's 5M
      assert.match(out, /^big 1M/);
      // and the mount root leaves the report entirely
      assert.doesNotMatch(out, /mnt/);
    });
  });

  test('a measured prefix survives truncation — partial sizes, not zeros', () => {
    withDir(dir => {
      // one dir of 2M files under a tiny budget: an eager listing burns
      // the nodes on enumeration and the measurer's first spent() check
      // would discard every streamed entry — the group then reports 0
      // ('big 1M'). Entries measured as they stream keep what they read
      mkdirSync(join(dir, 'big'));
      for (let i = 0; i < 10; i++) {
        writeFileSync(join(dir, 'big', `f${i}`), Buffer.alloc(2 * 1024 * 1024));
      }
      const out = topFillers(dir, { nodes: 5, ms: 60_000 });
      const m = /big (\d+(?:\.\d+)?)M/.exec(out);
      assert.ok(m !== null, `expected a big group, got: ${out}`);
      assert.ok(Number(m[1]) > 1, `expected partial bytes, got: ${out}`);
      assert.match(out, /…/);
    });
  });
});
