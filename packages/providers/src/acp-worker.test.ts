import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable';
import { busProbe, busSocketPath, gitCommonDir, startBusBrokerAt, testGit } from '@broject/core';
import { acpWorkerArgv } from './acp.ts';
import { renderAcpUpdate, runAcpWorker } from './acp-worker.ts';
import type { AcpWorkerSpec } from './acp-worker.ts';
import { fakeAcpAgent } from './testkit.ts';

// node --test runs each file in its own process — BRO_TELEMETRY=0 here
// keeps worker spans from queueing on the ambient provider.env/env
// endpoint and draining into the trace test's collector (same guard
// acp-proxy.test.ts carries). The trace test deletes/restores the var
// inside its own window, so only the incidental emissions die.
process.env.BRO_TELEMETRY = '0';

// The worker and its broker/telemetry child are real spawned processes.
// Under Nx --parallel, scheduling latency is substantially higher than in a
// standalone package run, so these observation windows must not encode an
// idle-machine assumption.
const SPAWN_SETTLE_TIMEOUT_MS = 20_000;

type AcpTraceSpan = {
  traceId: string;
  name: string;
  spanId: string;
  parentSpanId?: string;
  attrs: Map<string, unknown>;
};

/** Correlate the chain within one trace, not by span name across batches. */
function findAcpTrace(spans: AcpTraceSpan[]):
  | {
      open: AcpTraceSpan;
      turn: AcpTraceSpan;
      sess: AcpTraceSpan;
    }
  | undefined {
  const traces = new Map<string, AcpTraceSpan[]>();
  for (const span of spans) {
    const trace = traces.get(span.traceId);
    if (trace === undefined) traces.set(span.traceId, [span]);
    else trace.push(span);
  }
  for (const trace of traces.values()) {
    for (const open of trace.filter(s => s.name === 'acp.open')) {
      const turn = trace.find(s => s.name === 'acp.turn' && s.parentSpanId === open.spanId);
      if (turn === undefined) continue;
      const sess = trace.find(s => s.name === 'acp.session' && s.parentSpanId === turn.spanId);
      if (sess !== undefined) return { open, turn, sess };
    }
  }
  return undefined;
}

/** Flatten OTLP JSON payloads into the span shape trace assertions use. */
function spansFromHits(hits: string[]): AcpTraceSpan[] {
  return hits.flatMap(body => {
    const parsed = JSON.parse(body) as {
      resourceSpans: {
        scopeSpans: {
          spans: {
            traceId: string;
            name: string;
            spanId: string;
            parentSpanId?: string;
            attributes?: { key: string; value: Record<string, unknown> }[];
          }[];
        }[];
      }[];
    };
    return parsed.resourceSpans.flatMap(rs =>
      rs.scopeSpans.flatMap(ss =>
        ss.spans.map(s => ({
          traceId: s.traceId,
          name: s.name,
          spanId: s.spanId,
          parentSpanId: s.parentSpanId,
          attrs: new Map((s.attributes ?? []).map(a => [a.key, Object.values(a.value)[0]])),
        }))
      )
    );
  });
}

/** Span ends queue and flush on the unref'd timer — poll the wire. */
async function collectAcpSpans(hits: string[], deadline: number): Promise<AcpTraceSpan[]> {
  let spans: AcpTraceSpan[] = [];
  while (Date.now() < deadline) {
    spans = spansFromHits(hits);
    if (findAcpTrace(spans) !== undefined) break;
    await new Promise(r => setTimeout(r, 100));
  }
  return spans;
}

function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}

function cleanupOtelFixture(
  server: Server,
  savedEp: string | undefined,
  savedTelemetry: string | undefined,
  dir: string
): void {
  restoreEnv('OTEL_EXPORTER_OTLP_ENDPOINT', savedEp);
  restoreEnv('BRO_TELEMETRY', savedTelemetry);
  if (server.listening) server.close();
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
}

const MODEL_OPTION: SessionConfigOption = {
  type: 'select',
  id: 'model-pick',
  name: 'Model',
  category: 'model',
  currentValue: 'typesafe/jev-1.13',
  options: [{ value: 'typesafe/jev-1.13', name: 'jev' }],
};

/** A worker spec over the in-process peer — prompt on disk, cwd a real
 *  dir, log lines captured. */
function workerSpec(over: Partial<AcpWorkerSpec> = {}): {
  spec: AcpWorkerSpec;
  lines: string[];
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'bro-acpw-'));
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, 'PROMPT-TEXT');
  const lines: string[] = [];
  return {
    dir,
    lines,
    spec: {
      command: 'unused-with-peer',
      promptFile,
      cwd: dir,
      provider: 'kilo',
      signals: false,
      log: l => lines.push(l),
      ...over,
    },
  };
}

describe('acpWorkerArgv', () => {
  test('argv is slots, never a shell string — metachars stay in their element', () => {
    const argv = acpWorkerArgv(
      ['bro'],
      { type: 'acp', command: 'kilo --acp' },
      { model: 'm; rm -rf /' }
    );
    assert.deepEqual(argv, [
      'bro',
      'acp-worker',
      '--command',
      'kilo --acp',
      '--model',
      'm; rm -rf /',
    ]);
  });

  test('entry pins apply: profile shell-quotes into command, model + autoApprove render flags', () => {
    const argv = acpWorkerArgv(['npx', '-y', '@broject/bro@0'], {
      type: 'acp',
      command: 'kilo --acp',
      profile: "it's work",
      model: 'jev',
      autoApprove: true,
    });
    assert.deepEqual(argv, [
      'npx',
      '-y',
      '@broject/bro@0',
      'acp-worker',
      '--command',
      `kilo --acp --profile 'it'\\''s work'`,
      '--model',
      'jev',
      '--auto-approve',
    ]);
  });

  test('opts beat the entry pin piecewise — model override, autoApprove off stays off', () => {
    const argv = acpWorkerArgv(
      ['bro'],
      { type: 'acp', command: 'kilo --acp', model: 'entry-m', autoApprove: false },
      { model: 'flag-m' }
    );
    assert.ok(argv.includes('flag-m'));
    assert.ok(!argv.includes('entry-m'));
    assert.ok(!argv.includes('--auto-approve'));
  });

  test('sessionRm never rides the worker argv — it renders at PR settlement (bro-5qsnr)', () => {
    const entry = {
      type: 'acp' as const,
      command: 'devin acp',
      sessionRm: 'devin rm {sessionId} --force',
    };
    const argv = acpWorkerArgv(['bro'], entry);
    assert.ok(!argv.includes('--session-rm'));
    assert.ok(!argv.some(a => a.includes('sessionId')));
  });

  test('mcpServers never reach argv — descriptors ride the worker payload to a 0600 file', () => {
    // stdio `env` credentials on argv would be world-readable in
    // ps/procfs; the backend lands them via BRO_MCP_FILE instead
    const servers = [
      {
        type: 'stdio',
        name: 'bro',
        command: 'bro',
        args: ['mcp'],
        env: [{ name: 'K', value: 'sk-x' }],
      },
    ];
    const argv = acpWorkerArgv(['bro'], { type: 'acp', command: 'kilo acp', mcpServers: servers });
    assert.ok(!argv.includes('--mcp-servers'));
    assert.ok(!argv.some(a => a.includes('sk-x')), `argv leaked env credential: ${argv.join(' ')}`);
  });
});

describe('runAcpWorker', () => {
  test('end_turn exits 0; prompt text and session id land where they should', async () => {
    const fake = fakeAcpAgent({ replyText: 'done', configOptions: [MODEL_OPTION] });
    const recorded: { acpSessionId?: string; model?: string }[] = [];
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      record: p => recorded.push(p),
    });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 0);
      assert.deepEqual(fake.prompts, ['PROMPT-TEXT']);
      assert.deepEqual(fake.sessions, [{ cwd: dir }]);
      assert.deepEqual(recorded, [{ acpSessionId: 'sess-1' }, { model: 'typesafe/jev-1.13' }]);
      assert.match(lines.join('\n'), /session sess-1/);
      assert.match(lines.join('\n'), /done/);
      assert.match(lines.join('\n'), /turn stopped — end_turn/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a repo-anchored worker publishes its turn on the bus and archives every update', async () => {
    const { spec, lines, dir } = workerSpec();
    testGit(['init', '-q', dir]);
    const broker = await startBusBrokerAt(busSocketPath(dir)!);
    const agentId = 'native-test1';
    const savedId = process.env.BRO_AGENT_ID;
    const savedBead = process.env.BRO_BEAD_ID;
    process.env.BRO_AGENT_ID = agentId;
    process.env.BRO_BEAD_ID = 'bro-w1';
    try {
      const fake = fakeAcpAgent({
        updates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Read x.ts',
            kind: 'read',
            status: 'in_progress',
          } as never,
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          } as never,
        ],
      });
      const code = await runAcpWorker({ ...spec, peer: fake.app });
      assert.equal(code, 0);
      assert.match(lines.join('\n'), /turn stopped — end_turn/);

      // the live tail — turn/tool lifecycle on the 'agent' topic.
      // publishes are fire-and-forget inside the worker, so on a slow
      // runner they can still be in flight when the turn resolves —
      // re-probe until the broker's replay carries them (or time out).
      const want = ['turn:start', 'prompt:undefined', 'tool_call:open', 'turn:stop'];
      let probed = await busProbe(busSocketPath(dir)!, {
        filter: { topics: ['agent'] },
        windowMs: 50,
      });
      const deadline = Date.now() + SPAWN_SETTLE_TIMEOUT_MS;
      while (probed.events.length < want.length && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 100));
        probed = await busProbe(busSocketPath(dir)!, {
          filter: { topics: ['agent'] },
          windowMs: 50,
        });
      }
      assert.deepEqual(
        probed.events.map(e => `${e.kind}:${(e.payload as { phase?: string }).phase}`),
        // the journaled prompt rides the bus too (bro-l8wqu addendum 3)
        ['turn:start', 'prompt:undefined', 'tool_call:open', 'turn:stop']
      );
      for (const e of probed.events) {
        assert.equal(e.key, agentId);
        assert.equal(e.cause, 'bro-w1');
      }

      // the durable archive — every update including the chunk,
      // bookended by turn start/stop, next to the rendered .log
      const archive = join(gitCommonDir(dir)!, 'bro', 'agents', `${agentId}.events.jsonl`);
      assert.ok(existsSync(archive), 'events.jsonl written beside the .log');
      const rows = readFileSync(archive, 'utf8')
        .split('\n')
        .filter(l => l !== '')
        .map(l => JSON.parse(l) as { kind: string; phase?: string });
      assert.equal(rows[0]!.kind, 'turn');
      assert.equal(rows[0]!.phase, 'start');
      assert.equal(rows.filter(r => r.kind === 'update').length, 2);
      assert.equal(rows.at(-1)!.kind, 'turn');
      assert.equal(rows.at(-1)!.phase, 'stop');
    } finally {
      if (savedId === undefined) delete process.env.BRO_AGENT_ID;
      else process.env.BRO_AGENT_ID = savedId;
      if (savedBead === undefined) delete process.env.BRO_BEAD_ID;
      else process.env.BRO_BEAD_ID = savedBead;
      await broker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('chunk deltas coalesce into one log line per run — the .log stays readable', async () => {
    const fake = fakeAcpAgent({
      updates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: "I'm" },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' a' },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' bro' },
        },
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'bash ls',
          status: 'in_progress',
        },
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'hmm' },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
        },
      ],
    });
    const { spec, lines, dir } = workerSpec({ peer: fake.app });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      const i = lines.indexOf("I'm a bro");
      assert.ok(i >= 0, `deltas coalesced into one line — got ${JSON.stringify(lines)}`);
      assert.equal(lines[i + 1], 'tool_call bash ls (in_progress)');
      assert.equal(lines[i + 2], 'hmm');
      assert.equal(lines[i + 3], 'done');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a non-end_turn stop exits non-zero and says why', async () => {
    const fake = fakeAcpAgent({ stopReason: 'refusal' });
    const { spec, lines, dir } = workerSpec({ peer: fake.app });
    try {
      assert.equal(await runAcpWorker(spec), 1);
      assert.match(lines.join('\n'), /turn stopped — refusal/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a requested model rides set_config_option on the category:model option', async () => {
    const fake = fakeAcpAgent({ configOptions: [MODEL_OPTION] });
    const { spec, dir } = workerSpec({ peer: fake.app, model: 'qwen3-coder' });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.deepEqual(fake.configSets, [{ configId: 'model-pick', value: 'qwen3-coder' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a requested model with no advertised option fails — never runs unpinned', async () => {
    const fake = fakeAcpAgent();
    const { spec, lines, dir } = workerSpec({ peer: fake.app, model: 'qwen3-coder' });
    try {
      assert.equal(await runAcpWorker(spec), 1);
      assert.match(lines.join('\n'), /no model config option/);
      assert.equal(fake.prompts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('opt-in mcpServers reach session/new; without opt-in the list is empty', async () => {
    const servers = [
      { type: 'stdio', name: 'bro', command: 'bro', args: ['mcp', '--planes', 'tasks'], env: [] },
    ];
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, dir } = workerSpec({ peer: fake.app, mcpServers: servers });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 0);
      const got = fake.sessionRequests[0]?.mcpServers;
      assert.equal(Array.isArray(got) ? got.length : -1, 1);
      assert.equal((got?.[0] as { name?: string } | undefined)?.name, 'bro');
      assert.equal((got?.[0] as { command?: string } | undefined)?.command, 'bro');
      assert.deepEqual((got?.[0] as { env?: unknown } | undefined)?.env, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const empty = fakeAcpAgent({ replyText: 'done' });
    const noOpt = workerSpec({ peer: empty.app });
    try {
      await runAcpWorker(noOpt.spec);
      assert.deepEqual(empty.sessionRequests[0]?.mcpServers, []);
    } finally {
      rmSync(noOpt.dir, { recursive: true, force: true });
    }
  });

  test('unsupported MCP transport fails with remediation and does not leak descriptor secrets', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [
        {
          type: 'http',
          name: 'x',
          url: 'https://x',
          headers: [{ name: 'Authorization', value: 'SECRET_TOKEN' }],
        },
      ],
    });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 1);
      const msg = lines.join('\n');
      assert.match(msg, /transport 'http'/);
      assert.match(msg, /stdio descriptor/i);
      assert.doesNotMatch(msg, /SECRET_TOKEN|Authorization/);
      assert.deepEqual(fake.sessionRequests, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a non-string transport fails before session/new — it is not "omitted" stdio', async () => {
    // a numeric `type` must die at validation, not ride session/new
    // into a peer refusal — the config parser rejects the same input
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [{ type: 7, name: 'x', command: 'c', args: [] }],
    });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 1);
      assert.match(lines.join('\n'), /mcpServers\[0\]\.type must be 'stdio'/);
      assert.deepEqual(fake.sessionRequests, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a nameless stdio descriptor fails before session/new — the wire requires it', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [{ type: 'stdio', command: 'c', args: [] }],
    });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 1);
      assert.match(lines.join('\n'), /mcpServers\[0\]\.name must be a non-empty string/);
      assert.deepEqual(fake.sessionRequests, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an absent env reaches the wire as [] — the ACP schema requires the array', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [{ type: 'stdio', name: 'x', command: 'c', args: [] }],
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      const got = fake.sessionRequests[0]?.mcpServers;
      assert.deepEqual((got?.[0] as { env?: unknown } | undefined)?.env, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a malformed stdio env entry fails before session/new — values never echoed', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [
        { type: 'stdio', name: 'x', command: 'c', args: [], env: [{ name: 'K', value: 42 }] },
      ],
    });
    try {
      const code = await runAcpWorker(spec);
      assert.equal(code, 1);
      const msg = lines.join('\n');
      assert.match(msg, /mcpServers\[0\]\.env\[0\].*\{name, value\}/);
      assert.deepEqual(fake.sessionRequests, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('advertised authMethods are an offer — stored credentials still open a session', async () => {
    const fake = fakeAcpAgent({
      authMethods: [{ id: 'oauth', name: 'OAuth' }],
      replyText: 'done',
    });
    const { spec, lines, dir } = workerSpec({ peer: fake.app });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.match(lines.join('\n'), /session sess-1/);
      assert.equal(fake.sessions.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a refused session/new names the advertised auth methods', async () => {
    const fake = fakeAcpAgent({
      authMethods: [{ id: 'oauth', name: 'OAuth' }],
      failNew: 'auth',
    });
    const { spec, lines, dir } = workerSpec({ peer: fake.app });
    try {
      assert.equal(await runAcpWorker(spec), 1);
      assert.match(lines.join('\n'), /refused session.*oauth/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a peer error cannot leak configured MCP env values into diagnostics', async () => {
    const secret = 'mcp-secret-value';
    const fake = fakeAcpAgent({ failNewMessage: `server failed with ${secret}` });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      mcpServers: [
        {
          type: 'stdio',
          name: 'x',
          command: 'c',
          args: [],
          env: [{ name: 'TOKEN', value: secret }],
        },
      ],
    });
    try {
      assert.equal(await runAcpWorker(spec), 1);
      const diagnostics = lines.join('\n');
      assert.doesNotMatch(diagnostics, new RegExp(secret));
      assert.match(diagnostics, /\[REDACTED\]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a resumeSessionId rides session/load — the SAME session id records back (bro-5qsnr)', async () => {
    const fake = fakeAcpAgent({
      replyText: 'done',
      loadCapable: true,
      configOptions: [MODEL_OPTION],
    });
    const recorded: { acpSessionId?: string; model?: string }[] = [];
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      resumeSessionId: 'sess-old',
      record: p => recorded.push(p),
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      // load, never new — the coder's own session got the follow-up turn
      assert.deepEqual(fake.loads, [{ sessionId: 'sess-old', cwd: dir }]);
      assert.equal(fake.sessions.length, 0);
      assert.deepEqual(fake.prompts, ['PROMPT-TEXT']);
      // the registry records the RESUMED id — before/after identity is
      // the acceptance check
      assert.deepEqual(recorded[0], { acpSessionId: 'sess-old' });
      assert.match(lines.join('\n'), /resumes session sess-old/);
      assert.match(lines.join('\n'), /turn stopped — end_turn/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a resume without a model option falls back cold when a model is requested (bro-fpdhg)', async () => {
    const fake = fakeAcpAgent({
      replyText: 'done',
      loadCapable: true,
      configOptions: [MODEL_OPTION],
      loadConfigOptions: [],
    });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      resumeSessionId: 'sess-old',
      model: 'qwen3-coder',
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      // the load was attempted, then the cold path opened a fresh session
      assert.deepEqual(fake.loads, [{ sessionId: 'sess-old', cwd: dir }]);
      assert.equal(fake.sessions.length, 1);
      assert.deepEqual(fake.prompts, ['PROMPT-TEXT']);
      assert.match(lines.join('\n'), /resumed but advertises no model config option/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sessionCapabilities.resume agents take session/resume — the ladder's second rung", async () => {
    const fake = fakeAcpAgent({ replyText: 'done', resumeCapable: true });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      resumeSessionId: 'sess-old',
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.deepEqual(fake.resumes, ['sess-old']);
      assert.equal(fake.sessions.length, 0);
      assert.match(lines.join('\n'), /resumes session sess-old/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadSession beats resume when both are advertised', async () => {
    const fake = fakeAcpAgent({
      replyText: 'done',
      loadCapable: true,
      resumeCapable: true,
    });
    const { spec, dir } = workerSpec({ peer: fake.app, resumeSessionId: 'sess-old' });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.deepEqual(fake.loads, [{ sessionId: 'sess-old', cwd: dir }]);
      assert.equal(fake.resumes.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no advertised capability falls back to session/new — a cold fixer is the floor', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const recorded: { acpSessionId?: string; model?: string }[] = [];
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      resumeSessionId: 'sess-old',
      record: p => recorded.push(p),
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.equal(fake.loads.length, 0);
      assert.equal(fake.sessions.length, 1);
      assert.deepEqual(recorded[0], { acpSessionId: 'sess-1' });
      assert.match(lines.join('\n'), /not resumable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a gone session falls back to session/new — the resume failure is a log line, never a spawn failure', async () => {
    const fake = fakeAcpAgent({ replyText: 'done', loadCapable: true, failLoad: true });
    const { spec, lines, dir } = workerSpec({
      peer: fake.app,
      resumeSessionId: 'sess-old',
    });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.deepEqual(fake.loads, [{ sessionId: 'sess-old', cwd: dir }]);
      assert.equal(fake.sessions.length, 1);
      assert.match(lines.join('\n'), /resume failed.*fresh session/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('worker exit runs no session cleanup — the session outlives the worker by design (bro-5qsnr)', async () => {
    const fake = fakeAcpAgent({ replyText: 'done' });
    const { spec, lines, dir } = workerSpec({ peer: fake.app });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.ok(!lines.some(l => l.includes('cleanup')));
      // nothing armed means nothing runs — the settle helper owns
      // session death now; give a would-be retrier no surface at all
      assert.equal(existsSync(join(dir, 'removed-sess-1')), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('permission requests default-deny and log; autoApprove selects the allow option', async () => {
    const options = [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' as const },
      { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' as const },
    ];
    const denying = fakeAcpAgent({ askPermission: options });
    const d = workerSpec({ peer: denying.app });
    try {
      assert.equal(await runAcpWorker(d.spec), 0);
      assert.deepEqual(denying.permissionOutcome, {
        outcome: 'selected',
        optionId: 'deny-1',
      });
      assert.match(d.lines.join('\n'), /permission run tests — denied/);
    } finally {
      rmSync(d.dir, { recursive: true, force: true });
    }

    const approving = fakeAcpAgent({ askPermission: options });
    const a = workerSpec({ peer: approving.app, autoApprove: true });
    try {
      assert.equal(await runAcpWorker(a.spec), 0);
      assert.deepEqual(approving.permissionOutcome, {
        outcome: 'selected',
        optionId: 'allow-1',
      });
      assert.match(a.lines.join('\n'), /permission run tests — approved \(autoApprove\)/);
    } finally {
      rmSync(a.dir, { recursive: true, force: true });
    }
  });

  test('an allow-less option set still denies under autoApprove — approval is never invented', async () => {
    const fake = fakeAcpAgent({
      askPermission: [{ optionId: 'deny-1', name: 'Deny', kind: 'reject_once' }],
    });
    const { spec, lines, dir } = workerSpec({ peer: fake.app, autoApprove: true });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.deepEqual(fake.permissionOutcome, { outcome: 'selected', optionId: 'deny-1' });
      assert.match(lines.join('\n'), /no allow option offered; denying/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unadvertised agent→client call gets method-not-found and a log line', async () => {
    // a custom peer asking fs/read_text_file mid-prompt — v1 does not
    // advertise filesystem and the worker must say so, not emulate it
    const { agent } = await import('@agentclientprotocol/sdk/unstable');
    const app = agent({ name: 'fs-asker' })
      .onRequest('initialize', ctx => ({
        protocolVersion: ctx.params.protocolVersion,
        authMethods: [],
      }))
      .onRequest('session/new', () => ({ sessionId: 's1', configOptions: [] }))
      .onRequest('session/prompt', async ctx => {
        try {
          await ctx.client.request('fs/read_text_file', {
            sessionId: ctx.params.sessionId,
            path: '/etc/passwd',
          });
        } catch {
          // method-not-found — expected; the turn still completes
        }
        return { stopReason: 'end_turn' };
      });
    const { spec, lines, dir } = workerSpec({ peer: app });
    try {
      assert.equal(await runAcpWorker(spec), 0);
      assert.match(lines.join('\n'), /fs\/read_text_file.*method-not-found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('emits acp.open → acp.turn → acp.session as one trace with the session id (spec bro-xgejl.1)', async () => {
    // a loopback OTLP collector — the worker's spans must nest
    // open → turn → session and carry acp.session_id on both inner
    // spans, so a fleet trace resolves WHICH session ran the turn
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString('utf8')));
      req.on('end', () => {
        if (req.url === '/v1/traces') hits.push(body);
        res.writeHead(200).end('{}');
      });
    });
    const savedEp = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    const savedTelemetry = process.env.BRO_TELEMETRY;
    let dir = '';
    try {
      // construction of the fake/spec can fail; the listening server and the
      // environment are already under cleanup coverage before either happens
      await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== 'string');
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${addr.port}`;
      delete process.env.BRO_TELEMETRY;
      const fake = fakeAcpAgent({ replyText: 'done', configOptions: [MODEL_OPTION] });
      const built = workerSpec({ peer: fake.app });
      dir = built.dir;
      assert.equal(await runAcpWorker(built.spec), 0);
      const spans = await collectAcpSpans(hits, Date.now() + SPAWN_SETTLE_TIMEOUT_MS);
      const trace = findAcpTrace(spans);
      assert.ok(trace, 'complete ACP trace emitted');
      const { open, turn, sess } = trace;
      // one trace, nested open → turn → session
      assert.equal(turn.parentSpanId, open.spanId);
      assert.equal(sess.parentSpanId, turn.spanId);
      assert.equal(open.attrs.get('acp.command'), 'unused-with-peer');
      assert.equal(turn.attrs.get('acp.session_id'), 'sess-1');
      assert.equal(sess.attrs.get('acp.session_id'), 'sess-1');
      assert.equal(turn.attrs.get('acp.model'), 'typesafe/jev-1.13');
      assert.equal(turn.attrs.get('acp.stop_reason'), 'end_turn');
      // the resource attrs carry the worker's own identity pins
      const first = JSON.parse(hits[0]!) as {
        resourceSpans: { resource: { attributes: { key: string }[] } }[];
      };
      const rkeys = first.resourceSpans[0]!.resource.attributes.map(a => a.key);
      assert.ok(rkeys.includes('service.name'));
      assert.ok(rkeys.includes('bro.cwd'));
    } finally {
      cleanupOtelFixture(server, savedEp, savedTelemetry, dir);
    }
  });

  test('a missing prompt file fails before any session work', async () => {
    const fake = fakeAcpAgent();
    const dir = mkdtempSync(join(tmpdir(), 'bro-acpw-'));
    try {
      const code = await runAcpWorker({
        command: 'x',
        promptFile: join(dir, 'nope.md'),
        cwd: dir,
        signals: false,
        peer: fake.app,
        log: () => {},
      });
      assert.equal(code, 1);
      // session/new ran (handshake precedes the prompt read) but no prompt went out
      assert.equal(fake.prompts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderAcpUpdate', () => {
  test('text chunks render raw; other kinds render discriminator + detail', () => {
    assert.equal(
      renderAcpUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      } as never),
      'hello'
    );
    assert.match(
      renderAcpUpdate({
        sessionUpdate: 'tool_call',
        title: 'bash ls',
        status: 'running',
      } as never),
      /tool_call bash ls \(running\)/
    );
    assert.match(renderAcpUpdate({ sessionUpdate: 'plan', entries: [] } as never), /^plan/);
  });
});
