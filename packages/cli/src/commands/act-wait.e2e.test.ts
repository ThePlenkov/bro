import { describe, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prStateCache } from '@broject/act';
import {
  initRepo,
  installFakeHost,
  inside,
  readHostState,
  runCli,
  writeHostState,
  git,
} from './testrepo.ts';

/** Repo + fake review host — `act wait` polls host.json through the
 *  fixture connector; a blocked settle writes its finding into
 *  .git/bro/watches (verdict marker) and .git/bro/notify (mailbox drop). */
function fixture() {
  const { root, main } = initRepo('bro-act-wait-');
  installFakeHost(main);
  writeFileSync(
    join(main, 'bro.config.json'),
    JSON.stringify({
      plugins: ['./fakehost.ts'],
      connectors: { reviews: 'fakehost' },
      // no review bots in the fake host — the green-settle window would
      // only burn the test timeout
      act: { reviewSettleMinutes: 0 },
    })
  );
  return { root, main };
}

const THREAD = {
  id: 't1',
  resolved: false,
  outdated: false,
  comment: {
    author: 'reviewer',
    bot: false,
    path: 'work.txt',
    line: 1,
    body: 'fix this first',
    createdAt: '2026-01-01',
  },
};

interface RepoRef {
  main: string;
}

const notifyDir = ({ main }: RepoRef): string => join(main, '.git', 'bro', 'notify');
const watchesDir = ({ main }: RepoRef): string => join(main, '.git', 'bro', 'watches');

const drops = (repo: RepoRef): Array<Record<string, unknown>> => {
  const nd = notifyDir(repo);
  if (!existsSync(nd)) {
    return [];
  }
  return readdirSync(nd)
    .filter(f => f.endsWith('.txt'))
    .map(f => JSON.parse(readFileSync(join(nd, f), 'utf8')) as Record<string, unknown>);
};

const verdicts = (repo: RepoRef): Array<Record<string, unknown>> => {
  const wd = watchesDir(repo);
  if (!existsSync(wd)) {
    return [];
  }
  return readdirSync(wd)
    .filter(f => f.includes('-blocked-'))
    .map(f => JSON.parse(readFileSync(join(wd, f), 'utf8')) as Record<string, unknown>);
};

function ownershipFixture() {
  const f = fixture();
  const config = JSON.parse(readFileSync(join(f.main, 'bro.config.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  config.modes = { default: 'code' };
  writeFileSync(join(f.main, 'bro.config.json'), JSON.stringify(config));
  return f;
}

function writeOwnershipHost({ main }: RepoRef): void {
  writeHostState(join(main, 'host.json'), {
    prOpened: true,
    prState: 'OPEN',
    currentPr: {
      pr: 7,
      state: 'OPEN',
      url: 'https://example.test/o/r/pull/7',
      headRef: 'main',
    },
  });
}

interface OwnershipHookInput extends RepoRef {
  event: 'pre-tool' | 'post-tool';
  command: string;
  sessionId?: string;
  success?: boolean;
  toolUseId?: string;
}

function ownershipHook({
  main,
  event,
  command,
  sessionId = 's1',
  success = true,
  toolUseId,
}: OwnershipHookInput) {
  return runCli(['hooks', event], {
    cwd: main,
    input: JSON.stringify({
      session_id: sessionId,
      tool_name: 'exec',
      tool_input: { command },
      ...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
      ...(event === 'post-tool' ? { tool_response: { success } } : {}),
    }),
  });
}

function actMarker({ main, sessionId = 's1' }: RepoRef & { sessionId?: string }): string {
  return readFileSync(join(main, '.git', 'bro', 'hooks', `${sessionId}.act`), 'utf8');
}

function assertCoverageHandoff(main: string): void {
  const handoffPath = join(main, '.git', 'bro', 'handoffs', '7.json');
  assert.ok(existsSync(handoffPath), 'blocked settle wrote no coverage handoff');
  const rec = JSON.parse(readFileSync(handoffPath, 'utf8')) as {
    pr: number;
    owner: string;
    blockers: string[];
    note?: string;
  };
  assert.equal(rec.pr, 7);
  assert.ok(rec.owner.length > 0);
  assert.deepEqual(rec.blockers, ['1 unresolved review thread(s)']);
  assert.match(rec.note ?? '', /blocked/);
}

describe('act ownership — resolution-time recording (bro-1854)', () => {
  test('implicit act wait journals the resolved PR and post-tool folds it into the arm marker', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      const command = 'bro act wait --interval 1 --timeout 1';
      assert.equal(
        ownershipHook({ main, event: 'pre-tool', command, toolUseId: 'call-1' }).code,
        0
      );
      const r = runCli(['act', 'wait', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(
        ownershipHook({ main, event: 'post-tool', command, toolUseId: 'call-1' }).code,
        0
      );
      const lines = actMarker({ main }).split('\n');
      assert.equal(lines.filter(line => line === 'own:#7').length, 1);
    });
  });

  test('post-tool-only hosts fall back to verb and recency correlation', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      const command = 'bro act resolve --thread t1';
      const r = runCli(['act', 'resolve', '--thread', 't1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(ownershipHook({ main, event: 'post-tool', command }).code, 0);
      assert.match(actMarker({ main }), /^own:#7$/m);
    });
  });

  test('an implicit resolve is swept from a neutral branch as an owned uncovered PR', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      const command = 'bro act resolve --thread t1';
      assert.equal(ownershipHook({ main, event: 'pre-tool', command }).code, 0);
      const r = runCli(['act', 'resolve', '--thread', 't1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(ownershipHook({ main, event: 'post-tool', command }).code, 0);
      assert.match(actMarker({ main }), /^own:#7$/m);
      git(['checkout', '-q', '-b', 'neutral'], main);
      const stop = runCli(['hooks', 'stop'], {
        cwd: main,
        input: JSON.stringify({ session_id: 's1' }),
      });
      assert.equal(stop.code, 0, stop.stderr);
      assert.match(stop.stdout, /"decision":"block"/);
      assert.match(stop.stdout, /PR #7: open and uncovered/);
    });
  });

  test('proof-bearing ownership survives a failed compound shell result', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      const command = 'bro act wait --interval 1 --timeout 1 && false';
      assert.equal(ownershipHook({ main, event: 'pre-tool', command }).code, 0);
      const r = runCli(['act', 'wait', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(
        ownershipHook({
          main,
          event: 'post-tool',
          command,
          success: false,
        }).code,
        0
      );
      assert.match(actMarker({ main }), /^own:#7$/m);
    });
  });

  test('an implicit reply journals its resolved target after the mutation lands', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      const r = runCli(['act', 'reply', '--thread', 't1', '--comment', 'answered'], {
        cwd: main,
      });
      assert.equal(r.code, 0, r.stderr);
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      const [name] = readdirSync(journal).filter(file => file.endsWith('.json'));
      assert.ok(name, 'reply resolution journal exists');
      const entry = JSON.parse(readFileSync(join(journal, name), 'utf8')) as Record<
        string,
        unknown
      >;
      assert.equal(entry.verb, 'reply');
      assert.equal(entry.pr, 7);
    });
  });

  test('a recency-only thread target guess is not ownership evidence', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prOpened: true, prState: 'OPEN' });
      const r = runCli(['act', 'resolve', '--thread', 't1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      const journal = join(main, '.git', 'bro', 'act-resolutions');
      const entries = existsSync(journal)
        ? readdirSync(journal).filter(file => file.endsWith('.json'))
        : [];
      assert.deepEqual(entries, []);
    });
  });

  test('explicit ownership still comes from the text scan when the journal is broken', () => {
    const { root, main } = ownershipFixture();
    inside(main, root, () => {
      writeOwnershipHost({ main });
      mkdirSync(join(main, '.git', 'bro'), { recursive: true });
      writeFileSync(join(main, '.git', 'bro', 'act-resolutions'), 'not a directory');
      const command = 'bro act wait 7 --interval 1 --timeout 1';
      assert.equal(ownershipHook({ main, event: 'pre-tool', command }).code, 0);
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(ownershipHook({ main, event: 'post-tool', command }).code, 0);
      const lines = actMarker({ main }).split('\n');
      assert.equal(lines.filter(line => line === 'own:#7').length, 1);
    });
  });
});

describe('act wait — a blocked settle is a finding (bro-q4iq0)', () => {
  test('a blocked settle on a still-open PR writes the coverage handoff (bro-1623 relay)', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN', threads: [THREAD] });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 1, r.stderr);
      // ownership passed, not lapsed: the handoff record carries the
      // verdict's blockers and names the continuation owner before the
      // watch marker retires
      assertCoverageHandoff(main);
    });
  });

  test('BLOCKED exit also drops a keyed mailbox event and a verdict marker', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN', threads: [THREAD] });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stdout, /exit_gate=BLOCKED/);

      // the mailbox drop — what a mid-turn postTool or session-start
      // drain delivers
      const [ev] = drops({ main });
      assert.ok(ev);
      assert.equal(ev.topic, 'act');
      assert.equal(ev.kind, 'block');
      assert.equal(ev.key, 'act-wait-7');
      assert.equal(ev.source, 'act-wait');
      assert.equal(ev.ref, 'https://example.test/o/r/pull/7');
      assert.match(String(ev.payload), /settled BLOCKED/);
      assert.match(String(ev.payload), /1 unresolved review thread/);

      // the verdict marker — the durable record session-start flags
      const [m] = verdicts({ main });
      assert.ok(m);
      assert.equal(m.verdict, 'blocked');
      assert.equal(m.pr, 7);
      assert.equal(m.merge, false);
      assert.deepEqual(m.blockers, ['1 unresolved review thread(s)']);
    });
  });

  test('a second blocked wait supersedes its own pending drop — one finding', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN', threads: [THREAD] });
      const args = ['act', 'wait', '7', '--interval', '1', '--timeout', '1'];
      assert.equal(runCli(args, { cwd: main }).code, 1);
      assert.equal(runCli(args, { cwd: main }).code, 1);
      const all = drops({ main });
      assert.equal(all.length, 1);
      assert.equal(all[0]!.key, 'act-wait-7');
      // the re-watch supersedes the stale verdict too — its watchEnd
      // sweeps the covered marker, its own blocked settle writes the
      // fresh one: the finding is always the latest verdict
      assert.equal(verdicts({ main }).length, 1);
    });
  });

  test('a green settle drops the act:result event — the wait-finished moment', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN' });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /exit_gate=OK/);
      // "wait finished" is a human moment even when nothing went wrong —
      // notify.sinks hear it (spec: specs/bro-huy5o.8.md); same key as
      // the blocked verdict so a late green supersedes earlier BLOCKED news
      const [ev] = drops({ main });
      assert.ok(ev);
      assert.equal(ev.topic, 'act');
      assert.equal(ev.kind, 'result');
      assert.equal(ev.key, 'act-wait-7');
      assert.equal(ev.source, 'act-wait');
      assert.match(String(ev.payload), /settled GREEN/);
      assert.deepEqual(verdicts({ main }), []);
    });
  });

  test('session-start rehydrates the verdict line and the drained drop', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN', threads: [THREAD] });
      assert.equal(
        runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main }).code,
        1
      );
      const r = runCli(['hooks', 'session-start'], {
        cwd: main,
        input: JSON.stringify({ session_id: 's1' }),
        // the user mailbox drains too — pin XDG so the test never eats
        // a real session's drops
        env: { XDG_STATE_HOME: join(root, 'xdg-state') },
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /settled BLOCKED/);
      assert.match(r.stdout, /1 unresolved review thread/);
      assert.match(r.stdout, /bro notify — 1 mailbox message/);
    });
  });
});

describe('act wait — a landed PR is a verdict, not a failure (bro-0i1lm)', () => {
  test('a merged settle names the landing and its actor', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      // somebody else landed it while the watcher was away — the merge
      // goal is satisfied, so the wait says so instead of going quiet
      writeHostState(join(main, 'host.json'), { prState: 'MERGED', mergedBy: 'ThePlenkov' });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--merge'], {
        cwd: main,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /was already merged by ThePlenkov/);
      // the PR ref is a link, never a bare number
      assert.match(r.stdout, /\[#7\]\(https:\/\/example\.test\/o\/r\/pull\/7\)/);
      // the journal names the actor too — a dead watcher leaves this behind
      const [ev] = drops({ main });
      assert.ok(ev);
      assert.equal(ev.kind, 'result');
      assert.match(String(ev.payload), /settled MERGED by ThePlenkov/);
    });
  });

  test('a host that cannot name the actor still gets a verdict', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'MERGED' });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--merge'], {
        cwd: main,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /was already merged/);
      assert.doesNotMatch(r.stdout, /was already merged by/);
      const [ev] = drops({ main });
      assert.ok(ev);
      assert.match(String(ev.payload), /settled MERGED$/);
    });
  });

  test('a PR merged while the gate was still blocked is a landing, not a block', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      // the race: another actor landed the PR while the checks were red.
      // The gate's state cannot demote a landed PR to a blocked one.
      writeHostState(join(main, 'host.json'), {
        prState: 'MERGED',
        mergedBy: 'ThePlenkov',
        threads: [THREAD],
      });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--merge'], {
        cwd: main,
      });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /was already merged by ThePlenkov/);
      // the verdict is the landing — no BLOCKED drop, no blocked marker
      const evs = drops({ main });
      assert.equal(evs.length, 1);
      const ev = evs[0];
      assert.ok(ev);
      assert.equal(ev.kind, 'result');
      assert.match(String(ev.payload), /settled MERGED by ThePlenkov/);
      assert.equal(verdicts({ main }).length, 0);
    });
  });

  test('the json settle carries the verdict — the caller reads it', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'MERGED', mergedBy: 'ThePlenkov' });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--json'], {
        cwd: main,
      });
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout) as { verdict?: string; pr?: { mergedBy?: string } };
      assert.equal(out.verdict, 'was already merged by ThePlenkov');
      assert.equal(out.pr?.mergedBy, 'ThePlenkov');
    });
  });

  test('an external merge after the final poll never settles BLOCKED — the settle tail re-reads NOW (bro#1819)', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      // the #1819 race: the wait's last snapshot is OPEN with one
      // unresolved thread and nothing pending — the poll loop settles
      // on it. By the time the settle branch is chosen the PR has been
      // merged externally (the thread resolution landed with it).
      // readQueues.meta scripts exactly that: the gate's meta read is
      // OPEN, the settle tail's re-fetch sees MERGED. The verdict must
      // be the landing, never a stale BLOCKED.
      writeHostState(join(main, 'host.json'), {
        prState: 'OPEN',
        threads: [THREAD],
        readQueues: { meta: [{}, { state: 'MERGED', mergedBy: 'ThePlenkov' }] },
      });
      const r = runCli(['act', 'wait', '7', '--interval', '1', '--timeout', '1'], { cwd: main });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /was already merged by ThePlenkov/);
      const evs = drops({ main });
      assert.equal(evs.length, 1);
      assert.match(String(evs[0]?.payload), /settled MERGED by ThePlenkov/);
      assert.equal(verdicts({ main }).length, 0);
    });
  });
});

/** The newly-blocked-gate terminal coverage, asserted as one unit: the
 *  handoff record (naming blockers and the continuation owner), the
 *  blocked verdict marker session-start rehydrates, the keyed mailbox
 *  drop a live session drains, and no live watch marker surviving. The
 *  handoff-before-retire ordering itself is proven by the waitForGate
 *  unit regression in packages/act; this black-box test synchronizes on
 *  the keyed mailbox drop because recordBlockedVerdict publishes it
 *  after waitForGate has returned (handoff written, marker retired) and
 *  after the verdict marker lands. Once it exists, the terminal state
 *  is ordered by the implementation and can be asserted without racing
 *  the detached child. */
async function assertBlockedCoverage(repo: RepoRef): Promise<void> {
  const deadline = Date.now() + 15_000;
  let ev: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    ev = drops(repo).find(d => d.kind === 'block' && d.key === 'act-wait-7');
    if (ev !== undefined) {
      break;
    }
    await new Promise(res => setTimeout(res, 100));
  }
  // the keyed mailbox drop — what a live session drains mid-turn, and
  // this test's terminal synchronization point
  assert.ok(ev, 'no keyed mailbox drop');
  assert.equal(ev.kind, 'block');
  assert.equal(ev.key, 'act-wait-7');
  assert.match(String(ev.payload), /settled BLOCKED/);
  // the structured coverage handoff names the blockers and owner
  assertCoverageHandoff(repo.main);
  // the blocked verdict marker — what session-start rehydrates
  const [v] = verdicts(repo);
  assert.ok(v, 'no blocked verdict marker');
  assert.equal(v.verdict, 'blocked');
  assert.deepEqual(v.blockers, ['1 unresolved review thread(s)']);
  // the live watch marker retired — only the verdict remains
  const live = existsSync(watchesDir(repo))
    ? readdirSync(watchesDir(repo)).filter(f => f.endsWith('.json') && !f.includes('-blocked-'))
    : [];
  assert.deepEqual(live, []);
}

/** Drop the fake host PR's shared observe-cache entry under the same
 *  fetch lock the poller uses. host.json is mutated out-of-band here,
 *  so nothing else invalidates the entry; without this the regression
 *  would wait out the cache's 30s freshness TTL instead of exercising
 *  the transition on the child's next one-second poll. */
function invalidateObservedActState(main: string): void {
  const cache = prStateCache(main);
  assert.ok(cache !== null, 'fixture repo has no act-state cache');
  cache.invalidate({ repo: 'o/r', pr: 7 });
}

describe('act wait --detach (bro-b16er)', () => {
  /** SIGKILL the detached child at teardown — the test leaks nothing. */
  const reaper = (t: TestContext, root: string, pid: { n: number }): void => {
    t.after(() => {
      if (pid.n > 0) {
        try {
          process.kill(pid.n, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      rmSync(root, { recursive: true, force: true });
    });
  };

  const markerFor = (main: string, pid: number): Record<string, unknown> | null => {
    const wd = watchesDir({ main });
    if (!existsSync(wd)) {
      return null;
    }
    for (const f of readdirSync(wd)) {
      if (!f.endsWith('.json')) {
        continue;
      }
      const w = JSON.parse(readFileSync(join(wd, f), 'utf8')) as Record<string, unknown>;
      if (w.pid === pid) {
        return w;
      }
    }
    return null;
  };

  const armPendingDetachedWait = (
    t: TestContext,
    json = false
  ): { main: string; pid: number; stdout: string } => {
    const { root, main } = fixture();
    const pid = { n: 0 };
    reaper(t, root, pid);
    const pendingCheck = { name: 'ci', state: 'PENDING', bucket: 'pending' };
    // a pending check keeps the detached child polling; readQueues pin
    // the first full poll to pending CI plus zero threads even when the
    // test mutates host.json immediately after arming
    writeHostState(join(main, 'host.json'), {
      prState: 'OPEN',
      checks: [pendingCheck],
      readQueues: { checks: [[pendingCheck]], threads: [[]] },
    });
    const args = ['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--detach'];
    if (json) {
      args.push('--json');
    }
    const r = runCli(args, { cwd: main });
    assert.equal(r.code, 0, r.stderr);
    if (json) {
      pid.n = (JSON.parse(r.stdout) as { pid: number }).pid;
    } else {
      const m = /pid (\d+)/.exec(r.stdout);
      assert.ok(m !== null, r.stdout);
      pid.n = Number(m[1]);
    }
    assert.ok(markerFor(main, pid.n) !== null, 'detached wait never wrote its marker');
    return { main, pid: pid.n, stdout: r.stdout };
  };

  test('arms a watcher in its own process group — marker + log record it', async t => {
    const { main, pid } = armPendingDetachedWait(t);
    // the child's own marker is the durable record — session-start flags
    // it dead, `act status` shows it live
    const w = markerFor(main, pid);
    assert.ok(w !== null, 'detached wait never wrote its marker');
    assert.equal(w.pr, 7);
    assert.equal(w.merge, false);
    assert.equal(w.workdir, main);
    // the child's output rides the per-PR log under <git-common>/bro/
    const log = join(main, '.git', 'bro', 'act-wait-7.log');
    assert.ok(existsSync(log));
    assert.match(readFileSync(log, 'utf8'), /act wait 7/);
    // the arming process is gone; the watcher keeps polling — the point
    await new Promise(res => setTimeout(res, 1500));
    assert.doesNotThrow(() => process.kill(pid, 0));
  });

  test('a detached --merge lands the PR after the arming process exits', async t => {
    const { root, main } = fixture();
    const pid = { n: 0 };
    reaper(t, root, pid);
    writeHostState(join(main, 'host.json'), { prState: 'OPEN' });
    const r = runCli(
      ['act', 'wait', '7', '--interval', '1', '--timeout', '1', '--merge', '--detach'],
      { cwd: main }
    );
    // the gate is already green — the child may finish the whole wait
    // inside the spawn ('settled', no watcher needed) or arm then merge
    assert.equal(r.code, 0, r.stderr);
    const m = /pid (\d+)/.exec(r.stdout);
    if (m !== null) {
      pid.n = Number(m[1]);
    }
    // the parent is done — the detached child polls green and merges
    const deadline = Date.now() + 15_000;
    let merges = 0;
    while (Date.now() < deadline) {
      merges = Number(readHostState(join(main, 'host.json')).merges ?? 0);
      if (merges > 0) {
        break;
      }
      await new Promise(res => setTimeout(res, 100));
    }
    assert.equal(merges, 1);
    // a kept promise sweeps its marker — nothing stale left behind
    const wd = watchesDir({ main });
    const left = existsSync(wd) ? readdirSync(wd).filter(f => f.endsWith('.json')) : [];
    assert.deepEqual(left, []);
  });

  const waitForInitialPoll = async (main: string): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const queues = readHostState(join(main, 'host.json')).readQueues as
        | { checks?: unknown; threads?: unknown }
        | undefined;
      if (
        Array.isArray(queues?.checks) &&
        queues.checks.length === 0 &&
        Array.isArray(queues.threads) &&
        queues.threads.length === 0
      ) {
        return;
      }
      await new Promise(res => setTimeout(res, 50));
    }
    assert.fail('detached wait never completed the pinned initial poll');
  };

  test('a detached wait armed on zero threads settles BLOCKED when review threads arrive mid-wait — coverage never drops (adt-cli #450 regression)', async t => {
    // the regression shape: the watcher arms while the gate shows zero
    // open threads and CI still running — exactly the state that read
    // as "nothing to act on" when the watch was promised
    const { main } = armPendingDetachedWait(t);
    await waitForInitialPoll(main);
    // mid-wait the review lands: CI finishes green and the threads
    // appear — the gate settles BLOCKED on the still-open PR. The
    // watcher exiting here must not leave the PR unwatched with no
    // continuation: the handoff, the verdict marker, and the keyed
    // mailbox drop are the terminal coverage.
    writeHostState(join(main, 'host.json'), {
      checks: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }],
      threads: [THREAD],
    });
    invalidateObservedActState(main);
    await assertBlockedCoverage({ main });
  });

  test('conflicting merge strategies refuse before the wait starts', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN' });
      for (const extra of [[], ['--detach']]) {
        const r = runCli(['act', 'wait', '7', '--merge', '--squash', '--rebase', ...extra], {
          cwd: main,
        });
        assert.equal(r.code, 2);
        assert.match(r.stderr, /conflicting merge strategies/);
      }
      assert.equal(existsSync(watchesDir({ main })), false);
    });
  });

  test('--cleanup without --merge refuses before spawning', () => {
    const { root, main } = fixture();
    inside(main, root, () => {
      writeHostState(join(main, 'host.json'), { prState: 'OPEN' });
      const r = runCli(['act', 'wait', '7', '--cleanup', '--detach'], { cwd: main });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /--cleanup requires --merge/);
      assert.equal(existsSync(watchesDir({ main })), false);
    });
  });

  test('--json reports the armed pid', async t => {
    const { pid, stdout } = armPendingDetachedWait(t, true);
    const out = JSON.parse(stdout) as { pr: number; pid: number; state: string };
    assert.equal(out.pr, 7);
    assert.equal(out.pid, pid);
    assert.equal(out.state, 'armed');
  });
});
