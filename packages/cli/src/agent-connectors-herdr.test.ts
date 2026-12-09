import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearExternalPlanes, readAgentRegistry, SpawnError } from '@broject/core';
import { makeHerdrConnector, type AgentConnectorEnv } from './agent-connectors.ts';
import { initRepo } from './commands/testrepo.ts';

// real host planes would flake spawn tests — fixtures opt out via
// spawn.externalBlock; the registry clear is the belt
clearExternalPlanes();
// work leases are TTL-governed foreign stamps — fixtures never write
// into the real state dir
const previousLeaseStateHome = process.env.XDG_STATE_HOME;
const leaseStateHome = mkdtempSync(join(tmpdir(), 'bro-herdr-lease-state-'));
process.env.XDG_STATE_HOME = leaseStateHome;
after(() => {
  if (previousLeaseStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousLeaseStateHome;
  rmSync(leaseStateHome, { recursive: true, force: true });
});

/** bd shim — JSON store at $BEADS_DIR/store.json; same coverage as the
 *  gascity connector tests (show, update --claim/--assignee, actor). */
const FAKE_BD = `#!/usr/bin/env node
const fs = require('node:fs')
const DB = process.env.BEADS_DIR + '/store.json'
const load = () => { try { return JSON.parse(fs.readFileSync(DB, 'utf8')) } catch { return { rows: [] } } }
const save = (db) => fs.writeFileSync(DB, JSON.stringify(db))
const args = process.argv.slice(2).filter((a) => a !== '--json')
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'actor') {
  console.log('actor = tester'); process.exit(0)
}
const row = (id) => load().rows.find((r) => r.id === id)
if (args[0] === 'show') {
  const r = row(args[1])
  if (!r) { console.error('not found: ' + args[1]); process.exit(1) }
  process.stdout.write(JSON.stringify([r]) + '\\n')
} else if (args[0] === 'update') {
  const db = load()
  const r = db.rows.find((x) => x.id === args[1])
  if (!r) { console.error('not found: ' + args[1]); process.exit(1) }
  for (let i = 2; i < args.length; i++) {
    const k = args[i].slice(2)
    if (k === 'claim') {
      if (r.status !== 'open') { console.error('already claimed'); process.exit(1) }
      r.status = 'in_progress'
      r.assignee = 'tester'
    } else {
      r[k] = args[++i]
    }
  }
  save(db)
} else {
  console.error('unhandled: ' + args.join(' ')); process.exit(1)
}
`;

/** herdr shim — every call appends argv to $FAKE_HERDR_LOG and answers
 *  the three shapes openHerdrAgent parses: worktree open → workspace id,
 *  pane list → one pane, agent start/prompt/stop → empty result.
 *  FAKE_HERDR_FAIL lists argv substrings that must exit 1. */
const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const fails = (process.env.FAKE_HERDR_FAIL ?? '').split(',').filter(Boolean)
if (fails.some((f) => argv.join(' ').includes(f))) {
  console.error('fake herdr failure'); process.exit(1)
}
if (process.env.FAKE_HERDR_LOG) fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(argv) + '\\n')
if (argv[0] === 'worktree' && argv[1] === 'open') {
  console.log(JSON.stringify({ result: { workspace_id: 'wT' } }))
} else if (argv[0] === 'pane' && argv[1] === 'list') {
  console.log(JSON.stringify({ result: { panes: [{ pane_id: 'wT:p1' }] } }))
} else if (argv[0] === 'agent' && ['start', 'prompt', 'stop'].includes(argv[1])) {
  console.log(JSON.stringify({ result: {} }))
} else {
  console.error('unhandled: ' + argv.join(' ')); process.exit(1)
}
`;

interface Fixture {
  root: string;
  main: string;
  beadsDir: string;
  env: AgentConnectorEnv;
  prevPath: string;
  prevHerdrBin: string | undefined;
  prevLog: string | undefined;
  dbRows(): Array<Record<string, unknown>>;
  herdrCalls(): string[][];
}

function fixture(
  rows: Array<Record<string, unknown>>,
  knobs: Record<string, unknown> = {}
): Fixture {
  const { root, main } = initRepo('bro-hconn-');
  const beadsDir = join(root, 'beads');
  mkdirSync(beadsDir, { recursive: true });
  writeFileSync(join(beadsDir, 'store.json'), JSON.stringify({ rows }));
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'bd'), FAKE_BD);
  writeFileSync(join(binDir, 'herdr'), FAKE_HERDR);
  chmodSync(join(binDir, 'bd'), 0o755);
  chmodSync(join(binDir, 'herdr'), 0o755);
  const log = join(root, 'herdr-calls.log');
  const prevPath = process.env.PATH ?? '';
  const prevHerdrBin = process.env.HERDR_BIN_PATH;
  const prevLog = process.env.FAKE_HERDR_LOG;
  process.env.PATH = `${binDir}:${prevPath}`;
  process.env.HERDR_BIN_PATH = join(binDir, 'herdr');
  process.env.FAKE_HERDR_LOG = log;
  return {
    root,
    main,
    beadsDir,
    env: {
      agents: { herdr: { kind: 'cursor', ...knobs } },
      spawn: { externalBlock: false, externalIdleSec: 480 },
      connectors: {},
    },
    prevPath,
    prevHerdrBin,
    prevLog,
    dbRows: () => JSON.parse(readFileSync(join(beadsDir, 'store.json'), 'utf8')).rows,
    herdrCalls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  };
}

function cleanup(fx: Fixture): void {
  process.env.PATH = fx.prevPath;
  if (fx.prevHerdrBin === undefined) delete process.env.HERDR_BIN_PATH;
  else process.env.HERDR_BIN_PATH = fx.prevHerdrBin;
  if (fx.prevLog === undefined) delete process.env.FAKE_HERDR_LOG;
  else process.env.FAKE_HERDR_LOG = fx.prevLog;
  rmSync(fx.root, { recursive: true, force: true });
}

const SPEC = (main: string, beadsDir: string, molStep: string) => ({
  molStep,
  repoRoot: main,
  beadsDir,
  prompt: 'do the work',
});

describe('herdr connector', () => {
  test('minted adhoc phantom spawns skip parent resolution (spec bro-8zs)', async () => {
    const fx = fixture([]); // empty store — the adhoc step has no bd row
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, fx.env);
      const info = await conn.spawn(SPEC(fx.main, fx.beadsDir, 'adhoc-abc123'));
      assert.equal(info.backend, 'herdr');
      assert.equal(info.state, 'running');
      // the registry row is the only record — no claim write
      const entry = readAgentRegistry(fx.main)['adhoc-abc123']!;
      assert.equal(entry.agentId, info.id);
      assert.deepEqual(fx.dbRows(), []);
      // the flow landed: worktree open at the spec root, cursor worker,
      // prompt delivered
      const calls = fx.herdrCalls();
      const open = calls.find((c) => c[0] === 'worktree' && c[1] === 'open')!;
      assert.ok(open.includes('--path'));
      assert.ok(open.includes('--trust-repository'));
      assert.ok(open.join(' ').includes(fx.main));
      const start = calls.find((c) => c[0] === 'agent' && c[1] === 'start')!;
      assert.ok(start.includes('--kind'));
      assert.ok(start.includes('cursor'));
      // agent flags ride after the `--` separator — herdr rejects its
      // own unknown options before it
      assert.ok(start.includes('--'));
      assert.ok(start.includes('--trust'));
      assert.ok(calls.some((c) => c[0] === 'agent' && c[1] === 'prompt'));
    } finally {
      cleanup(fx);
    }
  });

  test('a real step with an unresolvable parent still fails loud', async () => {
    const fx = fixture([]); // 'fx-1' is not adhoc and has no row
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, fx.env);
      await assert.rejects(
        conn.spawn(SPEC(fx.main, fx.beadsDir, 'fx-1')),
        (error: unknown) => error instanceof SpawnError && /cannot resolve fx-1/.test(error.message)
      );
    } finally {
      cleanup(fx);
    }
  });

  test('claimRequired adhoc probe miss never shortcuts (run --for)', async () => {
    const fx = fixture([]);
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, fx.env);
      await assert.rejects(
        conn.spawn({ ...SPEC(fx.main, fx.beadsDir, 'adhoc-abc123'), claimRequired: true }),
        (error: unknown) =>
          error instanceof SpawnError && /cannot resolve adhoc-abc123/.test(error.message)
      );
    } finally {
      cleanup(fx);
    }
  });

  test('a real molecule step spawns, claims and registers', async () => {
    const fx = fixture([{ id: 'fx-1', status: 'open', parent: 'mol-1' }]);
    try {
      const conn = makeHerdrConnector({ dir: fx.main }, fx.env);
      const info = await conn.spawn(SPEC(fx.main, fx.beadsDir, 'fx-1'));
      assert.equal(info.backend, 'herdr');
      assert.equal(info.state, 'running');
      // the claim landed in the pinned shared store
      assert.equal(fx.dbRows()[0]!.status, 'in_progress');
      assert.equal(fx.dbRows()[0]!.assignee, 'fx-1');
      const entry = readAgentRegistry(fx.main)['fx-1']!;
      assert.equal(entry.agentId, info.id);
    } finally {
      cleanup(fx);
    }
  });
});
