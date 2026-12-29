import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAgentRegistry } from '@broject/core';
import { makeHerdrConnector } from '../agent-connectors.ts';
import type { AgentConnectorEnv } from '../agent-connectors.ts';
import { callsOf, withEnv } from './herdr-fake.ts';
import { initRepo } from '../commands/testrepo.ts';

/** A fake `herdr` for the steer tests — every argv lands in
 *  FAKE_HERDR_LOG (one JSON line each). It mirrors the REAL contract:
 *  `agent get` answers the nested `.result.agent.agent_status` shape,
 *  the state is stateful (a file beside the log) so the esc/prompt
 *  transition it the way herdr does — `agent prompt` is REJECTED while
 *  blocked, a delivered prompt starts a turn (working), esc settles
 *  the turn (idle, unless FAKE_HERDR_ESC_IGNORED=1), and `agent wait`
 *  exits non-zero while the state is not idle|done|blocked. The
 *  initial state is the FAKE_HERDR_STATE dial. */
const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.FAKE_HERDR_LOG;
if (log) {
  fs.appendFileSync(log, JSON.stringify(args) + '\\n');
}
const stateFile = log === undefined ? undefined : log + '.state';
const readState = () => {
  if (stateFile !== undefined && fs.existsSync(stateFile)) {
    return fs.readFileSync(stateFile, 'utf8');
  }
  return process.env.FAKE_HERDR_STATE ?? 'idle';
};
const writeState = s => {
  if (stateFile !== undefined) fs.writeFileSync(stateFile, s);
};
const verb = args.slice(0, 2).join(' ');
const state = readState();
if (verb === 'agent get') {
  console.log(JSON.stringify({ result: { agent: { agent_status: state } } }));
} else if (verb === 'agent prompt') {
  if (state === 'blocked') {
    console.error('agent_prompt_stalled — agent blocked');
    process.exit(1);
  }
  writeState('working');
  console.log(JSON.stringify({ result: {} }));
} else if (verb === 'agent send-keys') {
  if (args[3] === 'esc' && process.env.FAKE_HERDR_ESC_IGNORED !== '1') {
    writeState('idle');
  }
  console.log(JSON.stringify({ result: {} }));
} else if (verb === 'agent wait') {
  if (state === 'working') {
    console.error('herdr wait — timeout');
    process.exit(1);
  }
  console.log(JSON.stringify({ result: {} }));
} else {
  console.log(JSON.stringify({ result: {} }));
}
`;

const env = (): AgentConnectorEnv => ({ agents: {}, connectors: {} });

/** Fixture root with the fake bin and one herdr registry row — the
 *  agentId the steer targets. `main` is the git repo the connector
 *  anchors its registry read to. */
function steerFixture(): { root: string; main: string; agentId: string; log: string } {
  const { root, main } = initRepo('bro-herdr-steer-');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'herdr'), FAKE_HERDR);
  chmodSync(join(binDir, 'herdr'), 0o755);
  const agentId = 'steer-agent-1';
  writeAgentRegistry(main, {
    'fx-1': { agentId, backend: 'herdr', spawnedAt: '2026-01-01T00:00:00Z' },
  });
  return { root, main, agentId, log: join(root, 'herdr-calls.log') };
}

/** The fake-bin env for one steer call — bin path, call log, the state
 *  dial, plus scenario extras. */
const herdrEnv = (
  fx: { root: string; log: string },
  state: string | undefined,
  extra: Record<string, string> = {}
): Record<string, string> => ({
  HERDR_BIN_PATH: join(fx.root, 'bin', 'herdr'),
  FAKE_HERDR_LOG: fx.log,
  ...(state !== undefined ? { FAKE_HERDR_STATE: state } : {}),
  ...extra,
});

/** conn.steer with the optional-method narrowing done once — the call
 *  sites below read as the product call they mirror. */
function steer(
  conn: ReturnType<typeof makeHerdrConnector>,
  id: string,
  text: string,
  opts?: { interrupt?: boolean }
): Promise<{ state: string; interrupted: boolean }> {
  const fn = conn.steer;
  if (fn === undefined) throw new Error('herdr connector lost its steer');
  return fn.call(conn, id, text, opts);
}

/** Every herdr invocation in one steer targets ONE name — the
 *  workId derived from the registry step key `fx-1` (`fx-1-<hash8>`),
 *  never the raw key or the registry's agentId. A wrong-target
 *  regression fails this instead of passing on the fake's
 *  name-agnostic success. */
function assertOneTarget(calls: string[][]): string {
  const targets = new Set(calls.map(c => c[2]));
  assert.equal(targets.size, 1, `one target across every call, got ${[...targets].join(', ')}`);
  const [name] = targets;
  assert.match(name ?? '', /^fx-1-[0-9a-f]{8}$/);
  return name as string;
}

describe('herdr connector — steer', () => {
  test('an idle worker gets the prompt straight — no interrupt keys', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(herdrEnv(fx, 'idle'), () =>
        steer(conn, fx.agentId, 'do the other thing')
      );
      // the state is re-read AFTER the prompt — a delivered prompt has
      // started the turn, so 'working' is the honest current state
      assert.deepEqual(res, { state: 'working', interrupted: false });
      const calls = callsOf(fx.log);
      const name = assertOneTarget(calls);
      const first = calls[0];
      assert.ok(first !== undefined, 'the state read happened');
      assert.equal(first[1], 'get');
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 0);
      const prompt = calls.find(c => c[1] === 'prompt');
      assert.ok(prompt !== undefined, 'prompt was submitted');
      assert.ok(prompt.includes('do the other thing'));
      assert.equal(prompt[2], name);
      assert.deepEqual(prompt.slice(-3), ['--wait', '--until', 'working']);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a working worker + interrupt — esc, settle wait, then prompt', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(herdrEnv(fx, 'working'), () =>
        steer(conn, fx.agentId, 'stop that', { interrupt: true })
      );
      assert.deepEqual(res, { state: 'working', interrupted: true });
      const calls = callsOf(fx.log);
      const name = assertOneTarget(calls);
      const esc = calls.find(c => c[1] === 'send-keys');
      assert.ok(esc !== undefined, 'esc was sent');
      assert.equal(esc[3], 'esc');
      const escIdx = calls.findIndex(c => c[1] === 'send-keys');
      const waitIdx = calls.findIndex(c => c[1] === 'wait');
      const promptIdx = calls.findIndex(c => c[1] === 'prompt');
      assert.ok(waitIdx !== -1, 'settle wait happened');
      assert.ok(escIdx < waitIdx, 'esc BEFORE the settle wait');
      assert.ok(waitIdx < promptIdx, 'settle BEFORE the prompt');
      // the wait rides herdr's documented default match
      // (idle|done|blocked) — no repeated --until flags whose
      // conjunctive/disjunctive reading would be unverifiable here
      const wait = calls[waitIdx];
      assert.deepEqual(wait, ['agent', 'wait', name, '--timeout', '15000']);
      const prompt = calls[promptIdx];
      assert.ok(prompt !== undefined);
      assert.deepEqual(prompt.slice(-3), ['--wait', '--until', 'working']);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a settle that never comes is reported un-interrupted — the prompt still lands', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(herdrEnv(fx, 'working', { FAKE_HERDR_ESC_IGNORED: '1' }), () =>
        steer(conn, fx.agentId, 'stop that', { interrupt: true })
      );
      // esc went out but the agent never left 'working' — claiming
      // the interrupt would be a lie; the post-prompt state is the
      // honest reading
      assert.deepEqual(res, { state: 'working', interrupted: false });
      const calls = callsOf(fx.log);
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 1);
      assert.equal(calls.filter(c => c[1] === 'prompt').length, 1);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a working worker without interrupt — prompt only, no keys', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      const res = await withEnv(herdrEnv(fx, 'working'), () =>
        steer(conn, fx.agentId, 'next time do X')
      );
      assert.deepEqual(res, { state: 'working', interrupted: false });
      const calls = callsOf(fx.log);
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 0);
      assert.equal(calls.filter(c => c[1] === 'wait').length, 0);
      assert.equal(calls.filter(c => c[1] === 'prompt').length, 1);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('a blocked worker rejects the prompt — herdr wording surfaces', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      // the fake mirrors herdr's real semantics: a prompt IS rejected
      // while blocked — no separate failure dial, so this test cannot
      // pass against an idle fixture by accident
      await assert.rejects(
        withEnv(herdrEnv(fx, 'blocked'), () =>
          steer(conn, fx.agentId, 'hello', { interrupt: true })
        ),
        /agent_prompt_stalled/
      );
      // blocked is not working — the esc never fires; the rejection is
      // the answer surface
      const calls = callsOf(fx.log);
      assert.equal(calls.filter(c => c[1] === 'send-keys').length, 0);
      assertOneTarget(calls);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test('an unknown id is an AgentNotFound-shaped rejection', async () => {
    const fx = steerFixture();
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, env());
      await assert.rejects(steer(conn, 'no-such-agent', 'hi'), /no herdr agent no-such-agent/);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
