/** `bro goal` + hook-side evaluation (spec: specs/goal/bro-6vcll.md). */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { tmpDir } from './testrepo.ts';
import {
  goalContextLines,
  goalStatusLine,
  goalStopLines,
  readGoal,
  sessionGoal,
  runGoalCommand,
  type GoalRecord,
} from './goal.ts';
// the judged path resolves 'judge' through the connector registry —
// production registers it via plugins.ts/connectors.ts before goal.ts
// ever runs; the unit env needs the same side effect
import '../connectors.ts';
import {
  createCoordinateFacade,
  createEmptyLock,
  scrubEnv,
  testGit,
  writeBroLockAtomic,
} from '@broject/core';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

/** A bare `git init` worktree — goal state lands in its .git dir. */
function repo(): string {
  const dir = tmpDir('bro-goal-');
  testGit(['init', '-q'], { cwd: dir });
  return dir;
}

function goalFile(dir: string, session: string): string {
  return join(dir, '.git', 'bro', 'hooks', 'goal', `${session}.json`);
}

interface RawGoalWrite {
  dir: string;
  session: string;
  rec: unknown;
}

function writeRaw(write: RawGoalWrite): void {
  mkdirSync(join(write.dir, '.git', 'bro', 'hooks', 'goal'), { recursive: true });
  writeFileSync(goalFile(write.dir, write.session), JSON.stringify(write.rec));
}

const GOAL_TEST_ACTOR = { kind: 'agent', id: 'goal-test', session: 'test' } as const;

function goalTestCoordinate(dir: string): ReturnType<typeof createCoordinateFacade> {
  return createCoordinateFacade({
    cwd: dir,
    beadsDir: join(dir, '.git', 'bro', 'hooks', 'goal', 'coordinate-store'),
  });
}

interface GoalStateProbe {
  dir: string;
  session: string;
}

function coordinateGoalEnvelope(probe: GoalStateProbe): { gateId?: unknown } {
  const state = goalTestCoordinate(probe.dir).commandSync({
    op: 'state.get',
    dimension: 'bro.work.goal.v1',
    key: probe.session,
    actor: GOAL_TEST_ACTOR,
  });
  assert.equal(state.status, 'ok');
  const stateOk = state as Extract<typeof state, { status: 'ok' }>;
  return stateOk.value.value as { gateId?: unknown };
}

interface GateStatusProbe {
  dir: string;
  gateId: string;
}

function coordinateGateStatus(probe: GateStatusProbe): string {
  const gate = goalTestCoordinate(probe.dir).commandSync({
    op: 'gate.check',
    id: probe.gateId,
    actor: GOAL_TEST_ACTOR,
  });
  assert.equal(gate.status, 'ok');
  const gateOk = gate as Extract<typeof gate, { status: 'ok' }>;
  return gateOk.value.status;
}

const ACTIVE: GoalRecord = {
  condition: 'tests pass',
  status: 'active',
  createdAt: Date.now(),
  evals: 0,
  maxTurns: 5,
};

describe('readGoal/sessionGoal', () => {
  test('round-trip: written record reads back', () => {
    const dir = repo();
    writeRaw({ dir, session: 's1', rec: ACTIVE });
    const g = readGoal(dir, 's1');
    assert.equal(g?.condition, 'tests pass');
    assert.equal(g?.status, 'active');
    assert.equal(g?.maxTurns, 5);
  });

  test('no record → null; garbage record → null', () => {
    const dir = repo();
    assert.equal(readGoal(dir, 's1'), null);
    mkdirSync(join(dir, '.git', 'bro', 'hooks', 'goal'), { recursive: true });
    writeFileSync(goalFile(dir, 's1'), '{"condition":""}');
    assert.equal(readGoal(dir, 's1'), null);
  });

  test('outside git, status reads preserve the no-goal result without writes', () => {
    const dir = tmpDir('bro-goal-nogit-');
    assert.equal(readGoal(dir, 's1'), null);
    assert.equal(existsSync(join(dir, '.beads')), false);
  });

  test('empty repository status reads do not create coordinate state', () => {
    const dir = repo();
    assert.equal(readGoal(dir, 's1'), null);
    assert.equal(existsSync(join(dir, '.git', 'bro', 'hooks', 'goal', 'coordinate-store')), false);
    assert.equal(existsSync(join(dir, '.beads')), false);
  });

  test('empty repository status reads still validate the locked implementation', () => {
    const dir = repo();
    mkdirSync(join(dir, '.bro'), { recursive: true });
    const lock = createEmptyLock('test');
    lock.slots['coordinate.command'] = {
      mode: 'single',
      active: ['@example/external'],
      disabled: [],
    };
    writeBroLockAtomic(join(dir, '.bro', 'bro.lock'), lock);
    assert.throws(() => readGoal(dir, 's1'), /cannot load external work-facade plugins/);
    assert.equal(existsSync(join(dir, '.git', 'bro', 'hooks', 'goal', 'coordinate-store')), false);
  });

  test('coordinate goal state remains scoped to its repository', () => {
    const first = repo();
    const second = repo();
    writeRaw({ dir: first, session: 's1', rec: ACTIVE });
    assert.equal(readGoal(first, 's1')?.condition, ACTIVE.condition);
    assert.equal(readGoal(second, 's1'), null);
  });

  test('seed materializes into the first session that evaluates it', () => {
    const dir = repo();
    writeRaw({ dir, session: '_default', rec: { ...ACTIVE, condition: 'empty bd ready' } });
    const g = sessionGoal(dir, 'sess-A');
    assert.equal(g?.condition, 'empty bd ready');
    // materialized as the session's own coordinate-state copy — the seed is
    // consumed and neither record remains in the pre-facade file plane
    assert.equal(existsSync(goalFile(dir, 'sess-A')), false);
    assert.equal(existsSync(goalFile(dir, '_default')), false);
    assert.equal(readGoal(dir, 'sess-A')?.condition, 'empty bd ready');
    // a second session does NOT inherit it
    assert.equal(sessionGoal(dir, 'sess-B'), null);
  });

  test('session record wins over the seed', () => {
    const dir = repo();
    writeRaw({ dir, session: 's1', rec: { ...ACTIVE, condition: 'mine' } });
    writeRaw({ dir, session: '_default', rec: { ...ACTIVE, condition: 'seed' } });
    assert.equal(sessionGoal(dir, 's1')?.condition, 'mine');
  });
});

describe('goalStopLines', () => {
  test('no goal → no lines', async () => {
    const dir = repo();
    assert.deepEqual(await goalStopLines(dir, 's1', { trace: 'trace' }), []);
  });

  test('active goal without judge → plain reminder', async () => {
    const dir = repo();
    writeRaw({ dir, session: 's1', rec: ACTIVE });
    const lines = await goalStopLines(dir, 's1', { trace: 'trace' });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /goal: "tests pass"/);
    assert.match(lines[0]!, /bro goal clear/);
  });

  test('paused goal → silence (a per-stop reminder re-wakes the host in a loop); resolved goal → silence', async () => {
    const dir = repo();
    writeRaw({ dir, session: 's1', rec: { ...ACTIVE, status: 'paused' } });
    assert.deepEqual(await goalStopLines(dir, 's1', { trace: 't' }), []);
    writeRaw({ dir, session: 's1', rec: { ...ACTIVE, status: 'achieved' } });
    assert.deepEqual(await goalStopLines(dir, 's1', { trace: 't' }), []);
  });

  test('no session id → reminder only, never a judge call or a write', async () => {
    const dir = repo();
    writeRaw({ dir, session: '_default', rec: ACTIVE });
    const lines = await goalStopLines(dir, '', { trace: 'trace' });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /goal: "tests pass"/);
  });

  test('a pause landing mid-eval stays silent — the fail-open reminder re-reads first', async () => {
    const dir = repo();
    // judge.mode: shadow enters the judged path; decide() throws without
    // a provider, so the eval lands in the fail-open recheck
    writeFileSync(join(dir, 'bro.config.json'), JSON.stringify({ judge: { mode: 'shadow' } }));
    writeRaw({ dir, session: 's1', rec: ACTIVE });
    const pause = Promise.resolve().then(() => {
      writeRaw({ dir, session: 's1', rec: { ...ACTIVE, status: 'paused' } });
      return 'ctx';
    });
    assert.deepEqual(await goalStopLines(dir, 's1', { trace: 't', context: pause }), []);
  });

  /** An in-process systemone-wire api judge answering one scripted
   *  verdict — goalStopLines is awaited, so the server can live in the
   *  test's own loop (unlike the spawnSync-bound loop e2e harness). */
  async function verdictJudge(choice: string): Promise<{ port: number; close: () => void }> {
    const reply = {
      model: 'jev-1',
      answers: {
        verdict: { type: 'choice', choice, probabilities: { [choice]: 0.95 }, confidence: 0.9 },
      },
    };
    const server: Server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr !== null && typeof addr === 'object') {
          resolve(addr.port);
        } else {
          reject(new Error(`unexpected server address: ${String(addr)}`));
        }
      });
    });
    return { port, close: () => server.close() };
  }

  function wireJudge(dir: string, port: number): void {
    writeFileSync(
      join(dir, 'bro.config.json'),
      JSON.stringify({
        judge: { mode: 'shadow', provider: 'j', model: 'jev-1' },
        providers: {
          j: {
            type: 'api',
            baseUrl: `http://127.0.0.1:${port}`,
            apiKeyCommand: "printf 'judge-key'",
            models: { 'jev-1': 'systemone' },
          },
        },
      })
    );
  }

  test('a blocked verdict pauses the goal — silence on the next stop, resume re-arms (bro-626)', async () => {
    const dir = repo();
    const judge = await verdictJudge('blocked');
    try {
      wireJudge(dir, judge.port);
      writeRaw({ dir, session: 's1', rec: ACTIVE });
      const lines = await goalStopLines(dir, 's1', { trace: 'trace' });
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /blocked on external action/);
      assert.match(lines[0]!, /bro goal resume/);
      // paused, never cleared — the goal is still real, the agency is not ours
      const rec = readGoal(dir, 's1');
      assert.equal(rec?.status, 'paused');
      assert.equal(rec?.lastVerdict, 'blocked');
      // a paused goal stays silent: the turn loop dies here (the incident shape)
      assert.deepEqual(await goalStopLines(dir, 's1', { trace: 'trace' }), []);
    } finally {
      judge.close();
    }
  });

  test('a not_met verdict keeps the keep-going behavior — no pause, no loop-kill', async () => {
    const dir = repo();
    const judge = await verdictJudge('not_met');
    try {
      wireJudge(dir, judge.port);
      writeRaw({ dir, session: 's1', rec: ACTIVE });
      const lines = await goalStopLines(dir, 's1', { trace: 'trace' });
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /not yet met/);
      assert.equal(readGoal(dir, 's1')?.status, 'active');
    } finally {
      judge.close();
    }
  });
});

describe('goalContextLines', () => {
  test('active goal rehydrates; cleared does not', () => {
    const dir = repo();
    writeRaw({ dir, session: 's1', rec: ACTIVE });
    assert.match(goalContextLines(dir, 's1')[0]!, /goal \[active/);
    writeRaw({ dir, session: 's1', rec: { ...ACTIVE, status: 'cleared' } });
    assert.deepEqual(goalContextLines(dir, 's1'), []);
  });

  test('no session → the repo seed still surfaces', () => {
    const dir = repo();
    writeRaw({ dir, session: '_default', rec: ACTIVE });
    assert.match(goalContextLines(dir, '')[0]!, /tests pass/);
  });
});

describe('runGoalCommand', () => {
  function inRepo(fn: () => void): void {
    const dir = repo();
    const prev = process.cwd();
    process.chdir(dir);
    try {
      fn();
    } finally {
      process.chdir(prev);
    }
  }

  function capture(fn: () => void): string {
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => out.push(a.join(' '));
    try {
      fn();
    } finally {
      console.log = orig;
    }
    return out.join('\n');
  }

  test('set → status → clear lifecycle on the repo seed', () => {
    inRepo(() => {
      const env = { ...process.env };
      for (const k of [
        'BRO_SESSION_ID',
        'DEVIN_SESSION_ID',
        'CLAUDE_CODE_SESSION_ID',
        'CLAUDE_SESSION_ID',
        'CODEX_SESSION_ID',
        'OPENCODE_SESSION_ID',
      ]) {
        delete env[k];
      }
      process.env = env;
      capture(() => runGoalCommand(['make', 'it', 'green', '--turns', '10']));
      const g = readGoal(process.cwd(), '_default');
      assert.equal(g?.condition, 'make it green');
      assert.equal(g?.maxTurns, 10);
      const st = capture(() => runGoalCommand([]));
      assert.match(st, /make it green/);
      const envelope = coordinateGoalEnvelope({ dir: process.cwd(), session: '_default' });
      assert.equal(typeof envelope.gateId, 'string');
      capture(() => runGoalCommand(['clear']));
      assert.equal(readGoal(process.cwd(), '_default')?.status, 'cleared');
      assert.equal(
        coordinateGateStatus({ dir: process.cwd(), gateId: envelope.gateId as string }),
        'cancelled'
      );
    });
  });

  test('a terminal state read reconciles a gate orphaned by a crash', () => {
    inRepo(() => {
      capture(() => runGoalCommand(['crash', 'window', '--session', 'scrash']));
      const envelope = coordinateGoalEnvelope({ dir: process.cwd(), session: 'scrash' });
      const goal = readGoal(process.cwd(), 'scrash');
      assert.equal(goal?.status, 'active');
      const written = goalTestCoordinate(process.cwd()).commandSync({
        op: 'state.put',
        dimension: 'bro.work.goal.v1',
        key: 'scrash',
        value: { goal: { ...goal, status: 'cleared' }, gateId: envelope.gateId },
        actor: GOAL_TEST_ACTOR,
      });
      assert.equal(written.status, 'ok');
      assert.equal(readGoal(process.cwd(), 'scrash')?.status, 'cleared');
      assert.equal(
        coordinateGateStatus({ dir: process.cwd(), gateId: envelope.gateId as string }),
        'cancelled'
      );
    });
  });

  test('resume after terminal resolution creates a fresh pending gate', () => {
    inRepo(() => {
      capture(() => runGoalCommand(['reopen', 'me', '--session', 'sgate']));
      const before = coordinateGoalEnvelope({ dir: process.cwd(), session: 'sgate' });
      capture(() => runGoalCommand(['clear', '--session', 'sgate']));
      capture(() => runGoalCommand(['resume', '--session', 'sgate']));
      const after = coordinateGoalEnvelope({ dir: process.cwd(), session: 'sgate' });
      assert.notEqual(after.gateId, before.gateId);
      assert.equal(typeof after.gateId, 'string');
      assert.equal(
        coordinateGateStatus({ dir: process.cwd(), gateId: after.gateId as string }),
        'pending'
      );
    });
  });

  test('--session pins the record to that session', () => {
    inRepo(() => {
      capture(() => runGoalCommand(['ship', 'it', '--session', 'abc123']));
      assert.equal(readGoal(process.cwd(), 'abc123')?.condition, 'ship it');
      assert.equal(readGoal(process.cwd(), '_default'), null);
    });
  });

  test('CLAUDE_CODE_SESSION_ID resolves the Claude Code session, not the repo seed', () => {
    inRepo(() => {
      const prev = process.env;
      process.env = { ...prev, CLAUDE_CODE_SESSION_ID: 'cc-1' };
      delete process.env.BRO_SESSION_ID;
      delete process.env.DEVIN_SESSION_ID;
      delete process.env.CLAUDE_SESSION_ID;
      delete process.env.CODEX_SESSION_ID;
      delete process.env.OPENCODE_SESSION_ID;
      try {
        capture(() => runGoalCommand(['ship', 'it']));
        assert.equal(readGoal(process.cwd(), 'cc-1')?.condition, 'ship it');
        capture(() => runGoalCommand(['clear']));
        assert.equal(readGoal(process.cwd(), 'cc-1')?.status, 'cleared');
        assert.equal(readGoal(process.cwd(), '_default'), null);
      } finally {
        process.env = prev;
      }
    });
  });

  test('pause then resume resets evals', () => {
    inRepo(() => {
      capture(() => runGoalCommand(['work', '--session', 's9']));
      writeRaw({
        dir: process.cwd(),
        session: 's9',
        rec: { ...readGoal(process.cwd(), 's9'), evals: 7 },
      });
      capture(() => runGoalCommand(['pause', '--session', 's9']));
      assert.equal(readGoal(process.cwd(), 's9')?.status, 'paused');
      capture(() => runGoalCommand(['resume', '--session', 's9']));
      const g = readGoal(process.cwd(), 's9');
      assert.equal(g?.status, 'active');
      assert.equal(g?.evals, 0);
    });
  });

  test('status on empty repo reports no goal', () => {
    inRepo(() => {
      assert.match(
        capture(() => runGoalCommand([])),
        /no goal set/
      );
    });
  });

  // bro-r70pl — `bro goal set "…"` must not swallow the verb into the
  // condition: users reach for `set` naturally, and treating it as
  // condition text silently corrupts the recorded goal forever.
  describe('set verb', () => {
    test('goal set <condition> strips the verb from the condition', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', 'set', 'ship', 'the', 'thing']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, 'ship the thing');
      });
    });

    test('bare `set` with no condition falls to the status path', () => {
      inRepo(() => {
        assert.match(
          capture(() => runGoalCommand(['--session', 's1', 'set'])),
          /no goal set/
        );
        assert.equal(readGoal(process.cwd(), 's1'), null);
      });
    });

    test('verbatim mode never strips -- goal -- set x keeps literal text', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', '--', 'set', 'x']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, 'set x');
      });
    });
  });

  // bro-5fg2h — everything after `--` is verbatim condition text: no
  // flag parsing, no truncation, no verb dispatch (spec specs/bro-5fg2h.md)
  describe('-- separator', () => {
    test('goal -- --help sets the literal condition, not status/usage', () => {
      inRepo(() => {
        const out = capture(() => runGoalCommand(['--session', 's1', '--', '--help']));
        assert.match(out, /goal set/);
        assert.equal(readGoal(process.cwd(), 's1')?.condition, '--help');
      });
    });

    test('flag-looking tail text stays literal', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', '--', '-x', 'flag-ish', 'text']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, '-x flag-ish text');
      });
    });

    test('empty tail shows status — no condition was given', () => {
      inRepo(() => {
        assert.match(
          capture(() => runGoalCommand(['--'])),
          /no goal set/
        );
      });
    });

    test('an empty tail token is still no condition — no phantom write', () => {
      inRepo(() => {
        // ['--', ''] takes the verbatim path with an empty condition;
        // writing it would record a goal readGoal rejects outright
        assert.match(
          capture(() => runGoalCommand(['--session', 's1', '--', ''])),
          /no goal set/
        );
        assert.equal(readGoal(process.cwd(), 's1'), null);
      });
    });

    test('whitespace-only and bare empty conditions take the same status path', () => {
      inRepo(() => {
        assert.match(
          capture(() => runGoalCommand(['--session', 's1', '--', '', ''])),
          /no goal set/
        );
        assert.match(
          capture(() => runGoalCommand(['--session', 's1', ''])),
          /no goal set/
        );
        assert.equal(readGoal(process.cwd(), 's1'), null);
      });
    });

    test('a second -- inside the tail is text, the first separates', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', '--', 'a', '--', 'b']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, 'a -- b');
      });
    });

    test('= and quote-bearing tail text round-trips verbatim', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', '--', 'k=v', 'say "hi"']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, 'k=v say "hi"');
      });
    });

    test('tail suppresses verb dispatch — goal -- clear sets the word', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', '--', 'clear']));
        const g = readGoal(process.cwd(), 's1');
        assert.equal(g?.condition, 'clear');
        assert.equal(g?.status, 'active');
      });
    });

    test('options before -- still apply to the verbatim tail', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--turns', '3', '--session', 's1', '--', '--help']));
        const g = readGoal(process.cwd(), 's1');
        assert.equal(g?.condition, '--help');
        assert.equal(g?.maxTurns, 3);
      });
    });

    test('head positional joins the tail in the condition', () => {
      inRepo(() => {
        capture(() => runGoalCommand(['--session', 's1', 'ship', '--', '--help']));
        assert.equal(readGoal(process.cwd(), 's1')?.condition, 'ship --help');
      });
    });
  });
});

describe('goalStatusLine', () => {
  test('a blocked-paused goal keeps the verdict in its status line — the pause carries its reason (bro-626)', () => {
    const line = goalStatusLine({ ...ACTIVE, status: 'paused', lastVerdict: 'blocked' });
    assert.match(line, /paused/);
    assert.match(line, /last: blocked/);
    // every other paused cause is the operator's own verb — no reminder needed
    const plain = goalStatusLine({ ...ACTIVE, status: 'paused', lastVerdict: 'not_met' });
    assert.ok(!plain.includes('last:'));
  });

  test('renders status, budget, and last verdict', () => {
    const line = goalStatusLine({
      ...ACTIVE,
      evals: 3,
      lastVerdict: 'not_met',
      lastReason: 'keep going',
    });
    assert.match(line, /\[active/);
    assert.match(line, /turns 3\/5/);
    assert.match(line, /last: not_met — keep going/);
  });
});
