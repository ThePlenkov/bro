import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  fleetStatusPath,
  nextSeq,
  parseFleetState,
  pruneFleetStatus,
  readFleetState,
  writeFleetState,
} from '@broject/herdr-kit';
import {
  type ActEntry,
  gateFrag,
  type HerdrPaneRow,
  labelFor,
  managedPaneRows,
  paneLed,
  paneProcessLive,
  prFor,
  projectFleet,
  projectTree,
  prToken,
  silentBucketMin,
  statusString,
  type TreeInput,
  type WorkerCand,
  workerState,
  workerToken,
} from './herdr-projector.ts';

const H = 3_600_000;
const M = 60_000;
const NOW = Date.now();

const run = (
  o: Partial<{ silentMs: number | null; state: string; at: number; beadId: string }>
) => ({
  state: (o.state ?? 'running') as 'running' | 'dead',
  ...(o.beadId !== undefined ? { beadId: o.beadId } : {}),
  silentMs: o.silentMs ?? null,
  at: o.at ?? NOW,
});

const agent = (
  o: Partial<{
    live: boolean;
    terminal: 'exited' | 'interrupted' | 'lost' | 'stopped';
    silentMs: number | null;
    at: number;
    key: string;
    agent: string;
    provider: string;
    model: string;
    acpSessionId: string;
    log: string;
    acp: boolean;
    events: string;
    session: { id: string; events?: string };
  }>
) => ({
  key: o.key ?? 'mol-1',
  live: o.live ?? false,
  ...(o.terminal !== undefined ? { terminal: o.terminal } : {}),
  silentMs: o.silentMs ?? null,
  ...(o.agent !== undefined ? { agent: o.agent } : {}),
  ...(o.provider !== undefined ? { provider: o.provider } : {}),
  ...(o.model !== undefined ? { model: o.model } : {}),
  ...(o.acpSessionId !== undefined ? { acpSessionId: o.acpSessionId } : {}),
  ...(o.log !== undefined ? { log: o.log } : {}),
  ...(o.acp === true ? { acp: true } : {}),
  ...(o.events !== undefined ? { events: o.events } : {}),
  ...(o.session !== undefined ? { session: o.session } : {}),
  at: o.at ?? NOW,
});

const tree = (over: Partial<TreeInput> = {}): TreeInput => ({
  path: '/repo/trees/work-1',
  markerArmed: false,
  runs: [],
  agents: [],
  beads: [],
  act: [],
  now: NOW,
  stallMin: 30,
  ...over,
});

describe('workerState — the classifier matrix', () => {
  const runCand = (o: { live: boolean; silentMs?: number | null; at?: number }): WorkerCand => ({
    run: true,
    live: o.live,
    silentMs: o.silentMs ?? null,
    ...(o.live ? {} : { terminal: 'lost' as const }),
    at: o.at ?? NOW,
  });

  test('live run, fresh output → working', () => {
    assert.deepEqual(workerState([runCand({ live: true, silentMs: 5 * M })], 30), {
      state: 'working',
    });
  });

  test('live run silent past the stall window → silent bucket', () => {
    assert.deepEqual(workerState([runCand({ live: true, silentMs: 16.5 * H })], 30), {
      state: 'silent',
      silentMin: 960,
    });
    assert.deepEqual(workerState([runCand({ live: true, silentMs: 45 * M })], 30), {
      state: 'silent',
      silentMin: 45,
    });
  });

  test('silent under the stall floor → working', () => {
    assert.equal(workerState([runCand({ live: true, silentMs: 10 * M })], 30).state, 'working');
  });

  test('stallMin <= 0 disables silence — always working', () => {
    assert.equal(workerState([runCand({ live: true, silentMs: 900 * M })], 0).state, 'working');
  });

  test('dead run, no agent → lost', () => {
    assert.equal(workerState([runCand({ live: false })], 30).state, 'lost');
  });

  test('live run wins over a dead record (the respawn edge)', () => {
    const cands = [
      runCand({ live: false, at: NOW - 10 * M }),
      runCand({ live: true, silentMs: 1 * M, at: NOW }),
      { run: false, live: false, terminal: 'exited' as const, silentMs: null, at: NOW - M },
    ];
    assert.equal(workerState(cands, 30).state, 'working');
  });

  test('a live agent beats a dead run — respawned worker, not a corpse', () => {
    const cands = [runCand({ live: false }), { run: false, live: true, silentMs: 2 * M, at: NOW }];
    assert.equal(workerState(cands, 30).state, 'working');
  });

  test('a silent live agent buckets like a run — detached workers get LEDs', () => {
    const cands = [{ run: false, live: true, silentMs: 16.5 * H, at: NOW }];
    assert.deepEqual(workerState(cands, 30), { state: 'silent', silentMin: 960 });
  });

  test('live run outranks a co-resident live agent', () => {
    const cands = [
      { run: false, live: true, silentMs: 1 * M, at: NOW },
      runCand({ live: true, silentMs: 50 * M }),
    ];
    assert.deepEqual(workerState(cands, 30), { state: 'silent', silentMin: 50 });
  });

  test('no live → newest terminal record decides', () => {
    const cands = [
      { run: true, live: false, terminal: 'lost' as const, silentMs: null, at: NOW - 3 * H },
      { run: false, live: false, terminal: 'exited' as const, silentMs: null, at: NOW - M },
    ];
    assert.equal(workerState(cands, 30).state, 'exited');
    cands[1]!.at = NOW - 4 * H;
    assert.equal(workerState(cands, 30).state, 'lost');
  });

  test('stopped and interrupted are their own verdicts', () => {
    assert.equal(
      workerState([{ run: false, live: false, terminal: 'stopped', silentMs: null, at: NOW }], 30)
        .state,
      'stopped'
    );
    assert.equal(
      workerState(
        [{ run: false, live: false, terminal: 'interrupted', silentMs: null, at: NOW }],
        30
      ).state,
      'interrupted'
    );
  });

  test('nothing running → no verdict', () => {
    assert.deepEqual(workerState([], 30), {});
  });
});

describe('silentBucketMin', () => {
  test('5m steps under an hour, hourly above', () => {
    assert.equal(silentBucketMin(4 * M), 0);
    assert.equal(silentBucketMin(59 * M), 55);
    assert.equal(silentBucketMin(61 * M), 60);
    assert.equal(silentBucketMin(16.5 * H), 960);
    assert.equal(silentBucketMin(null), null);
  });
});

describe('gateFrag', () => {
  const st = (o: Record<string, unknown>) => ({ pr: 1, ...o });

  test('settled states first', () => {
    assert.equal(gateFrag(st({ state: 'MERGED' })), 'merged');
    assert.equal(gateFrag(st({ state: 'CLOSED' })), 'closed');
  });

  test('draft short-circuits findings', () => {
    assert.equal(gateFrag(st({ state: 'OPEN', isDraft: true, openThreads: 3 })), 'draft');
  });

  test('counts render compactly, conflicts last', () => {
    assert.equal(
      gateFrag(
        st({
          state: 'OPEN',
          openThreads: 4,
          ciFailing: 3,
          sastPending: 6,
          mergeable: 'CONFLICTING',
        })
      ),
      '4t/3f/6sast/conflicts'
    );
    assert.equal(gateFrag(st({ state: 'OPEN', ciFailing: 1 })), '1f');
    assert.equal(gateFrag(st({ state: 'OPEN', mergeable: 'CONFLICTING' })), 'conflicts');
  });

  test('only in-flight → pending; clean → ok', () => {
    assert.equal(gateFrag(st({ state: 'OPEN', ciPending: 2 })), 'pending');
    assert.equal(gateFrag(st({ state: 'OPEN', reviewersPending: 1 })), 'pending');
    assert.equal(gateFrag(st({ state: 'OPEN' })), 'ok');
  });
});

describe('prFor — the orthogonal PR layer', () => {
  const act = (o: Partial<ActEntry['state']> = {}, fetchedAt = NOW): ActEntry[] => [
    { fetchedAt, state: { pr: 765, ...o } },
  ];
  const beads = [{ id: 'b1', link: 'https://github.com/o/r/pull/765' }];

  test('bead link supplies the number without a cache entry', () => {
    assert.deepEqual(prFor(undefined, 'b1', beads, [], NOW), { pr: 765 });
  });

  test('branch joins the act cache by headRef', () => {
    const r = prFor('work/b1', 'b1', [], act({ headRef: 'work/b1', openThreads: 2 }), NOW);
    assert.deepEqual(r, { pr: 765, gate: '2t' });
  });

  test('link PR resolves the gate by number when headRef differs', () => {
    const r = prFor(undefined, 'b1', beads, act({ headRef: 'other', ciPending: 1 }), NOW);
    assert.deepEqual(r, { pr: 765, gate: 'pending' });
  });

  test('a stale cache entry is absent, not a verdict', () => {
    assert.deepEqual(
      prFor('work/b1', 'b1', [], act({ headRef: 'work/b1', openThreads: 9 }, NOW - 2 * H), NOW),
      {}
    );
  });

  test('no bead and no branch match → nothing', () => {
    assert.deepEqual(prFor(undefined, undefined, [], [], NOW), {});
  });
});

describe('rendering — label + status token', () => {
  test('worker token formats the bucket', () => {
    assert.equal(workerToken({ state: 'silent', silentMin: 45 }), 'silent45m');
    assert.equal(workerToken({ state: 'silent', silentMin: 960 }), 'silent16h');
    assert.equal(workerToken({ state: 'working' }), 'working');
    assert.equal(workerToken({ state: 'lost' }), 'lost');
  });

  test('pr token carries the gate fragment', () => {
    assert.equal(prToken({ pr: 765, gate: '4t/3f' }), '#765 4t/3f');
    assert.equal(prToken({ pr: 765 }), '#765');
    assert.equal(prToken({ state: 'lost' }), 'no PR');
    assert.equal(prToken({ armed: true }), 'no PR');
    assert.equal(prToken({}), undefined);
  });

  test('the full stack — the goal shape', () => {
    const p = { state: 'silent' as const, silentMin: 960, pr: 765, gate: '4t/3f/6sast/conflicts' };
    assert.equal(statusString(p), 'silent16h·#765 4t/3f/6sast/conflicts');
  });

  test('the label is the lane icon + worktree basename — state lives on the LED', () => {
    assert.equal(labelFor('/repo/trees/bro--bro-x1y2z', {}), '⚙️ bro--bro-x1y2z');
    assert.equal(labelFor('/repo/trees/work-1', {}), '⚙️ work-1');
    // 🤖 marks a bro-owned agent session — the acp lane, and (bro-2dc)
    // any live registry agent on a CLI provider
    assert.equal(labelFor('/repo/trees/bot-1', { acp: true }), '🤖 bot-1');
  });
});

describe('projectTree — end to end over injected planes', () => {
  test('crashed loop run → [lost·no PR]', () => {
    const { projection, title } = projectTree(
      tree({
        runs: [run({ state: 'dead', at: NOW - H, beadId: 'b1' })],
        beads: [{ id: 'b1', title: 'Fix it' }],
      })
    );
    assert.equal(title, 'Fix it');
    assert.equal(projection.state, 'lost');
    assert.equal(statusString(projection), 'lost·no PR');
  });

  test('armed session tree, nothing running → no PR in the token when unarmed would carry none', () => {
    const armed = projectTree(tree({ claim: 'b1', markerArmed: false }));
    assert.equal(statusString(armed.projection), 'no PR');
    const idle = projectTree(tree());
    assert.equal(statusString(idle.projection), '');
  });

  test('live run + fresh act entry → silent bucket + PR fragment', () => {
    const { projection } = projectTree(
      tree({
        branch: 'work/b1',
        runs: [run({ silentMs: 16.5 * H, beadId: 'b1' })],
        act: [
          {
            fetchedAt: NOW,
            state: { pr: 765, headRef: 'work/b1', state: 'OPEN', ciFailing: 1 },
          },
        ],
      })
    );
    assert.equal(statusString(projection), 'silent16h·#765 1f');
  });

  test('agent stopped beats an older dead run', () => {
    const { projection } = projectTree(
      tree({
        runs: [run({ state: 'dead', at: NOW - 3 * H })],
        agents: [agent({ terminal: 'stopped', at: NOW - M })],
      })
    );
    assert.equal(projection.state, 'stopped');
  });
});

describe('the session owner — who the `bro: session` pane attaches (bro-nwl5g)', () => {
  test('a lone carrier lends its session fields to the projection', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            live: true,
            silentMs: M,
            provider: 'oc',
            model: 'm1',
            acpSessionId: 'ses_live',
            log: '/native-1.log',
          }),
        ],
      })
    );
    assert.deepEqual(
      {
        acpSessionId: projection.acpSessionId,
        provider: projection.provider,
        model: projection.model,
        log: projection.log,
      },
      { acpSessionId: 'ses_live', provider: 'oc', model: 'm1', log: '/native-1.log' }
    );
  });

  test('a live carrier outranks a newer dead one — watch the running agent', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            key: 'dead-newer',
            terminal: 'exited',
            acpSessionId: 'ses_dead',
            provider: 'oc',
            log: '/dead.log',
            at: NOW,
          }),
          agent({
            key: 'live-older',
            live: true,
            silentMs: M,
            acpSessionId: 'ses_live',
            provider: 'kilo',
            log: '/live.log',
            at: NOW - 10 * M,
          }),
        ],
      })
    );
    assert.equal(projection.acpSessionId, 'ses_live');
    assert.equal(projection.provider, 'kilo');
  });

  test('a live non-carrier never inherits session fields from a dead carrier', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            key: 'dead-carrier',
            terminal: 'exited',
            acpSessionId: 'old-session',
            provider: 'old-provider',
            log: '/old.log',
            at: NOW - H,
          }),
          agent({
            key: 'live-agent',
            live: true,
            silentMs: M,
            agent: 'new-agent',
            at: NOW,
          }),
        ],
      })
    );
    assert.equal(projection.agent, 'new-agent');
    assert.equal(projection.acpSessionId, undefined);
    assert.equal(projection.provider, undefined);
    assert.equal(projection.log, undefined);
  });

  test('inside one liveness class the newest carrier wins', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            key: 'old',
            terminal: 'exited',
            acpSessionId: 'ses_old',
            log: '/old.log',
            at: NOW - 2 * H,
          }),
          agent({
            key: 'new',
            terminal: 'lost',
            log: '/new.log',
            at: NOW - H,
          }),
        ],
      })
    );
    assert.equal(projection.acpSessionId, undefined);
    assert.equal(projection.log, '/new.log');
  });

  test('a log-only agent still names the pane its stream', () => {
    const { projection } = projectTree(
      tree({
        agents: [agent({ key: 'cli', live: true, silentMs: M, log: '/cli.log' })],
      })
    );
    assert.equal(projection.acpSessionId, undefined);
    assert.equal(projection.log, '/cli.log');
  });

  test('no carrier — no session fields at all', () => {
    const { projection } = projectTree(tree({ agents: [agent({ live: true, silentMs: M })] }));
    assert.equal(projection.acpSessionId, undefined);
    assert.equal(projection.provider, undefined);
    assert.equal(projection.log, undefined);
  });

  test('a foreign session bind projects without a registry agent', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            key: 'session:42',
            live: true,
            silentMs: M,
            session: { id: 'foreign-session-42' },
          }),
        ],
      })
    );
    assert.deepEqual(projection.session, { id: 'foreign-session-42' });
    assert.equal(projection.state, 'working');
  });

  test('an acp carrier lends the lane verdict + the events archive (spec bro-l8wqu)', () => {
    const { projection } = projectTree(
      tree({
        agents: [
          agent({
            live: true,
            silentMs: M,
            provider: 'oc',
            acpSessionId: 'ses_live',
            log: '/native-1.log',
            acp: true,
            events: '/repo/.git/bro/agents/a1.events.jsonl',
          }),
        ],
      })
    );
    assert.equal(projection.acp, true);
    assert.equal(projection.events, '/repo/.git/bro/agents/a1.events.jsonl');
  });

  test('a non-acp carrier lends neither lane nor events', () => {
    const { projection } = projectTree(
      tree({
        agents: [agent({ live: true, silentMs: M, provider: 'oc', log: '/cli.log' })],
      })
    );
    assert.equal(projection.acp, undefined);
    assert.equal(projection.events, undefined);
  });
});

describe('paneLed — the pane semantic-state mapping (bro-idsat)', () => {
  test('silent without a bucket falls back to bare working', () => {
    assert.deepEqual(paneLed({ state: 'silent' }), { state: 'working' });
  });

  test('working → working, silent → working + bucket message', () => {
    assert.deepEqual(paneLed({ state: 'working' }), { state: 'working' });
    assert.deepEqual(paneLed({ state: 'silent', silentMin: 45 }), {
      state: 'working',
      message: 'silent45m',
    });
    assert.deepEqual(paneLed({ state: 'silent', silentMin: 960 }), {
      state: 'working',
      message: 'silent16h',
    });
  });

  test('interrupted/lost → blocked carrying the cause word', () => {
    assert.deepEqual(paneLed({ state: 'interrupted' }), {
      state: 'blocked',
      message: 'interrupted',
    });
    assert.deepEqual(paneLed({ state: 'lost' }), { state: 'blocked', message: 'lost' });
  });

  test('exited/stopped → idle — the pane is a dashboard, never released', () => {
    assert.deepEqual(paneLed({ state: 'exited' }), { state: 'idle', message: 'exited' });
    assert.deepEqual(paneLed({ state: 'stopped' }), { state: 'idle', message: 'stopped' });
  });

  test('no worker verdict — armed reads unknown, unarmed reads idle', () => {
    assert.deepEqual(paneLed({ armed: true }), { state: 'unknown' });
    assert.deepEqual(paneLed({}), { state: 'idle' });
    assert.deepEqual(paneLed({ armed: false }), { state: 'idle' });
  });
});

describe('managed panes — discovery and process liveness', () => {
  const rows: HerdrPaneRow[] = [
    { pane_id: 'w1:p1', label: 'bro: native-1' },
    { pane_id: 'w1:p2' },
    { pane_id: 'w1:p5', label: 'scratch' },
    { pane_id: 'w1:p3', label: '✖ bro: native-2' },
    { pane_id: 'w1:p4', label: 'bro: status' },
  ];

  test('bro-owned labels select mirrors and role panes, never user panes', () => {
    assert.deepEqual(
      managedPaneRows(rows).map(r => r.pane_id),
      ['w1:p1', 'w1:p3', 'w1:p4']
    );
  });

  test('an unlabeled ledger pane appends; a conflicting label stays excluded', () => {
    assert.deepEqual(
      managedPaneRows(rows, ['w1:p2', 'w1:p5', 'w1:p4', 'missing']).map(r => r.pane_id),
      ['w1:p1', 'w1:p3', 'w1:p4', 'w1:p2']
    );
  });

  test('only a non-shell foreground proves a live report carrier', () => {
    assert.equal(
      paneProcessLive({ shell_pid: 10, foreground_processes: [{ pid: 10 }, { pid: 11 }] }),
      true
    );
    assert.equal(paneProcessLive({ shell_pid: 10, foreground_processes: [{ pid: 10 }] }), false);
    assert.equal(paneProcessLive({ foreground_processes: [{ pid: 11 }] }), false);
    assert.equal(paneProcessLive(undefined), false);
  });
});

describe('projectFleet — no herdr, no writes, no throw', () => {
  test('unreachable herdr degrades to a quiet skip', () => {
    const prev = process.env.HERDR_BIN_PATH;
    process.env.HERDR_BIN_PATH = '/nonexistent/herdr';
    try {
      const r = projectFleet(mkdtempSync(join(tmpdir(), 'proj-')));
      assert.deepEqual(r, { reachable: false, workspaces: 0, writes: 0, files: 0, leds: 0 });
    } finally {
      if (prev === undefined) delete process.env.HERDR_BIN_PATH;
      else process.env.HERDR_BIN_PATH = prev;
    }
  });
});

/** A fake `herdr` for the projectFleet integration test — every argv
 *  lands in FAKE_HERDR_LOG (one JSON line each); `worktree list` and
 *  `workspace list` answer from FAKE_HERDR_SCENARIO; anything else is
 *  an empty success envelope. */
describe('fleet-state — the state file contract', () => {
  const base = (): string => mkdtempSync(join(tmpdir(), 'fstate-'));
  const doc = (over: Record<string, unknown> = {}) => ({
    v: 1 as const,
    worktree: '/repo/trees/t1',
    workspace: 'w1',
    title: 't1',
    status: 'working·#7',
    led: { state: 'working' as const },
    ts: NOW,
    ...over,
  });

  test('the path is basename + realpath hash — same tree resolves identically', () => {
    const b = base();
    const tree = mkdtempSync(join(tmpdir(), 'fstate-tree-'));
    const a = fleetStatusPath(b, tree);
    assert.equal(a, fleetStatusPath(b, tree));
    // same basename, different realpath → different file
    assert.notEqual(fleetStatusPath(b, '/no/such/a'), fleetStatusPath(b, '/no/such2/a'));
    assert.ok(a.endsWith('.json'));
  });

  test('write → read round-trips; identical content is a no-op', () => {
    const b = base();
    const p = fleetStatusPath(b, '/repo/trees/t1');
    assert.equal(writeFleetState(p, doc()), true);
    assert.deepEqual(readFleetState(p), doc());
    assert.equal(writeFleetState(p, doc()), false);
    // a moved verdict rewrites
    assert.equal(writeFleetState(p, doc({ led: { state: 'idle' } })), true);
  });

  test('parse rejects torn or wrong-version documents', () => {
    assert.equal(parseFleetState('not json'), undefined);
    assert.equal(parseFleetState(JSON.stringify({ v: 2 })), undefined);
    assert.equal(parseFleetState(JSON.stringify(doc({ led: { state: 'spinning' } }))), undefined);
    assert.deepEqual(parseFleetState(JSON.stringify(doc())), doc());
  });

  test('session fields ride the doc — good values keep, bad values strip', () => {
    const withSession = doc({
      acpSessionId: 'ses_1',
      provider: 'oc',
      model: 'm1',
      log: '/l.log',
    });
    assert.deepEqual(parseFleetState(JSON.stringify(withSession)), withSession);
    const torn = doc({ acpSessionId: 42, provider: null, model: [], log: '/l.log' });
    const parsed = parseFleetState(JSON.stringify(torn));
    assert.equal(parsed?.acpSessionId, undefined);
    assert.equal(parsed?.provider, undefined);
    assert.equal(parsed?.model, undefined);
    assert.equal(parsed?.log, '/l.log');
    // a stripped malformed field must not invalidate the whole doc
    assert.equal(parsed?.workspace, 'w1');
  });

  test('prune keeps named files and drops the rest', () => {
    const b = base();
    const keep = fleetStatusPath(b, '/repo/trees/keep');
    const drop = fleetStatusPath(b, '/repo/trees/drop');
    writeFleetState(keep, doc());
    writeFleetState(drop, doc());
    pruneFleetStatus(b, new Set([keep]));
    assert.ok(readFleetState(keep) !== undefined);
    assert.equal(readFleetState(drop), undefined);
  });

  test('nextSeq is monotonic through a clock regress', () => {
    const a = nextSeq(NOW);
    const b = nextSeq(NOW - 60_000);
    assert.ok(b > a, `${b} should exceed ${a}`);
  });
});
