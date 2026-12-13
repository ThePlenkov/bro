import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { loadConfig } from './config.ts';
import type { Connector } from './connectors.ts';
import {
  connectors,
  facade,
  facadeAuth,
  facadeName,
  isOwnClaim,
  ledgerFacadeAsync,
  parallelWorkLines,
  postToolLines,
  preToolVerdicts,
  promptContextLines,
  registerConnector,
  reviewHostAsync,
  sessionStartLines,
  sessionStartProbe,
  stopGateContributions,
  tasksAsync,
  unregisterConnector,
} from './connectors.ts';
import { procStat } from './proc.ts';
import type { TaskStore } from './tasks.ts';
import { bdActor } from './tasks.ts';
import { scrubEnv, testGit } from './testkit.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

const withRepo = (remote: string | null, fn: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-conn-'));
  try {
    testGit(['init', '-q', dir]);
    if (remote !== null) {
      testGit(['-C', dir, 'remote', 'add', 'origin', remote]);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const fakeTasks =
  (tag: string): ((ctx: { dir: string }) => TaskStore) =>
  () =>
    ({ tag }) as unknown as TaskStore;

/** Capture console.error lines without letting a failing assertion leak
 *  the replacement into the rest of the suite. */
function captureConsoleErrors(fn: (errs: string[]) => void): string[] {
  const errs: string[] = [];
  const orig = console.error;
  console.error = (m: unknown) => {
    errs.push(String(m));
  };
  try {
    fn(errs);
  } finally {
    console.error = orig;
  }
  return errs;
}

/** One extra tasks provider for ambiguity-policy tests — registration is
 *  process-global, so every test returns the registry it borrowed. */
function withTasksProvider(name: string, fn: () => void): void {
  registerConnector({ name, tasks: fakeTasks(name) });
  try {
    fn();
  } finally {
    unregisterConnector(name);
  }
}

/** Scripted bd — `list` cats $FAKE_BD_LIST_FILE (written by withClaimRepo). */
const FAKE_BD = `#!/bin/sh
case "$1" in
  list) cat "$FAKE_BD_LIST_FILE" ;;
  *) : ;;
esac
`;

/** Tmp git repo + scripted bd + a `.task` claim marker — the beads
 *  connector's claim-scoped probes (parallelWork, stopGate) run against
 *  it. BEADS_ACTOR pins the actor so ownership checks are hermetic;
 *  BRO_BEAD_ID(S) are cleared unless `pins` names the spawn's assigned
 *  claims — a suite run under a worker env must not leak its pin in. */
function withClaimRepo(
  opts: { claims?: string[]; list?: string; pins?: string[]; ownerTag?: string },
  fn: (dir: string) => void | Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'bro-conn-claim-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'bd'), FAKE_BD);
  chmodSync(join(bin, 'bd'), 0o755);
  writeFileSync(join(dir, 'list.json'), opts.list ?? '[]');
  // snapshot → set → restore keeps probe env hermetic (PATH finds the
  // scripted bd; BEADS_ACTOR pins the actor so git config doesn't leak in)
  const saved: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    FAKE_BD_LIST_FILE: process.env.FAKE_BD_LIST_FILE,
    BEADS_ACTOR: process.env.BEADS_ACTOR,
    BRO_BEAD_ID: process.env.BRO_BEAD_ID,
    BRO_BEAD_IDS: process.env.BRO_BEAD_IDS,
  };
  const run = async (): Promise<void> => {
    testGit(['init', '-q', dir]);
    if (opts.claims !== undefined) {
      const hooks = join(dir, '.git', 'bro', 'hooks');
      mkdirSync(hooks, { recursive: true });
      writeFileSync(
        join(hooks, 's1.task'),
        [`2026-01-01${opts.ownerTag ?? ''}`, ...opts.claims].join('\n')
      );
    }
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.FAKE_BD_LIST_FILE = join(dir, 'list.json');
    process.env.BEADS_ACTOR = 'test-agent';
    if (opts.pins === undefined) {
      delete process.env.BRO_BEAD_ID;
      delete process.env.BRO_BEAD_IDS;
    } else {
      process.env.BRO_BEAD_ID = opts.pins[0] ?? '';
      process.env.BRO_BEAD_IDS = opts.pins.join(',');
    }
    await fn(dir);
  };
  return run().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

const CLAIMED_LIST =
  '[' +
  '{"id":"b1","status":"in_progress","title":"held elsewhere","assignee":"other-agent"},' +
  '{"id":"b2","status":"in_progress","title":"mine","assignee":"test-agent"}' +
  ']';

describe('connectors', () => {
  test('beads is registered built-in and provides tasks', () => {
    assert.ok(connectors().some(c => c.name === 'beads'));
    const store = facade('tasks', { dir: process.cwd() }, { connector: 'beads' });
    assert.equal(typeof store.list, 'function');
  });

  test('duplicate connector names are skipped', () => {
    const before = connectors().length;
    registerConnector({ name: 'beads' });
    assert.equal(connectors().length, before);
  });

  test('unregisterConnector refuses built-ins but removes plugins', () => {
    unregisterConnector('beads');
    unregisterConnector('git');
    assert.ok(connectors().some(c => c.name === 'beads'));
    assert.ok(connectors().some(c => c.name === 'git'));
    registerConnector({ name: 'acme-unreg' });
    unregisterConnector('acme-unreg');
    assert.ok(!connectors().some(c => c.name === 'acme-unreg'));
  });

  test('registerConnector adds providers; prefer picks by name', () => {
    registerConnector({ name: 'acme-tasks', tasks: fakeTasks('acme') });
    const store = facade(
      'tasks',
      { dir: process.cwd() },
      { prefer: { tasks: 'acme-tasks' } }
    ) as unknown as { tag: string };
    assert.equal(store.tag, 'acme');
  });

  test('async facade factories invoke through the connector receiver', async () => {
    registerConnector({
      name: 'acme-this-reviews',
      reviews() {
        return { receiver: this.name } as never;
      },
    });
    registerConnector({
      name: 'acme-this-ledger',
      ledger() {
        return { receiver: this.name } as never;
      },
    });
    const reviews = (await reviewHostAsync(process.cwd(), {
      reviews: 'acme-this-reviews',
    })) as unknown as { receiver: string };
    const ledger = (await ledgerFacadeAsync(process.cwd(), {
      ledger: 'acme-this-ledger',
    })) as unknown as { receiver: string };
    assert.equal(reviews.receiver, 'acme-this-reviews');
    assert.equal(ledger.receiver, 'acme-this-ledger');
  });

  test('tasksAsync exposes getMany only when the sync store really batches', async () => {
    registerConnector({ name: 'acme-serial', tasks: fakeTasks('serial') });
    const serial = tasksAsync(process.cwd(), { tasks: 'acme-serial' });
    assert.equal(serial.getMany, undefined);
    registerConnector({
      name: 'acme-batched',
      tasks: () =>
        ({
          tag: 'batched',
          getMany: (ids: string[]) => ids.map(id => ({ id })),
        }) as unknown as TaskStore,
    });
    const batched = tasksAsync(process.cwd(), { tasks: 'acme-batched' });
    assert.equal(typeof batched.getMany, 'function');
    assert.deepEqual(
      (await batched.getMany!(['x', 'y'])).map(r => r.id),
      ['x', 'y']
    );
  });

  test('named connector lacking the facade throws', () => {
    registerConnector({ name: 'acme-bare' });
    assert.throws(
      () => facade('tasks', { dir: process.cwd() }, { connector: 'acme-bare' }),
      /connector "acme-bare" does not provide "tasks"/
    );
  });

  test('remote match beats registry order', () => {
    registerConnector({
      name: 'acme-remote',
      matchRemote: url => url.includes('acme.example'),
      tasks: fakeTasks('remote'),
    });
    withRepo('git@acme.example:o/r.git', dir => {
      const store = facade('tasks', { dir }) as unknown as { tag: string };
      assert.equal(store.tag, 'remote');
    });
    // an unrelated remote does not trigger the match — registry order wins
    withRepo('git@github.com:o/r.git', dir => {
      const store = facade('tasks', { dir }) as unknown as { tag: string };
      assert.notEqual(store.tag, 'remote');
    });
  });

  test('an origin change mid-process re-resolves the pick', () => {
    registerConnector({
      name: 'acme-remote2',
      matchRemote: url => url.includes('acme2.example'),
      tasks: fakeTasks('remote2'),
    });
    withRepo('git@github.com:o/r.git', dir => {
      const first = facade('tasks', { dir }) as unknown as { tag?: string };
      assert.notEqual(first.tag, 'remote2');
      testGit(['-C', dir, 'remote', 'set-url', 'origin', 'git@acme2.example:o/r.git']);
      const second = facade('tasks', { dir }) as unknown as { tag: string };
      assert.equal(second.tag, 'remote2');
    });
  });

  test('no remote → registry order still resolves', () => {
    withRepo(null, dir => {
      const store = facade('tasks', { dir });
      assert.equal(typeof store.list, 'function');
    });
  });

  test('ambiguous providers warn once across auth + facade resolution', () => {
    // beads + the plugin both serve 'tasks'; no remote match → the pick
    // is memoized, so ensureAuth's probe and the command's facade() call
    // print the ambiguity notice a single time
    withTasksProvider('acme-ambiguous', () => {
      const errs = captureConsoleErrors(() => {
        withRepo(null, dir => {
          facadeAuth('tasks', { dir });
          facade('tasks', { dir });
        });
        // Hook planes resolve through the same pick but cannot emit operator
        // warnings — they fire constantly behind the agent's back. `quiet`
        // suppresses only the ambiguity notice; the pick itself is unchanged.
        withRepo(null, dir => {
          facade('tasks', { dir }, { quiet: true });
        });
      });
      assert.equal(errs.filter(l => l.includes('all provide "tasks"')).length, 1);
    });
  });

  test('quiet hook resolution does not consume the operator ambiguity warning', () => {
    withTasksProvider('acme-quiet-first', () => {
      let afterQuiet = 0;
      const errs = captureConsoleErrors(captured => {
        withRepo(null, dir => {
          facade('tasks', { dir }, { quiet: true });
          afterQuiet = captured.length;
          facade('tasks', { dir });
          facadeAuth('tasks', { dir });
        });
      });
      assert.equal(afterQuiet, 0);
      assert.equal(errs.filter(l => l.includes('all provide "tasks"')).length, 1);
    });
  });

  test('hook collectors are fail-open and return arrays', async () => {
    registerConnector({
      name: 'acme-wedged',
      hooks: () => {
        throw new Error('wedged');
      },
    });
    registerConnector({
      name: 'acme-ctx',
      hooks: () => ({
        sessionStart: () => ['acme: 2 assigned'],
        parallelWork: () => ['acme: plane-mq claimed'],
      }),
    });
    const dir = process.cwd();
    assert.ok((await sessionStartLines({ dir })).includes('acme: 2 assigned'));
    assert.ok((await parallelWorkLines({ dir })).includes('acme: plane-mq claimed'));
  });

  test('activeIn gates each probe kind by ctx.mode (specs/bro-izpyk.2.md)', async () => {
    const ran: string[] = [];
    registerConnector({
      name: 'acme-modes',
      activeIn: {
        sessionStart: ['code'],
        postTool: ['plan', 'code'],
        // parallelWork undeclared → runs in every resolved mode
      },
      hooks: () => ({
        sessionStart: () => {
          ran.push('sessionStart');
          return ['acme-modes: start'];
        },
        parallelWork: () => {
          ran.push('parallelWork');
          return ['acme-modes: parallel'];
        },
        postTool: () => {
          ran.push('postTool');
          return ['acme-modes: post'];
        },
      }),
    });
    const dir = process.cwd();
    // observe — only the undeclared kind runs (other connectors may
    // still contribute their own lines; assert on OUR marker)
    ran.length = 0;
    assert.ok(!(await sessionStartLines({ dir, mode: 'observe' })).includes('acme-modes: start'));
    assert.ok(!(await postToolLines({ dir, mode: 'observe' })).includes('acme-modes: post'));
    assert.ok((await parallelWorkLines({ dir, mode: 'observe' })).includes('acme-modes: parallel'));
    assert.deepEqual(ran.sort(), ['parallelWork']);
    // code — every declared kind runs
    ran.length = 0;
    assert.ok((await sessionStartLines({ dir, mode: 'code' })).includes('acme-modes: start'));
    assert.ok((await postToolLines({ dir, mode: 'code' })).includes('acme-modes: post'));
    assert.ok((await parallelWorkLines({ dir, mode: 'code' })).includes('acme-modes: parallel'));
    assert.deepEqual(ran.sort(), ['parallelWork', 'postTool', 'sessionStart']);
    // plan — sessionStart stays gated, postTool joins
    ran.length = 0;
    assert.ok(!(await sessionStartLines({ dir, mode: 'plan' })).includes('acme-modes: start'));
    assert.ok((await postToolLines({ dir, mode: 'plan' })).includes('acme-modes: post'));
    // undefined mode (library callers) — unrestricted, everything runs
    ran.length = 0;
    assert.ok((await sessionStartLines({ dir })).includes('acme-modes: start'));
    assert.ok((await postToolLines({ dir })).includes('acme-modes: post'));
    unregisterConnector('acme-modes');
  });

  test("facadeAuth returns the serving connector's remediation line", () => {
    registerConnector({
      name: 'acme-auth',
      tasks: fakeTasks('acme'),
      auth: () => 'acme: run `acme login`',
    });
    const dir = process.cwd();
    assert.equal(
      facadeAuth('tasks', { dir }, { connector: 'acme-auth' }),
      'acme: run `acme login`'
    );
    // beads' auth probe IS checkBeads — with bd hidden the connector
    // itself reports the remediation line, no core-side special-casing
    withRepo(null, bare => {
      const prev = process.env.PATH;
      const noBins = join(bare, 'no-bins');
      mkdirSync(noBins);
      process.env.PATH = noBins;
      try {
        assert.match(
          facadeAuth('tasks', { dir: bare }, { connector: 'beads' }) ?? '',
          /bd not found/
        );
      } finally {
        process.env.PATH = prev;
      }
    });
    // no provider surfaces as the message, not a throw
    assert.equal(typeof facadeAuth('reviews', { dir }, { connector: 'acme-bare' }), 'string');
  });

  test('facadeAuth names the plugin when auth breaks the sync contract', () => {
    registerConnector({
      name: 'acme-async-auth',
      tasks: fakeTasks('acme'),
      // plugin bug on purpose — a Promise is truthy and would print as
      // "[object Promise]" if facadeAuth trusted the declared type
      auth: (async () => null) as unknown as Connector['auth'],
    });
    registerConnector({
      name: 'acme-weird-auth',
      tasks: fakeTasks('acme'),
      auth: (() => 42) as unknown as Connector['auth'],
    });
    const dir = process.cwd();
    assert.match(
      facadeAuth('tasks', { dir }, { connector: 'acme-async-auth' }) ?? '',
      /connector "acme-async-auth": auth probe must be sync — got a Promise/
    );
    assert.match(
      facadeAuth('tasks', { dir }, { connector: 'acme-weird-auth' }) ?? '',
      /connector "acme-weird-auth": auth probe must be sync — got number/
    );
  });

  test('a rejecting auth probe stays the sync-contract diagnostic, never an unhandled rejection', async () => {
    registerConnector({
      name: 'acme-rejecting-auth',
      tasks: fakeTasks('acme'),
      auth: (() => Promise.reject(new Error('offline'))) as unknown as Connector['auth'],
    });
    assert.match(
      facadeAuth('tasks', { dir: process.cwd() }, { connector: 'acme-rejecting-auth' }) ?? '',
      /connector "acme-rejecting-auth": auth probe must be sync — got a Promise/
    );
    // the swallowed rejection settles here — an unguarded Promise would
    // fail the whole run as an unhandled rejection
    await new Promise(r => setImmediate(r));
  });

  test('probes may be async; a rejected probe starves only itself', async () => {
    registerConnector({
      name: 'acme-async',
      hooks: () => ({
        sessionStart: async () => ['acme: async line'],
        promptSubmit: async (_ctx, prompt) =>
          prompt.includes('JIRA-1') ? ['acme: JIRA-1 in progress'] : [],
        stopGate: async () => [
          { aspect: 'jira', block: 'acme: JIRA-1 open', passive: 'acme: jira busy' },
        ],
      }),
    });
    registerConnector({
      name: 'acme-rejecting',
      hooks: () => ({
        sessionStart: () => Promise.reject(new Error('offline')),
        promptSubmit: () => Promise.reject(new Error('offline')),
        stopGate: () => Promise.reject(new Error('offline')),
      }),
    });
    const dir = process.cwd();
    assert.ok((await sessionStartLines({ dir })).includes('acme: async line'));
    assert.ok(
      (await promptContextLines({ dir }, 'look at JIRA-1')).includes('acme: JIRA-1 in progress')
    );
    assert.deepEqual(await promptContextLines({ dir }, 'no refs here'), []);
    const gates = await stopGateContributions({ dir });
    assert.ok(gates.some(g => g.aspect === 'jira' && g.block === 'acme: JIRA-1 open'));
  });

  test('starts independent session probes concurrently', async () => {
    // Barrier, not wall-clock: probes record their start and then block on a
    // gate the test controls. Concurrency means both starts land BEFORE the
    // gate opens — under a serial executor the first probe would wait on the
    // gate forever and the second start would never be observed.
    const started: string[] = [];
    const stopStarted: string[] = [];
    let releaseSession!: () => void;
    let releaseStop!: () => void;
    const sessionBarrier = new Promise<void>(resolve => {
      releaseSession = resolve;
    });
    const stopBarrier = new Promise<void>(resolve => {
      releaseStop = resolve;
    });
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
    const mkProbe = (name: string): void => {
      registerConnector({
        name,
        hooks: () => ({
          sessionStart: async () => {
            started.push(name);
            await sessionBarrier;
            return [name];
          },
          stopGate: async () => {
            stopStarted.push(name);
            await stopBarrier;
            return [{ aspect: name, block: name }];
          },
        }),
      });
    };
    mkProbe('acme-parallel-a');
    mkProbe('acme-parallel-b');
    try {
      // Earlier tests intentionally install a rejecting connector without
      // removing it; remove those test fixtures so their rejection cannot
      // pollute this assertion.
      unregisterConnector('acme-async');
      unregisterConnector('acme-rejecting');
      unregisterConnector('acme-rejecting-auth');
      const pendingSession = sessionStartProbe({ dir: process.cwd() });
      await flush();
      assert.deepEqual(started.sort(), ['acme-parallel-a', 'acme-parallel-b']);
      releaseSession();
      const result = await pendingSession;
      assert.ok(result.lines.includes('acme-parallel-a'));
      assert.ok(result.lines.includes('acme-parallel-b'));

      const pendingGates = stopGateContributions({ dir: process.cwd() });
      await flush();
      assert.deepEqual(stopStarted.sort(), ['acme-parallel-a', 'acme-parallel-b']);
      releaseStop();
      const gates = await pendingGates;
      assert.deepEqual(
        gates.filter(g => g.aspect === 'acme-parallel-a' || g.aspect === 'acme-parallel-b'),
        [
          { aspect: 'acme-parallel-a', block: 'acme-parallel-a' },
          { aspect: 'acme-parallel-b', block: 'acme-parallel-b' },
        ]
      );
    } finally {
      unregisterConnector('acme-parallel-a');
      unregisterConnector('acme-parallel-b');
    }
  });

  test('bdActor prefers BEADS_ACTOR over git config', () => {
    const prev = process.env.BEADS_ACTOR;
    process.env.BEADS_ACTOR = 'env-agent';
    try {
      assert.equal(bdActor(process.cwd()), 'env-agent');
    } finally {
      if (prev === undefined) delete process.env.BEADS_ACTOR;
      else process.env.BEADS_ACTOR = prev;
    }
  });
});

test('claims task resources resolve the configured tasks connector', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bro-claims-provider-'));
  const state = mkdtempSync(join(tmpdir(), 'bro-claims-state-'));
  const saved = {
    BRO_HOOK_SPOOL: process.env.BRO_HOOK_SPOOL,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  const claimed: string[] = [];
  let assigned = '';
  const taskStore = {
    get: (id: string) =>
      id === 'remote-1'
        ? ({ id, status: assigned === '' ? 'open' : 'in_progress', assignee: assigned } as const)
        : undefined,
    actor: () => 'configured-agent',
    claim: (id: string) => {
      claimed.push(id);
      assigned = 'configured-agent';
    },
  } as unknown as TaskStore;
  testGit(['init', '-q', dir]);
  writeFileSync(join(dir, 'bro.config.json'), '{"connectors":{"tasks":"test-tasks"}}');
  registerConnector({ name: 'test-tasks', tasks: () => taskStore });
  process.env.BRO_HOOK_SPOOL = '0';
  process.env.XDG_STATE_HOME = state;
  try {
    assert.equal(
      facadeName('tasks', { dir }, { prefer: loadConfig(dir).connectors }),
      'test-tasks'
    );
    const claims = facade('claims', { dir });
    const result = await claims.claim('task:remote-1', { host: 'test', sid: 'session' }, { dir });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(claimed, ['remote-1']);
  } finally {
    unregisterConnector('test-tasks');
    if (saved.BRO_HOOK_SPOOL === undefined) delete process.env.BRO_HOOK_SPOOL;
    else process.env.BRO_HOOK_SPOOL = saved.BRO_HOOK_SPOOL;
    if (saved.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved.XDG_STATE_HOME;
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

describe('isOwnClaim', () => {
  const mine = new Set(['b1']);

  test('a marker id counts as own only when the store assignee matches', () => {
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'me' }, mine, 'me'), true);
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'other' }, mine, 'me'), false);
    assert.equal(isOwnClaim({ id: 'b2', assignee: 'me' }, mine, 'me'), false);
  });

  test('a comma-joined assignee list still counts the actor among them', () => {
    // github rows join several assignees — a shared claim is still ours
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'other, me' }, mine, 'me'), true);
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'a, b' }, mine, 'me'), false);
  });

  test('unverifiable rows keep the marker — fail-open', () => {
    assert.equal(isOwnClaim({ id: 'b1' }, mine, 'me'), true);
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'x' }, mine, ''), true);
  });

  test('a spawn pin needs no verification — a claimAs worker identity stays own', () => {
    // gascity rebinds the claim to the step id itself — an assignee that
    // never matches the actor must not disprove a pinned assignment
    const pinned = new Set(['b2']);
    assert.equal(isOwnClaim({ id: 'b2', assignee: 'b2' }, new Set(['b2']), 'me', pinned), true);
    assert.equal(isOwnClaim({ id: 'b2', assignee: 'other' }, new Set(['b2']), 'me', pinned), true);
    // un-pinned ids still verify — pin trust never rescues a bare marker
    assert.equal(isOwnClaim({ id: 'b1', assignee: 'other' }, mine, 'me', pinned), false);
  });
});

describe('preToolVerdicts', () => {
  test('collects blocks and input overrides in registry order', async () => {
    registerConnector({
      name: 'guard-block',
      hooks: () => ({
        preTool: () => [{ block: 'gate is red' }],
      }),
    });
    registerConnector({
      name: 'guard-rewrite',
      hooks: () => ({
        preTool: (_ctx, input) => [{ input: { ...input.input, command: 'rewritten' } }],
      }),
    });
    const verdicts = await preToolVerdicts({ dir: process.cwd() }, 'bash', {
      command: 'gh pr merge 1',
    });
    const blocks = verdicts.flatMap(v => (v.block !== undefined ? [v.block] : []));
    const inputs = verdicts.flatMap(v => (v.input !== undefined ? [v.input] : []));
    assert.ok(blocks.includes('gate is red'));
    assert.ok(inputs.some(i => i.command === 'rewritten'));
  });

  test('a throwing probe contributes nothing — fail-open', async () => {
    registerConnector({
      name: 'guard-wedged',
      hooks: () => ({
        preTool: () => {
          throw new Error('offline');
        },
      }),
    });
    const verdicts = await preToolVerdicts({ dir: process.cwd() }, 'read', {});
    assert.ok(verdicts.every(v => v !== undefined));
  });
});

describe('beads claim ownership', () => {
  // b1 is in the marker (bro work enter attempted) but held by another
  // actor; b2 is genuinely claimed by this session's actor.
  const opts = { claims: ['b1', 'b2'], list: CLAIMED_LIST };

  test('parallelWork still surfaces a refused marker claim', async () => {
    await withClaimRepo(opts, async dir => {
      const beads = (await parallelWorkLines({ dir, sessionId: 's1' })).find(l =>
        l.startsWith('claimed beads:')
      );
      assert.match(beads ?? '', /\bb1\b/);
      assert.doesNotMatch(beads ?? '', /\bb2\b/);
    });
  });

  test('stopGate blocks only on verified own claims; refused stays an armed hint', async () => {
    await withClaimRepo(opts, async dir => {
      const task = (await stopGateContributions({ dir, sessionId: 's1' })).filter(
        g => g.aspect === 'task'
      );
      const block = task.find(g => g.block);
      const hint = task.find(g => g.armedHint);
      assert.match(block?.block ?? '', /\bb2\b/);
      assert.doesNotMatch(block?.block ?? '', /\bb1\b/);
      assert.match(hint?.armedHint ?? '', /\bb1\b/);
      // ambient claims are armed-session context — nothing 'task' emits
      // is passive, so a session that armed no marker never hears about
      // them at the stop gate (bro-hpb35)
      assert.ok(task.every(g => g.passive === undefined));
    });
  });

  test("a spawn-pinned bead is the session's own claim — never parallel work", async () => {
    // the dogfood FP (bro-qteky): the orchestrator claimed the step for
    // the worker, so no `.task` marker exists — BRO_BEAD_ID(S) is the
    // session's claim record. b2's pin subtracts it without a marker.
    await withClaimRepo({ pins: ['b2'], list: CLAIMED_LIST }, async dir => {
      const beads = (await parallelWorkLines({ dir, sessionId: 's1' })).find(l =>
        l.startsWith('claimed beads:')
      );
      assert.match(beads ?? '', /\bb1\b/);
      assert.doesNotMatch(beads ?? '', /\bb2\b/);
    });
  });

  test('same-agent claims under a rotated session id stay own work', async () => {
    // bro-7022c (the dogfood FP): the claim marker was armed under the
    // runner's session id, but a rehydrated hook event carries a NEW
    // session id — sessionTaskClaims must still fold the marker in by
    // its owner tag, or the run's own beads nudge as foreign work.
    const self = procStat(process.pid);
    assert.ok(self);
    await withClaimRepo({ ...opts, ownerTag: ` ${process.pid} ${self.start}` }, async dir => {
      const beads = (
        await parallelWorkLines({
          dir,
          sessionId: 's9',
          owner: { pid: process.pid, start: self.start },
        })
      ).find(l => l.startsWith('claimed beads:'));
      // b2 is own (marker owner matches), b1 stays foreign (refused)
      assert.match(beads ?? '', /\bb1\b/);
      assert.doesNotMatch(beads ?? '', /\bb2\b/);
    });
  });

  test('a rotated session id with no owner still reads foreign', async () => {
    // without an owner tag the marker can't be proven ours — the
    // sessionId-only match misses s1's marker and both claims report
    await withClaimRepo(opts, async dir => {
      const beads = (await parallelWorkLines({ dir, sessionId: 's9' })).find(l =>
        l.startsWith('claimed beads:')
      );
      assert.match(beads ?? '', /\bb1\b/);
      assert.match(beads ?? '', /\bb2\b/);
    });
  });

  test('a claimAs-pinned bead (assignee is the step id) stays own', async () => {
    // gascity rebinds the claim to the step id — the pin trusts it
    // without an assignee/actor match
    const list =
      '[{"id":"b3","status":"in_progress","title":"gc step","assignee":"b3"},' +
      '{"id":"b1","status":"in_progress","title":"foreign","assignee":"other-agent"}]';
    await withClaimRepo({ pins: ['b3'], list }, async dir => {
      const beads = (await parallelWorkLines({ dir, sessionId: 's1' })).find(l =>
        l.startsWith('claimed beads:')
      );
      assert.match(beads ?? '', /\bb1\b/);
      assert.doesNotMatch(beads ?? '', /\bb3\b/);
    });
  });
});
