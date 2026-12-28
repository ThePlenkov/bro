/** Route 2 spawn edge (spec bro-w1i) — commitSpawn stamps the parent
 *  key, origin and trace onto the agent registry row; the spawn itself
 *  writes NO sessions row (the child's native hook sid is unknown here).
 *  A failed launch leaves the registry attempt outcome only, and a
 *  retry re-stamps the edge. */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  drainHookSpool,
  openLedgerStore,
  patchAgentRegistry,
  readAgentRegistry,
  type Lease,
} from '@broject/core';
// the barrel, not ./core.ts — the connector graph must initialize in the
// barrel's own order or native.ts's core re-exports hit an init cycle
import { commitSpawn } from '../agent-connectors.ts';

const T0 = 1_700_000_000;

/** git with the outer repo's env scrubbed — inherited GIT_DIR/
 *  GIT_WORK_TREE/GIT_COMMON_DIR would redirect `git init` away from the
 *  fixture (the same rule testrepo's git() helper applies). */
function gitFixture(args: string[], cwd: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
    delete env[k];
  }
  const r = spawnSync('git', args, { cwd, env });
  if (r.status !== 0) {
    throw new Error(`fixture git ${args.join(' ')} failed — ${r.stderr?.toString() ?? ''}`);
  }
}

interface Fixture {
  repo: string;
  home: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'bro-spawn-edge-'));
  const repo = join(root, 'repo');
  gitFixture(['init', '-q', repo], root);
  mkdirSync(join(root, 'home'), { recursive: true });
  return {
    repo,
    home: join(root, 'home'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function specOf(repo: string, env: Record<string, string>) {
  return {
    molStep: 'bro-w1i',
    repoRoot: repo,
    beadsDir: repo,
    prompt: 'work the bead',
    env,
  };
}

const LEASE: Lease = {
  key: 'work/bro-w1i',
  token: 't',
  holder: { host: 'h', pid: 1, rig: 'rig' },
  acquiredAt: 't',
  expiresAt: 't',
};

const RUN = {
  agentId: 'agent-9',
  claimed: false,
  actor: undefined,
  phantom: true,
  existing: undefined,
  lease: LEASE,
  runId: 'run-1',
} as Parameters<typeof commitSpawn>[5];

describe('Route 2 — the commitSpawn registry edge (spec bro-w1i)', () => {
  test('the spawn stamps parentSid/parentHost/origin/traceId from its site knowledge, no sessions row', async () => {
    const fx = fixture();
    // a configured exporter AND telemetry enabled are what make the
    // trace id worth recording — pin both so the stamping is
    // deterministic against any inherited environment
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const prevTel = process.env.BRO_TELEMETRY;
    delete process.env.BRO_TELEMETRY;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, { TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }),
        // the spawner's own env: a claude session's hook context — the
        // parent identity this spawn site can prove
        {
          parentEnv: {
            CLAUDE_SESSION_ID: 'parent-sess',
            CLAUDE_PLUGIN_ROOT: '/plugins/claude',
          } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.agentId, 'agent-9');
      assert.equal(entry.parentSid, 'parent-sess');
      assert.equal(entry.parentHost, 'claude');
      assert.equal(entry.origin, 'subagent');
      assert.equal(entry.traceId, 'a'.repeat(32));

      // the ledger stays empty — before hooks land there is no native
      // key to key a row with
      assert.deepEqual(await storedSessions(join(fx.repo, 'ledger.db')), []);
    } finally {
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      if (prevTel === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevTel;
      fx.cleanup();
    }
  });

  test('telemetry off — the registry edge records no trace id', () => {
    const fx = fixture();
    // the endpoint AND the off-switch are both pinned: with no endpoint
    // the gate stays closed regardless, so only the pair proves the
    // off-switch itself closes it
    const prevOff = process.env.BRO_TELEMETRY;
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.BRO_TELEMETRY = '0';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, { TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }),
        {
          parentEnv: {
            CLAUDE_SESSION_ID: 'parent-sess',
            CLAUDE_PLUGIN_ROOT: '/plugins/claude',
          } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.traceId, undefined, 'a trace that joins no spans is not recorded');
      assert.equal(entry.parentSid, 'parent-sess', 'the ancestry edge still rides');
    } finally {
      if (prevOff === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevOff;
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      fx.cleanup();
    }
  });

  test('the herdr backend stamps origin herdr-worker when the parent is provable', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'herdr',
        specOf(fx.repo, {}),
        {
          // the parent session's host is provable (claude marker) — the
          // cross-plane edge names it, origin says the pane kind
          parentEnv: {
            BRO_SESSION_ID: 'worker-agent-1',
            BRO_AGENT_ID: 'worker-agent-1',
            CLAUDE_SESSION_ID: 'claude-native-sess',
            CLAUDE_PLUGIN_ROOT: '/plugins/claude',
          } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.origin, 'herdr-worker');
      // the BRO_SESSION_ID pin equals the badge — the spawn badge is not
      // a session key; the native session id is the parent
      assert.equal(entry.parentSid, 'claude-native-sess');
      assert.equal(entry.parentHost, 'claude');
    } finally {
      fx.cleanup();
    }
  });

  test('a herdr spawn whose host is unprovable writes no edge — never a fabricated same-host', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'herdr',
        specOf(fx.repo, {}),
        // the sid resolves but no client marker proves the host — a
        // NULL parent_host reads as same-host, which nobody proved
        { parentEnv: { BRO_SESSION_ID: 'worker-agent-1' } as NodeJS.ProcessEnv },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.origin, 'herdr-worker');
      assert.equal(entry.parentSid, undefined);
      assert.equal(entry.parentHost, undefined);
    } finally {
      fx.cleanup();
    }
  });

  test("the parent host comes from the sid's own variable, not an unrelated marker", () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, {}),
        {
          // a stale cursor marker must not pair with the claude sid —
          // the (host, sid) pair is provable from the variable itself
          parentEnv: {
            CLAUDE_SESSION_ID: 'claude-sess',
            CURSOR_PLUGIN_ROOT: '/stale/cursor',
          } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.parentSid, 'claude-sess');
      assert.equal(entry.parentHost, 'claude');
    } finally {
      fx.cleanup();
    }
  });

  test('a provider-registered session variable names its own host', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, {}),
        {
          // the devin provider registers DEVIN_SESSION_ID — a
          // multi-segment name whose host is still provable from the
          // variable itself
          parentEnv: { DEVIN_SESSION_ID: 'devin-native-sess' } as NodeJS.ProcessEnv,
        },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.parentSid, 'devin-native-sess');
      assert.equal(entry.parentHost, 'devin');
    } finally {
      fx.cleanup();
    }
  });

  test('a spawn whose site resolves no parent writes no edge — never guessed', () => {
    const fx = fixture();
    try {
      commitSpawn(
        fx.repo,
        fx.home,
        'native',
        specOf(fx.repo, {}),
        { parentEnv: {} as NodeJS.ProcessEnv },
        RUN
      );
      const entry = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(entry.parentSid, undefined);
      assert.equal(entry.parentHost, undefined);
      assert.equal(entry.traceId, undefined);
    } finally {
      fx.cleanup();
    }
  });

  /** The spawn-failure lifecycle fixture — one commitSpawn with the
   *  claude-session env, the launch-failure mark, and the retry that
   *  re-stamps over it. Returns the cleanup that restores the pinned
   *  exporter env (the trace stamping needs a configured endpoint). */
  function commitFailedAndRetry(fx: Fixture): () => void {
    const prevEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const prevTel = process.env.BRO_TELEMETRY;
    delete process.env.BRO_TELEMETRY;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    const env = {
      BRO_SESSION_ID: 'parent-sess',
      CLAUDE_SESSION_ID: 'parent-sess',
      CLAUDE_PLUGIN_ROOT: '/plugins/claude',
    } as NodeJS.ProcessEnv;
    commitSpawn(
      fx.repo,
      fx.home,
      'native',
      specOf(fx.repo, { TRACEPARENT: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }),
      { parentEnv: env },
      RUN
    );
    // the launch fails — the connector's failure path marks the attempt
    // (the herdr/native convention)
    patchAgentRegistry(fx.repo, 'bro-w1i', {
      spawnError: 'launch failed',
      stopped: true,
    });
    // the retry re-stamps the edge (fresh run) — the connector clears
    // the dead attempt's failure when the new run commits
    commitSpawn(
      fx.repo,
      fx.home,
      'native',
      specOf(fx.repo, { TRACEPARENT: `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01` }),
      { parentEnv: env },
      { ...RUN, runId: 'run-2', existing: readAgentRegistry(fx.repo)['bro-w1i'] }
    );
    return () => {
      if (prevEp === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEp;
      if (prevTel === undefined) delete process.env.BRO_TELEMETRY;
      else process.env.BRO_TELEMETRY = prevTel;
    };
  }

  async function storedSessions(path: string): Promise<
    Array<{
      host: string;
      sid: string;
      parentSid: string | null;
      parentHost: string | null;
      origin: string | null;
      traceId: string | null;
    }>
  > {
    const opened = await openLedgerStore(path);
    if (!opened.ok) {
      assert.fail(opened.reason);
    }
    try {
      return await opened.store.sessions();
    } finally {
      opened.close();
    }
  }

  test('a Route 2 spawn failure leaves the registry attempt only — no sessions row', async () => {
    const fx = fixture();
    let restoreEp: (() => void) | undefined;
    try {
      restoreEp = commitFailedAndRetry(fx);
      const retried = readAgentRegistry(fx.repo)['bro-w1i']!;
      assert.equal(retried.spawnError, undefined, 'the fresh commit clears the dead run');
      assert.equal(retried.parentSid, 'parent-sess', 'the edge survives the failed attempt');
      assert.equal(retried.traceId, 'c'.repeat(32), 'the retry re-stamps the edge');
      // before hooks land there is no native key — the ledger stays empty
      assert.deepEqual(await storedSessions(join(fx.repo, 'ledger.db')), []);
    } finally {
      restoreEp?.();
      fx.cleanup();
    }
  });

  test('hooks land ONE enriched row over the retried edge — payload sid ≠ the pin', async () => {
    const fx = fixture();
    let restoreEp: (() => void) | undefined;
    try {
      restoreEp = commitFailedAndRetry(fx);
      // the worker's own hooks land with a payload sid ≠ the pin — the
      // drain back-fills ONE enriched row from the registry edge. The
      // hook ts derives from the committed attempt (hooks fire after
      // the spawn; the attempt scoping rejects anything older)
      const retriedAt = Math.floor(
        Date.parse(readAgentRegistry(fx.repo)['bro-w1i']!.spawnedAt) / 1000
      );
      const spool = join(fx.repo, 'hooks.spool');
      const fields = [
        'v2',
        retriedAt + 1,
        'start',
        'pair-1',
        'claude',
        'native-sid',
        'session-start',
        '4242',
        '100',
        'agent-9',
        '',
        '',
        '',
        fx.repo,
      ];
      appendFileSync(spool, `${fields.join('\t')}\n`);
      const drained = await drainHookSpool({
        spoolPath: spool,
        dbPath: join(fx.repo, 'ledger.db'),
        nowMs: (retriedAt + 30) * 1000,
      });
      assert.equal(drained.ok, true);
      if (!drained.ok) return;
      const sessions = await storedSessions(join(fx.repo, 'ledger.db'));
      assert.equal(sessions.length, 1);
      const s = sessions[0]!;
      assert.equal(s.host, 'claude');
      assert.equal(s.sid, 'native-sid');
      assert.equal(s.parentSid, 'parent-sess');
      assert.equal(s.parentHost, 'claude');
      assert.equal(s.origin, 'subagent');
      assert.equal(s.traceId, 'c'.repeat(32));
    } finally {
      restoreEp?.();
      fx.cleanup();
    }
  });
});
