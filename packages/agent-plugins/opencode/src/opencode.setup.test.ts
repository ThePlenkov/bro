import { describe, test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from './opencode.ts';
import { BRO_COMMANDS } from '@broject/adapter-core/core';

// OpenCode server plugin: `Plugin.define({ id, setup })`.
describe('plugin shape', () => {
  test('default export declares id and setup', () => {
    assert.equal((plugin as { id?: string }).id, 'bro');
    assert.equal(typeof (plugin as { setup?: unknown }).setup, 'function');
    assert.equal((plugin as { server?: unknown }).server, undefined);
  });
});

const dir = mkdtempSync(join(tmpdir(), 'bro-oc2-'));
// a fresh log per test: a fire-and-forget hook spawn that outlives its
// test writes the BRO_STUB_LOG captured at spawn — sharing one file lets
// that late write land in the NEXT test's window after beforeEach wipes it
let logFile = join(dir, 'calls-0.log');
let logSeq = 0;

// Stand-in for `bro hooks <event>`: records payload, replays canned answers.
// payload, replays a canned answer, exits env-controlled.
const stub = join(dir, 'stub.mjs');
writeFileSync(
  stub,
  `import { appendFileSync, readFileSync } from 'node:fs'
const at = process.argv.indexOf('hooks')
// no 'hooks' token → a tool/command exec; argv joined is the map key
const event = at >= 0 ? (process.argv[at + 1] ?? '') : process.argv.slice(2).join(' ')
let payload = {}
try { payload = JSON.parse(readFileSync(0, 'utf8')) } catch {}
// every invocation lands in the log — hooks AND ordinary command execs.
// Filtering to hooks-only made non-hooks execs invisible to the tests
// (coderabbit on #1824: an exec-and-discard regression passed unseen)
if (process.env.BRO_STUB_LOG && event !== '') {
  appendFileSync(process.env.BRO_STUB_LOG, JSON.stringify({ event, payload, cwd: process.cwd() }) + '\\n')
}
const map = process.env.BRO_STUB_MAP ? JSON.parse(process.env.BRO_STUB_MAP) : {}
if (event in map) process.stdout.write(map[event] ?? '')
const statuses = process.env.BRO_STUB_STATUS_MAP ? JSON.parse(process.env.BRO_STUB_STATUS_MAP) : {}
process.exit(Number(statuses[event] ?? process.env.BRO_STUB_STATUS ?? '0'))
`
);

after(() => rmSync(dir, { recursive: true, force: true }));

interface Call {
  event: string;
  cwd: string;
  payload: Record<string, unknown> & {
    session_id?: string;
    prompt?: string;
    stop_hook_active?: boolean;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    tool_response?: { success: boolean };
  };
}

function respond(map: Record<string, unknown>, status = 0): void {
  process.env.BRO_STUB_MAP = JSON.stringify(map);
  process.env.BRO_STUB_STATUS = String(status);
}

function calls(): Call[] {
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Call);
}

function ctx(text: unknown): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: 'X', additionalContext: text } };
}

interface Logged {
  level: string;
  message: string;
}

// the harness calls hooks with hand-rolled event literals — the shape is
// the point, not the type (the module under test is structural anyway)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCb = (event: any) => any;

/** A structural plugin ctx: hook domains record callbacks, transforms record
 *  the editors' edits, `event.subscribe` serves a test-driven queue, and
 *  storage is a Map — the shape opencode hands `setup`, nothing more. */
type PromptImpl = (input: { sessionID: string; text: string }) => Promise<void>;

async function makeSetup(
  options?: Record<string, unknown>,
  storageGet?: (key: string) => Promise<unknown>,
  promptImpl?: PromptImpl
) {
  const logs: Logged[] = [];
  const prompts: { sessionID: string; text: string }[] = [];
  const sessionHooks = new Map<string, AnyCb>();
  const toolHooks = new Map<string, AnyCb>();
  const permissionHooks = new Map<string, AnyCb>();
  const shellHooks = new Map<string, AnyCb>();
  const toolsAdded: Record<string, unknown>[] = [];
  const commands: Array<{ name: string; execute: (i: unknown) => Promise<void> }> = [];
  const mcpSet = new Map<string, unknown>();
  const storage = new Map<string, unknown>();
  const disposed: string[] = [];

  const eventQueue: unknown[] = [];
  let aborted = false;

  const registerHook = (m: Map<string, AnyCb>, tag: string) => async (name: string, cb: AnyCb) => {
    m.set(`${tag}:${name}`, cb);
    return {
      dispose: async () => {
        disposed.push(`${tag}:${name}`);
      },
    };
  };

  const ctx = {
    location: { directory: dir },
    options: { command: { cmd: process.execPath, args: [stub] }, ...options },
    app: {
      log: async (input: { body: { level: string; message: string } }) => {
        logs.push({ level: input.body.level, message: input.body.message });
      },
    },
    session: {
      hook: registerHook(sessionHooks, 'session'),
      prompt:
        promptImpl ??
        (async (input: { sessionID: string; text: string }) => {
          prompts.push({ sessionID: input.sessionID, text: input.text });
        }),
    },
    tool: {
      hook: registerHook(toolHooks, 'tool'),
      transform: async (
        cb: (e: { namespace(n: unknown): void; add(t: Record<string, unknown>): void }) => void
      ) => {
        cb({ namespace: () => {}, add: t => toolsAdded.push(t) });
        return {
          dispose: async () => {
            disposed.push('tool:transform');
          },
        };
      },
    },
    command: {
      transform: async (cb: (e: { add(d: unknown): void }) => void) => {
        cb({
          add: d => commands.push(d as { name: string; execute: (i: unknown) => Promise<void> }),
        });
        return {
          dispose: async () => {
            disposed.push('command:transform');
          },
        };
      },
    },
    mcp: {
      transform: async (cb: (e: { set(n: string, c: unknown): void }) => void) => {
        cb({ set: (n, c) => mcpSet.set(n, c) });
        return {
          dispose: async () => {
            disposed.push('mcp:transform');
          },
        };
      },
    },
    permission: { hook: registerHook(permissionHooks, 'permission') },
    shell: { hook: registerHook(shellHooks, 'shell') },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<{ value: unknown; done: boolean }> {
              return new Promise(resolve => {
                const check = (): void => {
                  if (eventQueue.length > 0) {
                    resolve({ value: eventQueue.shift(), done: false });
                  } else if (aborted || signal?.aborted === true) {
                    resolve({ value: undefined, done: true });
                  } else {
                    // unref'd — a test that skips teardown must not pin the loop
                    setTimeout(check, 5).unref();
                  }
                };
                check();
              });
            },
            return: () => Promise.resolve({ value: undefined, done: true }),
          };
        },
      }),
    },
    storage: {
      get: storageGet ?? (async (key: string) => storage.get(key)),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
    },
  };

  const teardown = await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
  const emit = (type: string, properties: Record<string, unknown>): void => {
    eventQueue.push({ type, properties });
  };
  return {
    logs,
    prompts,
    sessionHooks,
    toolHooks,
    permissionHooks,
    shellHooks,
    toolsAdded,
    commands,
    mcpSet,
    storage,
    disposed,
    emit,
    abortEvents: () => {
      aborted = true;
    },
    teardown,
  };
}

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }
}

beforeEach(() => {
  logFile = join(dir, `calls-${++logSeq}.log`);
  writeFileSync(logFile, '');
  process.env.BRO_STUB_LOG = logFile;
  delete process.env.BRO_STUB_STATUS;
  respond({});
});

afterEach(() => {
  delete process.env.BRO_STUB_LOG;
  delete process.env.BRO_STUB_MAP;
  delete process.env.BRO_STUB_STATUS;
  delete process.env.BRO_STUB_STATUS_MAP;
});

describe('session hooks', () => {
  test('context pushes the hydrated text as a system part', async () => {
    respond({ 'session-start': JSON.stringify(ctx('bro state — ready queue')) });
    const { sessionHooks } = await makeSetup();
    const event = { sessionID: 'ses_1', system: [] as { type: string; text: string }[] };
    await sessionHooks.get('session:context')?.(event);
    assert.deepEqual(event.system, [{ type: 'text', text: 'bro state — ready queue' }]);
    assert.deepEqual(calls()[0]?.payload, { session_id: 'ses_1' });
    assert.equal(calls()[0]?.cwd, dir);
  });

  test('the context probe is cached per session, re-pushed each request', async () => {
    respond({ 'session-start': JSON.stringify(ctx('state')) });
    const { sessionHooks } = await makeSetup();
    for (let i = 0; i < 2; i++) {
      const event = { sessionID: 'ses_1', system: [] as unknown[] };
      await sessionHooks.get('session:context')?.(event);
    }
    assert.equal(calls().filter(c => c.event === 'session-start').length, 1);
  });

  test('context without a system slot or session id never probes', async () => {
    const { sessionHooks } = await makeSetup();
    await sessionHooks.get('session:context')?.({ sessionID: 'ses_1' });
    await sessionHooks.get('session:context')?.({ system: [] });
    assert.equal(calls().length, 0);
  });

  test('compaction pushes pre-compact state into the summary request', async () => {
    respond({ 'pre-compact': JSON.stringify(ctx('open drill frame')) });
    const { sessionHooks } = await makeSetup();
    const event = { sessionID: 'ses_1', system: [] as { type: string; text: string }[] };
    await sessionHooks.get('session:compaction')?.(event);
    assert.deepEqual(event.system, [{ type: 'text', text: 'open drill frame' }]);
    assert.equal(calls()[0]?.event, 'pre-compact');
  });

  test('prompt stashes probe context for the system prompt', async () => {
    respond({ 'prompt-submit': JSON.stringify(ctx('PR #12 waits on review')) });
    const { sessionHooks } = await makeSetup();
    const event = { sessionID: 'ses_1', prompt: { text: 'look at the queue' } };
    await sessionHooks.get('session:prompt')?.(event);
    assert.equal(event.prompt.text, 'look at the queue');
    assert.deepEqual(calls()[0]?.payload, {
      session_id: 'ses_1',
      prompt: 'look at the queue',
    });
    const ctxEvent = { sessionID: 'ses_1', system: [] as { type: string; text: string }[] };
    await sessionHooks.get('session:context')?.(ctxEvent);
    assert.deepEqual(ctxEvent.system, [{ type: 'text', text: 'PR #12 waits on review' }]);
  });

  test('a prompt without a draft never probes', async () => {
    const { sessionHooks } = await makeSetup();
    await sessionHooks.get('session:prompt')?.({ sessionID: 'ses_1' });
    assert.equal(calls().length, 0);
  });
});

describe('tool guard', () => {
  test('a block verdict throws and vetoes the call', async () => {
    respond({ 'pre-tool': JSON.stringify({ decision: 'block', reason: 'act gate is red' }) });
    const { toolHooks } = await makeSetup();
    const event = { sessionID: 'ses_1', tool: 'bash', input: { command: 'gh pr merge 12' } };
    await assert.rejects(toolHooks.get('tool:execute.before')?.(event), /act gate is red/);
    assert.deepEqual(calls()[0]?.payload, {
      session_id: 'ses_1',
      tool_name: 'bash',
      tool_input: { command: 'gh pr merge 12' },
    });
  });

  test('a tool_input override merges over the original args', async () => {
    respond({
      'pre-tool': JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          tool_input: { command: 'bro act status' },
        },
      }),
    });
    const { toolHooks } = await makeSetup();
    const event = {
      sessionID: 'ses_1',
      tool: 'bash',
      input: { command: 'bro act', workdir: '/repo' },
    };
    await toolHooks.get('tool:execute.before')?.(event);
    // the override patches one field — unrelated args survive
    assert.deepEqual(event.input, { command: 'bro act status', workdir: '/repo' });
  });

  test('silence from the probe leaves the call untouched', async () => {
    const { toolHooks } = await makeSetup();
    const event = { sessionID: 'ses_1', tool: 'read', input: { filePath: 'x' } };
    await toolHooks.get('tool:execute.before')?.(event);
    assert.deepEqual(event.input, { filePath: 'x' });
    assert.equal(calls()[0]?.event, 'pre-tool');
  });

  test('an unserializable tool input fails open, never vetoes', async () => {
    // JSON.stringify throws on circular input — the hook can never run.
    // A throw escaping this callback would VETO the call (a block IS a
    // throw here), so the outage resolves as a named failure instead:
    // the guard passes the tool through and the debug line carries why.
    const { toolHooks } = await makeSetup();
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const event = {
      sessionID: 'ses_1',
      tool: 'bash',
      input: { command: 'ls', circular },
    };
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      await toolHooks.get('tool:execute.before')?.(event);
    } finally {
      console.error = orig;
    }
    assert.ok(
      lines.some(l => /probe failed \(the hook payload could not be serialized\)/.test(l)),
      `expected a named probe failure, got: ${lines.join(' | ')}`
    );
    // no child is spawned for input it could never receive
    assert.equal(calls().length, 0);
  });
});

describe('tool enrichment', () => {
  test('context lands on the result output', async () => {
    respond({ 'post-tool': JSON.stringify(ctx('armed act gate')) });
    const { toolHooks } = await makeSetup();
    const event = {
      sessionID: 'ses_1',
      tool: 'bash',
      status: 'completed',
      input: { command: 'bro act status' },
      result: { output: 'exit 0', metadata: { exit: 0 } },
    };
    await toolHooks.get('tool:execute.after')?.(event);
    assert.deepEqual(event.result, { output: 'exit 0\n\narmed act gate', metadata: { exit: 0 } });
    assert.deepEqual(calls()[0]?.payload, {
      session_id: 'ses_1',
      tool_name: 'bash',
      tool_input: { command: 'bro act status' },
      tool_response: { success: true },
    });
  });

  test('a failed tool reports failure and a result-less one rides metadata', async () => {
    respond({ 'post-tool': JSON.stringify(ctx('drained mailbox')) });
    const { toolHooks } = await makeSetup();
    const failed = {
      sessionID: 'ses_1',
      tool: 'bash',
      status: 'error',
      input: { command: 'false' },
      result: { metadata: { exit: 1 } },
    };
    await toolHooks.get('tool:execute.after')?.(failed);
    assert.deepEqual(calls()[0]?.payload.tool_response, { success: false });

    const bare: Record<string, unknown> = { sessionID: 'ses_1', tool: 'read', status: 'completed' };
    await toolHooks.get('tool:execute.after')?.(bare);
    assert.deepEqual(bare.result, { metadata: { broContext: 'drained mailbox' } });
  });
});

describe('permission', () => {
  test('approve maps to allow, deny/block to deny + message', async () => {
    respond({ permission: JSON.stringify({ decision: 'approve' }) });
    const { permissionHooks } = await makeSetup();
    const allowed = { sessionID: 'ses_1', resources: ['bro act status'], effect: 'ask' };
    await permissionHooks.get('permission:evaluate')?.(allowed);
    assert.equal(allowed.effect, 'allow');
    assert.deepEqual(calls()[0]?.payload.tool_input, { command: 'bro act status' });

    respond({ permission: JSON.stringify({ decision: 'deny', reason: 'gate is red' }) });
    const denied: Record<string, unknown> = {
      sessionID: 'ses_1',
      resources: ['gh pr merge 12'],
      effect: 'ask',
    };
    await permissionHooks.get('permission:evaluate')?.(denied);
    assert.equal(denied.effect, 'deny');
    assert.equal(denied.message, 'gate is red');
  });

  test('compound asks join resources; no command never calls bro', async () => {
    respond({ permission: JSON.stringify({}) });
    const { permissionHooks } = await makeSetup();
    await permissionHooks.get('permission:evaluate')?.({
      sessionID: 'ses_1',
      resources: ['bd ready', 'rm -rf x'],
      effect: 'ask',
    });
    assert.equal(calls()[0]?.payload.tool_input?.command, 'bd ready && rm -rf x');

    const n = calls().length;
    await permissionHooks.get('permission:evaluate')?.({
      sessionID: 'ses_1',
      resources: [],
      metadata: {},
      effect: 'ask',
    });
    assert.equal(calls().length, n);
  });
});

describe('shell env', () => {
  test('provenance lands without clobbering operator values', async () => {
    const { shellHooks } = await makeSetup();
    const fresh = { command: 'ls', env: {} as Record<string, string | undefined> };
    await shellHooks.get('shell:create.before')?.(fresh);
    assert.equal(fresh.env.BRO_AGENT_ID, 'opencode');

    const own = { command: 'ls', env: { BRO_AGENT_ID: 'manual' } };
    await shellHooks.get('shell:create.before')?.(own);
    assert.equal(own.env.BRO_AGENT_ID, 'manual');
  });
});

describe('transforms', () => {
  test('the bro namespace registers its read tools', async () => {
    const { toolsAdded } = await makeSetup();
    const names = toolsAdded.map(t => t.name);
    assert.deepEqual(names, [
      'status',
      'convoy_status',
      'act_status',
      'fleet',
      'next',
      'drill_status',
      'review_threads',
      'worktree_status',
    ]);
    for (const t of toolsAdded) {
      assert.deepEqual(t.options, { namespace: 'bro', codemode: false });
      assert.equal(typeof t.execute, 'function');
    }
  });

  test('a tool execute returns the cli output; a failing gate keeps the code', async () => {
    respond({ 'status --json': '{"beads":[]}' });
    const { toolsAdded } = await makeSetup();
    const status = toolsAdded[0]!;
    const out = (await (status.execute as (i: unknown, c: unknown) => Promise<{ content: string }>)(
      {},
      {}
    )) as { content: string };
    assert.equal(out.content, '{"beads":[]}');

    respond({ 'act status --json': '' }, 2);
    const act = toolsAdded.find(t => t.name === 'act_status')!;
    const gated = (await (act.execute as (i: unknown, c: unknown) => Promise<{ content: string }>)(
      {},
      {}
    )) as { content: string };
    assert.match(gated.content, /^exit 2/);
  });

  test('/bro runs the verb and submits its output as a prompt', async () => {
    const { commands, prompts } = await makeSetup();
    assert.equal(commands[0]?.name, 'bro');
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'status' } });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.sessionID, 'ses_1');
    assert.match(prompts[0]?.text ?? '', /^bro status/);
  });

  test('/bro with prose routes to the model — the CLI is never execed', async () => {
    const { commands, prompts } = await makeSetup();
    const baseline = calls().length;
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'why is CI red' } });
    assert.equal(prompts.length, 1);
    const text = prompts[0]?.text ?? '';
    assert.match(text, /why is CI red/);
    assert.match(text, /skill/);
    // the stub-call log is the proof the CLI never ran: an exec whose
    // output never reaches the prompt would still spawn the stub
    // (coderabbit on #1824 — the prefix check alone could not see that)
    assert.equal(calls().length, baseline, 'prose prompt must not spawn the CLI');
  });

  test('/bro keeps a quoted multiword argument in one argv entry', async () => {
    // exact argv-join key — only matches when "a b c" arrives unsplit.
    // The verb is arbitrary — this exercises argv joining on the exec
    // passthrough, not verb semantics. A fast-path verb is required:
    // non-fast-path heads (`learn`, `drill`, …) route to the model by
    // design since the routing-contract round (spec bro-7yv §2 —
    // fast path is the compact dispatch table only).
    respond({ 'ship a b c': 'note kept' });
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'ship "a b c"' } });
    assert.match(prompts[0]?.text ?? '', /note kept/);
    assert.match(prompts[0]?.text ?? '', /^bro ship a b c/);
  });

  test('bare /bro shows the plugin-scoped help instead of running status', async () => {
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: '' } });
    assert.equal(prompts.length, 1);
    const text = prompts[0]?.text ?? '';
    assert.match(text, /limited command set/);
    // the help is the payload itself — no `bro <verb>:` output prefix,
    // which would mean the CLI was spawned for a default verb
    assert.doesNotMatch(text, /^bro \w+:/);
  });

  test('/bro help shows the plugin-scoped help with the curated commands', async () => {
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'help' } });
    const text = prompts[0]?.text ?? '';
    assert.match(text, /limited command set/);
    assert.match(text, /\/act/);
    assert.match(text, /bro help \(in the shell/);
  });

  test('/bro help <topic> passes through to the CLI', async () => {
    respond({ 'help act': 'act usage text' });
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'help act' } });
    // the topic form is a real CLI command — it must reach bro, not the
    // plugin overview
    assert.match(prompts[0]?.text ?? '', /^bro help act/);
  });

  test('/bro --help shows the plugin-scoped help, not the CLI dump', async () => {
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: '--help' } });
    assert.match(prompts[0]?.text ?? '', /limited command set/);
    assert.doesNotMatch(prompts[0]?.text ?? '', /^bro \w+:/);
  });

  test('/bro help lists every wired command from the table', async () => {
    const { commands, prompts } = await makeSetup();
    await commands[0]!.execute({ sessionID: 'ses_1', prompt: { text: 'help' } });
    const text = prompts[0]?.text ?? '';
    // every BRO_COMMANDS entry must appear under its registered slash
    // name — the native-owned goal lands on bro:goal, the rest are bare
    for (const c of BRO_COMMANDS) {
      const slash = c.name === 'goal' ? 'bro:goal' : c.name;
      assert.ok(text.includes(`/${slash}`), `help must list /${slash} — got:\n${text}`);
    }
  });

  test('the mcp transform registers only when mcpPort is configured', async () => {
    const without = await makeSetup();
    assert.equal(without.mcpSet.size, 0);
    const withPort = await makeSetup({ mcpPort: 4173 });
    assert.deepEqual(withPort.mcpSet.get('bro'), {
      type: 'remote',
      url: 'http://127.0.0.1:4173',
    });
  });
});

describe('event stream', () => {
  test('a clean turn followed by a blocked stop re-prompts once', async () => {
    // opencode ≥2.x never emits session.idle/message.updated — the bus
    // carries session.execution.* (verified live on 2.2.7, opencode#55358)
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty worktree' }) });
    const { emit, prompts } = await makeSetup();
    emit('session.execution.started', { sessionID: 'ses_1' });
    emit('session.execution.succeeded', { sessionID: 'ses_1' });
    await waitFor(() => prompts.length === 1);
    assert.deepEqual(prompts, [{ sessionID: 'ses_1', text: 'dirty worktree' }]);
  });

  test('a failed re-prompt releases the one-shot for exactly one retry', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty worktree' }) });
    let attempts = 0;
    const delivered: string[] = [];
    const prompt: PromptImpl = async input => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('host rejected the turn');
      }
      delivered.push(input.sessionID);
    };
    const { emit, teardown } = await makeSetup(undefined, undefined, prompt);

    emit('session.execution.started', { sessionID: 'ses_retry' });
    emit('session.execution.succeeded', { sessionID: 'ses_retry' });
    await waitFor(() => attempts === 1);
    // let the catch release+persist the gate before the next stop lands
    await new Promise(r => setTimeout(r, 20));

    emit('session.execution.succeeded', { sessionID: 'ses_retry' });
    await waitFor(() => attempts === 2);
    assert.deepEqual(delivered, ['ses_retry']);

    emit('session.execution.succeeded', { sessionID: 'ses_retry' });
    await waitFor(() => calls().filter(c => c.event === 'stop').length >= 3);
    assert.equal(attempts, 2);
    await teardown();
  });

  test('a successful re-prompt consumes the one-shot — no retry loop', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty worktree' }) });
    let attempts = 0;
    const { emit, teardown } = await makeSetup(undefined, undefined, async () => {
      attempts += 1;
    });

    emit('session.execution.started', { sessionID: 'ses_once' });
    for (let i = 1; i <= 3; i++) {
      emit('session.execution.succeeded', { sessionID: 'ses_once' });
      await waitFor(() => calls().filter(c => c.event === 'stop').length >= i);
    }
    await waitFor(() => attempts === 1);
    // the two stop events after the successful delivery saw the consumed
    // one-shot and stopped at the already-gated log line
    await new Promise(r => setTimeout(r, 20));
    assert.equal(attempts, 1);
    await teardown();
  });

  test('v2 failed/interrupted executions never gate', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty worktree' }) });
    const { emit, prompts } = await makeSetup();
    emit('session.execution.started', { sessionID: 'ses_f' });
    emit('session.execution.failed', { sessionID: 'ses_f' });
    emit('session.execution.interrupted', { sessionID: 'ses_f' });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(prompts.length, 0);
  });

  test('the gated set persists through ctx.storage and survives teardown', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty' }) });
    const { emit, storage, prompts, teardown } = await makeSetup();
    emit('session.execution.started', { sessionID: 'ses_1' });
    emit('session.execution.succeeded', { sessionID: 'ses_1' });
    await waitFor(() => prompts.length === 1);
    await waitFor(
      () => (storage.get('stop-gated') as string[] | undefined)?.includes('ses_1') === true
    );
    await teardown();
    assert.deepEqual(storage.get('stop-gated'), ['ses_1']);
  });

  test('a session deleted while the gated store loads does not resurrect as gated', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty' }) });
    let releaseLoad: () => void = () => {};
    const held = new Promise<void>(r => (releaseLoad = r));
    const { emit, prompts, teardown } = await makeSetup(undefined, async () => {
      await held;
      return ['ses_1'];
    });

    // the persisted snapshot is still in flight — a delete for a stored id
    // must win over the merge, or the gate resurrects onto the session
    // reusing it and its first block is swallowed as a repeat
    emit('session.deleted', { sessionID: 'ses_1' });
    // anchor for the ordering: the stream dispatches FIFO, so a prompt
    // earned by ses_2 proves the delete has already run
    emit('session.execution.started', { sessionID: 'ses_2' });
    emit('session.execution.succeeded', { sessionID: 'ses_2' });
    await waitFor(() => prompts.length === 1);

    releaseLoad();
    // the merge is a microtask chain — a macrotask hop drains it
    await new Promise(r => setTimeout(r, 0));

    emit('session.execution.started', { sessionID: 'ses_1' });
    emit('session.execution.succeeded', { sessionID: 'ses_1' });
    await waitFor(() => prompts.length === 2);
    await teardown();
    assert.equal(prompts[1]?.sessionID, 'ses_1');
    assert.equal(prompts[1]?.text, 'dirty');
  });

  /** The plugin's log channel — v2 dropped ctx.app.log, `log` writes
   *  `[bro] level: msg` to the plugin's stderr. `lines` is live: waits
   *  inside `fn` see entries as they land. */
  const captureBroErr = async (fn: (lines: string[]) => Promise<void>): Promise<string[]> => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      await fn(lines);
    } finally {
      console.error = orig;
    }
    return lines;
  };

  test('a dead stop probe warns once, then stays quiet inside the window', async () => {
    // per-event status — a global nonzero would also fail the capability
    // probe and resolve a REAL bro off PATH instead of the stub
    respond({});
    process.env.BRO_STUB_STATUS_MAP = '{"stop":2}';
    const { emit } = await makeSetup();
    // v2: session.execution.succeeded is the clean turn AND the idle
    // moment — opencode ≥2.x never emits message.updated/session.idle
    const lines = await captureBroErr(async l => {
      emit('session.execution.succeeded', { sessionID: 'ses_1' });
      await waitFor(() => l.some(line => /stop gate did not run/.test(line)));
      // a second idle inside the interval must not repeat the warning —
      // loud once, never a spammer. The debug line is the settle signal:
      // probeFailed writes it before checking the warn window.
      emit('session.execution.succeeded', { sessionID: 'ses_1' });
      await waitFor(() => l.filter(line => /probe failed/.test(line)).length >= 2);
    });
    const warns = lines.filter(l => l.includes('[bro] warn:'));
    assert.equal(warns.length, 1);
    assert.match(warns[0] ?? '', /stop gate did not run \(the hook exited 2\)/);
  });

  test('chatter without a control object warns; empty output is healthy silence', async () => {
    respond({ stop: 'loading beads...\ngarbage\n' });
    const { emit } = await makeSetup();
    const lines = await captureBroErr(async l => {
      emit('session.execution.succeeded', { sessionID: 'ses_1' });
      await waitFor(() => l.some(line => /no control object/.test(line)));
    });
    assert.equal(lines.filter(l => l.includes('[bro] warn:')).length, 1);

    // empty stdout on a clean exit is bro's "nothing to say" — the gate
    // is open by choice there, and must not warn
    respond({});
    const second = await makeSetup();
    const silent = await captureBroErr(async l => {
      second.emit('session.execution.succeeded', { sessionID: 'ses_2' });
      await waitFor(() => l.some(line => /probe returned null for event=stop/.test(line)));
    });
    assert.equal(silent.filter(l => l.includes('[bro] warn:')).length, 0);
  });

  test('a host with no prompt API warns instead of consuming the gate silently', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty' }) });
    const events: unknown[] = [];
    let teardown: (() => Promise<void>) | undefined;
    const lines = await captureBroErr(async l => {
      teardown = await plugin.setup({
        location: { directory: dir },
        options: { command: { cmd: process.execPath, args: [stub] } },
        session: {},
        event: {
          subscribe: () => ({
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  new Promise(r => {
                    const check = (): void => {
                      if (events.length > 0) r({ value: events.shift(), done: false });
                      else setTimeout(check, 5).unref();
                    };
                    check();
                  }),
                return: () => Promise.resolve({ value: undefined, done: true }),
              };
            },
          }),
        },
      });
      events.push(
        { type: 'session.execution.started', properties: { sessionID: 'no_prompt' } },
        { type: 'session.execution.succeeded', properties: { sessionID: 'no_prompt' } }
      );
      await waitFor(() => l.some(line => /no session prompt API/.test(line)));
    });
    assert.equal(lines.filter(line => /no session prompt API/.test(line)).length, 1);
    await teardown?.();
  });

  test('an event stream that ends without teardown warns that the stop gate is inactive', async () => {
    let teardown: (() => Promise<void>) | undefined;
    const lines = await captureBroErr(async l => {
      teardown = await plugin.setup({
        event: {
          subscribe: () =>
            (async function* () {
              // an immediately ending host stream — abnormal outside teardown
            })(),
        },
      });
      await waitFor(() => l.some(line => /bro event stream ended — stop gate inactive/.test(line)));
    });
    assert.ok(lines.some(line => line.includes('[bro] warn:')));
    await teardown?.();
  });

  test('teardown disposes registrations and stops the stream', async () => {
    const { teardown, disposed, abortEvents } = await makeSetup();
    abortEvents();
    await teardown();
    for (const name of [
      'session:context',
      'session:compaction',
      'session:prompt',
      'tool:execute.before',
      'tool:execute.after',
      'permission:evaluate',
      'shell:create.before',
      'tool:transform',
      'command:transform',
    ]) {
      assert.ok(disposed.includes(name), `${name} not disposed`);
    }
  });
});

describe('fail-open', () => {
  test('a bare ctx wires nothing and never throws', async () => {
    const teardown = await plugin.setup({});
    assert.equal(typeof teardown, 'function');
    await teardown();
  });

  test('domains without hook/transform methods degrade to unwired', async () => {
    const teardown = await plugin.setup({
      location: { directory: dir },
      session: {},
      tool: {},
      event: {},
    });
    await teardown();
    assert.equal(calls().length, 0);
  });

  test('a failing storage backend still gates in memory', async () => {
    respond({ stop: JSON.stringify({ decision: 'block', reason: 'dirty' }) });
    const prompts: { sessionID: string; text: string }[] = [];
    const events: unknown[] = [];
    const teardown = await plugin.setup({
      location: { directory: dir },
      options: { command: { cmd: process.execPath, args: [stub] } },
      session: {
        prompt: async (i: { sessionID: string; text: string }) => {
          prompts.push(i);
        },
      },
      storage: {
        get: () => Promise.reject(new Error('wedged')),
        set: () => Promise.reject(new Error('wedged')),
      },
      event: {
        subscribe: () => ({
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise(r => {
                  const check = (): void => {
                    if (events.length > 0) r({ value: events.shift(), done: false });
                    else setTimeout(check, 5).unref();
                  };
                  check();
                }),
              return: () => Promise.resolve({ value: undefined, done: true }),
            };
          },
        }),
      },
    });
    events.push(
      { type: 'session.execution.started', properties: { sessionID: 's' } },
      { type: 'session.execution.succeeded', properties: { sessionID: 's' } }
    );
    await waitFor(() => prompts.length === 1);
    await teardown();
    assert.equal(prompts[0]?.text, 'dirty');
  });
});
