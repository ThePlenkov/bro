import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  type AgentCapabilities,
  type AgentConnector,
  type AgentInfo,
  AgentNotFound,
  type AgentRegistryEntry,
  agentExitFileName,
  agentRegistryPath,
  bdActor,
  clearExternalPlanes,
  type ConnectorCtx,
  countSessionReservations,
  DEFAULT_CONFIG,
  BATCH_MARKER_ENV,
  deriveProviderWalls,
  handleOwner,
  laneBudgetDir,
  localLeaseStore,
  projectId,
  readLedgerWalls,
  recordWall,
  registerExternalPlane,
  registerSessionPlane,
  clearSessionPlanes,
  sessionPlanes,
  patchAgentRegistry,
  procStat,
  readAgentRegistry,
  readLifecycle,
  writeAgentRegistry,
  rebindStep,
  type ResolvedClass,
  SESSION_SLOT_TTL_MS,
  SpawnError,
  type SpawnSpec,
  scrubEnv,
  testGitSpawn,
} from '@broject/core';
import { devinSessionPlane } from '@broject/devin';
import {
  type AgentConnectorEnv,
  agentConnectorNames,
  armNativeSpawnTestSeam,
  BUDGET_LIMITS,
  type BudgetSnapshot,
  batchWallRefusal,
  broSpawnArgv,
  budgetLines,
  budgetSnapshot,
  dockerImageFor,
  eachAgentConnector,
  fleetOccupancy,
  fleetProfileOf,
  jsoncToJson,
  loadAgentEnv,
  makeDevinConnector,
  makeDockerConnector,
  makeGascityConnector,
  makeNativeConnector,
  makeTmuxConnector,
  pidAlive,
  providerForSpawnedCommand,
  providersForSpawnedCommand,
  registerAgentConnector,
  resolveAgentConnector,
  resolveSpawnProvider,
  resolveSpawnRoute,
  SpawnAbandoned,
  sessionKindOf,
  sessionQuotaOf,
  systemdScopeProbe,
  unregisterAgentConnector,
  worktreeTelemetryDims,
} from './agent-connectors.ts';
import { rollbackSpawnClaim } from './agent-connectors/spawn-rollback.ts';
import { initRepo, installFakeBd, killRun, readBeads, writeBeads } from './commands/testrepo.ts';

// the guard reads REAL host state — clear the registered external planes
// so spawn-mechanics tests stay deterministic on any machine; the
// exclusion block registers its own stubs
clearExternalPlanes();
import { VERSION } from './version.ts';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());
const previousLeaseStateHome = process.env.XDG_STATE_HOME;
const leaseStateHome = mkdtempSync(join(tmpdir(), 'bro-agent-lease-state-'));
process.env.XDG_STATE_HOME = leaseStateHome;
after(() => {
  if (previousLeaseStateHome === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = previousLeaseStateHome;
  }
  rmSync(leaseStateHome, { recursive: true, force: true });
});

/** tmux shim — a state file per socket at $TMUX_FAKE_HOME/<socket>.json
 *  maps session → pid; new-session spawns the pane command detached like
 *  a real server would (pane exit → has-session fails). Covers -V,
 *  new-session (-d -s -c -e), has-session, kill-session, list-sessions
 *  (-F #{session_name}), list-panes. */
const FAKE_TMUX = `#!/usr/bin/env node
const fs = require('node:fs')
const cp = require('node:child_process')
const args = process.argv.slice(2)
let socket = 'default'
if (args[0] === '-L') { socket = args[1]; args.splice(0, 2) }
const DB = process.env.TMUX_FAKE_HOME + '/' + socket + '.json'
const load = () => { try { return JSON.parse(fs.readFileSync(DB, 'utf8')) } catch { return { sessions: {} } } }
const save = (db) => fs.writeFileSync(DB, JSON.stringify(db))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const target = () => args[args.indexOf('-t') + 1]
// writeSync — console.log is pipe-buffered and process.exit truncates it
if (args[0] === '-V') { fs.writeSync(1, 'tmux 3.7c-fake\\n'); process.exit(0) }
if (args[0] === 'new-session') {
  let name, cwd = process.cwd(), env = {}, cmd
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a === '-d') continue
    if (a === '-s') name = args[++i]
    else if (a === '-c') cwd = args[++i]
    else if (a === '-e') { const kv = args[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1) }
    else cmd = a
  }
  const db = load()
  if (db.sessions[name] && alive(db.sessions[name].pid)) {
    console.error('duplicate session: ' + name); process.exit(1)
  }
  const child = cp.spawn('sh', ['-c', cmd], {
    cwd, env: { ...process.env, ...env }, detached: true, stdio: 'ignore',
  })
  child.unref()
  db.sessions[name] = { pid: child.pid }
  save(db)
  process.exit(0)
}
if (args[0] === 'has-session') {
  const s = load().sessions[target()]
  if (s && alive(s.pid)) { process.exit(0) }
  console.error("can't find session: " + target()); process.exit(1)
}
if (args[0] === 'kill-session') {
  const db = load(); const s = db.sessions[target()]
  if (s && alive(s.pid)) { try { process.kill(-s.pid, 'SIGKILL') } catch {} }
  delete db.sessions[target()]; save(db)
  process.exit(0)
}
if (args[0] === 'list-sessions') {
  // a real server dies with its last session — zero live sessions means
  // 'no server running', not a clean empty listing
  const live = Object.keys(load().sessions).filter((n) => alive(load().sessions[n].pid))
  if (live.length === 0) { console.error('no server running'); process.exit(1) }
  fs.writeSync(1, live.join('\\n') + '\\n'); process.exit(0)
}
if (args[0] === 'list-panes') {
  // TMUX_FAKE_NOPANE: a server that can't report pane pids — the spawn
  // must still land, and its lease must not die with the spawner
  if (process.env.TMUX_FAKE_NOPANE) { console.error('pane pid unavailable'); process.exit(1) }
  const s = load().sessions[target()]
  if (!s || !alive(s.pid)) { console.error('no session'); process.exit(1) }
  fs.writeSync(1, s.pid + '\\n'); process.exit(0)
}
console.error('unhandled tmux args: ' + args.join(' ')); process.exit(1)
`;

/** docker shim — $DOCKER_FAKE_HOME/containers.json maps name →
 *  {pid, image, argv}; images.json lists the tags `image inspect`
 *  knows. `run` spawns the wrapper (`sh -c`, detached) like a real
 *  daemon would — container death = process death — and merges
 *  --env-file + -e into the child env (-e wins, like docker). Covers
 *  version, build (-t), pull, image inspect, ps, inspect
 *  ({{json .State}}), rm -f. */
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('node:fs')
const cp = require('node:child_process')
const args = process.argv.slice(2)
const HOME = process.env.DOCKER_FAKE_HOME
const DB = HOME + '/containers.json'
const IMGS = HOME + '/images.json'
const load = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const save = (f, v) => fs.writeFileSync(f, JSON.stringify(v))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// writeSync — console.log is pipe-buffered and process.exit truncates it
const out = (s) => fs.writeSync(1, s)

if (args[0] === 'version') { out('25.0.0-fake\\n'); process.exit(0) }
if (args[0] === 'image' && args[1] === 'inspect') {
  process.exit(load(IMGS, []).includes(args[2]) ? 0 : 1)
}
if (args[0] === 'build') {
  const imgs = load(IMGS, [])
  const tag = args[args.indexOf('-t') + 1]
  if (!imgs.includes(tag)) { imgs.push(tag); save(IMGS, imgs) }
  out('fake-built ' + tag + '\\n'); process.exit(0)
}
if (args[0] === 'pull') {
  const imgs = load(IMGS, [])
  const tag = args[args.length - 1]
  if (!imgs.includes(tag)) { imgs.push(tag); save(IMGS, imgs) }
  out('fake-pulled ' + tag + '\\n'); process.exit(0)
}
if (args[0] === 'ps') {
  const db = load(DB, {})
  const live = Object.keys(db).filter((n) => alive(db[n].pid))
  out(live.length ? live.join('\\n') + '\\n' : ''); process.exit(0)
}
if (args[0] === 'inspect') {
  const name = args[args.length - 1]
  const c = load(DB, {})[name]
  if (!c) { console.error('Error response from daemon: No such container: ' + name); process.exit(1) }
  const running = alive(c.pid)
  out(JSON.stringify({ Running: running, Pid: running ? c.pid : 0 }) + '\\n'); process.exit(0)
}
if (args[0] === 'rm') {
  const db = load(DB, {})
  const target = args[args.length - 1]
  // docker rm takes a name OR an id — resolve either to the record
  const name = Object.keys(db).find(
    (n) => n === target || db[n].id === target || 'fakeid-' + n === target
  )
  if (name === undefined) { console.error('Error response from daemon: No such container: ' + target); process.exit(1) }
  const c = db[name]
  if (alive(c.pid)) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
  delete db[name]; save(DB, db)
  out(name + '\\n'); process.exit(0)
}
if (args[0] === 'run') {
  // $DOCKER_FAKE_HOME/fail-next-run — a one-shot daemon error for
  // spawn-failure paths
  if (fs.existsSync(HOME + '/fail-next-run')) {
    fs.rmSync(HOME + '/fail-next-run')
    console.error('Error response from daemon: run refused')
    process.exit(1)
  }
  // [image 'sh' '-c' wrapper] is the emitted tail — flags end before it
  const VALUE_FLAGS = new Set(['--name', '--workdir', '-w', '--env-file', '-e', '-v', '--label', '--network', '-p', '--memory', '--cpus', '--user', '-u', '--restart', '--entrypoint', '--add-host'])
  let name, cwd = process.cwd(), env = {}
  const image = args[args.length - 4]
  const cmd = args[args.length - 1]
  const end = args.length - 4
  for (let i = 1; i < end; i++) {
    const a = args[i]
    if (a === '-e') { const kv = args[++i]; const eq = kv.indexOf('='); env[kv.slice(0, eq)] = kv.slice(eq + 1); continue }
    if (a === '--env-file') {
      for (const line of fs.readFileSync(args[++i], 'utf8').split('\\n')) {
        if (line === '' || line.startsWith('#')) continue
        const eq = line.indexOf('=')
        if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1)
      }
      continue
    }
    if (a === '--name') { name = args[++i]; continue }
    if (a === '--workdir' || a === '-w') { cwd = args[++i]; continue }
    if (VALUE_FLAGS.has(a)) { i++; continue }
  }
  const db = load(DB, {})
  // a real container does NOT inherit the host env — only the image's
  // own plus --env-file/-e. Keep the shim faithful: a minimal base env
  // so ambient pins (GIT_DIR/…) genuinely can't reach the worker
  const child = cp.spawn('sh', ['-c', cmd], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  db[name] = { pid: child.pid, image, argv: args, id: 'fakeid-' + name }
  save(DB, db)
  out('fakeid-' + name + '\\n')
  process.exit(0)
}
console.error('unhandled docker args: ' + args.join(' ')); process.exit(1)
`;

interface Fixture {
  root: string;
  main: string;
  beadsDir: string;
  /** where the fake bd/docker shims live — write failing binaries here */
  binDir: string;
  /** the fake bd's JSON store (FAKE_BD_DB) */
  db: string;
  env: AgentConnectorEnv;
  prevPath: string;
  /** XDG_DATA_HOME before the fixture overwrote it — restored, never
   *  deleted: the session-slot ledgers live under it, and one host dir
   *  shared across tests is cross-test census pollution (spec
   *  bro-x601l's provider caps count it machine-wide). */
  prevXdgDataHome?: string;
  /** TMUX_FAKE_HOME before the fixture overwrote it — restored, never
   *  deleted, so a pre-set runner env survives the test. */
  prevTmuxFakeHome?: string;
  prevDockerFakeHome?: string;
  prevFakeBdDb?: string;
  prevBeadsActor?: string;
  /** Ambient GIT_/BEADS_/BRO_ pins scrubbed for the test's duration. */
  scrubbed: Record<string, string | undefined>;
  dbRows(): Array<Record<string, unknown>>;
}

/** Real git repo + the shared fake bd on PATH + a beadsDir that is a
 *  real store dir — real bd resolves BEADS_DIR as the store itself, so
 *  installFakeBd plants the shared db inside it (bdActor's cwd calls,
 *  worker BEADS_DIR pins, and the FAKE_BD_DB fallback all land on the
 *  same file — same wiring as agents.test.ts).
 *  The agent command is `node {promptFile}` — the prompt IS the
 *  program. `tmux: true` adds the tmux shim and a tmux knob mirroring
 *  native's; `docker: true` does the same for the docker shim. */
function fixture(
  rows: Array<Record<string, unknown>>,
  command = 'node {promptFile}',
  opts: { tmux?: boolean; docker?: boolean } = {}
): Fixture {
  const { root, main } = initRepo('bro-agconn-');
  // real bd treats BEADS_DIR as the store dir itself — a bare dir is an
  // empty store, so installFakeBd plants the shared db INSIDE the dir
  // spec.beadsDir pins (every resolution path lands on the same file)
  const beadsDir = join(root, 'beads');
  mkdirSync(beadsDir, { recursive: true });
  const { binDir, db } = installFakeBd(beadsDir, rows);
  const agents: Record<string, Record<string, unknown>> = { native: { command } };
  const prevTmuxFakeHome = process.env.TMUX_FAKE_HOME;
  if (opts.tmux === true) {
    writeFileSync(join(binDir, 'tmux'), FAKE_TMUX);
    chmodSync(join(binDir, 'tmux'), 0o755);
    mkdirSync(join(root, 'tmux-state'), { recursive: true });
    process.env.TMUX_FAKE_HOME = join(root, 'tmux-state');
    agents['tmux'] = { command, socket: 'test' };
  }
  const prevDockerFakeHome = process.env.DOCKER_FAKE_HOME;
  if (opts.docker === true) {
    writeFileSync(join(binDir, 'docker'), FAKE_DOCKER);
    chmodSync(join(binDir, 'docker'), 0o755);
    const dhome = join(root, 'docker-state');
    mkdirSync(dhome, { recursive: true });
    writeFileSync(join(dhome, 'images.json'), JSON.stringify(['img:test']));
    process.env.DOCKER_FAKE_HOME = dhome;
    agents['docker'] = { command, image: 'img:test' };
  }
  const prevPath = process.env.PATH ?? '';
  // the session-slot census dir — per-fixture so held claims never
  // leak between tests (or into the operator's own slots dir)
  const prevXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(root, 'xdg');
  const prevFakeBdDb = process.env.FAKE_BD_DB;
  const prevBeadsActor = process.env.BEADS_ACTOR;
  // ambient repo/store pins (GIT_DIR, BEADS_DIR, BRO_*) would redirect
  // the connector's git-common-dir resolution into the outer repo —
  // same hazard testrepo's git() strips
  const scrubbed: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|BEADS_DIR|BRO_)/.test(k)) {
      scrubbed[k] = process.env[k];
      delete process.env[k];
    }
  }
  process.env.PATH = `${binDir}:${prevPath}`;
  process.env.FAKE_BD_DB = db;
  // BEADS_ACTOR is pinned so the rebind-actor check matches the fake's
  // `tester` regardless of session env (same as agents.test.ts)
  process.env.BEADS_ACTOR = 'tester';
  return {
    root,
    main,
    beadsDir,
    binDir,
    db,
    env: { agents, connectors: {}, spawn: { externalBlock: false, externalIdleSec: 480 } },
    prevPath,
    prevXdgDataHome,
    prevTmuxFakeHome,
    prevDockerFakeHome,
    prevFakeBdDb,
    prevBeadsActor,
    scrubbed,
    dbRows: () => readBeads(db),
  };
}

function cleanup(fx: Fixture): void {
  // detached agents outlive a failed assertion — kill whatever the
  // registry still points at before the tmpdir (and it) goes away
  try {
    for (const e of Object.values(readAgentRegistry(fx.main))) {
      // a tmux pane is the server's child, not a detached group leader —
      // the recorded session id is its reliable termination handle, and
      // it covers an entry whose pane pid never reached the registry
      if (typeof e.session === 'string') {
        const socket = fx.env.agents['tmux']?.socket;
        spawnSync(
          'tmux',
          [...(typeof socket === 'string' ? ['-L', socket] : []), 'kill-session', '-t', e.session],
          { stdio: 'ignore' }
        );
      }
      killRun(fx.main, { pid: e.pid, runId: e.runId, agentId: e.agentId });
    }
  } catch {
    // no readable registry — nothing spawned
  }
  process.env.PATH = fx.prevPath;
  if (fx.prevXdgDataHome === undefined) {
    delete process.env.XDG_DATA_HOME;
  } else {
    process.env.XDG_DATA_HOME = fx.prevXdgDataHome;
  }
  if (fx.prevTmuxFakeHome === undefined) {
    delete process.env.TMUX_FAKE_HOME;
  } else {
    process.env.TMUX_FAKE_HOME = fx.prevTmuxFakeHome;
  }
  if (fx.prevDockerFakeHome === undefined) {
    delete process.env.DOCKER_FAKE_HOME;
  } else {
    process.env.DOCKER_FAKE_HOME = fx.prevDockerFakeHome;
  }
  for (const [k, v] of [
    ['FAKE_BD_DB', fx.prevFakeBdDb],
    ['BEADS_ACTOR', fx.prevBeadsActor],
  ] as const) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(fx.scrubbed)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  rmSync(fx.root, { recursive: true, force: true });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Poll until fn() holds or the budget runs out — process death and
 *  exit-file writes are async from the test's point of view. */
async function until(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await sleep(50);
  }
  assert.ok(await fn(), 'condition did not hold within budget');
}

const SPEC = (main: string, beadsDir: string, molStep: string, prompt: string) => ({
  molStep,
  repoRoot: main,
  beadsDir,
  prompt,
});

// These cases exercise Linux /proc, process-group, or Darwin path semantics
// whose parity is not established on macOS (bro-0204b). Keep the Linux contract
// explicit rather than reporting a false product failure on the macOS leg.
const macosParity = { skip: process.platform !== 'linux' };

describe('resolveAgentConnector', () => {
  test('explicit pick wins; unknown names name the registry', () => {
    const { root, main } = initRepo('bro-agconn-');
    const env: AgentConnectorEnv = { agents: {}, connectors: {} };
    try {
      assert.equal(
        resolveAgentConnector({ dir: main }, { connector: 'native' }, env).name,
        'native'
      );
      assert.throws(
        () => resolveAgentConnector({ dir: main }, { connector: 'nope' }, env),
        /agent connector "nope" is not registered.*native/
      );
      // connectors.agents config selects when no explicit pick
      assert.equal(
        resolveAgentConnector({ dir: main }, {}, { ...env, connectors: { agents: 'native' } }).name,
        'native'
      );
      // registry order — native is the designed default
      assert.equal(resolveAgentConnector({ dir: main }, {}, env).name, 'native');
      assert.deepEqual(agentConnectorNames(), [
        'native',
        'tmux',
        'herdr',
        'gascity',
        'docker',
        'copilot',
        'devin',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** One backend under test — the connector contract is identical across
 *  backends, so the suite runs once per entry. `tmux` puts the tmux shim
 *  on PATH; `foreign` names the OTHER backend for the no-cross-adopt
 *  case; `kill` takes out the agent's process group (the native child
 *  and the fake pane are both detached group leaders). */
interface BackendCase {
  name: string;
  make: (ctx: ConnectorCtx, env: AgentConnectorEnv) => AgentConnector;
  tmux?: boolean;
  docker?: boolean;
  foreign: string;
  idRe: RegExp;
  capabilities: AgentCapabilities;
  /** backend-private assertions on the registry entry after spawn */
  entryChecks?: (entry: AgentRegistryEntry, info: AgentInfo) => void;
}

function connectorContract(b: BackendCase): void {
  const fx = (rows: Array<Record<string, unknown>>) =>
    fixture(rows, undefined, { tmux: b.tmux === true, docker: b.docker === true });
  const conn = (f: Fixture) => b.make({ dir: f.main }, f.env);
  const kill = (f: Fixture, info: AgentInfo) => killRun(f.main, info);

  if (b.name === 'native') {
    test('a project work lease refuses a spawn held by another clone', async () => {
      const f = fx([{ id: 'fx-1', status: 'open' }]);
      try {
        const held = localLeaseStore(projectId(f.main)).acquire(
          'bead/fx-1',
          { host: 'other-host', pid: 9876, rig: 'other-rig', agentId: 'other-agent' },
          60_000
        );
        assert.equal(held.ok, true);
        await assert.rejects(
          conn(f).spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
          (err: unknown) => {
            assert.ok(err instanceof SpawnError);
            assert.equal(err.kind, 'cap');
            assert.match(err.message, /bead\/fx-1 leased by other-rig@other-host pid 9876 until/);
            return true;
          }
        );
      } finally {
        cleanup(f);
      }
    });

    // Lease liveness/rebinding observes the spawned worker's OS process.
    // Keep this Linux-only until darwin process-semantics parity is proven
    // (bro-0204b).
    test('a respawn reuses its matching live lease token', {
      skip: process.platform !== 'linux',
    }, async () => {
      const f = fx([{ id: 'fx-1', status: 'open' }]);
      const c = conn(f);
      const store = localLeaseStore(projectId(f.main));
      try {
        const first = await c.spawn(
          SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
        );
        const entry = readAgentRegistry(f.main)['fx-1']!;
        const lease = store.read('bead/fx-1');
        assert.equal(entry.leaseToken, lease?.token);
        assert.ok(lease !== undefined);
        assert.ok(store.rebind(lease, { pid: process.pid }));
        kill(f, first);
        await until(() => !pidAlive(first.pid!));
        assert.equal(store.read('bead/fx-1')?.token, lease.token);
        const second = await c.spawn(
          SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
        );
        assert.equal(readAgentRegistry(f.main)['fx-1']!.leaseToken, lease.token);
        await c.stop(second.id);
      } finally {
        cleanup(f);
      }
    });

    // This assertion depends on Linux worker liveness semantics; the
    // darwin parity leg is not proven yet (bro-0204b).
    test('a local backend rebinds the work lease to the worker pid', {
      skip: process.platform !== 'linux',
    }, async () => {
      const f = fx([{ id: 'fx-1', status: 'open' }]);
      const c = conn(f);
      try {
        const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
        const lease = localLeaseStore(projectId(f.main)).read('bead/fx-1');
        assert.ok(lease !== undefined);
        // a local worker keeps the lease pid-governed — its death frees
        // the key without waiting out the TTL
        assert.equal(lease.holder.host, hostname());
        assert.equal(lease.holder.pid, info.pid);
        await c.stop(info.id);
      } finally {
        cleanup(f);
      }
    });
  }

  // Spawn/marker assertions require Linux process inspection to remain
  // stable through the worker transition (bro-0204b).
  test('spawn claims the step, registers the agent, leaves a .work marker', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(info.backend, b.name);
      assert.equal(info.state, 'running');
      assert.ok(typeof info.pid === 'number' && pidAlive(info.pid));
      // the claim landed in the pinned store
      assert.equal(f.dbRows()[0]!.status, 'in_progress');
      // registry entry keeps pid + worktree + log alongside the id
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.agentId, info.id);
      assert.equal(entry.pid, info.pid);
      assert.equal(entry.worktree, f.main);
      b.entryChecks?.(entry, info);
      // parallel-session detection sees the agent as live work
      const marker = join(f.main, '.git', 'bro', 'hooks', `agent-${info.id}.work`);
      assert.ok(existsSync(marker));
      assert.match(readFileSync(marker, 'utf8'), /fx-1/);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  // Reaping is asserted through Linux process-group semantics; darwin
  // parity is a follow-up rather than a silent product claim (bro-0204b).
  test('a test failing before stop still reaps the spawned agent', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    let pid: number | undefined;
    try {
      const info = await conn(f).spawn(
        SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
      );
      pid = info.pid;
      assert.ok(pid !== undefined && pidAlive(pid));
    } finally {
      // tmux: hide the recorded pid so the session-id path is the only
      // reaper — the fake pane is itself a detached group leader, so the
      // generic -pid kill would mask a broken kill-session
      if (b.tmux === true && pid !== undefined) {
        patchAgentRegistry(f.main, 'fx-1', { pid: undefined });
      }
      // the assertion-failure path — cleanup runs with no stop() first
      cleanup(f);
    }
    await until(() => !pidAlive(pid!));
  });

  test('a live agent on the step refuses a second spawn', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
        SpawnError
      );
      await c.stop(first.id);
    } finally {
      cleanup(f);
    }
  });

  test('the fleet cap refuses a spawn at maxConcurrent — names cap and occupancy', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    try {
      const env = { ...f.env, fleet: { maxConcurrent: 1 } };
      const c = b.make({ dir: f.main }, env);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      // a second step's spawn hits the cap — the refusal names both numbers
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        /fleet cap reached — 1\/1 agent slots occupied.*fx-2/
      );
      // the refused spawn left no claim and no registry entry
      assert.equal(f.dbRows().find(r => r.id === 'fx-2')!.status, 'open');
      assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
      // a dead worker frees its slot — the same spawn now lands
      kill(f, first);
      await until(() => !pidAlive(first.pid!));
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)'));
      assert.equal(second.state, 'running');
      await c.stop(second.id);
    } finally {
      cleanup(f);
    }
  });

  /** A fake /proc where this process reads as the devin cli — the live
   *  session count checks the process identity (argv[0]): a lock's pid
   *  must still BE the cli that wrote it. */
  const devinProc = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-devin-proc-'));
    mkdirSync(join(dir, String(process.pid)), { recursive: true });
    writeFileSync(join(dir, String(process.pid), 'cmdline'), 'devin\0');
    return dir;
  };

  test('the devin session quota refuses a spawn at maxSessions — nothing half-lands', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    const reservationsDir = mkdtempSync(join(tmpdir(), 'bro-devin-resv-'));
    const procDir = devinProc();
    // one live devin session (this process) fills the cap of 1
    writeFileSync(join(lockDir, 'me.lock'), String(process.pid));
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        // whichever backend this suite's connector is — it claims a
        // devin session, so the quota applies
        native: { ...f.env.agents['native'], sessionKind: 'devin' },
        tmux: { ...f.env.agents['tmux'], sessionKind: 'devin' },
        docker: { ...f.env.agents['docker'], sessionKind: 'devin' },
        devin: { maxSessions: 1, lockDir, reservationsDir, procDir },
      },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
        /devin session quota reached — 2\/1 live sessions.*fx-1/
      );
      // a refused spawn leaves no claim and no registry entry
      assert.equal(f.dbRows().find(r => r.id === 'fx-1')!.status, 'open');
      assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(reservationsDir, { recursive: true, force: true });
      rmSync(procDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('an admitted devin spawn holds a host-wide reservation the next admission sees', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    const reservationsDir = mkdtempSync(join(tmpdir(), 'bro-devin-resv-'));
    const procDir = devinProc();
    // cap 2: one live lock + one reservation = full — the second devin
    // spawn must refuse even though its own repo registry is empty
    writeFileSync(join(lockDir, 'other.lock'), String(process.pid));
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        native: { ...f.env.agents['native'], sessionKind: 'devin' },
        tmux: { ...f.env.agents['tmux'], sessionKind: 'devin' },
        docker: { ...f.env.agents['docker'], sessionKind: 'devin' },
        devin: { maxSessions: 2, lockDir, reservationsDir, procDir },
      },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(first.state, 'running');
      assert.equal(readAgentRegistry(f.main)['fx-1']?.sessionKind, 'devin');
      // the spawned run claimed a reservation — its devin lock would
      // land here in production; in the fixture the file IS the slot
      assert.equal(countSessionReservations(reservationsDir), 1);
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        /devin session quota reached — 3\/2 live sessions.*fx-2/
      );
      assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
      await c.stop(first.id);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(reservationsDir, { recursive: true, force: true });
      rmSync(procDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('the devin worker quota refuses a second spawn — nothing half-lands', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    const reservationsDir = mkdtempSync(join(tmpdir(), 'bro-devin-resv-'));
    // maxWorkers=1, no session cap: live interactive locks would not
    // fill the lane — the held reservation does (every slot is a worker)
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        native: { ...f.env.agents['native'], sessionKind: 'devin' },
        tmux: { ...f.env.agents['tmux'], sessionKind: 'devin' },
        docker: { ...f.env.agents['docker'], sessionKind: 'devin' },
        devin: { maxWorkers: 1, lockDir, reservationsDir },
      },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(first.state, 'running');
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        /devin worker quota reached — 2\/1 live workers.*fx-2/
      );
      assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
      await c.stop(first.id);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(reservationsDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('a non-devin spawn ignores the session quota entirely', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    writeFileSync(join(lockDir, 'me.lock'), String(process.pid));
    // quota configured and FULL — but the node command isn't a devin
    // session, so sessionQuotaOf never engages and the spawn lands
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        devin: { maxSessions: 1, lockDir },
      },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(info.state, 'running');
      await c.stop(info.id);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('fleet.providerCaps refuses a spawn at the provider lane ceiling — registry census (spec bro-x601l)', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    // 'local' is a cli provider whose command no session plane counts —
    // the provider census falls back to the registry's live occupants
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        [b.name]: { ...f.env.agents[b.name], provider: 'local' },
      },
      providers: { local: { type: 'cli' as const, command: 'node {promptFile}' } },
      fleet: { maxConcurrent: 0, providerCaps: { local: 1 } },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(first.state, 'running');
      // the running worker holds the provider's one lane — the next
      // spawn refuses 'cap' (a park, never an error-burn) and names
      // provider_cap as the cause
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        (err: unknown) =>
          err instanceof SpawnError &&
          err.kind === 'cap' &&
          /provider 'local' lane cap reached.*fleet\.providerCaps\.local.*provider_cap/.test(
            err.message
          )
      );
      assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
      await c.stop(first.id);
    } finally {
      cleanup(f);
    }
  });

  test("fleet.providerCaps counts the provider's kind census — a plane-covered entry (spec bro-x601l)", async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    const reservationsDir = mkdtempSync(join(tmpdir(), 'bro-devin-resv-'));
    const procDir = devinProc();
    // one live devin lane on the host — 'devacp' rides the devin CLI,
    // so its provider cap counts the devin census: session, worker,
    // acp peer — the plane sees them all
    writeFileSync(join(lockDir, 'other.lock'), String(process.pid));
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        [b.name]: { ...f.env.agents[b.name], provider: 'devacp' },
        devin: { lockDir, procDir, reservationsDir },
      },
      providers: { devacp: { type: 'acp' as const, command: 'devin acp' } },
      fleet: { maxConcurrent: 0, providerCaps: { devacp: 1 } },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      // an argv worker's own command is the acp driver — the provider
      // gate judges the sessions the provider ENTRY command starts (the
      // startsCommand default), so the spawn seats one devin start. A
      // spawn whose command opens no session on the provider's planes
      // would owe the lane zero and be admitted (bro-9f78j)
      await assert.rejects(
        c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
          worker: { kind: 'argv' as const, argv: ['/opt/devin', '-p'], cliName: 'devin' },
        }),
        (err: unknown) =>
          err instanceof SpawnError &&
          err.kind === 'cap' &&
          // the outer gate's pre-flight — the pre-claim phrasing: the
          // one live lane plus this starting one over the cap of 1
          /provider 'devacp' lane cap reached — 1 live \+ 1 starting > 1.*provider_cap/.test(
            err.message
          )
      );
      assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(reservationsDir, { recursive: true, force: true });
      rmSync(procDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('a provider cap below the ceiling admits and its slot joins the census', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    // cap 2 on a plane-less provider: the landed worker's registry row
    // counts 1, so a second spawn fits — a third would not
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        ...f.env.agents,
        [b.name]: { ...f.env.agents[b.name], provider: 'local' },
      },
      providers: { local: { type: 'cli' as const, command: 'node {promptFile}' } },
      fleet: { maxConcurrent: 0, providerCaps: { local: 2 } },
    };
    try {
      const c = b.make({ dir: f.main }, env);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)'));
      assert.equal(first.state, 'running');
      assert.equal(second.state, 'running');
      await c.stop(first.id);
      await c.stop(second.id);
    } finally {
      cleanup(f);
    }
  });

  if (b.name === 'native') {
    test('a provider cap claims each started kind once — starts shared with the spawned command are never double-counted (spec bro-x601l)', async () => {
      const f = fixture([{ id: 'fx-1', status: 'open' }], 'node {promptFile} alpha-run beta-run');
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const dirB = mkdtempSync(join(tmpdir(), 'bro-beta-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        // two scripted kinds — the provider's entry command AND the
        // spawned command both start them (alpha once, beta twice), so
        // the provider pass claims 1+2 slots and the cross-kind pass
        // must skip exactly those starts
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.includes('alpha-run') ? 1 : 0),
        });
        registerSessionPlane({
          kind: 'beta',
          detectsCli: cli => cli === 'beta-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.includes('beta-run') ? 2 : 0),
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { maxSessions: 1, reservationsDir: dirA },
            beta: { maxSessions: 2, reservationsDir: dirB },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run beta-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 3 } },
        };
        const c = b.make({ dir: f.main }, env);
        // before the fix the cross-kind pass re-counted the provider
        // pass's claims as fresh starts — alpha's 1+1 > cap 1 refused a
        // rightful spawn (and re-claiming would double-count the lane)
        const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
        assert.equal(info.state, 'running');
        // one claim per START — alpha's single, beta's pair — never
        // one per plane and never two passes over the same start
        assert.equal(countSessionReservations(dirA), 1);
        assert.equal(countSessionReservations(dirB), 2);
        await c.stop(info.id);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('a provider cap judges the aggregate across planes — per-plane headroom never admits past it (spec bro-x601l)', async () => {
      const f = fixture([{ id: 'fx-1', status: 'open' }], 'node {promptFile} alpha-run beta-run');
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const dirB = mkdtempSync(join(tmpdir(), 'bro-beta-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        // two planes claim the provider's entry — alpha once, beta
        // twice. Every kind lane has headroom of its own, so a
        // per-plane census admits each claim in isolation; only the
        // AGGREGATE sees 1+2 = 3 over the cap of 2. The pre-flight
        // already seats the spawn's real start count — '0 live + 3
        // starting' — or the locked per-start judge produces '3/2'
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.includes('alpha-run') ? 1 : 0),
        });
        registerSessionPlane({
          kind: 'beta',
          detectsCli: cli => cli === 'beta-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.includes('beta-run') ? 2 : 0),
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { maxSessions: 9, reservationsDir: dirA },
            beta: { maxSessions: 9, reservationsDir: dirB },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run beta-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 2 } },
        };
        const c = b.make({ dir: f.main }, env);
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /provider 'prov' lane cap reached — (3\/2 live lanes|0 live \+ 3 starting > 2)/.test(
              err.message
            )
        );
        assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
        // the refused spawn handed every claim back
        assert.equal(countSessionReservations(dirA), 0);
        assert.equal(countSessionReservations(dirB), 0);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test("a cross-kind start beyond the provider command's own still rides the provider cap (spec bro-x601l)", async () => {
      // the provider's entry starts one 'alpha' session; the spawned
      // command itself starts a SECOND one the provider entry never
      // claimed — its slot lands on the same provider-counted ledger,
      // so the aggregate verdict must see it too
      const f = fixture([{ id: 'fx-1', status: 'open' }], 'node {promptFile} alpha-run alpha-run');
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { maxSessions: 5, reservationsDir: dirA },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 1 } },
        };
        const c = b.make({ dir: f.main }, env);
        // the spawn starts 2 alpha sessions on a cap of 1 — the
        // pre-flight seats the real count ('0 live + 2 starting'), or
        // the provider pass's claim plus the cross-kind pass's extra
        // alpha claim pushes the aggregate to 2 > 1 inside the lock
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /provider 'prov' lane cap reached — (2\/1 live lanes|0 live \+ 2 starting > 1)/.test(
              err.message
            )
        );
        assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
        assert.equal(countSessionReservations(dirA), 0);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('an argv worker reserves on the provider ENTRY command — the acp driver hides its starts (greptile PR #1094)', async () => {
      const f = fixture([
        { id: 'fx-1', status: 'open' },
        { id: 'fx-2', status: 'open' },
      ]);
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { reservationsDir: dirA },
          },
          providers: {
            prov: { type: 'acp' as const, command: 'alpha-cli alpha-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 1 } },
        };
        const c = b.make({ dir: f.main }, env);
        // the worker's spawned command is a DRIVER string (`node -e …`
        // stands in for `bro acp-worker --command 'alpha-cli
        // alpha-run'`) — the planes' grammar reads zero alpha starts on
        // it, so before the fix the provider pass claimed nothing and
        // every acp spawn walked the lane uncounted
        const info = await c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused'),
          worker: { kind: 'argv', argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] },
        });
        try {
          assert.equal(info.state, 'running');
          // the one session the worker's provider command opens —
          // claimed on alpha's ledger like any other start
          assert.equal(countSessionReservations(dirA), 1);
          await assert.rejects(
            c.spawn({
              ...SPEC(f.main, f.beadsDir, 'fx-2', 'unused'),
              worker: {
                kind: 'argv',
                argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
              },
            }),
            (err: unknown) =>
              err instanceof SpawnError &&
              err.kind === 'cap' &&
              /provider 'prov' lane cap reached.*provider_cap/.test(err.message)
          );
          assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
        } finally {
          await c.stop(info.id);
        }
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('an argv lane on its OWN quota plane claims the provider-entry start count (coderabbit PR #1094)', async () => {
      // same hidden-starts shape as the test above, but alpha's lane
      // is the spawn's quota plane — the provider pass skips it, so
      // the quota loop owes the entry's TWO starts, not the one claim
      // the driver's own grammar could see
      const f = fixture([{ id: 'fx-1', status: 'open' }]);
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { maxSessions: 5, reservationsDir: dirA },
          },
          providers: {
            prov: { type: 'acp' as const, command: 'alpha-cli alpha-run alpha-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 3 } },
        };
        const c = b.make({ dir: f.main }, env);
        const info = await c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused'),
          worker: {
            kind: 'argv',
            argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
            cliName: 'alpha-cli',
          },
        });
        try {
          assert.equal(info.state, 'running');
          // two claims — one per session the provider entry opens on
          // the lane the quota loop owns
          assert.equal(countSessionReservations(dirA), 2);
        } finally {
          await c.stop(info.id);
        }
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('a provider-covered kind with NO kind quota still draws judged slots (spec bro-x601l)', async () => {
      // neither kind carries maxSessions — sessionCapViews yields no
      // row for either, so the spawned command's starts would escape
      // the provider lane entirely without the provider-covered-kind
      // pass: beta's second session must claim (and refuse) like any
      // other draw on the 'prov' lane
      const f = fixture(
        [{ id: 'fx-1', status: 'open' }],
        'node {promptFile} alpha-run beta-run beta-run'
      );
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const dirB = mkdtempSync(join(tmpdir(), 'bro-beta-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        registerSessionPlane({
          kind: 'beta',
          detectsCli: cli => cli === 'beta-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/beta-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov' },
            alpha: { reservationsDir: dirA },
            beta: { reservationsDir: dirB },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run beta-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 2 } },
        };
        const c = b.make({ dir: f.main }, env);
        // the spawn's starts are alpha×1 + beta×2 = 3 on a cap of 2 —
        // the pre-flight seats the real count ('0 live + 3 starting'),
        // or the provider pass claims 2/2 and the spawned command's
        // SECOND beta start claims a third slot the aggregate verdict
        // refuses inside the lock
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /provider 'prov' lane cap reached — (3\/2 live lanes|0 live \+ 3 starting > 2)/.test(
              err.message
            )
        );
        assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
        // the refused spawn handed every claim back
        assert.equal(countSessionReservations(dirA), 0);
        assert.equal(countSessionReservations(dirB), 0);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('a multi-start command on the quota plane owes the provider lane every start (spec bro-x601l)', async () => {
      // alpha IS the spawn's quota lane — the provider pass defers its
      // verdict to the quota admit. A single claim there would judge
      // 1/1 and admit a command that opens TWO alpha sessions on a cap
      // of 1; the per-start admit lands the second claim inside the
      // same locked section and the aggregate verdict sees it
      const f = fixture([{ id: 'fx-1', status: 'open' }], 'node {promptFile} alpha-run alpha-run');
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov', sessionKind: 'alpha' },
            alpha: { maxSessions: 3, reservationsDir: dirA },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run' },
          },
          fleet: { maxConcurrent: 0, providerCaps: { prov: 1 } },
        };
        const c = b.make({ dir: f.main }, env);
        // 2 starts on a cap of 1 — the pre-flight seats the real count
        // ('0 live + 2 starting'), or the quota lane's per-start admits
        // push the aggregate to 2/1 inside the locked section
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /provider 'prov' lane cap reached — (2\/1 live lanes|0 live \+ 2 starting > 1)/.test(
              err.message
            )
        );
        assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
        // every claim the refused spawn briefly held went back
        assert.equal(countSessionReservations(dirA), 0);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('the provider verdict precedes the fleet cap — a full lane is never masked as repo-local (spec bro-x601l)', async () => {
      // provider cap AND fleet cap both full: the account lane is the
      // outer gate, so the refusal names provider_cap, not the fleet
      // count — a masked provider refusal parks the wrong budget
      const f = fixture(
        [
          { id: 'fx-1', status: 'open' },
          { id: 'fx-2', status: 'open' },
        ],
        'node {promptFile} alpha-run'
      );
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            [b.name]: { ...f.env.agents[b.name], provider: 'prov', sessionKind: 'alpha' },
            alpha: { maxSessions: 3, reservationsDir: dirA },
          },
          providers: {
            prov: { type: 'cli' as const, command: 'node {promptFile} alpha-run' },
          },
          fleet: { maxConcurrent: 1, providerCaps: { prov: 1 } },
        };
        const c = b.make({ dir: f.main }, env);
        const first = await c.spawn(
          SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
        );
        assert.equal(first.state, 'running');
        // fleet 1/1 AND provider 1/1 — the refusal must name the lane
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /provider 'prov' lane cap reached.*provider_cap/.test(err.message) &&
            !/fleet cap reached/.test(err.message)
        );
        assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
        await c.stop(first.id);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });

    test('a refused spawn refunds the work-budget segment its earlier claims opened (spec bro-x601l)', async () => {
      // a batch spawn: beta's admit (the cross-kind claim, taken first)
      // opens a work-budget segment; alpha's lane — the quota lane the
      // command's kind resolves to, admitted last — reads full only
      // inside its own locked section (its live count turns 1 once
      // beta's claim exists). The refusal must hand the segment back —
      // an open one charges worker-minutes for a worker that never ran
      const f = fixture([{ id: 'fx-1', status: 'open' }], 'node {promptFile} alpha-run beta-run');
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const dirB = mkdtempSync(join(tmpdir(), 'bro-beta-resv-'));
      const budgetLedger = join(laneBudgetDir(), 'beta.json');
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          // live turns 1 only once beta's claim exists — the pre-flight
          // admits on 0+1 and the post-claim census is what refuses, so
          // the segment is real when the verdict lands
          countLive: () => (countSessionReservations(dirB) > 0 ? 1 : 0),
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        registerSessionPlane({
          kind: 'beta',
          detectsCli: cli => cli === 'beta-cli',
          countLive: () => 0,
          startsSessions: cmd => (cmd.match(/beta-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            alpha: { maxSessions: 1, reservationsDir: dirA },
            beta: { maxSessions: 5, workBudgetMinutes: 30, reservationsDir: dirB },
          },
          fleet: { maxConcurrent: 0 },
        };
        const c = b.make({ dir: f.main }, env);
        await assert.rejects(
          c.spawn({
            ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
            env: { BRO_BATCH: '1' },
          }),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /alpha session quota reached/.test(err.message)
        );
        assert.equal(countSessionReservations(dirA), 0);
        assert.equal(countSessionReservations(dirB), 0);
        // the refunded segment leaves no open charge — the ledger may
        // keep an empty record, never an un-closed segment
        if (existsSync(budgetLedger)) {
          const ledger = JSON.parse(readFileSync(budgetLedger, 'utf8')) as {
            workers: Record<string, { segments: Array<{ e?: number }> }>;
          };
          for (const worker of Object.values(ledger.workers)) {
            assert.equal(
              worker.segments.every(seg => seg.e !== undefined),
              true,
              'an open segment survived the refused spawn'
            );
          }
        }
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
        rmSync(budgetLedger, { force: true });
        cleanup(f);
      }
    });

    test('a wrapped template spawn admits through the session quota lane (bro-780ey)', async () => {
      // the command's first token is `sh` — a lane a first-token parse
      // never reached. maxWorkers is the lane the cross-kind pass can
      // never cover (sessionCapViews needs maxSessions>0 to see a
      // kind), so the quota lane is the ONLY admission this spawn has
      const f = fixture(
        [
          { id: 'fx-1', status: 'open' },
          { id: 'fx-2', status: 'open' },
        ],
        "sh -c 'node {promptFile} alpha-run'"
      );
      const dirA = mkdtempSync(join(tmpdir(), 'bro-alpha-resv-'));
      const prior = sessionPlanes();
      clearSessionPlanes();
      try {
        registerSessionPlane({
          kind: 'alpha',
          detectsCli: cli => cli === 'alpha-cli',
          countLive: () => 0,
          countWorkers: () => 0,
          startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
        });
        const env: AgentConnectorEnv = {
          ...f.env,
          agents: {
            ...f.env.agents,
            alpha: { maxWorkers: 1, reservationsDir: dirA },
          },
        };
        const c = b.make({ dir: f.main }, env);
        const first = await c.spawn(
          SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
        );
        assert.equal(first.state, 'running');
        // the quota lane's claim landed on the kind ledger and the
        // registry row carries the kind it was admitted under
        assert.equal(readAgentRegistry(f.main)['fx-1']!.sessionKind, 'alpha');
        assert.equal(countSessionReservations(dirA), 1);
        // the worker lane is full — a second wrapped spawn refuses on it
        await assert.rejects(
          c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
          (err: unknown) =>
            err instanceof SpawnError &&
            err.kind === 'cap' &&
            /alpha worker quota reached — 2\/1 live workers.*fx-2/.test(err.message)
        );
        assert.equal(readAgentRegistry(f.main)['fx-2'], undefined);
        await c.stop(first.id);
      } finally {
        clearSessionPlanes();
        for (const plane of prior) registerSessionPlane(plane);
        rmSync(dirA, { recursive: true, force: true });
        cleanup(f);
      }
    });
  }

  test('sessionKindOf — declared override beats argv detection', () => {
    const spec = SPEC('/r', '/b', 'fx-1', 'p');
    const env: AgentConnectorEnv = { agents: {}, connectors: {} };
    // command basename detection
    assert.equal(sessionKindOf(env, 'native', spec, 'devin -p {promptFile}'), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, '/usr/bin/devin acp'), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, 'node {promptFile}'), undefined);
    // declared sessionKind wins over a non-devin command (wrapper script)
    const declared: AgentConnectorEnv = {
      agents: { tmux: { sessionKind: 'devin' } },
      connectors: {},
    };
    assert.equal(sessionKindOf(declared, 'tmux', spec, 'my-wrapper {promptFile}'), 'devin');
    // a worker payload's own command drives detection, not the backend's
    const withWorker = {
      ...spec,
      worker: { kind: 'argv' as const, argv: ['/opt/devin', '-p'], cliName: 'devin' },
    };
    assert.equal(sessionKindOf(env, 'native', withWorker, 'node {promptFile}'), 'devin');
  });

  test('sessionQuotaOf — uncapped or non-devin → undefined (no scan paid)', () => {
    const spec = SPEC('/r', '/b', 'fx-1', 'p');
    const uncapped: AgentConnectorEnv = { agents: {}, connectors: {} };
    assert.equal(sessionQuotaOf(uncapped, 'native', spec, 'devin -p'), undefined);
    const capped: AgentConnectorEnv = {
      agents: { devin: { maxSessions: 6, lockDir: '/l' } },
      connectors: {},
    };
    const lane = sessionQuotaOf(capped, 'native', spec, 'devin -p');
    assert.equal(lane?.plane.kind, 'devin');
    assert.equal(lane?.agents, capped.agents);
    // a devin kind with a non-devin command → still undefined
    assert.equal(sessionQuotaOf(capped, 'native', spec, 'node {promptFile}'), undefined);
    // a maxWorkers-only lane arms the quota just the same
    const workersOnly: AgentConnectorEnv = {
      agents: { devin: { maxWorkers: 2, lockDir: '/l' } },
      connectors: {},
    };
    assert.equal(sessionQuotaOf(workersOnly, 'native', spec, 'devin -p')?.plane.kind, 'devin');
    // a malformed cap still yields a lane — admission refuses it loudly
    const bad: AgentConnectorEnv = {
      agents: { devin: { maxSessions: 'six' } },
      connectors: {},
    };
    assert.equal(sessionQuotaOf(bad, 'native', spec, 'devin -p')?.plane.kind, 'devin');
    // a declared kind with NO registered plane + a configured cap →
    // loud config refusal, never a silent ungoverned spawn
    const unregistered: AgentConnectorEnv = {
      agents: { native: { sessionKind: 'nope' }, nope: { maxSessions: 1 } },
      connectors: {},
    };
    assert.throws(
      () => sessionQuotaOf(unregistered, 'native', spec, 'whatever'),
      (e: unknown) => e instanceof SpawnError && e.kind === 'config'
    );
  });

  test('sessionKindOf — wrapped templates resolve the launched cli (bro-780ey)', () => {
    const spec = SPEC('/r', '/b', 'fx-1', 'p');
    const env: AgentConnectorEnv = { agents: {}, connectors: {} };
    // a shell-wrapped devin command starts the same sessions the bare
    // spelling does — the kind resolves through the plane's own grammar,
    // not the first token
    assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'devin -p {promptFile}'"), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, "bash -lc 'devin acp'"), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, 'env FOO=1 nohup devin -p x'), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, 'timeout 30 devin -p x'), 'devin');
    // a wrapped command that opens no session claims no lane — a devin
    // named only as an argument is not a start either
    assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'echo devin'"), undefined);
    assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'devin models'"), undefined);
    // unwrapped answers keep the cli-identity semantics: `devin models`
    // opens no session but IS the devin cli, so the lane still engages
    assert.equal(sessionKindOf(env, 'native', spec, 'devin models'), 'devin');
    assert.equal(sessionKindOf(env, 'native', spec, 'node {promptFile}'), undefined);
    // a template worker's own command resolves the same way
    const tpl = {
      ...spec,
      worker: { kind: 'template' as const, command: "sh -c 'devin -p {promptFile}'" },
    };
    assert.equal(sessionKindOf(env, 'native', tpl, 'node {promptFile}'), 'devin');
  });

  test('sessionKindOf — a wrapped multi-kind command keeps one primary lane (bro-780ey)', () => {
    const spec = SPEC('/r', '/b', 'fx-1', 'p');
    const env: AgentConnectorEnv = { agents: {}, connectors: {} };
    const prior = sessionPlanes();
    clearSessionPlanes();
    try {
      registerSessionPlane({
        kind: 'alpha',
        detectsCli: cli => cli === 'alpha-cli',
        countLive: () => 0,
        startsSessions: cmd => (cmd.match(/alpha-run/g) ?? []).length,
      });
      registerSessionPlane({
        kind: 'beta',
        detectsCli: cli => cli === 'beta-cli',
        countLive: () => 0,
        startsSessions: cmd => (cmd.match(/beta-run/g) ?? []).length,
      });
      // the wrapped cli names the kind — each plane's own grammar claims
      // its launches past the `sh -c` shell
      assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'alpha-cli alpha-run'"), 'alpha');
      assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'beta-cli beta-run'"), 'beta');
      // a compound wrapped command still takes ONE lane — the first
      // registered plane claiming it, the same first-registered-wins
      // rule sessionPlaneForCli runs under; every other kind it starts
      // stays cross-kind business
      assert.equal(
        sessionKindOf(env, 'native', spec, "sh -c 'beta-cli beta-run & alpha-cli alpha-run'"),
        'alpha'
      );
      // first-token identity still wins before the grammar fallback —
      // the bare spelling answers what it always did
      assert.equal(
        sessionKindOf(env, 'native', spec, 'beta-cli beta-run & alpha-cli alpha-run'),
        'beta'
      );
      assert.equal(sessionKindOf(env, 'native', spec, "sh -c 'node x'"), undefined);
    } finally {
      clearSessionPlanes();
      for (const plane of prior) registerSessionPlane(plane);
    }
  });

  test('sessionQuotaOf — a wrapped template arms the kind lane (bro-780ey)', () => {
    const spec = SPEC('/r', '/b', 'fx-1', 'p');
    // a workers-only lane: sessionCapViews never surfaces it (a view
    // needs maxSessions>0), so the quota lane is the ONLY admission a
    // wrapped template has — first-token kind resolution skipped it
    const workersOnly: AgentConnectorEnv = {
      agents: { devin: { maxWorkers: 2, lockDir: '/l' } },
      connectors: {},
    };
    assert.equal(
      sessionQuotaOf(workersOnly, 'native', spec, "sh -c 'devin -p {promptFile}'")?.plane.kind,
      'devin'
    );
    // a wrapped template worker resolves the same way
    const tpl = {
      ...spec,
      worker: { kind: 'template' as const, command: "sh -c 'devin -p {promptFile}'" },
    };
    assert.equal(sessionQuotaOf(workersOnly, 'native', tpl, 'node x')?.plane.kind, 'devin');
    // uncapped wrapped → still no scan paid
    const uncapped: AgentConnectorEnv = { agents: {}, connectors: {} };
    assert.equal(sessionQuotaOf(uncapped, 'native', spec, "sh -c 'devin -p'"), undefined);
  });

  test('fleet.maxConcurrent 0 means uncapped', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({ id: `fx-${i + 1}`, status: 'open' }));
    const f = fx(rows);
    const c = b.make({ dir: f.main }, { ...f.env, fleet: { maxConcurrent: 0 } });
    const spawned: string[] = [];
    try {
      // four live at once — one over the default cap, so the last spawn
      // only succeeds when the knob itself disables admission
      for (const r of rows) {
        const info = await c.spawn(
          SPEC(f.main, f.beadsDir, String(r.id), 'setTimeout(() => {}, 30000)')
        );
        assert.equal(info.state, 'running');
        spawned.push(info.id);
      }
    } finally {
      for (const id of spawned) {
        await c.stop(id).catch(() => {});
      }
      cleanup(f);
    }
  });

  test('a foreign claim (no registry entry) refuses spawn', async () => {
    const f = fx([{ id: 'fx-1', status: 'in_progress', assignee: 'human' }]);
    try {
      await assert.rejects(
        conn(f).spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 1)')),
        SpawnError
      );
    } finally {
      cleanup(f);
    }
  });

  // These assertions depend on Linux worker liveness/process inspection;
  // darwin parity is not established yet (bro-0204b).
  test('respawn: dead agent + live claim → rebinds, reuses agentId', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      // kill -9 — no exit file written → 'lost'
      kill(f, first);
      await until(() => !pidAlive(first.pid!));
      const l = await c.list();
      assert.equal(l.agents[0]!.state, 'lost');
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(second.id, first.id);
      assert.equal(second.state, 'running');
      // the claim moved to the respawning actor
      assert.equal(f.dbRows()[0]!.assignee, bdActor(f.main));
      await c.stop(second.id);
    } finally {
      cleanup(f);
    }
  });

  test('a claim held by another actor is not stolen on respawn', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      kill(f, first);
      await until(() => !pidAlive(first.pid!));
      // someone else claimed the step while our worker was dead
      const rows = f.dbRows();
      rows[0]!.assignee = 'other-actor';
      writeBeads(f.db, rows);
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
        /claimed by other-actor/
      );
      await c.stop(first.id);
    } finally {
      cleanup(f);
    }
  });

  test('spec.env cannot override the identity pins', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const spec = {
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BEADS_DIR, process.env.BRO_BEAD_ID, process.env.BRO_AGENT_ID].join('|'))"
        ),
        env: { BEADS_DIR: '/evil', BRO_BEAD_ID: 'spoofed', BRO_AGENT_ID: 'spoofed' },
      };
      const info = await c.spawn(spec);
      await until(() => existsSync(join(f.main, 'env.out')));
      const out = readFileSync(join(f.main, 'env.out'), 'utf8');
      assert.equal(out, `${f.beadsDir}|fx-1|${info.id}`);
      // the claim landed in the pinned store, not the overridden one
      assert.equal(f.dbRows()[0]!.status, 'in_progress');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('spawn pins the complete worker identity, including prompt and session', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(
        SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BEADS_DIR, process.env.BRO_BEAD_ID, process.env.BRO_AGENT_ID, process.env.BRO_PROMPT_FILE, process.env.BRO_SESSION_ID].join('|'))"
        )
      );
      await until(() => existsSync(join(f.main, 'env.out')));
      const [store, bead, agent, prompt, session] = readFileSync(
        join(f.main, 'env.out'),
        'utf8'
      ).split('|');
      assert.equal(store, f.beadsDir);
      assert.equal(bead, 'fx-1');
      assert.equal(agent, info.id);
      assert.ok(prompt?.endsWith(`${info.id}.prompt.md`), prompt);
      assert.equal(session, info.id);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('ambient + spec.env repo pins never reach the worker — spawn targets its own worktree', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    };
    // the caller sits inside a different repo — its pins must not leak
    process.env.GIT_DIR = '/other/.git';
    process.env.GIT_WORK_TREE = '/other';
    process.env.GIT_COMMON_DIR = '/other/.git';
    try {
      const c = conn(f);
      const spec = {
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.GIT_DIR, process.env.GIT_WORK_TREE, process.env.GIT_COMMON_DIR].join('|'))"
        ),
        env: { GIT_DIR: '/spec/.git' },
      };
      const info = await c.spawn(spec);
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), '||');
      await c.stop(info.id);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      cleanup(f);
    }
  });

  test('exit status harvests into the registry — dead agent + .exit → exited', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(3)'));
      await until(() => !pidAlive(info.pid!));
      const st = await c.status(info.id);
      assert.equal(st.state, 'exited');
      assert.equal(readAgentRegistry(f.main)['fx-1']!.exitStatus, 3);
    } finally {
      cleanup(f);
    }
  });

  // owner-only artifacts (spec bro-l8c4f.4) — prompt/log/stderr land
  // 0600 even under umask 022, the wrapper's scoped `umask 077` pins
  // .exit, and a permissive legacy file is repaired on the next spawn.
  // POSIX mode bits don't exist on win32 — there the profile ACL is the
  // owner-only boundary and statSync().mode reports nothing meaningful
  test('agent artifacts are owner-only — create pins 0600, respawn repairs 0644', {
    skip: process.platform === 'win32',
  }, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const home = join(f.main, '.git', 'bro', 'agents');
      const modeOf = (p: string) => statSync(p).mode & 0o777;
      const artifact = (id: string, n: string) => join(home, `${id}.${n}`);
      // the .exit name is attempt-scoped (spec bro-l8c4f.5) — each
      // spawn's record lands under its own runId
      const exitOf = (i: { id: string; runId?: string }) =>
        join(home, agentExitFileName(i.id, i.runId));
      const prev = process.umask(0o022);
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)'));
      process.umask(prev);
      await until(() => existsSync(exitOf(info)));
      for (const n of ['prompt.md', 'log', 'stderr']) {
        assert.equal(modeOf(artifact(info.id, n)), 0o600, `${n}`);
      }
      assert.equal(modeOf(exitOf(info)), 0o600, 'exit');
      assert.equal(modeOf(home), 0o700, 'agents home');
      // legacy permissive artifacts — repair rides the next write/append
      for (const n of ['prompt.md', 'log', 'stderr']) {
        chmodSync(artifact(info.id, n), 0o644);
      }
      const again = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)'));
      assert.equal(again.id, info.id);
      await until(() => existsSync(exitOf(again)));
      for (const n of ['prompt.md', 'log', 'stderr']) {
        assert.equal(modeOf(artifact(info.id, n)), 0o600, `${n} repaired`);
      }
      // a per-attempt .exit needs no repair — the fresh run's record is
      // pinned at create
      assert.equal(modeOf(exitOf(again)), 0o600, 'exit pinned at create');
    } finally {
      cleanup(f);
    }
  });

  // the taxonomy contract (bro-7xgk.2): the same rc=1 splits on the log
  // tail — a crash is respawnable, a budget wall reads 'blocked' and
  // refuses respawn until the provider's reset (or `down` clears it).
  // spawnRun exits the agent with `program`, waits on the .exit file
  // (pid death can beat the write), and returns the classified status.
  const spawnRun = async (f: Fixture, c: AgentConnector, program: string) => {
    const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', program));
    await until(() =>
      existsSync(join(f.main, '.git', 'bro', 'agents', agentExitFileName(info.id, info.runId)))
    );
    // the .exit file can beat the wrapper's death — a single read may
    // still report running/spawned, so poll for a terminal state
    let status = await c.status(info.id);
    await until(async () => {
      status = await c.status(info.id);
      return status.state !== 'running' && status.state !== 'spawned';
    });
    return { info, status };
  };
  const respawn = (c: AgentConnector, f: Fixture) =>
    c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));

  test('rc=1 rate-limit output reads blocked and refuses respawn until reset', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const { info, status: st } = await spawnRun(
        f,
        c,
        "console.log('Reached free model rate limit — try again in 90 minutes'); process.exit(1)"
      );
      assert.equal(st.state, 'blocked');
      assert.equal(st.cause, 'rate_limited');
      assert.ok(st.resetAt !== undefined && Date.parse(st.resetAt) > Date.now());
      // the exit harvested the lease too — a dead run never holds the
      // key (forceRelease reports nothing to free)
      assert.equal(localLeaseStore(projectId(f.main)).forceRelease('bead/fx-1'), false);
      // the registry carries the cause
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.cause, 'rate_limited');
      assert.equal(typeof entry.resetAt, 'string');
      // respawn into the same wall is refused, naming the reset
      await assert.rejects(respawn(c, f), /respawn of fx-1 refused — rate_limited until/);
      // the claim stayed with the blocked agent — no rebind happened
      assert.equal(f.dbRows()[0]!.status, 'in_progress');
      // down is the manual clear — the block lifts and respawn proceeds
      await c.stop(info.id);
      const second = await respawn(c, f);
      assert.equal(second.id, info.id);
      assert.equal(second.state, 'running');
      // the fresh run did not inherit the previous life's cause
      assert.equal(readAgentRegistry(f.main)['fx-1']!.cause, undefined);
      await c.stop(second.id);
    } finally {
      cleanup(f);
    }
  });

  test('rc=1 with no infra text is a crash — exited and respawnable', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const { info, status: st } = await spawnRun(f, c, "console.error('kaboom'); process.exit(1)");
      assert.equal(st.state, 'exited');
      assert.equal(st.cause, 'crash');
      const second = await respawn(c, f);
      assert.equal(second.id, info.id);
      assert.equal(second.state, 'running');
      await c.stop(second.id);
    } finally {
      cleanup(f);
    }
  });

  test('worker stderr lands in .stderr — .log stays the agent-updates stream', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const { info } = await spawnRun(
        f,
        c,
        "console.log('STREAM-OUT-7f3a'); console.error('STREAM-ERR-9b2c'); process.exit(0)"
      );
      assert.ok(typeof info.log === 'string' && existsSync(info.log));
      assert.ok(
        typeof info.stderrLog === 'string' && existsSync(info.stderrLog),
        'spawn records a .stderr capture beside the .log'
      );
      const log = readFileSync(info.log, 'utf8');
      const stderr = readFileSync(info.stderrLog, 'utf8');
      assert.match(log, /STREAM-OUT-7f3a/);
      assert.doesNotMatch(log, /STREAM-ERR-9b2c/);
      assert.match(stderr, /STREAM-ERR-9b2c/);
      assert.doesNotMatch(stderr, /STREAM-OUT-7f3a/);
      // the registry entry pins the capture with the same append-offset
      // semantics log/logFrom carry
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.stderrLog, info.stderrLog);
      assert.equal(typeof entry.stderrFrom, 'number');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('rate-limit text on stderr still classifies — the capture feeds the classifier', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const { info, status: st } = await spawnRun(
        f,
        c,
        "console.error('Reached free model rate limit — try again in 90 minutes'); process.exit(1)"
      );
      assert.equal(st.state, 'blocked');
      assert.equal(st.cause, 'rate_limited');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a quota exit blocks respawn until an operator clears it', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const { info, status: st } = await spawnRun(
        f,
        c,
        "console.log('insufficient credits — quota exhausted'); process.exit(1)"
      );
      assert.equal(st.state, 'blocked');
      assert.equal(st.cause, 'quota');
      await assert.rejects(respawn(c, f), /respawn of fx-1 refused — quota exhausted.*down/);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('stop is idempotent and marks the entry stopped', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      await c.stop(info.id);
      await c.stop(info.id); // idempotent
      await c.stop(`${b.name}-deadbeef`); // unknown id → no-op
      const st = await c.status(info.id);
      assert.equal(st.state, 'stopped');
      // the .work marker is gone with the agent
      assert.ok(!existsSync(join(f.main, '.git', 'bro', 'hooks', `agent-${info.id}.work`)));
    } finally {
      cleanup(f);
    }
  });

  test('status on an unknown id throws AgentNotFound', async () => {
    const f = fx([]);
    try {
      await assert.rejects(conn(f).status(`${b.name}-nope`), AgentNotFound);
    } finally {
      cleanup(f);
    }
  });

  test('no agent command configured → SpawnError before claiming', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = b.make({ dir: f.main }, { agents: {}, connectors: {} });
      await assert.rejects(c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')), SpawnError);
      // nothing claimed, nothing registered
      assert.equal(f.dbRows()[0]!.status, 'open');
      const reg = agentRegistryPath(f.main);
      assert.equal(reg !== null && existsSync(reg), false);
    } finally {
      cleanup(f);
    }
  });

  test('a foreign-backend registry entry refuses spawn — no cross-backend adopt', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      patchAgentRegistry(f.main, 'fx-1', {
        agentId: `${b.foreign}-ab12`,
        backend: b.foreign,
        spawnedAt: new Date().toISOString(),
      });
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 1)')),
        new RegExp(`registered to backend "${b.foreign}"`)
      );
      // nothing claimed, nothing spawned
      assert.equal(f.dbRows()[0]!.status, 'open');
    } finally {
      cleanup(f);
    }
  });

  test('an unsafe registry agentId is reminted, never trusted as a path', async () => {
    const f = fx([{ id: 'fx-1', status: 'in_progress', assignee: 'tester' }]);
    const prevActor = process.env.BEADS_ACTOR;
    process.env.BEADS_ACTOR = 'tester';
    try {
      const c = conn(f);
      patchAgentRegistry(f.main, 'fx-1', {
        agentId: '../evil',
        backend: b.name,
        spawnedAt: new Date().toISOString(),
      });
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.match(info.id, b.idRe);
      await c.stop(info.id);
    } finally {
      if (prevActor === undefined) {
        delete process.env.BEADS_ACTOR;
      } else {
        process.env.BEADS_ACTOR = prevActor;
      }
      cleanup(f);
    }
  });

  test('capabilities', () => {
    const c = b.make({ dir: '/x' }, { agents: {}, connectors: {} });
    assert.deepEqual(c.capabilities(), b.capabilities);
  });
}

// Native connector tests assert Linux process-group and /proc liveness
// semantics.  The darwin adapter exists for production use, but its
// process-inspection parity is not established yet (bro-0204b); keep this
// leg explicit rather than allowing every spawned worker to become "lost".
const linuxNative = { skip: process.platform !== 'linux' };

describe('native connector', linuxNative, () => {
  connectorContract({
    name: 'native',
    make: makeNativeConnector,
    foreign: 'tmux',
    idRe: /^native-[0-9a-f]{8}$/,
    capabilities: { attach: false, respawn: true, supervisor: 'none' },
  });
});

/** Exit-harvest learn/retro artifact check (spec bro-xkv42.2): a clean
 *  exit with no learn/retro evidence persists `learnCheck: 'miss'` on
 *  the registry entry and earns exactly one `learn-miss` journal row;
 *  qualifying evidence or an honest skip reads 'ok'/'skipped'. The
 *  check reads the store the run was pinned to — spec.beadsDir, which
 *  commitSpawn persists as entry.storeDir — so evidence seeds land on
 *  the fixture's own f.db, exactly where a real worker's `bd` writes
 *  would. Native-only: the contract suite runs per backend but only
 *  native exercises the local-store harvest end to end. */
describe('exit learn/retro artifact check (bro-xkv42.2)', linuxNative, () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);
  const learnMisses = (f: Fixture) =>
    readLifecycle(f.main, { kind: 'learn-miss' }).filter(e => e.bead === 'fx-1');
  /** Spawn + poll to a terminal state; `afterSpawn` runs in the gap
   *  before the first status() — the only harvest trigger — so store
   *  evidence can be planted deterministically post-claim. */
  const exited = async (
    f: Fixture,
    c: AgentConnector,
    program: string,
    afterSpawn?: () => void
  ) => {
    const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', program));
    afterSpawn?.();
    await until(async () => {
      const st = await c.status(info.id);
      return st.state !== 'running' && st.state !== 'spawned';
    });
    return info;
  };

  test('clean exit, no evidence → miss persisted + one learn-miss row, deduped on re-harvest', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await exited(f, c, 'process.exit(0)');
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.cause, 'ok');
      // the spawn pinned the fixture store — the check reads it, not
      // a dir-resolved guess
      assert.equal(entry.storeDir, f.beadsDir);
      assert.equal(entry.learnCheck, 'miss');
      assert.equal(entry.learnEvidence, undefined);
      assert.equal(learnMisses(f).length, 1);
      const row = learnMisses(f)[0]!;
      assert.equal(row.actor, entry.agentId);
      assert.equal(row.bead, 'fx-1');
      // a second harvest sees the carried cause — no re-check, no
      // second journal row
      await c.status(info.id);
      await c.list();
      assert.equal(learnMisses(f).length, 1);
      assert.equal(readAgentRegistry(f.main)['fx-1']!.learnCheck, 'miss');
    } finally {
      cleanup(f);
    }
  });

  test('a learn lesson citing the run bead inside the window → ok, no learn-miss row', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      // kv rides beside rows — planting it pre-spawn can't disturb the
      // claim (claim only touches the row's status/assignee)
      writeBeads(f.db, [{ id: 'fx-1', status: 'open' }], {
        kv: {
          'learn/learn-x': JSON.stringify({
            id: 'learn-x',
            trigger: { on: ['session-start'] },
            lesson: 'always gate before push',
            evidence: [{ kind: 'bead', ref: 'fx-1' }],
            confidence: 'tentative',
            source: 'manual',
            createdAt: new Date().toISOString(),
          }),
        },
      });
      const c = conn(f);
      await exited(f, c, 'process.exit(0)');
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.learnCheck, 'ok');
      assert.match(entry.learnEvidence ?? '', /learn-x/);
      assert.equal(learnMisses(f).length, 0);
    } finally {
      cleanup(f);
    }
  });

  test('a learn:-flagged close_reason on the run bead → ok', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      // the row must stay open through the claim — the flag lands after
      // spawn, before the first harvest-triggering status() read
      await exited(f, c, 'process.exit(0)', () => {
        writeBeads(
          f.db,
          [
            {
              id: 'fx-1',
              status: 'closed',
              close_reason: 'shipped\nlearn: run the gate first',
              closed_at: new Date().toISOString(),
            },
          ],
          {}
        );
      });
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.learnCheck, 'ok');
      assert.match(entry.learnEvidence ?? '', /close_reason/);
      assert.equal(learnMisses(f).length, 0);
    } finally {
      cleanup(f);
    }
  });

  test('rate_limited exit → skipped, never a miss', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      await exited(
        f,
        c,
        "console.log('Reached free model rate limit — try again in 90 minutes'); process.exit(1)"
      );
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.cause, 'rate_limited');
      assert.equal(entry.learnCheck, 'skipped');
      assert.match(entry.learnEvidence ?? '', /rate_limited/);
      assert.equal(learnMisses(f).length, 0);
    } finally {
      cleanup(f);
    }
  });
});

/** Credential scope for workers (spec bro-l8c4f.6): strict mode is
 *  opt-in, the allowlist owns the worker env, and the fleet batch
 *  marker rides only the caller's spec.env — an ambient one would class
 *  the worker's own spawns as batch and charge the fleet budget
 *  (bro-9h86l). Native-only: the contract suite runs per backend, but
 *  only native can assert the spawned process's actual environ. */
describe('native credential scope (bro-l8c4f.6)', linuxNative, () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);

  test('ambient BRO_BATCH never reaches the worker — only the caller’s spec.env carries the fleet marker', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    process.env.BRO_BATCH = '1';
    process.env.KEEP_ME = 'kept';
    process.env.LEAK_ME = 'leaked';
    const payload =
      "require('fs').writeFileSync('env.out', [process.env.KEEP_ME ?? '', process.env.BRO_BATCH ?? '', process.env.LEAK_ME ?? ''].join('|'))";
    try {
      f.env.agents['native'] = {
        ...f.env.agents['native'],
        strictEnv: true,
        envAllowlist: ['PATH', 'HOME', 'KEEP_ME'],
      };
      const c = conn(f);
      // ambient only — the allowlisted KEEP_ME rides; the ambient
      // marker and the sentinel credential do not
      const a = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', payload));
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), 'kept||');
      await c.stop(a.id);
      rmSync(join(f.main, 'env.out'));
      // the caller's own marker rides even under strict scope; a
      // spec.env sentinel is still refused by the allowlist
      const b = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-2', payload),
        env: { BRO_BATCH: '1', LEAK_ME: 'from-spec' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), 'kept|1|');
      await c.stop(b.id);
    } finally {
      delete process.env.BRO_BATCH;
      delete process.env.KEEP_ME;
      delete process.env.LEAK_ME;
      cleanup(f);
    }
  });

  test('BRO_PIPELINE_KEY never reaches the worker — denied in trusted-host AND strict mode', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    process.env.BRO_PIPELINE_KEY = 'channel-key';
    // the worker writes back what it saw — the customer-channel key is
    // never a worker credential (a worker holding it mints verdicts)
    const payload = "require('fs').writeFileSync('env.out', process.env.BRO_PIPELINE_KEY ?? '')";
    try {
      // trusted-host mode (no strictEnv): the blanket passthrough must
      // still refuse it
      const a = await conn(f).spawn(SPEC(f.main, f.beadsDir, 'fx-1', payload));
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), '');
      await conn(f).stop(a.id);
      rmSync(join(f.main, 'env.out'));
      // strict mode — denied too, even allowlisted AND spec.env'd
      f.env.agents['native'] = {
        ...f.env.agents['native'],
        strictEnv: true,
        envAllowlist: ['PATH', 'HOME', 'BRO_PIPELINE_KEY'],
      };
      const c = conn(f);
      const b = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-2', payload),
        env: { BRO_PIPELINE_KEY: 'from-spec' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), '');
      await c.stop(b.id);
    } finally {
      delete process.env.BRO_PIPELINE_KEY;
      cleanup(f);
    }
  });
});

/** Telemetry identity pins (spec bro-xgejl.1): the worktree triple is
 *  connector-owned — resolved from spec.repoRoot at spawn, never from
 *  caller env — and TRACEPARENT rides spec.env through strictEnv so
 *  the worker's spans join the parent's trace. Native-only: it is the
 *  backend that can assert the spawned process's actual environ. */
describe('native telemetry identity pins (bro-xgejl.1)', linuxNative, () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);

  test('BRO_WORKTREE/BRO_BRANCH/BRO_REPO pin the spawn worktree; forged spec.env values lose', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const payload =
      "require('fs').writeFileSync('env.out', [process.env.BRO_WORKTREE ?? '', process.env.BRO_BRANCH ?? '', process.env.BRO_REPO ?? ''].join('|'))";
    try {
      const c = conn(f);
      const a = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', payload),
        env: { BRO_WORKTREE: '/forged', BRO_BRANCH: 'forged', BRO_REPO: '/forged' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      const [wt, br, repo] = readFileSync(join(f.main, 'env.out'), 'utf8').split('|');
      assert.equal(wt, f.main);
      assert.equal(br, 'main');
      assert.equal(repo, f.main);
      await c.stop(a.id);
    } finally {
      cleanup(f);
    }
  });

  test('TRACEPARENT rides spec.env through strictEnv — the worker joins the parent trace', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const payload = "require('fs').writeFileSync('env.out', process.env.TRACEPARENT ?? '')";
    try {
      f.env.agents['native'] = {
        ...f.env.agents['native'],
        strictEnv: true,
        envAllowlist: ['PATH', 'HOME'],
      };
      const c = conn(f);
      const a = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', payload),
        env: { TRACEPARENT: tp },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), tp);
      await c.stop(a.id);
    } finally {
      cleanup(f);
    }
  });

  test('a pre-create probe is not memoized — the post-create probe still resolves branch/repo', () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      // enter-spawn shape: agents.ts probes repoRoot for the agent.spawn
      // span BEFORE prepareSpawn mints the worktree — that miss must not
      // poison the memo agentEnvPins reads after creation (review
      // bro-xgejl.1)
      const dir = join(f.main, 'wt-later');
      const early = worktreeTelemetryDims(dir);
      assert.equal(early.worktree, resolve(dir));
      assert.equal(early.branch, undefined);
      assert.equal(early.repo, undefined);
      mkdirSync(dir);
      const late = worktreeTelemetryDims(dir);
      assert.equal(late.branch, 'main');
      assert.equal(late.repo, f.main);
    } finally {
      cleanup(f);
    }
  });
});

/** The worker tmpdir pin (spec bro-v96mp): a killed worker cannot scrub
 *  its own os.tmpdir() litter — the nx daemon's ~73M `nx@latest` probe
 *  install per workspace — so the connector pins TMPDIR into the
 *  worktree's own git dir, where `git worktree remove` owns it. Native
 *  only: it is the backend that can assert the spawned process's
 *  actual environ. */
describe('native worker tmpdir pin (bro-v96mp)', linuxNative, () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);
  const payload =
    "require('fs').writeFileSync('env.out', [process.env.TMPDIR ?? '', process.env.TMP ?? '', process.env.TEMP ?? ''].join('|'))";

  test('TMPDIR/TMP/TEMP pin <gitdir>/bro-tmp/<agentId> — ambient + spec.env cannot re-aim it', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = '/tmp';
    try {
      const c = conn(f);
      const a = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', payload),
        env: { TMPDIR: '/forged' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      const want = join(f.main, '.git', 'bro-tmp', a.id);
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), `${want}|${want}|${want}`);
      // the spawn created the pin dir — the litter it catches lands
      // inside the worktree's own git dir, not the tmpfs
      assert.ok(existsSync(want));
      assert.equal(statSync(want).mode & 0o777, 0o700);
      await c.stop(a.id);
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpdir;
      }
      cleanup(f);
    }
  });

  test('the pin lands under strictEnv — the allowlist owns ambient, not connector pins', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      f.env.agents['native'] = {
        ...f.env.agents['native'],
        strictEnv: true,
        envAllowlist: ['PATH', 'HOME'],
      };
      const c = conn(f);
      const a = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', payload));
      await until(() => existsSync(join(f.main, 'env.out')));
      const want = join(f.main, '.git', 'bro-tmp', a.id);
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), `${want}|${want}|${want}`);
      await c.stop(a.id);
    } finally {
      cleanup(f);
    }
  });
});

describe('spawn claim rollback', () => {
  test('reopens an unassigned claim after a failed rebind', () => {
    const f = fixture([{ id: 'fx-1', status: 'in_progress' }]);
    try {
      // This is the guard/rebind state: the step was already in progress,
      // but carried no assignee before this spawn took ownership.
      rebindStep(f.beadsDir, 'fx-1', 'tester');
      rollbackSpawnClaim(f.main, f.beadsDir, 'fx-1', {
        claimed: true,
        actor: 'tester',
        previousAssignee: undefined,
        claimAs: undefined,
        runId: 'r1',
      });
      assert.equal(f.dbRows()[0]!.status, 'open');
      assert.equal(f.dbRows()[0]!.assignee, '');
    } finally {
      cleanup(f);
    }
  });

  test('a blank previousAssignee takes the fresh-claim branch, not the rebind restore', () => {
    const f = fixture([{ id: 'fx-1', status: 'in_progress' }]);
    try {
      // bd writes '--assignee ''` when the actor resolves empty — the
      // rollback must treat that as NO previous assignee and reopen,
      // never restore the empty string and strand the step in_progress.
      rebindStep(f.beadsDir, 'fx-1', 'tester');
      rollbackSpawnClaim(f.main, f.beadsDir, 'fx-1', {
        claimed: true,
        actor: 'tester',
        previousAssignee: '',
        claimAs: undefined,
        runId: 'r1',
      });
      assert.equal(f.dbRows()[0]!.status, 'open');
      assert.equal(f.dbRows()[0]!.assignee, '');
    } finally {
      cleanup(f);
    }
  });

  test('does not reopen a claim taken by another spawn', () => {
    const f = fixture([{ id: 'fx-1', status: 'in_progress' }]);
    try {
      rebindStep(f.beadsDir, 'fx-1', 'tester');
      // A successor wins the claim before the failed spawn rolls back.
      rebindStep(f.beadsDir, 'fx-1', 'other-spawn');
      rollbackSpawnClaim(f.main, f.beadsDir, 'fx-1', {
        claimed: true,
        actor: 'tester',
        previousAssignee: undefined,
        claimAs: undefined,
        runId: 'r1',
      });
      assert.equal(f.dbRows()[0]!.status, 'in_progress');
      assert.equal(f.dbRows()[0]!.assignee, 'other-spawn');
    } finally {
      cleanup(f);
    }
  });

  test('a same-assignee successor is caught by the registry runId cross-check', () => {
    const f = fixture([{ id: 'fx-1', status: 'in_progress' }]);
    try {
      rebindStep(f.beadsDir, 'fx-1', 'tester');
      // The hole kody flagged on PR 1463: a respawn by the SAME actor
      // writes the same assignee string — the bare-string compare-and-set
      // cannot tell the successor's claim from ours. What it cannot fake
      // is its committed registry row: a successor mints its own runId.
      rebindStep(f.beadsDir, 'fx-1', 'tester');
      writeAgentRegistry(f.main, {
        'fx-1': { agentId: 'fx-1-native', backend: 'native', runId: 'r2-successor' } as never,
      });
      rollbackSpawnClaim(f.main, f.beadsDir, 'fx-1', {
        claimed: true,
        actor: 'tester',
        previousAssignee: undefined,
        claimAs: undefined,
        runId: 'r1',
      });
      // the successor's claim survives untouched
      assert.equal(f.dbRows()[0]!.status, 'in_progress');
      assert.equal(f.dbRows()[0]!.assignee, 'tester');

      // while the row still carries OUR runId (no successor committed),
      // the same identical strings roll back as before — the cross-check
      // only ever widens protection, never narrows the undo
      writeAgentRegistry(f.main, {
        'fx-1': { agentId: 'fx-1-native', backend: 'native', runId: 'r1' } as never,
      });
      rollbackSpawnClaim(f.main, f.beadsDir, 'fx-1', {
        claimed: true,
        actor: 'tester',
        previousAssignee: undefined,
        claimAs: undefined,
        runId: 'r1',
      });
      assert.equal(f.dbRows()[0]!.status, 'open');
    } finally {
      cleanup(f);
    }
  });
});

/** The spawn-handshake crash windows (spec bro-l8c4f.5): deterministic
 *  failpoints leave the exact half-state a dead launcher leaves —
 *  reservation only, live self-publishing child, or a published pid
 *  with no admission stamp. Every run mints a runId that scopes
 *  <agentId>.<runId>.{handle,go,exit}; the worker holds on the go stamp
 *  so an unadmitted survivor can never silently double a respawn. */
describe('native spawn handshake (bro-l8c4f.5)', linuxNative, () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);
  const agentsDir = (f: Fixture) => join(f.main, '.git', 'bro', 'agents');
  const entryOf = (f: Fixture, step = 'fx-1') => readAgentRegistry(f.main)[step]!;
  const runFile = (f: Fixture, id: string, runId: string, suffix: 'handle' | 'go') =>
    join(agentsDir(f), `${id}.${runId}.${suffix}`);

  test('spawn mints a per-attempt runId; worker self-publishes a handle, launcher admits with go', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.match(info.runId ?? '', /^[0-9a-f]{8}$/);
      const entry = entryOf(f);
      assert.equal(entry.runId, info.runId);
      // the handle the worker published IS the launcher-patched pid —
      // scoped or not: systemd-run --scope execs the payload in place,
      // so the recorded pid keeps naming the worker (bro-ybo8z). The
      // worker's /proc starttime rides beside it — the identity every
      // reader verifies against pid reuse
      const published = handleOwner(
        readFileSync(runFile(f, info.id, info.runId!, 'handle'), 'utf8')
      );
      assert.ok(published !== null, 'the handle parses');
      const handlePid = published.pid;
      assert.equal(handlePid, info.pid);
      assert.equal(
        published.start,
        procStat(handlePid)?.start,
        'the published starttime is this pid’s /proc starttime'
      );
      assert.ok(pidAlive(handlePid));
      assert.ok(
        existsSync(runFile(f, info.id, info.runId!, 'go')),
        'the launcher admitted the run'
      );
      await c.stop(info.id);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('crash after reservation: no child ran — spawned in the window, lost past it, dedup holds', async () => {
    armNativeSpawnTestSeam({ abandonAt: 'reservation' });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)')),
        e => e instanceof SpawnAbandoned && e.at === 'reservation'
      );
      const entry = entryOf(f);
      assert.ok(entry.agentId !== undefined && entry.runId !== undefined);
      assert.equal(entry.pid, undefined);
      // inside the handoff window the row is 'spawned' — recoverable,
      // never 'lost', and never a free step
      assert.equal((await c.status(entry.agentId)).state, 'spawned');
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)')),
        SpawnError
      );
      // past the window a still-empty reservation reads 'lost' — and a
      // respawn recovers the step
      patchAgentRegistry(f.main, 'fx-1', {
        spawnedAt: new Date(Date.now() - 3 * SESSION_SLOT_TTL_MS).toISOString(),
      });
      assert.equal((await c.status(entry.agentId)).state, 'lost');
      armNativeSpawnTestSeam({});
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(second.id, entry.agentId);
      assert.notEqual(second.runId, entry.runId);
      assert.equal(second.state, 'running');
      await c.stop(second.id);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('crash after OS spawn: survivor self-published a handle — status adopts it, down reaches it', async () => {
    // a long admission window keeps the survivor waiting through the
    // assertions — it must never run the payload without the go stamp
    armNativeSpawnTestSeam({ abandonAt: 'os-spawn', goWaitTicks: 600 });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const sentinel = join(f.root, 'payload-ran');
      await assert.rejects(
        c.spawn(
          SPEC(
            f.main,
            f.beadsDir,
            'fx-1',
            `require('fs').writeFileSync(${JSON.stringify(sentinel)},'x')`
          )
        ),
        e => e instanceof SpawnAbandoned && e.at === 'os-spawn'
      );
      const entry = entryOf(f);
      assert.equal(entry.pid, undefined, 'the pid patch never landed');
      // the worker published its own handle before holding on admission
      await until(() => existsSync(runFile(f, entry.agentId, entry.runId!, 'handle')));
      const published = handleOwner(
        readFileSync(runFile(f, entry.agentId, entry.runId!, 'handle'), 'utf8')
      );
      assert.ok(published !== null, 'the handle parses');
      const handlePid = published.pid;
      assert.ok(pidAlive(handlePid, published.start), 'the survivor is live');
      // status finds the survivor and adopts its handle into the registry
      const st = await c.status(entry.agentId);
      assert.equal(st.state, 'running');
      assert.equal(st.pid, handlePid);
      assert.equal(entryOf(f).pid, handlePid);
      // no go stamp ever landed — the payload cannot have run
      assert.ok(!existsSync(sentinel), 'unadmitted worker must not run the payload');
      // dedup still refuses a second worker beside the survivor
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)')),
        SpawnError
      );
      // down reaches the survivor through the adopted handle
      await c.stop(entry.agentId);
      await until(() => !pidAlive(handlePid));
      assert.equal((await c.status(entry.agentId)).state, 'stopped');
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('a recycled pid in the handle never adopts — the published starttime must match', async () => {
    // adoption used to take the handle pid's CURRENT starttime as its
    // own identity, so a recycled pid passed its own check and `down`
    // then signaled a stranger's tree — the starttime is the worker's
    // to publish, and adoption verifies it before trusting the pid
    armNativeSpawnTestSeam({ abandonAt: 'os-spawn', goWaitTicks: 600 });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    let survivor: number | undefined;
    let stranger: number | undefined;
    try {
      const c = conn(f);
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')),
        e => e instanceof SpawnAbandoned && e.at === 'os-spawn'
      );
      const entry = entryOf(f);
      const handleFile = runFile(f, entry.agentId, entry.runId!, 'handle');
      await until(() => existsSync(handleFile));
      const published = handleOwner(readFileSync(handleFile, 'utf8'));
      assert.ok(published !== null && published.start !== undefined, 'pid + starttime published');
      survivor = published.pid;
      // the recycle: the handle's pid now runs a process that never
      // published it — planted, because a kernel cannot be asked to
      // hand a pid back on demand
      const s = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });
      s.unref();
      stranger = s.pid;
      assert.ok(stranger !== undefined, 'the stranger spawned');
      await until(() => pidAlive(stranger!));
      assert.notEqual(
        procStat(stranger)?.start,
        published.start,
        'the stranger carries another identity'
      );
      writeFileSync(handleFile, `${stranger} ${published.start}`);
      // status must not adopt the stranger, and must not stamp it in
      const st = await c.status(entry.agentId);
      assert.notEqual(st.state, 'running', 'a recycled pid never adopts');
      assert.equal(st.pid, undefined);
      assert.equal(entryOf(f).pid, undefined, 'the registry must not stamp the stranger');
      // down must not signal the stranger's tree either
      await c.stop(entry.agentId);
      assert.ok(pidAlive(stranger), 'the stop never touched the recycled pid');
    } finally {
      armNativeSpawnTestSeam({});
      for (const p of [stranger, survivor]) {
        if (p !== undefined) {
          try {
            process.kill(-p, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
      cleanup(f);
    }
  });

  test('crash after pid publication: registered survivor exits 75 unadmitted — recoverable, payload never ran', async () => {
    // ~1s admission window so the go-timeout exit lands inside the test
    armNativeSpawnTestSeam({ abandonAt: 'publication', goWaitTicks: 20 });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const sentinel = join(f.root, 'payload-ran');
      await assert.rejects(
        c.spawn(
          SPEC(
            f.main,
            f.beadsDir,
            'fx-1',
            `require('fs').writeFileSync(${JSON.stringify(sentinel)},'x')`
          )
        ),
        e => e instanceof SpawnAbandoned && e.at === 'publication'
      );
      const entry = entryOf(f);
      const pubPid = entry.pid as number;
      assert.equal(typeof pubPid, 'number', 'the handle was published');
      const exitFile = join(agentsDir(f), agentExitFileName(entry.agentId, entry.runId));
      assert.ok(
        !existsSync(runFile(f, entry.agentId, entry.runId!, 'go')),
        'admission never landed'
      );
      // the go timeout self-terminates the worker — a recorded death,
      // never a payload run, never 'lost'
      await until(() => existsSync(exitFile), 8000);
      await until(() => !pidAlive(pubPid));
      assert.equal(readFileSync(exitFile, 'utf8').trim(), '75');
      assert.ok(!existsSync(sentinel), 'unadmitted worker must not run the payload');
      const st = await c.status(entry.agentId);
      assert.equal(st.state, 'exited');
      assert.equal(entryOf(f).exitStatus, 75);
      // the dead run releases the step — a fresh attempt respawns with
      // a fresh runId whose artifacts are its own
      armNativeSpawnTestSeam({});
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(second.id, entry.agentId);
      assert.notEqual(second.runId, entry.runId);
      assert.equal(second.state, 'running');
      await c.stop(second.id);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('a dead attempt’s late .exit write never aliases the live run — even on the legacy shared path', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const first = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'process.exit(0)'));
      const firstExit = join(agentsDir(f), agentExitFileName(first.id, first.runId));
      await until(() => existsSync(firstExit));
      const second = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(second.id, first.id);
      assert.notEqual(second.runId, first.runId);
      // the old attempt's record and the pre-handshake shared path both
      // land — the live run reads only its own scoped file
      writeFileSync(firstExit, '99');
      writeFileSync(join(agentsDir(f), `${first.id}.exit`), '99');
      const st = await c.status(second.id);
      assert.equal(st.state, 'running');
      // now kill the live run without a record — the harvest must not
      // pick up either bogus file; dead-without-a-record reads 'lost'
      killRun(f.main, second);
      await until(() => !pidAlive(second.pid!));
      const dead = await c.status(second.id);
      assert.equal(dead.state, 'lost', 'the harvest reads only this run’s scoped .exit');
      assert.equal(entryOf(f).exitStatus, undefined);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });
});

/** Per-worker systemd scopes (spec bro-ybo8z): `systemd-run --user
 *  --scope` registers the child into its own `run-*.scope` — a sibling
 *  of the supervisor's unit, so a `bro-loop.service` cgroup kill (crash
 *  or `systemctl stop`) cannot reach it. systemd-run EXECS the payload
 *  in place — the recorded pid IS the worker: `handle == pid`, the
 *  liveness ladder and `down`'s group signal are all unchanged. */
describe('native systemd scope (bro-ybo8z)', linuxNative, () => {
  const scoped = systemdScopeProbe();
  const gate = { skip: scoped ? false : 'no systemd user manager on this host' };
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);
  const agentsDir = (f: Fixture) => join(f.main, '.git', 'bro', 'agents');
  const entryOf = (f: Fixture, step = 'fx-1') => readAgentRegistry(f.main)[step]!;
  const runFile = (f: Fixture, id: string, runId: string, suffix: string) =>
    join(agentsDir(f), `${id}.${runId}.${suffix}`);
  const handlePid = (f: Fixture, entry: AgentRegistryEntry): number => {
    const owner = handleOwner(
      readFileSync(runFile(f, entry.agentId, entry.runId!, 'handle'), 'utf8')
    );
    assert.ok(owner !== null, 'the handle file carries a pid');
    return owner.pid;
  };
  const cgroupOf = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim();

  test(
    'the worker lands in its own .scope cgroup — a sibling of the spawner, not its member',
    gate,
    async () => {
      const f = fx([{ id: 'fx-1', status: 'open' }]);
      try {
        const c = conn(f);
        const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
        const entry = entryOf(f);
        // pid continuity: systemd-run execs the payload, so the recorded
        // pid and the self-published handle name the same live worker —
        // moved into a cgroup the spawner's unit cannot wipe
        const worker = handlePid(f, entry);
        assert.equal(worker, info.pid);
        await until(() => pidAlive(worker));
        assert.match(cgroupOf(worker), /\.scope$/, 'the payload lives in a transient scope');
        assert.notEqual(
          cgroupOf(worker),
          cgroupOf(process.pid),
          'outside the spawner cgroup — the loop-crash/systemctl-stop isolation'
        );
        // still running: no .exit, registry reads running, `down` reaches it
        assert.ok(!existsSync(join(agentsDir(f), agentExitFileName(entry.agentId, entry.runId))));
        assert.equal((await c.status(entry.agentId)).state, 'running');
        await c.stop(entry.agentId);
        await until(() => !pidAlive(worker));
        assert.equal((await c.status(entry.agentId)).state, 'stopped');
      } finally {
        armNativeSpawnTestSeam({});
        cleanup(f);
      }
    }
  );

  test(
    'an argv worker scopes too — provider-resolved spawns ride the same wrap',
    gate,
    async () => {
      const f = fx([{ id: 'fx-1', status: 'open' }]);
      try {
        const c = conn(f);
        const info = await c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused — the worker owns the program'),
          worker: { kind: 'argv', argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'] },
        });
        await until(() => pidAlive(info.pid!));
        assert.match(cgroupOf(info.pid!), /\.scope$/);
        assert.notEqual(cgroupOf(info.pid!), cgroupOf(process.pid));
        await c.stop(entryOf(f).agentId);
      } finally {
        armNativeSpawnTestSeam({});
        cleanup(f);
      }
    }
  );

  test('agents.native.systemdScope=false keeps the plain detached shape', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      f.env.agents['native']!['systemdScope'] = false;
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const entry = entryOf(f);
      // unwrapped the worker stays in the spawner's cgroup — compare
      // against our own, which is never a run-*.scope either way
      assert.equal(handlePid(f, entry), info.pid);
      await until(() => pidAlive(info.pid!));
      assert.equal(cgroupOf(info.pid!), cgroupOf(process.pid));
      await c.stop(entry.agentId);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('the seam pins the wrap off even when the host probe passes', gate, async () => {
    armNativeSpawnTestSeam({ scope: false });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const entry = entryOf(f);
      assert.equal(handlePid(f, entry), info.pid);
      assert.equal(cgroupOf(info.pid!), cgroupOf(process.pid));
      await c.stop(entry.agentId);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });

  test('a refused scope retries unscoped — the row names a live worker, never a silent lost', async () => {
    // no systemd needed — the seam's stand-in dies before the exec the
    // way a user-manager refusal does; the fallback is the plain spawn
    armNativeSpawnTestSeam({ scope: true, scopeRefused: true });
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = conn(f);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const entry = entryOf(f);
      // the retry keeps pid identity — handle, registry pid and the
      // live worker are one, in the spawner's own cgroup (no wrap)
      assert.equal(handlePid(f, entry), info.pid);
      await until(() => pidAlive(info.pid!));
      assert.equal(cgroupOf(info.pid!), cgroupOf(process.pid));
      assert.equal((await c.status(entry.agentId)).state, 'running');
      assert.match(
        readFileSync(String(entry.stderrLog), 'utf8'),
        /refused the scope — respawned without the wrap/
      );
      await c.stop(entry.agentId);
    } finally {
      armNativeSpawnTestSeam({});
      cleanup(f);
    }
  });
});

describe('tmux connector', () => {
  connectorContract({
    name: 'tmux',
    make: makeTmuxConnector,
    tmux: true,
    foreign: 'native',
    idRe: /^tmux-[0-9a-f]{8}$/,
    capabilities: { attach: true, respawn: true, supervisor: 'none' },
    entryChecks: (entry, info) => {
      assert.equal(entry.session, `bro-${info.id}`);
      // pane_pid carries the identity pin native's child pid has — a
      // recycled pid must not keep a dead session 'running' (bro-i5oq)
      assert.equal(
        entry.pidStart ?? null,
        typeof entry.pid === 'number' ? (procStat(entry.pid)?.start ?? null) : null
      );
    },
  });

  // Fleet occupancy uses OS process liveness; keep this Linux-only until
  // darwin process-inspection parity is proven (bro-0204b).
  test('a live native agent counts against tmux spawns — the cap is fleet-wide', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fixture(
      [
        { id: 'fx-1', status: 'open' },
        { id: 'fx-2', status: 'open' },
      ],
      undefined,
      { tmux: true }
    );
    try {
      const env = { ...f.env, fleet: { maxConcurrent: 1 } };
      const n = makeNativeConnector({ dir: f.main }, env);
      const first = await n.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const t = makeTmuxConnector({ dir: f.main }, env);
      await assert.rejects(
        t.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        /fleet cap reached — 1\/1 agent slots occupied/
      );
      await n.stop(first.id);
    } finally {
      cleanup(f);
    }
  });

  test('a missing pane pid stamps the work lease foreign — the TTL, not the spawner pid, backs it', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { tmux: true });
    const prevNoPane = process.env.TMUX_FAKE_NOPANE;
    process.env.TMUX_FAKE_NOPANE = '1';
    try {
      const c = makeTmuxConnector({ dir: f.main }, f.env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(info.state, 'running');
      // pidAlive:()=>false plays the spawner already gone — a local
      // stamp would read dead and free the key for a duplicate while
      // the pane still runs; a foreign holder is TTL-governed (spec:
      // a foreign-host pid is ignored until expiry)
      const lease = localLeaseStore(projectId(f.main), { pidAlive: () => false }).read('bead/fx-1');
      assert.ok(lease !== undefined);
      assert.notEqual(lease.holder.host, hostname());
      await c.stop(info.id);
    } finally {
      if (prevNoPane === undefined) delete process.env.TMUX_FAKE_NOPANE;
      else process.env.TMUX_FAKE_NOPANE = prevNoPane;
      cleanup(f);
    }
  });

  test('a failing tmux binary degrades list() and refuses spawn', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { tmux: true });
    try {
      // tmux that can't even report a version — the backend is down
      writeFileSync(join(f.binDir, 'tmux'), '#!/bin/sh\necho "tmux exploded" >&2\nexit 1\n');
      const c = makeTmuxConnector({ dir: f.main }, f.env);
      const l = await c.list();
      assert.deepEqual(l.agents, []);
      assert.match(l.degraded ?? '', /tmux exploded/);
      await assert.rejects(c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')), /tmux unavailable/);
      assert.equal(f.dbRows()[0]!.status, 'open');
    } finally {
      cleanup(f);
    }
  });
});

describe('docker connector', () => {
  connectorContract({
    name: 'docker',
    make: makeDockerConnector,
    docker: true,
    foreign: 'native',
    idRe: /^docker-[0-9a-f]{8}$/,
    capabilities: { attach: false, respawn: true, supervisor: 'none' },
    entryChecks: (entry, info) => {
      assert.equal(entry.container, `bro-${info.id}`);
      assert.match(String(entry.containerId), /^fakeid-/);
      assert.equal(typeof entry.pid, 'number');
    },
  });

  // Fleet occupancy uses OS process liveness; keep this Linux-only until
  // darwin process-inspection parity is proven (bro-0204b).
  test('a live native agent counts against docker spawns — the cap is fleet-wide', {
    skip: process.platform !== 'linux',
  }, async () => {
    const f = fixture(
      [
        { id: 'fx-1', status: 'open' },
        { id: 'fx-2', status: 'open' },
      ],
      undefined,
      { docker: true }
    );
    try {
      const env = { ...f.env, fleet: { maxConcurrent: 1 } };
      const n = makeNativeConnector({ dir: f.main }, env);
      const first = await n.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const d = makeDockerConnector({ dir: f.main }, env);
      await assert.rejects(
        d.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)')),
        /fleet cap reached — 1\/1 agent slots occupied/
      );
      await n.stop(first.id);
    } finally {
      cleanup(f);
    }
  });

  test('a remote daemon stamps the work lease foreign — the spawner exit frees nothing', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    const prevHost = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = 'tcp://daemon-remote:2375';
    try {
      const c = makeDockerConnector({ dir: f.main }, f.env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.equal(info.state, 'running');
      // the daemon's State.Pid names ITS host — no local probe sees it;
      // the lease must hold by TTL, not die with the spawner's own pid
      const lease = localLeaseStore(projectId(f.main), { pidAlive: () => false }).read('bead/fx-1');
      assert.ok(lease !== undefined);
      assert.notEqual(lease.holder.host, hostname());
      await c.stop(info.id);
    } finally {
      if (prevHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = prevHost;
      cleanup(f);
    }
  });

  test('a local daemon binds the work lease to the container pid', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    const prevHost = process.env.DOCKER_HOST;
    const prevCtx = process.env.DOCKER_CONTEXT;
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_CONTEXT;
    try {
      const c = makeDockerConnector({ dir: f.main }, f.env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const lease = localLeaseStore(projectId(f.main)).read('bead/fx-1');
      assert.ok(lease !== undefined);
      assert.equal(lease.holder.host, hostname());
      assert.equal(lease.holder.pid, info.pid);
      await c.stop(info.id);
    } finally {
      if (prevHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = prevHost;
      if (prevCtx === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = prevCtx;
      cleanup(f);
    }
  });

  test('a failing docker binary degrades list() and refuses spawn', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    try {
      // docker that can't even report a version — the daemon is down
      writeFileSync(join(f.binDir, 'docker'), '#!/bin/sh\necho "docker exploded" >&2\nexit 1\n');
      const c = makeDockerConnector({ dir: f.main }, f.env);
      const l = await c.list();
      assert.deepEqual(l.agents, []);
      assert.match(l.degraded ?? '', /docker exploded/);
      await assert.rejects(c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')), /docker unavailable/);
      assert.equal(f.dbRows()[0]!.status, 'open');
    } finally {
      cleanup(f);
    }
  });

  test('the worktree, git dir and store mount at their host paths; pins ride -e', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    try {
      // a linked worktree — the real spawn shape — puts .git OUTSIDE
      // the worktree, so the common dir needs its own mount
      const wt = join(f.root, 'wt-1');
      testGitSpawn(['-C', f.main, 'worktree', 'add', wt, '-b', 'wt-1'], {
        stdio: 'pipe',
      });
      const env: AgentConnectorEnv = {
        ...f.env,
        agents: { docker: { ...f.env.agents['docker'], runArgs: ['--network', 'host'] } },
      };
      const c = makeDockerConnector({ dir: wt }, env);
      const info = await c.spawn(SPEC(wt, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const db = JSON.parse(
        readFileSync(join(process.env.DOCKER_FAKE_HOME!, 'containers.json'), 'utf8')
      ) as Record<string, { argv: string[]; image: string }>;
      const argv = db[`bro-${info.id}`]!.argv;
      const mounts = argv.flatMap((a, i) => (a === '-v' ? [argv[i + 1]!] : []));
      // mounts emit source:target — the TARGET is the path the worker
      // reads (env pins carry spec values); the source may realpath
      // away on symlinked tmpdirs (macOS /var → /private/var)
      for (const m of [wt, join(f.main, '.git'), f.beadsDir]) {
        const hostPath = realpathSync(m);
        assert.ok(
          mounts.some(v => v.endsWith(`:${m}`) || v.endsWith(`:${hostPath}`)),
          `missing mount target ${m} (or ${hostPath}) in ${mounts.join(',')}`
        );
      }
      // identity pins are -e args; the ambient env file is consumed and gone
      assert.ok(argv.includes(`BRO_BEAD_ID=fx-1`), argv.join(' '));
      assert.ok(argv.includes(`BRO_AGENT_ID=${info.id}`), argv.join(' '));
      assert.ok(
        argv.some(a => a.endsWith(`${info.id}.prompt.md`)),
        argv.join(' ')
      );
      assert.ok(argv.includes(`BRO_SESSION_ID=${info.id}`), argv.join(' '));
      assert.ok(argv.includes('--env-file'), argv.join(' '));
      assert.ok(!existsSync(join(f.main, '.git', 'bro', 'agents', `${info.id}.env`)));
      // the configured image and the operator runArgs rode the same run
      assert.equal(db[`bro-${info.id}`]!.image, 'img:test');
      const net = argv.indexOf('--network');
      assert.notEqual(net, -1);
      assert.equal(argv[net + 1], 'host');
      // host uid:gid is the default container user — bind-mounted
      // writes stay host-owned
      if (typeof process.getuid === 'function') {
        const u = argv.indexOf('--user');
        assert.notEqual(u, -1);
        assert.equal(argv[u + 1], `${process.getuid()}:${process.getgid!()}`);
      }
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a caller TMPDIR in spec.env reaches the container — docker pins no replacement', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    try {
      const c = makeDockerConnector({ dir: f.main }, f.env);
      // docker injects no workerTmpDir pin (a container's /tmp is not
      // the host's), so an explicit caller value must pass like any
      // other spec.env key — silently dropping it loses the operator's
      // scratch-dir choice for nothing (spec bro-v96mp review)
      const info = await c.spawn({
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', process.env.TMPDIR ?? 'UNSET')"
        ),
        env: { TMPDIR: '/custom-scratch' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), '/custom-scratch');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('operator runArgs cannot shadow the contract name/workdir', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    try {
      const env: AgentConnectorEnv = {
        ...f.env,
        agents: {
          docker: {
            ...f.env.agents['docker'],
            runArgs: ['--name', 'evil', '--workdir', '/tmp'],
          },
        },
      };
      const c = makeDockerConnector({ dir: f.main }, env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const db = JSON.parse(
        readFileSync(join(process.env.DOCKER_FAKE_HOME!, 'containers.json'), 'utf8')
      ) as Record<string, { argv: string[] }>;
      // last-wins puts OUR --name/--workdir last — the contract holds
      assert.ok(db[`bro-${info.id}`], 'container must be named by the contract');
      assert.equal(db['evil'], undefined);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('strict scope rejects env-passing runArgs — the allowlist owns the container env', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { docker: true });
    try {
      const env: AgentConnectorEnv = {
        ...f.env,
        agents: {
          docker: {
            ...f.env.agents['docker'],
            strictEnv: true,
            envAllowlist: ['PATH'],
            runArgs: [
              '--env',
              'SENTRY_TOKEN=leak',
              '--env-file',
              '/tmp/leak.env',
              '--memory',
              '1g',
            ],
          },
        },
      };
      const c = makeDockerConnector({ dir: f.main }, env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const db = JSON.parse(
        readFileSync(join(process.env.DOCKER_FAKE_HOME!, 'containers.json'), 'utf8')
      ) as Record<string, { argv: string[] }>;
      const argv = db[`bro-${info.id}`]!.argv;
      // the operator's env flags AND their operands are gone — bro's own
      // allowlist-filtered --env-file is the only one left on the argv
      assert.ok(!argv.includes('--env'));
      assert.ok(!argv.includes('SENTRY_TOKEN=leak'));
      assert.ok(!argv.includes('/tmp/leak.env'));
      assert.equal(argv.filter(a => a === '--env-file').length, 1);
      // non-env runArgs still ride
      assert.ok(argv.includes('--memory'), 'non-env runArgs must survive');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a docker run failure releases the session reservation — the next spawn fits', async () => {
    const f = fixture(
      [
        { id: 'fx-1', status: 'open' },
        { id: 'fx-2', status: 'open' },
      ],
      undefined,
      { docker: true }
    );
    const lockDir = mkdtempSync(join(tmpdir(), 'bro-devin-locks-'));
    const reservationsDir = mkdtempSync(join(tmpdir(), 'bro-devin-resv-'));
    // no live sessions; cap 1 — a leaked reservation would fill it
    const env: AgentConnectorEnv = {
      ...f.env,
      agents: {
        docker: { ...f.env.agents['docker'], sessionKind: 'devin' },
        devin: { maxSessions: 1, lockDir, reservationsDir },
      },
    };
    try {
      const c = makeDockerConnector({ dir: f.main }, env);
      writeFileSync(join(process.env.DOCKER_FAKE_HOME!, 'fail-next-run'), 'x');
      await assert.rejects(c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')), /docker run failed/);
      // had the reservation leaked, this spawn would hit the quota
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-2', 'setTimeout(() => {}, 30000)'));
      await c.stop(info.id);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
      rmSync(reservationsDir, { recursive: true, force: true });
      cleanup(f);
    }
  });

  test('dockerImageFor — image knob > devcontainer image > content-hash build', () => {
    const f = fixture([], undefined, { docker: true });
    try {
      const spec = SPEC(f.main, f.beadsDir, 'fx-1', 'x');
      // configured image wins over everything — no devcontainer needed
      assert.equal(dockerImageFor(spec, { image: 'img:mine' }), 'img:mine');
      // no image anywhere → config error naming the knob
      assert.throws(() => dockerImageFor(spec, {}), /agents\.docker\.image/);
      // devcontainer image — comments + trailing commas are legal JSONC
      const dcDir = join(f.main, '.devcontainer');
      mkdirSync(dcDir, { recursive: true });
      writeFileSync(join(dcDir, 'devcontainer.json'), '{ // comment\n"image": "img:dc", }\n');
      assert.equal(dockerImageFor(spec, {}), 'img:dc');
      // build.dockerfile — content-hash tag, built once via the fake
      writeFileSync(
        join(dcDir, 'devcontainer.json'),
        JSON.stringify({ build: { dockerfile: 'Dockerfile' } })
      );
      writeFileSync(join(dcDir, 'Dockerfile'), 'FROM scratch\n');
      const tag = dockerImageFor(spec, {});
      assert.match(tag, /^bro-dev-[0-9a-f]{12}$/);
      // every resolve builds — the tag namespaces content, docker's own
      // layer cache picks up build.context changes a hash can't see
      assert.equal(dockerImageFor(spec, {}), tag);
      const imgs = JSON.parse(
        readFileSync(join(process.env.DOCKER_FAKE_HOME!, 'images.json'), 'utf8')
      ) as string[];
      assert.deepEqual(
        imgs.filter(i => i === tag),
        [tag]
      );
      // compose-only is a named gap, never a silent fallback
      writeFileSync(
        join(dcDir, 'devcontainer.json'),
        JSON.stringify({ dockerComposeFile: 'compose.yml' })
      );
      assert.throws(() => dockerImageFor(spec, {}), /dockerComposeFile/);
      // a missing dockerfile names the file, not the image knob
      writeFileSync(
        join(dcDir, 'devcontainer.json'),
        JSON.stringify({ build: { dockerfile: 'gone.Dockerfile' } })
      );
      assert.throws(() => dockerImageFor(spec, {}), /gone\.Dockerfile does not exist/);
    } finally {
      cleanup(f);
    }
  });

  test('jsoncToJson — comments and trailing commas out, string literals untouched', () => {
    const src = `{
      // line comment with "quotes"
      "image": "img://weird/x", /* block ; " */
      "a": ["x",],
      "s": "not a comment // nor /* this */",
    }`;
    assert.deepEqual(JSON.parse(jsoncToJson(src)), {
      image: 'img://weird/x',
      a: ['x'],
      s: 'not a comment // nor /* this */',
    });
    // a trailing comma whose `}` hides behind a comment still drops —
    // the lookahead walks comments, not just whitespace
    assert.deepEqual(JSON.parse(jsoncToJson('{ "a": 1, /* trailing */ }')), { a: 1 });
    assert.deepEqual(JSON.parse(jsoncToJson('{ "b": 2, // trailing\n}')), { b: 2 });
  });
});

describe('eachAgentConnector', () => {
  // registers LAST — the registry is module-global, so a throwing factory
  // would break connector-resolution probes in earlier tests
  test('a throwing factory degrades to a note; without the callback it still throws', () => {
    registerAgentConnector('explody', () => {
      throw new Error('backend exploded');
    });
    const notes: string[] = [];
    const conns = eachAgentConnector({ dir: '/x' }, { agents: {}, connectors: {} }, (name, err) =>
      notes.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
    );
    assert.deepEqual(
      conns.map(c => c.name),
      ['native', 'tmux', 'herdr', 'gascity', 'docker', 'copilot', 'devin']
    );
    assert.deepEqual(notes, ['explody: backend exploded']);
    assert.throws(
      () => eachAgentConnector({ dir: '/x' }, { agents: {}, connectors: {} }),
      /backend exploded/
    );
  });
});

describe('unregisterAgentConnector', () => {
  test('built-ins refuse removal; unknown names are a no-op', () => {
    const before = agentConnectorNames();
    // warns + skips — a misnamed fixture cleanup must not take 'native' down
    unregisterAgentConnector('native');
    unregisterAgentConnector('never-registered');
    assert.deepEqual(agentConnectorNames(), before);
  });

  test('a disposer drops only the entry its registration added', () => {
    const dispose = registerAgentConnector('pin-dup', makeNativeConnector);
    // a duplicate registration is skipped and hands back no disposer —
    // the loser's cleanup cannot remove the entry that won the name
    assert.equal(registerAgentConnector('pin-dup', makeTmuxConnector), undefined);
    dispose!();
    assert.ok(!agentConnectorNames().includes('pin-dup'));
    assert.ok(agentConnectorNames().includes('native'));
  });
});

describe('loadAgentEnv', () => {
  test('reads agents + connectors + loop sections from bro.config.json', () => {
    const { root, main } = initRepo('bro-agenv-');
    try {
      writeFileSync(
        join(main, 'bro.config.json'),
        JSON.stringify({
          agents: { native: { command: 'x' } },
          connectors: { agents: 'native' },
          loop: { agent: 'devin -p' },
        })
      );
      const env = loadAgentEnv(main);
      assert.equal(env.agents['native']!.command, 'x');
      assert.equal(env.connectors['agents'], 'native');
      assert.equal(env.loop?.agent, 'devin -p');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// the taxonomy reads (bro-7xgk.3): the snapshot is the registry rendered
// as a budget picture — fail-closed liveness, spawn hour-buckets, and the
// resets/causes the death ladder recorded. NOW is fixed so the hour
// buckets and the 60-minute window are deterministic.
describe('budgetSnapshot', () => {
  const NOW = Date.parse('2026-10-05T14:30:00Z');
  const ENV: AgentConnectorEnv = { agents: {}, connectors: {} };
  const agentsHomeOf = (main: string) => join(main, '.git', 'bro', 'agents');

  test('empty registry → zeroed local-estimate that names its limits', () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const snap = budgetSnapshot(main, agentsHomeOf(main), {}, ENV, NOW);
      assert.equal(snap.basis, 'local-estimate');
      assert.deepEqual(snap.limits, [...BUDGET_LIMITS]);
      assert.ok(snap.limits.length >= 3);
      assert.equal(snap.entries, 0);
      assert.equal(snap.live, 0);
      assert.equal(snap.blocked, 0);
      assert.equal(snap.spawnedLastHour, 0);
      assert.deepEqual(snap.spawnedPerHour, []);
      assert.deepEqual(snap.resets, []);
      assert.deepEqual(snap.causes, []);
      assert.equal(snap.maxConcurrent, DEFAULT_CONFIG.fleet.maxConcurrent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('live count, hour buckets, resets and causes ride the registry', () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const registry: Record<string, AgentRegistryEntry> = {
        // pid: process.pid — a verifiably-live agent without a spawn
        'step-live': {
          agentId: 'native-1',
          backend: 'native',
          spawnedAt: '2026-10-05T14:10:00Z',
          pid: process.pid,
        },
        // a budget wall still holding — the reset is in the future
        'step-wall': {
          agentId: 'native-2',
          backend: 'native',
          spawnedAt: '2026-10-05T14:20:00Z',
          exitStatus: 1,
          cause: 'rate_limited',
          resetAt: '2026-10-05T15:00:00Z',
        },
        // a plain crash — a cause, no reset, no block
        'step-old': {
          agentId: 'native-3',
          backend: 'native',
          spawnedAt: '2026-10-05T12:40:00Z',
          exitStatus: 1,
          cause: 'crash',
        },
        // a rate-limit whose reset already passed — history, not a block
        'step-past': {
          agentId: 'native-4',
          backend: 'native',
          spawnedAt: '2026-10-05T11:05:00Z',
          exitStatus: 1,
          cause: 'rate_limited',
          resetAt: '2026-10-05T12:00:00Z',
        },
      };
      const snap = budgetSnapshot(main, agentsHomeOf(main), registry, ENV, NOW);
      assert.equal(snap.entries, 4);
      assert.equal(snap.live, 1);
      assert.equal(snap.blocked, 1);
      assert.equal(snap.spawnedLastHour, 2); // 14:10 + 14:20 — the window excludes the rest
      assert.deepEqual(snap.spawnedPerHour, [
        { hour: '2026-10-05T11:00:00.000Z', count: 1 },
        { hour: '2026-10-05T12:00:00.000Z', count: 1 },
        { hour: '2026-10-05T14:00:00.000Z', count: 2 },
      ]);
      assert.deepEqual(
        snap.resets.map(r => [r.step, r.cause, r.resetAt, r.holding]),
        [
          ['step-wall', 'rate_limited', '2026-10-05T15:00:00Z', true],
          ['step-past', 'rate_limited', '2026-10-05T12:00:00Z', false],
        ]
      );
      assert.deepEqual(
        snap.causes.map(c => [c.step, c.backend, c.cause]),
        [
          ['step-wall', 'native', 'rate_limited'],
          ['step-old', 'native', 'crash'],
          ['step-past', 'native', 'rate_limited'],
        ]
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an unharvested death classifies during the walk — .exit + log tail', () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const home = agentsHomeOf(main);
      mkdirSync(home, { recursive: true });
      const log = join(home, 'native-9.log');
      writeFileSync(join(home, 'native-9.exit'), '1');
      // an absolute reset far in the future — the block holds at any real now
      writeFileSync(log, 'boom\nReached free model rate limit — resets at 2999-01-01T00:00:00Z\n');
      const registry: Record<string, AgentRegistryEntry> = {
        'step-x': {
          agentId: 'native-9',
          backend: 'native',
          spawnedAt: '2026-10-05T14:00:00Z',
          log,
        },
      };
      const snap = budgetSnapshot(main, home, registry, ENV, NOW);
      assert.equal(snap.causes.length, 1);
      assert.equal(snap.causes[0]!.cause, 'rate_limited');
      assert.equal(snap.blocked, 1);
      // devin free-tier wall parks 10min of grace past the stamp
      assert.equal(snap.resets[0]!.resetAt, '2999-01-01T00:10:00.000Z');
      assert.equal(snap.resets[0]!.holding, true);
      // the harvest landed on the entry object, not just the report
      assert.equal(registry['step-x']!.cause, 'rate_limited');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an instant rate death escalates the recorded hold — streak rides the registry (bro-9eeld)', () => {
    const { root, main } = initRepo('bro-ratedeath-');
    try {
      const home = agentsHomeOf(main);
      mkdirSync(home, { recursive: true });
      const spawnedAt = '2026-10-27T18:05:33Z';
      // the .exit mtime is the honest death stamp — 11s after spawn,
      // inside the instant-death window
      const died = new Date(Date.parse(spawnedAt) + 11_000);
      const dead = (id: string, at: Date, runId?: string): AgentRegistryEntry => {
        const f = join(home, agentExitFileName(id, runId));
        writeFileSync(f, '1');
        utimesSync(f, at, at);
        const log = join(home, `${id}${runId === undefined ? '' : `.${runId}`}.log`);
        // a RELATIVE reset — the classified deadline anchors to the
        // .exit mtime, never to whenever the walk read the tail; an
        // absolute ISO mark could not tell the two clocks apart
        // a generic wall — 'Reached free model rate limit' would add the
        // Devin grace beat and blur the streak arithmetic under test
        writeFileSync(log, 'boom\nrate limit — try again in 10 minutes\n');
        return { agentId: id, backend: 'native', spawnedAt, log, runId };
      };
      // a fresh step, and a step whose first instant death is already
      // harvested before its respawn dies the same way
      patchAgentRegistry(main, 'step-first', dead('native-a1', died));
      patchAgentRegistry(main, 'step-second', dead('native-a2', died, 'r1'));
      assert.equal(budgetSnapshot(main, home, readAgentRegistry(main), ENV, NOW).blocked, 2);
      assert.equal(readAgentRegistry(main)['step-second']!.rateStreak, 1);
      // the respawn re-stamps spawnedAt + runId and clears the death
      // fields — the streak survives the registry merge as step history
      const spawned2 = '2026-10-27T19:05:33Z';
      const died2 = new Date(Date.parse(spawned2) + 11_000);
      patchAgentRegistry(main, 'step-second', {
        ...dead('native-a2', died2, 'r2'),
        spawnedAt: spawned2,
        exitStatus: undefined,
        cause: undefined,
        resetAt: undefined,
      });
      const snap = budgetSnapshot(main, home, readAgentRegistry(main), ENV, NOW);
      assert.equal(snap.blocked, 2);
      const first = readAgentRegistry(main)['step-first']!;
      const second = readAgentRegistry(main)['step-second']!;
      // the recorded hold is the exit-anchored reported mark PLUS the
      // streak-scaled wait — 30s on the first instant death, 60s on the
      // consecutive one; a read-time-anchored classifier lands nowhere
      // near these values
      const reported1 = died.getTime() + 10 * 60_000 + 90_000;
      const reported2 = died2.getTime() + 10 * 60_000 + 90_000;
      assert.equal(first.cause, 'rate_limited');
      assert.equal(first.resetAt, new Date(reported1 + 30_000).toISOString());
      assert.equal(first.rateStreak, 1);
      assert.equal(second.resetAt, new Date(reported2 + 60_000).toISOString());
      assert.equal(second.rateStreak, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an unharvested death on an unknown backend frees the slot and classifies', () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const home = agentsHomeOf(main);
      mkdirSync(home, { recursive: true });
      // a backend this build doesn't know occupies whenever exitStatus
      // is absent — harvesting first turns the .exit into a proven
      // death: no slot held, and the cause lands in the section
      const dead = (id: string, tail: string): AgentRegistryEntry => {
        writeFileSync(join(home, `${id}.exit`), '1');
        const log = join(home, `${id}.log`);
        writeFileSync(log, tail);
        return {
          agentId: id,
          backend: 'gone-plugin',
          spawnedAt: '2026-10-05T14:00:00Z',
          log,
        };
      };
      const registry: Record<string, AgentRegistryEntry> = {
        'step-wall': dead(
          'x-1',
          'boom\nReached free model rate limit — resets at 2999-01-01T00:00:00Z\n'
        ),
        // a wall with no reported reset — the block holds anyway
        'step-noreset': dead('x-2', 'boom\n429 too many requests\n'),
      };
      assert.equal(fleetOccupancy(main, home, registry, ENV), 0);
      const snap = budgetSnapshot(main, home, registry, ENV, NOW);
      assert.equal(snap.live, 0);
      assert.equal(snap.blocked, 2);
      assert.deepEqual(
        snap.causes.map(c => [c.step, c.cause]),
        [
          ['step-wall', 'rate_limited'],
          ['step-noreset', 'rate_limited'],
        ]
      );
      assert.deepEqual(
        snap.resets.map(r => [r.step, r.resetAt, r.holding]),
        // devin free-tier wall parks 10min of grace past the stamp
        [['step-wall', '2999-01-01T00:10:00.000Z', true]]
      );
      assert.equal(registry['step-wall']!.cause, 'rate_limited');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a respawn mid-walk suppresses the old run's classification", () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const home = agentsHomeOf(main);
      mkdirSync(home, { recursive: true });
      const log = join(home, 'native-9.log');
      writeFileSync(join(home, 'native-9.exit'), '1');
      writeFileSync(log, 'boom\nReached free model rate limit — resets at 2999-01-01T00:00:00Z\n');
      // the on-disk row is a NEWER generation — native-9 exited and a
      // respawn owned the step before the walk's tail reads landed;
      // the old run's wall must not classify onto or from it
      patchAgentRegistry(main, 'step-x', {
        agentId: 'native-10',
        backend: 'native',
        spawnedAt: '2026-10-05T15:00:00Z',
      });
      const registry: Record<string, AgentRegistryEntry> = {
        'step-x': {
          agentId: 'native-9',
          backend: 'native',
          spawnedAt: '2026-10-05T14:00:00Z',
          log,
        },
      };
      const snap = budgetSnapshot(main, home, registry, ENV, NOW);
      assert.equal(snap.blocked, 0);
      assert.equal(registry['step-x']!.cause, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an unparseable spawnedAt skips the histogram but keeps the row', () => {
    const { root, main } = initRepo('bro-budget-');
    try {
      const registry: Record<string, AgentRegistryEntry> = {
        'step-x': { agentId: 'native-1', backend: 'native', spawnedAt: 'not a date' },
      };
      const snap = budgetSnapshot(main, agentsHomeOf(main), registry, ENV, NOW);
      assert.equal(snap.entries, 1);
      assert.equal(snap.spawnedLastHour, 0);
      assert.deepEqual(snap.spawnedPerHour, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('budgetLines', () => {
  const snap = (over: Partial<BudgetSnapshot> = {}): BudgetSnapshot => ({
    basis: 'local-estimate',
    limits: [...BUDGET_LIMITS],
    entries: 0,
    live: 0,
    blocked: 0,
    maxConcurrent: 3,
    spawnedLastHour: 0,
    spawnedPerHour: [],
    resets: [],
    causes: [],
    ...over,
  });

  test('renders live/spawned and always carries the limits line', () => {
    const lines = budgetLines(snap({ live: 2, blocked: 1, spawnedLastHour: 5 }));
    assert.match(lines[0]!, /live\s+2\/3 agent slots · 1 blocked/);
    assert.match(lines[1]!, /spawned\s+5 in the last hour/);
    assert.match(lines.at(-1)!, /limits\s+.*registry agents only/);
  });

  test('uncapped cap renders without a ceiling; resets and causes list entries', () => {
    const lines = budgetLines(
      snap({
        maxConcurrent: 0,
        resets: [
          { step: 'a', agent: 'native-1', cause: 'rate_limited', resetAt: 't1', holding: true },
        ],
        causes: [{ step: 'b', agent: 'native-2', backend: 'native', cause: 'crash' }],
      })
    );
    assert.match(lines[0]!, /live\s+0 \(uncapped\) agent slots/);
    assert.match(lines.join('\n'), /resets\s+a rate_limited til t1 \(holding\)/);
    assert.match(lines.join('\n'), /causes\s+b: crash/);
  });
});

// --- provider resolution (spec bro-5hx1.1) -------------------------------------

describe('resolveSpawnProvider', () => {
  const providers = {
    kilo: { type: 'acp', command: 'kilo --acp', model: 'jev' },
    local: { type: 'cli', command: 'devin -p', model: 'devin-1' },
    zen: {
      type: 'cli',
      command: 'opencode run --model {model} -f {promptFile}',
      model: 'zen/free',
    },
    'zen-unpinned': { type: 'cli', command: 'opencode run --model {model} -f {promptFile}' },
    typesafe: {
      type: 'api',
      baseUrl: 'https://api.typesafe.ai',
      apiKeyEnv: 'K',
      models: { ['jev']: 'systemone' },
    },
    'backend-p': { type: 'cli', command: 'backend-cli {promptFile}' },
  } as const;
  const env: AgentConnectorEnv = {
    agents: { native: { command: 'node {promptFile}', provider: 'backend-p' } },
    connectors: {},
    providers,
  };

  test('no provider named anywhere → legacy template, a model pin only', async () => {
    const bare: AgentConnectorEnv = { agents: {}, connectors: {} };
    assert.deepEqual(await resolveSpawnProvider(bare, 'native', {}), { model: undefined });
    assert.deepEqual(await resolveSpawnProvider(bare, 'native', { model: 'm1' }), { model: 'm1' });
  });

  test('agents.<backend>.provider names the entry when nothing explicit', async () => {
    const pick = await resolveSpawnProvider(env, 'native', {});
    assert.equal(pick.provider, 'backend-p');
    assert.deepEqual(pick.worker, { kind: 'template', command: 'backend-cli {promptFile}' });
  });

  test('an explicit provider beats the backend knob; unknown names classify by origin', async () => {
    const pick = await resolveSpawnProvider(env, 'native', { provider: 'local' }, 'flag');
    assert.equal(pick.provider, 'local');
    // a flag's typo is caller input
    await assert.rejects(
      resolveSpawnProvider(env, 'native', { provider: 'nope' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError && e.kind === 'input' && /providers\.nope/.test(e.message)
    );
    // the same name written in config is a config error
    await assert.rejects(
      resolveSpawnProvider({ ...env, agents: { native: { provider: 'nope' } } }, 'native', {}),
      (e: unknown) => e instanceof SpawnError && e.kind === 'config'
    );
  });

  test('a non-spawnable kind is a surface error — even when a flag named it', async () => {
    await assert.rejects(
      resolveSpawnProvider(env, 'native', { provider: 'typesafe' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'config' &&
        /providers\.typesafe \(type 'api'\) has no spawn surface/.test(e.message)
    );
  });

  test('cli resolves to a template worker carrying the entry command', async () => {
    const pick = await resolveSpawnProvider(env, 'native', { provider: 'local' }, 'flag');
    assert.deepEqual(pick.worker, { kind: 'template', command: 'devin -p' });
    assert.equal(pick.model, 'devin-1');
  });

  test('acp resolves to an argv worker — `bro acp-worker` slots, never a shell string', async () => {
    const pick = await resolveSpawnProvider(
      env,
      'native',
      { provider: 'kilo', model: 'qwen3-coder', autoApprove: true },
      'flag'
    );
    assert.equal(pick.provider, 'kilo');
    assert.equal(pick.model, 'qwen3-coder');
    assert.equal(pick.worker?.kind, 'argv');
    const argv = pick.worker?.kind === 'argv' ? pick.worker.argv : [];
    const i = argv.indexOf('acp-worker');
    assert.ok(i > 0, `argv: ${argv.join(' ')}`);
    assert.deepEqual(argv.slice(i + 1), [
      '--command',
      'kilo --acp',
      '--model',
      'qwen3-coder',
      '--auto-approve',
    ]);
    assert.equal(pick.worker?.kind === 'argv' ? pick.worker.cliName : undefined, 'kilo');
  });

  test('acp mcpServers ride the worker payload, never argv — env credentials stay off ps', async () => {
    const servers = [
      {
        type: 'stdio',
        name: 'bro',
        command: 'bro',
        args: ['mcp'],
        env: [{ name: 'BRO_KEY', value: 'sk-secret' }],
      },
    ];
    const pick = await resolveSpawnProvider(
      {
        ...env,
        providers: { kilo: { type: 'acp', command: 'kilo --acp', mcpServers: servers } },
      },
      'native',
      { provider: 'kilo' },
      'flag'
    );
    assert.equal(pick.worker?.kind, 'argv');
    const worker = pick.worker?.kind === 'argv' ? pick.worker : undefined;
    assert.deepEqual(worker?.mcpServers, servers);
    assert.ok(
      !worker?.argv.some(a => a.includes('sk-secret') || a === '--mcp-servers'),
      `argv leaked descriptors: ${worker?.argv.join(' ')}`
    );
  });

  test('a route candidate resolution failure names the class and provider as config', async () => {
    await assert.rejects(
      resolveSpawnRoute(
        env,
        'native',
        {
          class: 'free',
          chain: [{ provider: 'local' }, { provider: 'missing' }],
          onWall: 'fallthrough',
          provider: 'local',
        },
        {}
      ),
      (err: unknown) =>
        err instanceof SpawnError &&
        err.kind === 'config' &&
        /fleet\.routing\.free provider "missing"/.test(err.message)
    );
  });

  test('a route candidate preserves an input error kind', async () => {
    await assert.rejects(
      resolveSpawnRoute(
        env,
        'native',
        {
          class: 'free',
          chain: [{ provider: 'missing' }],
          onWall: 'fallthrough',
          provider: 'missing',
        },
        {},
        'flag'
      ),
      (err: unknown) =>
        err instanceof SpawnError &&
        err.kind === 'input' &&
        /fleet\.routing\.free provider "missing"/.test(err.message)
    );
  });

  test('a model selection applies to the chain head, not fallback provider pins', async () => {
    const routeEnv: AgentConnectorEnv = {
      ...env,
      providers: {
        A: { type: 'cli', command: 'node {promptFile} --model {model}', model: 'a-default' },
        B: { type: 'cli', command: 'node {promptFile} --model {model}', model: 'b-default' },
        C: { type: 'cli', command: 'node {promptFile} --model {model}', model: 'c-default' },
      },
    };
    const resolved: ResolvedClass = {
      class: 'free',
      chain: [{ provider: 'A', model: 'a1' }, { provider: 'B' }, { provider: 'C', model: 'c1' }],
      onWall: 'fallthrough',
      provider: 'A',
      model: 'a1',
    };
    const route = await resolveSpawnRoute(routeEnv, 'native', resolved, { model: 'x' });
    assert.deepEqual(
      route.candidates.map(candidate => candidate.model),
      ['x', 'b-default', 'c1']
    );
  });

  test('cli {model} placeholder wires the resolved model into the worker command', async () => {
    const pin = await resolveSpawnProvider(env, 'native', { provider: 'zen' }, 'flag');
    assert.equal(pin.model, 'zen/free');
    assert.deepEqual(pin.worker, {
      kind: 'template',
      command: "opencode run --model 'zen/free' -f {promptFile}",
    });
    const over = await resolveSpawnProvider(
      env,
      'native',
      { provider: 'zen', model: 'zen/pro' },
      'flag'
    );
    assert.equal(over.model, 'zen/pro');
    assert.deepEqual(over.worker, {
      kind: 'template',
      command: "opencode run --model 'zen/pro' -f {promptFile}",
    });
  });

  test('brouter: a bare --model resolves its declared provider when none is named', async () => {
    const env2: AgentConnectorEnv = {
      agents: { native: { command: 'node {promptFile}' } },
      connectors: {},
      providers,
      brouter: { models: { 'swe-2-medium': [{ provider: 'zen' }] } },
    };
    const pick = await resolveSpawnProvider(env2, 'native', { model: 'swe-2-medium' }, 'flag');
    assert.equal(pick.provider, 'zen');
    assert.equal(pick.model, 'swe-2-medium');
    assert.deepEqual(pick.worker, {
      kind: 'template',
      command: "opencode run --model 'swe-2-medium' -f {promptFile}",
    });
  });

  test('brouter: an alias carries its upstream model into the worker and provenance', async () => {
    const env2: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { cheap: [{ provider: 'zen', model: 'zen/pro' }] } },
    };
    const pick = await resolveSpawnProvider(env2, 'native', { model: 'cheap' }, 'flag');
    assert.equal(pick.provider, 'zen');
    assert.equal(pick.model, 'zen/pro');
    assert.deepEqual(pick.worker, {
      kind: 'template',
      command: "opencode run --model 'zen/pro' -f {promptFile}",
    });
  });

  test('brouter: explicit providers and empty/unresolved registries keep the label path', async () => {
    // explicit provider wins — the registry is never consulted: the
    // override lands on 'local' (which can't honor it) rather than
    // routing to the declared 'kilo'
    const env2: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { 'zen/pro': [{ provider: 'kilo' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(env2, 'native', { provider: 'local', model: 'zen/pro' }, 'flag'),
      (e: unknown) => e instanceof SpawnError && /cannot honor model 'zen\/pro'/.test(e.message)
    );
    // unresolved models stay a provenance label
    assert.deepEqual(await resolveSpawnProvider(env2, 'native', { model: 'ghost' }, 'flag'), {
      model: 'ghost',
    });
    // empty models map = registry off
    const off: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: {} },
    };
    assert.deepEqual(await resolveSpawnProvider(off, 'native', { model: 'zen/pro' }, 'flag'), {
      model: 'zen/pro',
    });
    // no brouter at all = off
    const none: AgentConnectorEnv = { agents: {}, connectors: {}, providers };
    assert.deepEqual(await resolveSpawnProvider(none, 'native', { model: 'zen/pro' }, 'flag'), {
      model: 'zen/pro',
    });
  });

  test('brouter: a declared route to an unknown or non-spawnable provider is a config error', async () => {
    const env2: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { x: [{ provider: 'nope' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(env2, 'native', { model: 'x' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError && e.kind === 'config' && /brouter\.models\.x/.test(e.message)
    );
    const env3: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { x: [{ provider: 'typesafe' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(env3, 'native', { model: 'x' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError && e.kind === 'config' && /no spawn surface/.test(e.message)
    );
  });

  test('brouter: a refusal is config only when the model came from an explicit declared model', async () => {
    // 'local' pins devin-1 in a command with no {model} placeholder —
    // a route pinning another model can never reach the worker
    const configured: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { cheap: [{ provider: 'local', model: 'devin-2' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(configured, 'native', { model: 'cheap' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'config' &&
        /cannot honor model 'devin-2'.*\{model\} placeholder/.test(e.message)
    );
    // a provider-only declaration routes the caller's own id — the model
    // was named by the caller, so the refusal stays 'input'
    const declared: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { cheap: [{ provider: 'local' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(declared, 'native', { model: 'cheap' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'input' &&
        /cannot honor model 'cheap'/.test(e.message)
    );
    // a qualified id is the caller's string too — source 1 wins over the
    // declaration, and the refusal stays 'input'
    const qualified: AgentConnectorEnv = {
      agents: {},
      connectors: {},
      providers,
      brouter: { models: { cheap: [{ provider: 'local', model: 'devin-2' }] } },
    };
    await assert.rejects(
      resolveSpawnProvider(qualified, 'native', { model: 'local/m2' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError && e.kind === 'input' && /cannot honor model 'm2'/.test(e.message)
    );
  });

  test('cli override a verbatim command cannot consume is a loud error — never a relabel', async () => {
    // 'local' pins devin-1 in a command with no {model}: reporting 'm2'
    // while devin-1 runs would be provenance the worker never ran
    await assert.rejects(
      resolveSpawnProvider(env, 'native', { provider: 'local', model: 'm2' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'input' &&
        /cannot honor model 'm2'.*\{model\} placeholder/.test(e.message)
    );
    // an override matching the pin reports truthfully — verbatim is fine
    const same = await resolveSpawnProvider(
      env,
      'native',
      { provider: 'local', model: 'devin-1' },
      'flag'
    );
    assert.equal(same.model, 'devin-1');
    assert.deepEqual(same.worker, { kind: 'template', command: 'devin -p' });
    // a {model} placeholder with no model to resolve is a config bug
    await assert.rejects(
      resolveSpawnProvider(env, 'native', { provider: 'zen-unpinned' }, 'flag'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'config' &&
        /uses \{model\} but pins no default model/.test(e.message)
    );
  });

  test('model precedence — explicit pin > profile merge > entry pin', async () => {
    const pinned = await resolveSpawnProvider(env, 'native', { provider: 'kilo' }, 'flag');
    assert.equal(pinned.model, 'jev'); // the entry's own pin
    const over = await resolveSpawnProvider(
      env,
      'native',
      { provider: 'kilo', model: 'm2' },
      'flag'
    );
    assert.equal(over.model, 'm2');
  });
});

/** The raw-template lane's provider resolution — the entry the spawned
 *  command launches, read through the SAME shell grammar the session
 *  planes count starts on. First-token-only reading resolved 'sh' for
 *  `sh -c 'devin …'` and skipped the provider cap entirely while the
 *  plane counted the nested devin start (greptile PR #1094). */
describe('providerForSpawnedCommand', () => {
  const envOf = (
    providers: AgentConnectorEnv['providers'],
    providerCaps: Record<string, number>
  ): AgentConnectorEnv => ({
    agents: {},
    connectors: {},
    providers,
    fleet: { maxConcurrent: 0, providerCaps },
  });
  const cli = (command: string) => ({ type: 'cli' as const, command });

  test('a shell-wrapped template resolves the cli it runs', () => {
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, "sh -c 'devin -p /tmp/p.md'"), 'prov');
    assert.equal(providerForSpawnedCommand(env, 'bash -c "devin acp"'), 'prov');
    assert.equal(providerForSpawnedCommand(env, "bash -lc 'devin -p /tmp/p.md'"), 'prov');
  });

  test('assignments and wrappers still reach the launched cli', () => {
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    for (const command of [
      'devin -p x',
      'FOO=1 devin -p x',
      'env F=1 devin -p x',
      'env -i devin -p x',
      'nice -n 5 devin -p x',
      'timeout 30 devin -p x',
      'nohup devin -p x',
      'sudo -u root devin -p x',
    ]) {
      assert.equal(providerForSpawnedCommand(env, command), 'prov', command);
    }
  });

  test('a compound template resolves the cli any segment launches', () => {
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, 'devin a & devin b'), 'prov');
    assert.equal(providerForSpawnedCommand(env, 'cd /tmp && devin -p a'), 'prov');
  });

  test('a provider cli named only as an argument resolves nothing', () => {
    // the plane counts no devin start in these either — a cap that
    // armed anyway would gate sessions the command never opens
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, 'echo devin'), undefined);
    assert.equal(providerForSpawnedCommand(env, "sh -c 'echo devin'"), undefined);
    assert.equal(providerForSpawnedCommand(env, 'command -v devin'), undefined);
    assert.equal(providerForSpawnedCommand(env, 'grep devin .git/bro/agents.json'), undefined);
  });

  test('a command no provider entry launches resolves no gate', () => {
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, 'node {promptFile}'), undefined);
    assert.equal(providerForSpawnedCommand(env, ''), undefined);
  });

  test('an api entry launches no cli; an unarmed alias never shadows the armed one', () => {
    const api = envOf({ api: { type: 'api', baseUrl: 'https://x', models: {} } }, { api: 1 });
    assert.equal(providerForSpawnedCommand(api, 'devin -p x'), undefined);
    // 'open' shares the launched cli but carries no cap — config order
    // must still reach the armed 'prov' behind it
    const env = envOf({ open: cli('devin -p x'), prov: cli('devin acp') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, "sh -c 'devin -p x'"), 'prov');
  });

  test('the entry side reads wrappers the same way', () => {
    // a provider whose own command sits behind env/nice/`sh -c` still
    // claims the cli it launches
    const env = envOf(
      {
        prov: cli("sh -c 'devin acp'"),
        nice2: cli('env F=1 devin run'),
      },
      { prov: 1, nice2: 1 }
    );
    assert.equal(providerForSpawnedCommand(env, 'devin -p x'), 'prov');
  });

  test('shell options ahead of -c still launch the script cli', () => {
    const env = envOf({ prov: cli('devin -p {promptFile}') }, { prov: 1 });
    assert.equal(providerForSpawnedCommand(env, "bash -l -c 'devin -p x'"), 'prov');
    assert.equal(providerForSpawnedCommand(env, 'bash -c devin'), 'prov');
  });

  test('shared scaffolding never identifies a provider (greptile/coderabbit PR #1094)', () => {
    // the entry's WORKER is the cli it exists to wrap — `cd`, `echo`,
    // `git` in its template are plumbing every template shares: a raw
    // command matching only those launches no provider's session
    const env = envOf(
      {
        devinProv: cli('cd /tmp/work && devin -p {promptFile}; echo done'),
        claudeProv: cli('cd /tmp/work && claude -p {promptFile}; echo done'),
      },
      { devinProv: 1, claudeProv: 1 }
    );
    assert.equal(
      providerForSpawnedCommand(env, 'cd /tmp/work && devin -p x; echo done'),
      'devinProv'
    );
    assert.equal(
      providerForSpawnedCommand(env, 'cd /tmp/work && claude -p x; echo done'),
      'claudeProv'
    );
    // the shared helpers alone — every segment scaffolding, no worker
    // — would have matched through cd/echo before the worker-cli read
    assert.equal(providerForSpawnedCommand(env, 'cd /tmp/work && git pull'), undefined);
    assert.equal(providerForSpawnedCommand(env, 'echo done'), undefined);
    // a third provider's raw template must not gate on devinProv's
    // shared `echo done`/`cd` — the other provider's WORKER differs
    const other = envOf({ devinProv: cli('devin -p {promptFile}; echo done') }, { devinProv: 1 });
    assert.equal(providerForSpawnedCommand(other, 'claude -p x; echo done'), undefined);
  });

  test('every provider a compound template launches resolves', () => {
    // `devin a; claude b` opens sessions on BOTH providers — the caps
    // each judge their lane (the singular head keeps config order)
    const env = envOf(
      {
        devinProv: cli('devin -p {promptFile}'),
        claudeProv: cli('claude -p {promptFile}'),
      },
      { devinProv: 1, claudeProv: 1 }
    );
    assert.deepEqual(providersForSpawnedCommand(env, 'devin a; claude b'), [
      'devinProv',
      'claudeProv',
    ]);
    assert.deepEqual(providersForSpawnedCommand(env, 'claude a; devin b'), [
      'devinProv',
      'claudeProv',
    ]);
    // an unarmed alias on a shared cli never claims it, and one cli is
    // never billed to two lanes
    const aliased = envOf(
      {
        open: cli('devin -p x'),
        prov: cli('devin acp'),
        provToo: cli('env F=1 devin run'),
      },
      { prov: 1, provToo: 1 }
    );
    assert.deepEqual(providersForSpawnedCommand(aliased, 'devin -p x'), ['prov']);
  });
});

describe('fleetProfileOf', () => {
  const env: AgentConnectorEnv = {
    agents: {},
    connectors: {},
    fleet: { maxConcurrent: 3, profiles: { cheap: { provider: 'kilo' } } },
  };

  test('a configured preset returns; a missing name is an input error naming the key', () => {
    assert.deepEqual(fleetProfileOf(env, 'cheap'), { provider: 'kilo' });
    assert.throws(
      () => fleetProfileOf(env, 'nope'),
      (e: unknown) =>
        e instanceof SpawnError &&
        e.kind === 'input' &&
        /fleet\.profiles\.nope is not configured/.test(e.message)
    );
    // inherited members are not configured profiles — 'constructor'
    // must take the missing-profile error, not resolve via the chain
    assert.throws(() => fleetProfileOf(env, 'constructor'), SpawnError);
  });
});

describe('broSpawnArgv', () => {
  test('bro on PATH wins; an empty PATH falls back to the npx shim', () => {
    const npxFallback = ['npx', '-y', `@broject/bro@${VERSION.split('.')[0]}`];
    assert.deepEqual(broSpawnArgv({ PATH: '' }), npxFallback);
    // a dir with no bro in it falls back too — an empty temp dir, not
    // the node bin dir: a developer machine may have bro installed
    // globally, and the PATH scan would then find it
    const emptyDir = mkdtempSync(join(tmpdir(), 'bro-bin-'));
    try {
      assert.deepEqual(broSpawnArgv({ PATH: emptyDir }), npxFallback);
      // drop a `bro` shim next to it — PATH-first picks the plain name
      writeFileSync(join(emptyDir, 'bro'), '#!/bin/sh\n');
      chmodSync(join(emptyDir, 'bro'), 0o755);
      assert.deepEqual(broSpawnArgv({ PATH: emptyDir }), ['bro']);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

// Provider-driven spawns through the real backends — env pins, registry
// provenance, and the worker payloads (spec bro-5hx1.1).
describe('provider-resolved spawns', () => {
  test('native: provider/model pin env + registry + info; spec.env cannot forge them', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const env = {
        ...f.env,
        // {model} placeholder — the override must reach the command,
        // a verbatim cli command refuses an honorless pin
        providers: { local: { type: 'cli', command: 'node {promptFile} -m {model}' } },
      } as AgentConnectorEnv;
      const pick = await resolveSpawnProvider(
        env,
        'native',
        { provider: 'local', model: 'm1' },
        'flag'
      );
      const c = makeNativeConnector({ dir: f.main }, env);
      const info = await c.spawn({
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BRO_AGENT_PROVIDER, process.env.BRO_AGENT_MODEL].join('|'))"
        ),
        provider: pick.provider,
        model: pick.model,
        worker: pick.worker,
        env: { BRO_AGENT_PROVIDER: 'forged', BRO_AGENT_MODEL: 'forged' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), 'local|m1');
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.provider, 'local');
      assert.equal(entry.model, 'm1');
      assert.equal(info.provider, 'local');
      assert.equal(info.model, 'm1');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('native: an argv worker execs slots verbatim — promptFile is the appended last element', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const script = join(f.main, 'agent.mjs');
      writeFileSync(
        script,
        "import { writeFileSync } from 'node:fs'\nwriteFileSync('argv.out', process.argv.slice(2).join('|'))\n"
      );
      const c = makeNativeConnector({ dir: f.main }, f.env);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused — the worker owns the program'),
        worker: { kind: 'argv', argv: [process.execPath, script] },
      });
      await until(() => existsSync(join(f.main, 'argv.out')));
      // exactly one appended arg — the rendered prompt file's path
      const entry = readAgentRegistry(f.main)['fx-1']!;
      const out = readFileSync(join(f.main, 'argv.out'), 'utf8');
      assert.ok(out.endsWith(`${entry.agentId}.prompt.md`), out);
      await until(() => !pidAlive(info.pid!));
    } finally {
      cleanup(f);
    }
  });

  test('native: argv worker mcpServers land as a 0600 artifact + BRO_MCP_FILE pin — never argv, never forgeable', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const script = join(f.main, 'agent.mjs');
      writeFileSync(
        script,
        "import { writeFileSync, readFileSync } from 'node:fs'\n" +
          "writeFileSync('mcp.out', [process.env.BRO_MCP_FILE, readFileSync(process.env.BRO_MCP_FILE, 'utf8'), process.argv.slice(2).join(' ')].join('\\x1f'))\n"
      );
      const servers = [
        {
          type: 'stdio',
          name: 'bro',
          command: 'bro',
          args: ['mcp'],
          env: [{ name: 'K', value: 'sk-mcp-secret' }],
        },
      ];
      const c = makeNativeConnector({ dir: f.main }, f.env);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused — the worker owns the program'),
        worker: { kind: 'argv', argv: [process.execPath, script], mcpServers: servers },
        // a caller-supplied pin must not redirect the artifact path
        env: { BRO_MCP_FILE: '/etc/passwd' },
      });
      await until(() => existsSync(join(f.main, 'mcp.out')));
      const entry = readAgentRegistry(f.main)['fx-1']!;
      const [mcpFile, json, argv] = readFileSync(join(f.main, 'mcp.out'), 'utf8').split('\x1f');
      assert.ok(mcpFile!.endsWith(`${entry.agentId}.mcp.json`), mcpFile);
      assert.deepEqual(JSON.parse(json!), servers);
      assert.ok(!argv!.includes('sk-mcp-secret'), argv);
      // the artifact is owner-only — the descriptors can carry env credentials
      assert.equal(statSync(mcpFile!).mode & 0o777, 0o600);
      await until(() => !pidAlive(info.pid!));
    } finally {
      cleanup(f);
    }
  });

  test('tmux: an argv worker pane execs slots verbatim', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { tmux: true });
    try {
      const script = join(f.main, 'agent.mjs');
      writeFileSync(
        script,
        "import { writeFileSync } from 'node:fs'\nwriteFileSync('argv.out', process.argv.slice(2).join('|'))\n"
      );
      const c = makeTmuxConnector({ dir: f.main }, f.env);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'unused'),
        worker: { kind: 'argv', argv: [process.execPath, script] },
      });
      await until(() => existsSync(join(f.main, 'argv.out')));
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.ok(
        readFileSync(join(f.main, 'argv.out'), 'utf8').endsWith(`${entry.agentId}.prompt.md`)
      );
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('tmux: provenance pins ride -e, never the ambient env file', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }], undefined, { tmux: true });
    try {
      const env = {
        ...f.env,
        providers: { local: { type: 'cli', command: 'node {promptFile}' } },
      } as AgentConnectorEnv;
      const pick = await resolveSpawnProvider(env, 'tmux', { provider: 'local' }, 'flag');
      const c = makeTmuxConnector({ dir: f.main }, env);
      const info = await c.spawn({
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BRO_AGENT_PROVIDER, process.env.BRO_AGENT_MODEL ?? 'none'].join('|'))"
        ),
        provider: pick.provider,
        model: pick.model,
        worker: pick.worker,
        env: { BRO_AGENT_PROVIDER: 'forged' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), 'local|none');
      // and the env file itself never carried the forged key
      assert.equal(existsSync(join(f.main, '.git', 'bro', 'agents', `${info.id}.env`)), false);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('native: pipeline provenance pins BRO_FORMULA + session, stamps the registry (spec bro-7d5nb)', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const sha = 'f'.repeat(64);
      const c = makeNativeConnector({ dir: f.main }, f.env);
      const info = await c.spawn({
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BRO_FORMULA, process.env.BRO_SESSION_ID].join('|'))"
        ),
        pipeline: { formula: 'pipeline', formulaSha: sha, stage: 'work', sessionId: 'sess-9' },
        // ambient forgery attempts are pin-filtered like every other
        // provenance key
        env: { BRO_FORMULA: 'forged@bad', BRO_SESSION_ID: 'forged-session' },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), `pipeline@${sha}|sess-9`);
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.formula, 'pipeline');
      assert.equal(entry.formula_sha, sha);
      assert.equal(entry.pipeline_stage, 'work');
      assert.equal(entry.session_id, 'sess-9');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('native: a pipeline spawn without a sessionId pins agentId as the attested session', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const sha = '0'.repeat(64);
      const c = makeNativeConnector({ dir: f.main }, f.env);
      const info = await c.spawn({
        ...SPEC(
          f.main,
          f.beadsDir,
          'fx-1',
          "require('fs').writeFileSync('env.out', [process.env.BRO_FORMULA, process.env.BRO_SESSION_ID].join('|'))"
        ),
        pipeline: { formula: 'pipe', formulaSha: sha },
      });
      await until(() => existsSync(join(f.main, 'env.out')));
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(readFileSync(join(f.main, 'env.out'), 'utf8'), `pipe@${sha}|${entry.agentId}`);
      assert.equal(entry.session_id, entry.agentId);
      assert.equal(entry.pipeline_stage, undefined);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('native: a non-pipeline spawn writes no formula stamps', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = makeNativeConnector({ dir: f.main }, f.env);
      const info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.formula, undefined);
      assert.equal(entry.formula_sha, undefined);
      assert.equal(entry.pipeline_stage, undefined);
      assert.equal(entry.session_id, undefined);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('gascity: a provider-resolved worker refuses before any gc call', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    try {
      const c = makeGascityConnector({ dir: f.main }, f.env);
      await assert.rejects(
        c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'x'),
          provider: 'kilo',
          worker: { kind: 'template', command: 'kilo {promptFile}' },
        }),
        (e: unknown) => e instanceof SpawnError && e.kind === 'config' && /gascity/.test(e.message)
      );
      // no claim landed — the refusal precedes everything
      assert.equal(f.dbRows()[0]!.status, 'open');
    } finally {
      cleanup(f);
    }
  });
});

describe('devin connector', () => {
  /** A scripted devin world — lockDir holds <name>.lock → pid, the
   *  fake /proc carries environ/cwd/fd-0 as scripted, logsDir names
   *  devin_*_<pid>.log files. `mk` scripts one session; pids must be
   *  LIVE for the plane's scan (process.pid or a spawned child). */
  const withDevinWorld = async <T>(
    fn: (w: {
      bag: Record<string, unknown>;
      mk: (
        pid: number,
        name: string,
        opts?: { environ?: string; cwd?: string; log?: boolean }
      ) => void;
    }) => T | Promise<T>
  ): Promise<T> => {
    const root = mkdtempSync(join(tmpdir(), 'bro-devin-conn-'));
    const lockDir = join(root, 'locks');
    const logsDir = join(root, 'logs');
    const procDir = join(root, 'proc');
    mkdirSync(lockDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(procDir, { recursive: true });
    const mk = (
      pid: number,
      name: string,
      opts: { environ?: string; cwd?: string; log?: boolean } = {}
    ): void => {
      writeFileSync(join(lockDir, `${name}.lock`), String(pid));
      const p = join(procDir, String(pid));
      mkdirSync(join(p, 'fd'), { recursive: true });
      writeFileSync(join(p, 'environ'), opts.environ ?? 'PATH=/bin\0');
      symlinkSync(opts.cwd ?? root, join(p, 'cwd'));
      if (opts.log === true) {
        writeFileSync(join(logsDir, `devin_2026_${pid}.log`), 'log bytes');
      }
    };
    try {
      return await fn({ bag: { lockDir, logsDir, procDir }, mk });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const conn = (dir: string, bag: Record<string, unknown>) =>
    makeDevinConnector({ dir }, { agents: { devin: bag }, connectors: {} });

  test('an unbadged live session projects a devin row — name, pid, worktree, log', async () => {
    const f = fixture([]);
    try {
      await withDevinWorld(async ({ bag, mk }) => {
        mk(process.pid, 'cli-session', { cwd: f.main, log: true });
        const { agents } = await conn(f.main, bag).list();
        assert.equal(agents.length, 1);
        const a = agents[0]!;
        assert.equal(a.id, 'devin:cli-session');
        assert.equal(a.backend, 'devin');
        assert.equal(a.state, 'running');
        assert.equal(a.pid, process.pid);
        assert.equal(a.worktree, f.main);
        assert.match(a.log!, /devin_2026_\d+\.log$/);
        // no bead pin — the session name stands in for the step
        assert.equal(a.molStep, 'cli-session');
      });
    } finally {
      cleanup(f);
    }
  });

  test('a badged worker surfaces agentId + its BRO_BEAD_ID step', async () => {
    const f = fixture([]);
    try {
      await withDevinWorld(async ({ bag, mk }) => {
        mk(process.pid, 'w', {
          environ: 'PATH=/bin\0BRO_AGENT_ID=native-dead\0BRO_BEAD_ID=fx-9\0',
        });
        const { agents } = await conn(f.main, bag).list();
        assert.equal(agents.length, 1);
        assert.equal(agents[0]!.id, 'native-dead');
        assert.equal(agents[0]!.molStep, 'fx-9');
      });
    } finally {
      cleanup(f);
    }
  });

  test('a session the registry already claims folds out — no duplicate row', async () => {
    const f = fixture([]);
    try {
      patchAgentRegistry(f.main, 'fx-1', {
        agentId: 'native-mine',
        backend: 'native',
        pid: process.pid,
      });
      await withDevinWorld(async ({ bag, mk }) => {
        mk(process.pid, 'w', { environ: 'PATH=/bin\0BRO_AGENT_ID=native-mine\0' });
        const { agents } = await conn(f.main, bag).list();
        assert.equal(agents.length, 0);
      });
    } finally {
      cleanup(f);
    }
  });

  test('status finds by devin:<name> and by agentId; a miss is AgentNotFound', async () => {
    const f = fixture([]);
    try {
      await withDevinWorld(async ({ bag, mk }) => {
        mk(process.pid, 'named', {});
        const c = conn(f.main, bag);
        const a = await c.status('named');
        assert.equal(a.id, 'devin:named');
        await assert.rejects(c.status('ghost'), (e: unknown) => e instanceof AgentNotFound);
      });
    } finally {
      cleanup(f);
    }
  });

  test('spawn refuses — devin workers ride the native backend', async () => {
    const f = fixture([]);
    try {
      const c = conn(f.main, {});
      await assert.rejects(
        c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'x')),
        (e: unknown) =>
          e instanceof SpawnError && e.kind === 'config' && /native backend/.test(e.message)
      );
      assert.equal(f.dbRows().filter(r => r.status !== 'open').length, 0);
    } finally {
      cleanup(f);
    }
  });

  test('stop SIGTERMs the session pid and is idempotent once gone', async () => {
    const f = fixture([]);
    try {
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      const pid = child.pid!;
      try {
        await withDevinWorld(async ({ bag, mk }) => {
          mk(pid, 'victim', {});
          const c = conn(f.main, bag);
          await c.stop('victim');
          // the signal may take a beat to reap
          for (let i = 0; i < 40 && pidAlive(pid); i++) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          }
          assert.equal(pidAlive(pid), false);
          await c.stop('victim'); // gone — the desired end, no throw
        });
      } finally {
        child.kill('SIGKILL');
      }
    } finally {
      cleanup(f);
    }
  });

  test('an unreadable lock dir degrades the list, never the board', async () => {
    const f = fixture([]);
    try {
      const notdir = join(f.main, 'notdir');
      writeFileSync(notdir, 'x');
      const { agents, degraded } = await conn(f.main, { lockDir: notdir }).list();
      assert.equal(agents.length, 0);
      assert.match(degraded!, /cannot verify devin session list/);
    } finally {
      cleanup(f);
    }
  });

  test('devin is a protected built-in — unregister skips it', async () => {
    const names = agentConnectorNames();
    assert.ok(names.includes('devin'));
    unregisterAgentConnector('devin');
    assert.deepEqual(agentConnectorNames(), names);
    // and it never leads the registry — the default spawn backend is
    // still the first entry, whatever it is
    assert.notEqual(names[0], 'devin');
  });

  test('a misbuilt plane (no listLive) degrades list(), never crashes', async () => {
    const f = fixture([]);
    const saved = devinSessionPlane.listLive;
    const mutable = devinSessionPlane as { listLive?: unknown };
    mutable.listLive = undefined;
    try {
      const l = await conn(f.main, {}).list();
      assert.deepEqual(l.agents, []);
      assert.match(l.degraded ?? '', /lacks listLive/);
    } finally {
      mutable.listLive = saved;
      cleanup(f);
    }
  });

  test('a backend:devin registry row holds no fleet slot — debris cannot stall the cap', () => {
    const { root, main } = initRepo('bro-devinocc-');
    try {
      const home = join(main, '.git', 'bro', 'agents');
      mkdirSync(home, { recursive: true });
      // entryOccupies' devin case — the connector never spawns, so a row
      // naming it is debris; the session quota lives in the devin plane
      const registry: Record<string, AgentRegistryEntry> = {
        'step-d': {
          agentId: 'devin-x',
          backend: 'devin',
          spawnedAt: '2026-10-05T14:00:00Z',
        },
      };
      assert.equal(fleetOccupancy(main, home, registry, { agents: {}, connectors: {} }), 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the provider wall blocks the batch lane only (spec bro-9h86l)', () => {
  const future = '2099-01-01T00:00:00Z';
  const past = '2020-01-01T00:00:00Z';
  const walled = (resetAt: string): Record<string, AgentRegistryEntry> => ({
    'fx-dead': {
      agentId: 'native-dead',
      backend: 'native',
      spawnedAt: '2026-10-20T00:00:00Z',
      provider: 'devin',
      cause: 'rate_limited',
      resetAt,
    },
  });

  test('a batch spawn is refused while the provider is walled', () => {
    const err = batchWallRefusal(walled(future), {
      provider: 'devin',
      env: { BRO_BATCH: '1' },
      molStep: 'fx-2',
    });
    assert.ok(err !== undefined);
    assert.equal(err.kind, 'cap');
    assert.match(err.message, /devin walled — rate_limited til/);
    assert.match(err.message, /spawn of fx-2 refused/);
  });

  test("the interactive lane is not blocked by the fleet's wall", () => {
    // no supervisor marker — a person at a terminal
    assert.equal(batchWallRefusal(walled(future), { provider: 'devin', env: {} }), undefined);
    assert.equal(batchWallRefusal(walled(future), { provider: 'devin' }), undefined);
  });

  test('another provider is not this wall', () => {
    assert.equal(
      batchWallRefusal(walled(future), { provider: 'kilo-free', env: { BRO_BATCH: '1' } }),
      undefined
    );
    // and a spawn with no provider provenance cannot map to a wall
    assert.equal(batchWallRefusal(walled(future), { env: { BRO_BATCH: '1' } }), undefined);
  });

  test('an expired wall admits again', () => {
    assert.equal(
      batchWallRefusal(walled(past), { provider: 'devin', env: { BRO_BATCH: '1' } }),
      undefined
    );
  });
});

describe('fleet chain walk spawn integration', () => {
  const fx = (rows: Array<Record<string, unknown>>) => fixture(rows);
  const conn = (f: Fixture) => makeNativeConnector({ dir: f.main }, f.env);
  const future = '2099-01-01T00:00:00Z';
  const oldSpawn = '2026-10-20T00:00:00Z';
  const oldDeath = '2026-10-20T06:00:00Z';
  const routeFor = (onWall: 'park' | 'fallthrough'): NonNullable<SpawnSpec['route']> => ({
    class: 'free',
    onWall,
    candidates: ['A', 'B'].map(provider => ({
      provider,
      account: provider,
      model: `model-${provider}`,
      worker: { kind: 'template', command: 'node {promptFile}' },
    })),
  });
  const withStateHome = async <T>(root: string, fn: () => Promise<T>): Promise<T> => {
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = join(root, 'state');
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  };
  const withLedgerFixture = async <T>(fn: (f: Fixture) => Promise<T>): Promise<T> => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    return withStateHome(f.root, async () => {
      try {
        return await fn(f);
      } finally {
        cleanup(f);
      }
    });
  };
  const routeForAccounts = (
    candidates: Array<{ provider: string; account: string }>
  ): NonNullable<SpawnSpec['route']> => ({
    class: 'free',
    onWall: 'fallthrough',
    candidates: candidates.map(({ provider, account }) => ({
      provider,
      account,
      worker: { kind: 'template', command: 'node {promptFile}' },
    })),
  });
  const spawnRouted = (
    f: Fixture,
    route: NonNullable<SpawnSpec['route']>,
    prompt = 'setTimeout(() => {}, 30000)'
  ) => conn(f).spawn({ ...SPEC(f.main, f.beadsDir, 'fx-1', prompt), route });
  const recordTestWall = (
    overrides: Partial<Parameters<typeof recordWall>[0]> = {},
    opts?: Parameters<typeof recordWall>[1]
  ) =>
    recordWall(
      {
        account: overrides.account ?? 'shared-account',
        cause: overrides.cause ?? 'quota',
        observedAt: overrides.observedAt ?? new Date().toISOString(),
        provider: overrides.provider ?? 'A',
        rig: overrides.rig ?? 'repo',
        ...(overrides.resetAt === undefined ? {} : { resetAt: overrides.resetAt }),
        ...(overrides.step === undefined ? {} : { step: overrides.step }),
      },
      opts
    );
  const death = (provider: string): AgentRegistryEntry => ({
    agentId: `native-${provider.toLowerCase()}-dead`,
    backend: 'native',
    spawnedAt: oldSpawn,
    // the classifier stamps the death's own mark — a retained attempt
    // anchors its wall there, not at the original spawn
    observedAt: oldDeath,
    provider,
    model: `model-${provider}`,
    cause: 'rate_limited',
    resetAt: future,
    stopped: false,
    acpSessionId: 'old-acp-session',
    resumeSessionId: 'old-resume-session',
  });

  test('falls through A to B and retains A as a walled attempt', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      patchAgentRegistry(f.main, 'fx-1', death('A'));
      const c = conn(f);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeFor('fallthrough'),
      });
      const registry = readAgentRegistry(f.main);
      const entry = registry['fx-1']!;
      assert.equal(entry.provider, 'B');
      const attempts = entry.attempts as unknown[];
      assert.deepEqual(attempts[0], {
        provider: 'A',
        account: 'A',
        model: 'model-A',
        cause: 'rate_limited',
        resetAt: future,
        observedAt: oldDeath,
        spawnedAt: oldSpawn,
        stopped: false,
      });
      assert.equal(entry.acpSessionId, undefined);
      assert.equal(entry.resumeSessionId, undefined);
      assert.equal(
        deriveProviderWalls(registry, Date.now()).find(wall => wall.provider === 'A')?.cause,
        'rate_limited'
      );
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a cause-less routed respawn records its outgoing provider when it moves', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    try {
      patchAgentRegistry(f.main, 'fx-1', {
        agentId: 'native-a-lost',
        backend: 'native',
        spawnedAt: oldSpawn,
        provider: 'A',
        model: 'model-A',
        stopped: false,
      });
      patchAgentRegistry(f.main, 'fx-2', death('A'));
      const c = conn(f);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeFor('fallthrough'),
      });
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.provider, 'B');
      assert.deepEqual((entry.attempts as unknown[])[0], {
        provider: 'A',
        account: 'A',
        model: 'model-A',
        spawnedAt: oldSpawn,
        stopped: false,
      });
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a respawn over a stopped entry does not resurrect its attempt walls', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      patchAgentRegistry(f.main, 'fx-1', {
        agentId: 'native-b-dead',
        backend: 'native',
        spawnedAt: oldSpawn,
        provider: 'B',
        model: 'model-B',
        cause: 'rate_limited',
        resetAt: future,
        // `bro agents down` — the manual clear. The retained attempt
        // would re-wall A the moment the respawn flips stopped:false
        stopped: true,
        attempts: [
          {
            provider: 'A',
            model: 'model-A',
            cause: 'rate_limited',
            resetAt: future,
            spawnedAt: oldSpawn,
            stopped: false,
          },
        ],
      });
      const c = conn(f);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeFor('fallthrough'),
      });
      const registry = readAgentRegistry(f.main);
      const entry = registry['fx-1']!;
      assert.equal(entry.provider, 'B');
      // the pre-stop attempt list is evicted — only the outgoing
      // (stopped:true, never wallable) record remains
      assert.deepEqual(entry.attempts, [
        {
          provider: 'B',
          account: 'B',
          model: 'model-B',
          cause: 'rate_limited',
          resetAt: future,
          spawnedAt: oldSpawn,
          stopped: true,
        },
      ]);
      assert.deepEqual(deriveProviderWalls(registry, Date.now()), []);
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('fallback provider uses its own model instead of the chain-head selection', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    f.env.providers = {
      A: {
        type: 'cli',
        command: 'node {promptFile} --model {model}',
        model: 'a-default',
        account: 'acct-a',
      },
      B: {
        type: 'cli',
        command: 'node {promptFile} --model {model}',
        model: 'b-default',
        account: 'acct-b',
      },
      C: {
        type: 'cli',
        command: 'node {promptFile} --model {model}',
        model: 'c-default',
        account: 'acct-c',
      },
    };
    try {
      patchAgentRegistry(f.main, 'fx-1', death('A'));
      const resolved: ResolvedClass = {
        class: 'free',
        chain: [{ provider: 'A', model: 'a1' }, { provider: 'B' }, { provider: 'C', model: 'c1' }],
        onWall: 'fallthrough',
        provider: 'A',
        model: 'a1',
      };
      const route = await resolveSpawnRoute(f.env, 'native', resolved, { model: 'x' });
      assert.deepEqual(
        route.candidates.map(candidate => candidate.account),
        ['acct-a', 'acct-b', 'acct-c']
      );
      assert.deepEqual(
        route.candidates.map(candidate => candidate.model),
        ['x', 'b-default', 'c1']
      );
      const c = conn(f);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route,
      });
      const entry = readAgentRegistry(f.main)['fx-1']!;
      assert.equal(entry.provider, 'B');
      assert.equal(entry.model, 'b-default');
      assert.notEqual(entry.model, 'x');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('onWall park refuses the step and points to agents down', async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    try {
      patchAgentRegistry(f.main, 'fx-1', death('A'));
      await assert.rejects(
        conn(f).spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'true'),
          route: routeFor('park'),
        }),
        (err: unknown) =>
          err instanceof SpawnError &&
          /fx-1 class "free" parked — onWall park/.test(err.message) &&
          /A walled — rate_limited til/.test(err.message) &&
          /held by fx-1/.test(err.message)
      );
    } finally {
      cleanup(f);
    }
  });

  test('fallthrough exhaustion names the final walled provider', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    try {
      patchAgentRegistry(f.main, 'fx-1', death('A'));
      patchAgentRegistry(f.main, 'fx-2', death('B'));
      await assert.rejects(
        conn(f).spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'true'),
          route: routeFor('fallthrough'),
        }),
        (err: unknown) =>
          err instanceof SpawnError &&
          /fx-1 class "free" chain exhausted/.test(err.message) &&
          /B walled — rate_limited til/.test(err.message) &&
          /held by fx-2/.test(err.message)
      );
    } finally {
      cleanup(f);
    }
  });

  test('a fresh step falls through a wall recorded by another step', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    try {
      patchAgentRegistry(f.main, 'fx-2', death('A'));
      const c = conn(f);
      const info = await c.spawn({
        ...SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'),
        route: routeFor('fallthrough'),
      });
      assert.equal(readAgentRegistry(f.main)['fx-1']!.provider, 'B');
      await c.stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('provider aliases sharing an account are skipped together', async () => {
    const f = fx([
      { id: 'fx-1', status: 'open' },
      { id: 'fx-2', status: 'open' },
    ]);
    try {
      patchAgentRegistry(f.main, 'fx-2', { ...death('kiloA'), account: 'kilo' });
      const info = await spawnRouted(
        f,
        routeForAccounts([
          { provider: 'kiloA', account: 'kilo' },
          { provider: 'kiloB', account: 'kilo' },
          { provider: 'or', account: 'or' },
        ])
      );
      assert.equal(readAgentRegistry(f.main)['fx-1']!.provider, 'or');
      await conn(f).stop(info.id);
    } finally {
      cleanup(f);
    }
  });

  test('a host ledger wall skips an account with no local registry entry', async () => {
    await withLedgerFixture(async f => {
      recordTestWall({
        account: 'openrouter',
        cause: 'rate_limited',
        resetAt: future,
        provider: 'other-repo-provider',
        rig: 'other-repo',
      });
      const info = await spawnRouted(
        f,
        routeForAccounts([
          { provider: 'openrouter', account: 'openrouter' },
          { provider: 'backup', account: 'backup' },
        ])
      );
      assert.equal(readAgentRegistry(f.main)['fx-1']!.provider, 'backup');
      await conn(f).stop(info.id);
    });
  });

  test('an expired host ledger wall does not skip its provider', async () => {
    await withLedgerFixture(async f => {
      recordTestWall(
        {
          account: 'openrouter',
          cause: 'rate_limited',
          resetAt: '2020-01-01T00:00:00.000Z',
          observedAt: '2019-01-01T00:00:00.000Z',
          provider: 'other-repo-provider',
          rig: 'other-repo',
        },
        { now: Date.parse('2019-01-01T00:00:00.000Z') }
      );
      const info = await spawnRouted(
        f,
        routeForAccounts([
          { provider: 'openrouter', account: 'openrouter' },
          { provider: 'backup', account: 'backup' },
        ])
      );
      assert.equal(readAgentRegistry(f.main)['fx-1']!.provider, 'openrouter');
      await conn(f).stop(info.id);
    });
  });

  test('classification writes a wall to the host ledger using entry account', async () => {
    await withLedgerFixture(async f => {
      const log = join(f.root, 'rate-limit.log');
      writeFileSync(log, 'HTTP 429 Too Many Requests');
      patchAgentRegistry(f.main, 'fx-1', {
        ...death('A'),
        account: 'shared-account',
        cause: undefined,
        resetAt: undefined,
        exitStatus: 1,
        log,
      });
      const info = await spawnRouted(
        f,
        routeForAccounts([
          { provider: 'A', account: 'shared-account' },
          { provider: 'B', account: 'backup' },
        ])
      );
      const row = readLedgerWalls().find(wall => wall.account === 'shared-account');
      assert.equal(row?.provider, 'A');
      assert.equal(row?.cause, 'rate_limited');
      assert.equal(row?.step, 'fx-1');
      await conn(f).stop(info.id);
    });
  });

  test('stopping an agent does not clear its host ledger wall', async () => {
    await withLedgerFixture(async f => {
      recordTestWall({ step: 'fx-1' });
      const info = await conn(f).spawn(
        SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)')
      );
      await conn(f).stop(info.id);
      assert.equal(
        readLedgerWalls().some(wall => wall.account === 'shared-account'),
        true
      );
    });
  });

  test('an unrouted batch spawn refuses a ledger-walled account', async () => {
    await withLedgerFixture(async f => {
      recordTestWall({ provider: 'other-repo-provider' });
      await assert.rejects(
        conn(f).spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'true'),
          provider: 'candidate',
          account: 'shared-account',
          env: { [BATCH_MARKER_ENV]: '1' },
        }),
        (err: unknown) =>
          err instanceof SpawnError &&
          err.kind === 'cap' &&
          /candidate \(account shared-account\) walled/.test(err.message)
      );
    });
  });

  test('a live entry still refuses a routed spawn', macosParity, async () => {
    const f = fx([{ id: 'fx-1', status: 'open' }]);
    let info: AgentInfo | undefined;
    try {
      const c = conn(f);
      info = await c.spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      await assert.rejects(
        c.spawn({
          ...SPEC(f.main, f.beadsDir, 'fx-1', 'true'),
          route: routeFor('fallthrough'),
        }),
        (err: unknown) =>
          err instanceof SpawnError && /fx-1 already has a live agent/.test(err.message)
      );
    } finally {
      if (info !== undefined) {
        await conn(f).stop(info.id);
      }
      cleanup(f);
    }
  });
});

describe('external-agent exclusion (spec bro-eqi2d)', () => {
  const ACTIVE: { kind: string; externalActivity: () => { active: boolean; detail: string } } = {
    kind: 'stub',
    externalActivity: () => ({ active: true, detail: "interactive session 'foreign-1'" }),
  };
  const nativeConn = (f: Fixture, env?: Partial<AgentConnectorEnv>) =>
    makeNativeConnector({ dir: f.main }, { ...f.env, ...env });

  /** Scripted devin state dirs pinning the quota lane to one live
   *  session: a lock on process.pid whose scripted /proc reads argv0
   *  devin and a BRO_AGENT_ID environ (live for the quota, owned for
   *  the exclusion — the two planes judge the same pid differently). */
  const devinDirs = (root: string): Record<string, unknown> => {
    const lockDir = join(root, 'dv-locks');
    const procDir = join(root, 'dv-proc');
    const transcriptsDir = join(root, 'dv-trans');
    const logsDir = join(root, 'dv-logs');
    for (const d of [lockDir, procDir, transcriptsDir, logsDir]) {
      mkdirSync(d, { recursive: true });
    }
    mkdirSync(join(procDir, String(process.pid), 'fd'), { recursive: true });
    writeFileSync(join(procDir, String(process.pid), 'cmdline'), 'devin\0acp\0');
    writeFileSync(join(procDir, String(process.pid), 'environ'), 'BRO_AGENT_ID=n-x\0');
    writeFileSync(join(lockDir, 'w.lock'), String(process.pid));
    return { lockDir, procDir, transcriptsDir, logsDir, sessionKind: undefined, maxSessions: 1 };
  };

  test('external active + quota ok → refused, reason names the external agent', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    clearExternalPlanes();
    registerExternalPlane(ACTIVE);
    try {
      await assert.rejects(
        nativeConn(f, { spawn: { externalBlock: true, externalIdleSec: 480 } }).spawn(
          SPEC(f.main, f.beadsDir, 'fx-1', 'true')
        ),
        (e: unknown) =>
          e instanceof SpawnError &&
          e.kind === 'cap' &&
          /external agent active — stub: interactive session 'foreign-1'/.test(e.message) &&
          /spawn of fx-1 refused/.test(e.message)
      );
      // no claim, no registry row — a refused spawn leaves no half-state
      assert.equal(f.dbRows()[0]!.status, 'open');
      assert.equal(readAgentRegistry(f.main)['fx-1'], undefined);
    } finally {
      clearExternalPlanes();
      cleanup(f);
    }
  });

  test('external active + quota full → the external refusal still wins the report', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    clearExternalPlanes();
    registerExternalPlane(ACTIVE);
    try {
      // the quota lane armed against a live scripted devin session — an
      // independent refusal that must not mask the external one
      const env: AgentConnectorEnv = {
        ...f.env,
        spawn: { externalBlock: true, externalIdleSec: 480 },
        agents: { ...f.env.agents, devin: { ...devinDirs(f.root), maxSessions: 1 } },
      };
      env.agents['native'] = { ...env.agents['native'], sessionKind: 'devin' };
      await assert.rejects(
        nativeConn(f, env).spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')),
        (e: unknown) => e instanceof SpawnError && /external agent active/.test(e.message)
      );
    } finally {
      clearExternalPlanes();
      cleanup(f);
    }
  });

  test('external idle + quota full → the quota lane refuses on its own', async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    clearExternalPlanes();
    try {
      const env: AgentConnectorEnv = {
        ...f.env,
        spawn: { externalBlock: true, externalIdleSec: 480 },
        agents: {
          ...f.env.agents,
          devin: { ...devinDirs(f.root), maxSessions: 1 },
        },
      };
      env.agents['native'] = { ...env.agents['native'], sessionKind: 'devin' };
      await assert.rejects(
        nativeConn(f, env).spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'true')),
        (e: unknown) =>
          e instanceof SpawnError &&
          e.kind === 'cap' &&
          /devin session quota reached/.test(e.message)
      );
    } finally {
      cleanup(f);
    }
  });

  test('externalBlock:false admits past an active external report', macosParity, async () => {
    const f = fixture([{ id: 'fx-1', status: 'open' }]);
    clearExternalPlanes();
    registerExternalPlane(ACTIVE);
    try {
      const info = await nativeConn(f, {
        spawn: { externalBlock: false, externalIdleSec: 480 },
      }).spawn(SPEC(f.main, f.beadsDir, 'fx-1', 'setTimeout(() => {}, 30000)'));
      assert.ok(pidAlive(info.pid!));
      await nativeConn(f).stop(info.id);
    } finally {
      clearExternalPlanes();
      cleanup(f);
    }
  });
});
