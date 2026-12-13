/** Real-git fixture shared by command tests: a throwaway repo with one
 *  `main` checkout, plus the chdir-and-clean wrapper, the built-CLI
 *  spawner, and the fake bd/review-host the e2e matrix needs. Test files
 *  must not re-declare these — SonarCloud counts fixture clones as
 *  duplication on new code. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bdTry, handleOwner, pidAlive, usageWriter } from '@broject/core';

/** Ambient env that must not reach a fixture's git children. The
 *  repo-location pins retarget the child outright; the GIT_CONFIG*
 *  family (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_PARAMETERS)
 *  injects config — a pinned core.hooksPath would run host hooks on
 *  fixture commits — and GIT_TEMPLATE_DIR plants hook files at init. */
const AMBIENT_GIT =
  /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_CONFIG($|_)|GIT_TEMPLATE_DIR$)/;

export function git(args: string[], cwd: string): string {
  // a test run inside another repo still carries its repo-location env —
  // strip it so the child only sees the fixture's cwd (GIT_WORK_TREE is
  // the canonical spelling; GIT_WORKTREE is dead text git ignores).
  // Global/system config files get nulled too: a host ~/.gitconfig
  // core.hooksPath (or commit.gpgsign, init.defaultBranch) is the same
  // leak through a file instead of a var
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !AMBIENT_GIT.test(k))
  ) as NodeJS.ProcessEnv;
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = devNull;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }); // NOSONAR — PATH lookup is the contract (same as core/git.ts)
}

/** mkdtemp repo → `main` checkout with git identity and one commit.
 *  `seed` may drop files before the commit; without it the commit is
 *  --allow-empty. */
export function initRepo(
  prefix: string,
  seed?: (main: string) => void
): { root: string; main: string } {
  const root = tmpDir(prefix);
  const main = join(root, 'main');
  git(['init', '-q', '-b', 'main', main], root);
  git(['config', 'user.email', 't@t'], main);
  git(['config', 'user.name', 't'], main);
  seed?.(main);
  git(['add', '-A'], main);
  git(['commit', '-qm', 'init', '--allow-empty'], main);
  // Reaper safety checks compare unpublished branches with origin/main.
  // Fixture repos have no remote fetch, so provide the equivalent
  // remote-tracking ref locally.
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], main);
  return { root, main };
}

/** mkdtemp under a per-process sweep: dirs made here are deleted when
 *  the test process exits, pass or fail — the 'one root with a sweep'
 *  half of the fixture-leak contract (initRepo callers get the same
 *  guarantee through inside()/insideAsync). Use this for fixture dirs
 *  that are NOT wrapped in a try/finally rmSync of their own. */
const tmpDirs: string[] = [];
let tmpSweepArmed = false;
export function tmpDir(prefix: string): string {
  if (!tmpSweepArmed) {
    tmpSweepArmed = true;
    process.once('exit', () => {
      // same contract as inside()/insideAsync(): a detached child still
      // flushing (serve watchdog respawn, trace tail) makes a straggler
      // write between readdir and rmdir — ENOTEMPTY, not a bug. Without
      // retries one late write fails the whole file after every test
      // passed (serve.e2e flake, run 43094960264).
      for (const d of tmpDirs) {
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Run fn in dir, then always restore cwd and delete the repo. */
export function inside<T>(dir: string, root: string, fn: () => T): T {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Async inside() — the cleanup must await the body: deleting the repo
 *  while a returned promise still probes it turns the test into a race.
 *  maxRetries covers the detached-child tail (trace flush, act wait): a
 *  straggler write between readdir and rmdir is ENOTEMPTY, not a bug. */
export async function insideAsync<T>(dir: string, root: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// --- spawned-CLI e2e fixtures --------------------------------------------------
//
// The dangerous paths (loop auto-merge, hook gates, worktree lifecycle)
// are tested against the BUILT CLI — `npm test` runs after `npm run
// build` in CI, and process.exit paths can't run in-process anyway. No
// bd, no gh, no network: a node shim plays bd (JSON-file store), and an
// external connector plugin plays the review host (state file).

/** The real shipped artifact under test. */
export const CLI_DIST = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'dist',
  'index.js'
);

/** The built core bundle — the fake agent requires it so fixture writes
 *  to agents.json go through the registry's own lock+atomic-write path
 *  (require-of-ESM is unflagged on the >=22.18 floor). */
const CORE_DIST = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'core',
  'dist',
  'index.js'
);

/** Sanitized env for spawned e2e processes — ambient GIT_/BEADS_/DEVIN_/
 *  CLAUDE_/CURSOR_/BRO_ vars from the outer agent session must not redirect a
 *  fixture's git dir, hook root, or beads store. Whitelist, not
 *  strip-list: a new leak variable can't sneak in. */
export function e2eEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LANG']) {
    if (process.env[k] !== undefined) {
      env[k] = process.env[k]!;
    }
  }
  // the whitelist drops even a file-scope scrub's null-config pins —
  // HOME rides along, so without these the child's git reads the host
  // ~/.gitconfig (core.hooksPath, commit.gpgsign) on fixture commits
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = devNull;
  env.BRO_HOOK_SPOOL = '0';
  // machine state must not leak in either — without a pin the child
  // falls back to $HOME/.local/state and reads the HOST's ledger,
  // mailbox, and inbox (the F4 sessions leg would report this box's
  // interrupted sessions inside a fixture's 'nothing to resume').
  // Per-call tmpdir: each spawned CLI gets a fresh, swept state home.
  env.XDG_STATE_HOME = tmpDir('bro-e2e-state-');
  // the CONFIG layer is machine state too: HOME rides the whitelist,
  // so without a pin the child reads the operator's real
  // ~/.config/bro/config.json — a provider entry missing its type
  // (or any machine-specific key) leaks onto every fixture's stderr
  // and the help-contract fails on the operator's machine, not on the
  // code (bro-1yw09). `extra` spreads last, so a fixture that TESTS
  // the global layer can still pin its own.
  env.XDG_CONFIG_HOME = tmpDir('bro-e2e-config-');
  return { ...env, ...extra };
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Spawn `node dist/index.js <args>` — the real CLI, pipes captured. */
export function runCli(
  args: string[],
  opts: { cwd: string; input?: string; env?: Record<string, string> }
): CliResult {
  if (!existsSync(CLI_DIST)) {
    throw new Error('packages/cli/dist is missing — run `npm run build` before e2e tests');
  }
  const proc = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd: opts.cwd,
    input: opts.input ?? '',
    env: e2eEnv(opts.env),
    encoding: 'utf8',
    timeout: 60_000,
  });
  return {
    code: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
}

/** Run a successful one-peer `mesh pull` and pin both channels. Exit 0 is
 *  not enough here: per-peer sync failures are reported yet still exit 0,
 *  so the summary and the empty error channel are the real success signal. */
export function assertCleanMeshPull(opts: { cwd: string; env?: Record<string, string> }): void {
  const pull = runCli(['mesh', 'pull'], opts);
  assert.equal(pull.code, 0, pull.stderr);
  assert.equal(pull.stderr, '');
  assert.equal(pull.stdout, 'pulled 1/1 peer(s)\n');
}

/** Minimal `bd` — a JSON-file store behind a node shim, covering the
 *  surface the loop path shells out to. The db path travels via
 *  FAKE_BD_DB (inherited by the CLI's own bd calls AND the spawned
 *  agent's). Unhandled commands fail loudly so a new dependency on a
 *  real bd behavior shows up as a test failure, not a silent pass. */
const FAKE_BD = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const ENV_DB = process.env.FAKE_BD_DB
const fail = (m) => { console.error('fake bd: ' + m); process.exit(1) }
if (!ENV_DB) fail('FAKE_BD_DB unset')
// transient fs hiccups (EMFILE/EAGAIN on a loaded CI runner) must not
// read as an empty store or kill a bd call — retry first (bro-6u1tu)
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const retry = (fn) => {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) {
      if (i > 40) throw e
      pause(25)
    }
  }
}
const load = () => {
  try { return retry(() => JSON.parse(fs.readFileSync(DB, 'utf8'))) } catch { return { rows: [] } }
}
const save = (db) => retry(() => {
  // tmp+rename — a worker's own 'bd close' racing the loop's calls must
  // never hand a reader a torn store
  const tmp = DB + '.tmp.' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(db))
  fs.renameSync(tmp, DB)
})
const args = process.argv.slice(2)
const flags = {}
const pos = []
for (let i = 0; i < args.length; i++) {
  const t = args[i]
  if (t === '--json') continue
  if (t.startsWith('--')) {
    const k = t.slice(2)
    const valueFlags = new Set(['title', 'description', 'type', 'priority', 'labels', 'parent', 'external-ref', 'metadata', 'deps', 'reason', 'id', 'result', 'prevent', 'evidence', 'wake', 'C', 'older-than', 'dir'])
    if (args[i + 1] !== undefined && (!args[i + 1].startsWith('-') || valueFlags.has(k))) {
      const v = args[++i]
      // repeated --reason flags are positional per id on multi-close;
      // preserve them all instead of last-write-wins
      flags[k] = k === 'reason' && flags[k] !== undefined ? [].concat(flags[k], v) : v
    } else flags[k] = true
  } else if (/^-\\w$/.test(t)) {
    const k = t.slice(1)
    const valueFlagsShort = new Set(['d', 't', 'p', 'l', 'C'])
    if (args[i + 1] !== undefined && (!args[i + 1].startsWith('-') || valueFlagsShort.has(k))) {
      flags[k] = flags[k] === undefined ? args[++i] : [].concat(flags[k], args[++i])
    } else if (valueFlagsShort.has(k)) {
      fail('create -' + k + ' requires a value')
    } else {
      flags[k] = true
    }
  } else pos.push(t)
}
// real bd resolves BEADS_DIR BEFORE directory discovery — an ambient
// pin wins over both -C and cwd. A checkout carrying .beads/beads.json
// gets its own store under discovery; anything else falls back to the
// env-pinned db (the single-store fixture)
const dir = flags.C || process.cwd()
const ownDb = path.join(dir, '.beads', 'beads.json')
const DB = process.env.BEADS_DIR
  ? path.join(process.env.BEADS_DIR, 'beads.json')
  : fs.existsSync(ownDb) ? ownDb : ENV_DB
// FAKE_BD_HOOK=<json file> — deterministic mid-command mutation for
// check→write race tests. The hook counts matching command invocations
// across separate bd processes in <hook>.count; on the requested occurrence
// it applies declarative fixture actions BEFORE this process reads the store.
// Supported ops: writeFile {path,content}, setMetadataPath {id,value}.
const hookCmd = pos[0] === undefined && args[0] === '--version' ? '--version' : pos[0]
const HOOK = process.env.FAKE_BD_HOOK
if (HOOK && fs.existsSync(HOOK)) {
  const spec = JSON.parse(fs.readFileSync(HOOK, 'utf8'))
  if (spec.command === hookCmd) {
    const counter = HOOK + '.count'
    let seen = 0
    try { seen = Number(fs.readFileSync(counter, 'utf8')) } catch {}
    seen += 1
    fs.writeFileSync(counter, String(seen))
    if (seen === spec.occurrence) {
      for (const action of spec.actions || []) {
        if (action.op === 'writeFile') {
          fs.mkdirSync(path.dirname(action.path), { recursive: true })
          fs.writeFileSync(action.path, action.content || '')
        } else if (action.op === 'setMetadataPath') {
          const raw = load()
          const target = raw.rows.find((r) => r.id === action.id)
          if (!target) fail('hook row missing: ' + action.id)
          target.metadata = { ...(target.metadata || {}), path: action.value }
          save(raw)
        } else fail('hook op ' + action.op)
      }
    }
  }
}
const db = load()
// mkdir is the fixture store's atomic compare-and-set primitive: a
// merge-slot acquire must serialize load+write, not just rename the
// result atomically. The lock is deliberately small-scoped to acquire.
const withStoreLock = (fn) => {
  const lock = DB + '.lock'
  let owned = false
  for (let i = 0; i < 200 && !owned; i++) {
    try { fs.mkdirSync(lock); owned = true } catch (e) {
      if (e && e.code !== 'EEXIST') throw e
      pause(5)
    }
  }
  if (!owned) fail('merge-slot store lock timeout')
  try { return fn() } finally {
    try { fs.rmdirSync(lock) } catch {}
  }
}
const row = (id) => db.rows.find((r) => r.id === id)
const jsonOut = (v) => { process.stdout.write(JSON.stringify(v) + '\\n') }
const cmd = pos[0]
const cmdName = cmd === undefined && args[0] === '--version' ? '--version' : cmd
// opt-in invocation log — bulk-shape assertions count backend spawns
// without making every fixture pay for a trace file
if (process.env.FAKE_BD_LOG) {
  fs.appendFileSync(process.env.FAKE_BD_LOG, args.join(' ') + '\\n')
}
// FAKE_BD_WEDGE=<file> — a store-outage dial for failure-injection
// tests (bro-cu3q8): the file lists wedged commands, one per line.
// 'hang:<cmd>' sleeps past the caller's 15s budget so the spawn's own
// timeout reports the real incident signature 'spawnSync <bin>
// ETIMEDOUT'; a bare name (or '*') fails fast on the store's own
// outage line — 'no beads database' is what callers classify as the
// store-down shape, a generic refusal would read as a claim race.
// Absent file → healthy store.
const WEDGE = process.env.FAKE_BD_WEDGE
if (WEDGE && fs.existsSync(WEDGE)) {
  const spec = fs.readFileSync(WEDGE, 'utf8').split('\\n').map((l) => l.trim()).filter(Boolean)
  const hit = spec.find((l) => l === cmdName || l === 'hang:' + cmdName || l === '*')
  if (hit !== undefined) {
    if (hit.startsWith('hang:')) { pause(20_000); process.exit(0) }
    console.error('Error: no beads database found')
    process.exit(1)
  }
}
// one-shot claim-read failure injection (bro-etimout): a wedged store
// past bd's 15s budget makes the throwing bd() ready call throw — a
// non-zero exit throws identically for execFileSync callers. Scoped to
// the claim read's own argv signature (exclude-label) so the startup
// compat probe (ready -n 1, bdTry, non-throwing) never consumes the
// injection. The counter lives beside the db so each fresh bd process
// shares it.
if (process.env.FAKE_BD_READY_FAILS && cmd === 'ready' && args.includes('--exclude-label')) {
  const counter = DB + '.readyfails'
  let left = Number(process.env.FAKE_BD_READY_FAILS)
  try { left = Number(fs.readFileSync(counter, 'utf8')) } catch {}
  if (left > 0) {
    retry(() => fs.writeFileSync(counter, String(left - 1)))
    fail('spawnSync timeout ETIMEDOUT')
  }
}
switch (cmdName) {
  case '--version':
    console.log('bd 0.0.0-fake')
    break
  case 'where':
    jsonOut({ path: path.dirname(DB) })
    break
  case 'config':
    if (pos[1] === 'get' && pos[2] === 'issue_prefix') console.log('issue_prefix = fx')
    else if (pos[1] === 'get' && pos[2] === 'actor') console.log('actor = tester')
    else if (pos[1] === 'get' && pos[2] === 'types.custom') console.log((db.cfg || {})['types.custom'] || '')
    else if (pos[1] === 'set') { db.cfg = db.cfg || {}; db.cfg[pos[2]] = pos[3]; save(db) }
    else fail('config ' + pos.slice(1).join(' '))
    break
  case 'list': {
    let rows = db.rows
    if (flags.status) rows = rows.filter((r) => r.status === flags.status)
    if (flags.deferred) rows = rows.filter((r) => r.defer_until)
    if (!flags.all) rows = rows.filter((r) => r.status !== 'closed')
    const labs = [].concat(flags.l || [])
    for (const l of labs) rows = rows.filter((r) => (r.labels || []).includes(l))
    // real bd reads -n 0 as unlimited — slice(0,0) would eat every row
    if (flags.n !== undefined && Number(flags.n) > 0) rows = rows.slice(0, Number(flags.n))
    jsonOut(rows)
    break
  }
  case 'ready': {
    const ex = [].concat(flags['exclude-label'] || [])
    const rows = db.rows.filter(
      (r) => r.status === 'open' && !(r.labels || []).some((l) => ex.includes(l))
    )
    rows.sort((a, b) => (a.priority - b.priority) || String(a.created_at).localeCompare(String(b.created_at)))
    // real bd truncates a deep queue to its page — tests can opt in
    // with db.readyLimit to prove callers do not rely on membership
    const lim = db.readyLimit
    jsonOut(typeof lim === 'number' ? rows.slice(0, lim) : rows)
    break
  }
  case 'show': {
    // real bd answers found rows for every id — a partial miss omits
    // the miss (stderr warn, exit 0); a TOTAL multi-id miss exits 0
    // with an {error} envelope while a single miss exits 1
    const ids = pos.slice(1)
    const found = ids.map((id) => row(id)).filter(Boolean)
    if (found.length === 0) {
      if (ids.length > 1) {
        jsonOut({ error: 'no issues found matching the provided IDs', schema_version: 1 })
      } else {
        fail('Issue ' + ids[0] + ' not found')
      }
      break
    }
    for (const id of ids) {
      if (!row(id)) console.error('Issue ' + id + ' not found')
    }
    jsonOut(found)
    break
  }
  case 'create': {
    const id = 'fx-' + Math.random().toString(36).slice(2, 8)
    // real bd emits short flags (-d/-t/-p/-l) as often as long ones —
    // read both spellings or the row silently loses them
    const short = (k) => flags[k] ?? flags[k[0]]
    db.rows.push({
      id,
      title: typeof flags.title === 'string' ? flags.title : (flags.title === true ? fail('create --title requires a value') : (flags.title ? String(flags.title) : '')),
      description: short('description') || '',
      status: 'open',
      priority: Number(short('priority') ?? 2),
      issue_type: short('type') || 'task',
      labels: short('labels') !== undefined ? String(short('labels')).split(',') : [],
      external_ref: flags['external-ref'],
      created_at: new Date().toISOString(),
    })
    // --parent is a dep edge, not a field — record it so drill/queue
    // promote paths keep the child↔frame link real bd would write
    if (flags.parent) {
      db.deps = db.deps || []
      db.deps.push({ issue_id: id, depends_on_id: flags.parent, type: 'parent' })
    }
    save(db)
    // real bd answers create with the created row — callers read
    // title/status back off it, not just the id
    jsonOut(row(id))
    break
  }
  case 'update': {
    const ids = pos.slice(1)
    if (ids.length === 0) fail('update <id>…')
    if (flags.claim === true) {
      const r = row(ids[0])
      if (!r) fail('not found: ' + ids[0])
      if (r.status !== 'open') fail('already claimed: ' + r.id)
      r.status = 'in_progress'
      r.assignee = 'tester'
      r.updated_at = new Date().toISOString()
      save(db)
      break
    }
    // Conditional-update CAS (--if-status/--if-assignee): each id is its
    // own atomic mutation, like real bd; guard mismatches exit 13 while
    // successful ids still print on stdout. FAKE_BD_CLAIM_BEFORE_GUARD is
    // the race injector — it claims the named id inside the write's check
    // step, so only a real compare-and-set can refuse the close.
    const updated = []
    const failures = []
    const raceClaims = String(process.env.FAKE_BD_CLAIM_BEFORE_GUARD || '').split(',').filter(Boolean)
    for (const id of ids) {
      const r = row(id)
      if (!r) {
        failures.push({ id, error: 'issue not found', guard_mismatch: false })
        continue
      }
      if (raceClaims.includes(id)) {
        r.status = 'in_progress'
        r.assignee = 'racer'
        r.updated_at = new Date().toISOString()
      }
      const staleStatus = flags['if-status'] !== undefined && r.status !== String(flags['if-status'])
      const staleAssignee = flags['if-assignee'] !== undefined && String(r.assignee || '') !== String(flags['if-assignee'])
      if (staleStatus || staleAssignee) {
        const why = staleStatus
          ? 'status mismatch: ' + id + ' is ' + r.status + ', expected ' + String(flags['if-status'])
          : 'assignee mismatch: ' + id + ' is held by "' + String(r.assignee || '') + '", expected "' + String(flags['if-assignee']) + '"'
        failures.push({ id, error: why, guard_mismatch: true })
        continue
      }
      for (const [k, v] of Object.entries(flags)) {
        if (['json', 'claim', 'force', 'session', 'if-status', 'if-assignee', 'if-revision'].includes(k)) continue
        if (k === 'set-metadata') {
          for (const pair of [].concat(v)) {
            const eq = String(pair).indexOf('=')
            if (eq > 0) {
              r.metadata = r.metadata || {}
              r.metadata[String(pair).slice(0, eq)] = String(pair).slice(eq + 1)
            }
          }
        }
        else if (k === 'unset-metadata') {
          for (const key of [].concat(v)) {
            if (r.metadata) delete r.metadata[String(key)]
          }
        }
        else if (k === 'set-labels') { r.labels = String(v).split(',') }
        // real bd: add-label appends, remove-label drops — repeatable
        // flags arrive as an array from the arg scan above
        else if (k === 'add-label') { r.labels = [...new Set([...(r.labels || []), ...[].concat(v)])] }
        else if (k === 'remove-label') {
          const drop = new Set([].concat(v))
          r.labels = (r.labels || []).filter((l) => !drop.has(l))
        }
        else if (k === 'external-ref') { r.external_ref = v }
        // --defer <ts> is the snooze: defer_until + deferred status,
        // hidden from ready until a wake (real bd semantics)
        else if (k === 'defer') { r.defer_until = v; r.status = 'deferred' }
        else r[k] = v === true ? true : v
      }
      // real bd stamps updated_at on every write — LIFO and
      // most-recently-touched ordering depend on it
      r.updated_at = new Date().toISOString()
      updated.push(r)
    }
    save(db)
    if (args.includes('--json') && updated.length > 0) jsonOut(updated)
    if (failures.length > 0) {
      for (const f of failures) console.error('Error updating ' + f.id + ': ' + f.error)
      console.error(JSON.stringify({
        error: failures.length + ' of ' + ids.length + ' issues failed to update',
        failed: failures,
        schema_version: 1,
      }))
      process.exit(failures.every((f) => f.guard_mismatch) ? 13 : 1)
    }
    break
  }
  case 'close': {
    // multi-id close with positional --reason mapping, stamping every row
    // like real bd — the visibility guard's close-time comparison is
    // vacuous when the fixture leaves rows unstamped
    const ids = pos.slice(1)
    if (ids.length === 0) fail('close <id>…')
    const rows = ids.map((id) => {
      const r = row(id)
      if (!r) fail('not found: ' + id)
      return r
    })
    const reasons = flags.reason === undefined ? [] : [].concat(flags.reason)
    const closeRow = (r, i) => {
      r.status = 'closed'
      const stamp = new Date().toISOString()
      r.updated_at = stamp
      r.closed_at = stamp
      if (reasons[i]) r.close_reason = reasons[i]
      else if (typeof flags.reason === 'string') r.close_reason = flags.reason
    }
    // FAKE_BD_CLOSE_FAIL_AFTER=<n> — the backend closed n rows of the
    // multi-id batch before exiting nonzero. Sweep must report that
    // partial mutation instead of treating the chunk as all-or-nothing.
    const failAfter = Number(process.env.FAKE_BD_CLOSE_FAIL_AFTER)
    if (Number.isInteger(failAfter) && failAfter >= 0 && failAfter < rows.length) {
      rows.slice(0, failAfter).forEach(closeRow)
      save(db)
      console.error('fake bd: close partially applied before failing')
      process.exit(1)
    }
    rows.forEach(closeRow)
    save(db)
    break
  }
  case 'reopen': {
    const r = row(pos[1])
    if (!r) fail('not found: ' + pos[1])
    r.status = 'open'
    save(db)
    break
  }
  case 'undefer': {
    // bd undefer <id>… — the snooze's release: back to open, defer_until
    // cleared; the assignee survives (real bd keeps it)
    for (const id of pos.slice(1)) {
      const r = row(id)
      if (!r) fail('not found: ' + id)
      r.status = 'open'
      delete r.defer_until
    }
    save(db)
    break
  }
  case 'note': {
    const r = row(pos[1])
    if (!r) fail('not found: ' + pos[1])
    r.notes = ((r.notes || '') + '\\n' + pos.slice(2).join(' ')).trim()
    save(db)
    break
  }
  case 'merge-slot': {
    // the real slot is one persisted owner: acquire contends, release
    // clears, and --holder verifies the release's compare token
    db.mergeSlot = db.mergeSlot || { holder: null }
    if (pos[1] === 'create') break
    if (pos[1] === 'acquire') {
      withStoreLock(() => {
        const fresh = load()
        fresh.mergeSlot = fresh.mergeSlot || { holder: null }
        if (fresh.mergeSlot.holder) {
          jsonOut({ acquired: false, holder: fresh.mergeSlot.holder, id: 'fx-merge-slot' })
        } else {
          fresh.mergeSlot.holder = typeof flags.holder === 'string' ? flags.holder : 'tester'
          save(fresh)
          jsonOut({ acquired: true, holder: fresh.mergeSlot.holder, id: 'fx-merge-slot' })
        }
      })
      break
    }
    if (pos[1] === 'check') {
      jsonOut({ available: !db.mergeSlot.holder, holder: db.mergeSlot.holder, waiters: [] })
      break
    }
    if (pos[1] === 'release') {
      if (flags.holder !== undefined && flags.holder !== db.mergeSlot.holder) {
        fail('merge-slot release holder mismatch')
      }
      db.mergeSlot.holder = null
      save(db)
      jsonOut({ released: true })
      break
    }
    fail('merge-slot ' + pos[1])
  }
  case 'kv': {
    // the learn store's surface — a flat {key: value} map beside rows
    db.kv = db.kv || {}
    const sub = pos[1]
    if (sub === 'set') {
      // missing operands must fail loudly — a silent no-write would
      // green a test while real bd errors
      if (pos[2] === undefined || pos[3] === undefined) fail('kv set <key> <value>')
      db.kv[pos[2]] = pos[3]; save(db)
    }
    else if (sub === 'get') {
      if (db.kv[pos[2]] === undefined) { console.error(pos[2] + ' (not set)'); process.exit(1) }
      console.log(db.kv[pos[2]])
    }
    else if (sub === 'clear') { delete db.kv[pos[2]]; save(db) }
    else if (sub === 'list') { jsonOut(db.kv) }
    else fail('kv ' + sub)
    break
  }
  case 'memories': {
    // real bd memories --json answers {key: content, schema_version}
    // — db.memories seeds via the fixture db file, not a remember cmd
    jsonOut({ ...(db.memories || {}), schema_version: 1 })
    break
  }
  case 'dep': {
    // dep add <id> <to> — records the edge verbatim (external:<…>:<…>
    // refs included) so tests can assert dep wiring happened
    if (pos[1] === 'add') {
      if (pos[2] === undefined || pos[3] === undefined) fail('dep add <id> <to>')
      const r = row(pos[2])
      if (!r) fail('not found: ' + pos[2])
      db.deps = db.deps || []
      // --type persists with the edge — a hydrated dep list filters
      // on it, and bd's default is 'blocks'
      db.deps.push({ from: pos[2], to: pos[3], type: flags.type || 'blocks' })
      save(db)
      break
    }
    if (pos[1] === 'list' && pos.length === 3) {
      // real bd answers a single-id dep list with hydrated neighbor
      // rows carrying dependency_type; bare and multi-id queries keep
      // the raw edge records (wiring asserts read those)
      const want = pos[2]
      const rels = flags.t === undefined ? undefined : [].concat(flags.t)
      const up = Object.keys(flags).includes('direction=up')
      const out = []
      for (const e of db.deps || []) {
        const from = e.issue_id !== undefined ? e.issue_id : e.from
        const to = e.depends_on_id !== undefined ? e.depends_on_id : e.to
        const other = up ? (to === want ? from : undefined) : (from === want ? to : undefined)
        if (other === undefined) continue
        if (rels !== undefined && !rels.includes(e.type)) continue
        const r = row(other)
        if (r !== undefined) out.push({ ...r, dependency_type: e.type })
      }
      jsonOut(out)
      break
    }
    jsonOut(db.deps || [])
    break
  }
  case 'ship': {
    // real bd: finds the issue by its export:<cap> label, refuses an
    // open one unless --force, then pins provides:<cap>
    const cap = pos[1]
    if (cap === undefined) fail('ship <capability>')
    const r = db.rows.find((x) => (x.labels || []).includes('export:' + cap))
    if (!r) fail('no issue found with export:' + cap + ' label')
    if (r.status !== 'closed' && flags.force !== true) {
      fail('issue ' + r.id + ' is not closed — use --force to override')
    }
    r.labels = [...new Set([...(r.labels || []), 'provides:' + cap])]
    save(db)
    break
  }
  case 'children':
    jsonOut([])
    break
  case 'mol': {
    // learn capture --mol harvests bd mol show — db.mols[id] seeds it;
    // convoy/sweep pours a generated formula — a root row + the line
    // pourFormula parses is the contract
    if (pos[1] === 'pour') {
      const id = 'fx-mol-' + (db.rows.length + 1)
      db.rows.push({ id, title: pos[2], status: 'open', issue_type: 'epic' })
      save(db)
      console.log('Root issue: ' + id)
      break
    }
    if (pos[1] === 'wisp' && pos[2] === 'list') { jsonOut({ wisps: db.wisps || [] }); break }
    if (pos[1] !== 'show') fail('mol ' + (pos[1] || ''))
    const m = (db.mols || {})[pos[2]]
    if (!m) fail('no molecule ' + pos[2])
    jsonOut(m)
    break
  }
  case 'set-state': {
    // dim=value → label dim:value (drop the dimension's old label first)
    const r = row(pos[1])
    if (!r) fail('not found: ' + pos[1])
    const eq = (pos[2] || '').indexOf('=')
    if (eq < 0) fail('set-state <id> dim=value')
    const dim = pos[2].slice(0, eq), val = pos[2].slice(eq + 1)
    r.labels = (r.labels || []).filter((l) => !l.startsWith(dim + ':'))
    r.labels.push(dim + ':' + val)
    save(db)
    break
  }
  case 'orphans': {
    // commit scanning is bd's job even in the fixture — tests seed the
    // verdict rows bd would answer, never reimplement the scan here
    jsonOut(db.orphans || [])
    break
  }
  case 'export': {
    const lines = db.rows.filter((r) => r.ephemeral !== true).map((r) => JSON.stringify(r))
    const out = lines.join('\\n') + (lines.length ? '\\n' : '')
    if (flags.o) { require('node:fs').writeFileSync(flags.o, out) }
    else process.stdout.write(out)
    break
  }
  case 'provenance': {
    if (pos[1] === 'record') {
      db.prov = db.prov || {}
      const id = flags.issue
      db.prov[id] = [...(db.prov[id] || []), { kind: flags.kind, source: flags.source, ref: flags.ref }]
      save(db)
      break
    }
    if (pos[1] !== 'log') fail('provenance ' + (pos[1] || ''))
    if ((db.provFail || []).includes(pos[2])) fail('provenance log failed')
    jsonOut((db.prov || {})[pos[2]] || [])
    break
  }
  case 'prune': {
    const m = /^(\\d+)d$/.exec(flags['older-than'] || '')
    const days = m ? Number(m[1]) : 0
    const cut = Date.now() - days * 86400000
    const drop = (r) => r.status === 'closed' && r.ephemeral !== true &&
      Date.parse(r.closed_at || '') < cut
    const n = db.rows.filter(drop).length
    if (!flags.force && !flags['dry-run']) { console.log(n + ' bead(s) would prune'); break }
    db.rows = db.rows.filter((r) => !drop(r))
    save(db)
    console.log('Pruned ' + n + ' issue(s)')
    break
  }
  case 'flatten':
    console.log('flattened')
    break
  case 'info':
    jsonOut({ database_path: path.join(path.dirname(DB), 'beads.db') })
    break
  case 'delete': {
    const i = db.rows.findIndex((r) => r.id === pos[1])
    if (i >= 0) db.rows.splice(i, 1)
    save(db)
    break
  }
  case 'sync':
    break
  default:
    fail('unhandled: ' + args.join(' '))
}
`;

/** A healthy-empty docker for fixtures on docker-less hosts — `version`
 *  answers, `ps` lists nothing, anything else is a 'No such object'
 *  failure. docker is a registered agents backend: fixtures that assert
 *  a 'gone' verdict need every backend healthy, or the plane degrades
 *  and the verdict flips to 'unverified'. Tests that exercise a broken
 *  daemon overwrite this stub in their own binDir. */
const FAKE_DOCKER = `#!/bin/sh
if [ "$1" = version ]; then echo "25.0.0-fake"; exit 0; fi
if [ "$1" = ps ]; then exit 0; fi
echo "Error: No such object" >&2; exit 1
`;

/** Capability probe for bd-dependent tests — the "needs-bd" gate.
 *  `bd --version` alone can't tell a CGO-less build: it prints fine,
 *  then `bd init` dies mid-test on the missing store backend. Probe a
 *  real init in a scratch dir instead; the returned string is what
 *  `t.skip` should print. `undefined` means bd fully works. */
export function bdStoreBlocker(): string | undefined {
  const dir = tmpDir('bro-bd-probe-');
  try {
    if (bdTry(['--version'], 10_000, dir).code !== 0) {
      return 'bd not installed';
    }
    // a checkout-shaped scratch: a bd build that insists on a git
    // worktree for init must probe "store works", never "dir had no git"
    git(['init', '-q'], dir);
    const r = bdTry(['init', '--stealth', '--skip-agents', '--skip-hooks', '--quiet'], 30_000, dir);
    return r.code === 0
      ? undefined
      : `bd cannot init a store (CGO-less build?): ${r.err.trim().split('\n')[0] ?? r.code}`;
  } finally {
    // bd/dolt can spawn a background daemon on init; rmSync the probe dir
    // must retry and not rely on the process-exit sweep (which races the
    // still-starting daemon). Remove from the exit sweep to avoid double
    // cleanup.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      const idx = tmpDirs.indexOf(dir);
      if (idx >= 0) tmpDirs.splice(idx, 1);
    } catch {
      // keep the directory registered so the exit sweep still sees it
    }
  }
}

/** Install the fake bd into <dir>/bin and seed its store. Rows take the
 *  `fx-` prefix — the store's configured issue_prefix. */
export function installFakeBd(
  dir: string,
  rows: Array<Record<string, unknown>> = []
): { binDir: string; db: string } {
  const binDir = join(dir, 'bin');
  const db = join(dir, 'beads.json');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'bd'), FAKE_BD);
  chmodSync(join(binDir, 'bd'), 0o755);
  writeFileSync(join(binDir, 'docker'), FAKE_DOCKER);
  chmodSync(join(binDir, 'docker'), 0o755);
  writeBeads(db, rows);
  return { binDir, db };
}

export function writeBeads(
  db: string,
  rows: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {}
): void {
  writeFileSync(db, JSON.stringify({ ...extra, rows }));
}

/** Test-side read with the same CI-jitter shield the embedded fakes
 *  carry — a transient EMFILE/EAGAIN on a loaded runner must not fail
 *  an assertion path (bro-6u1tu). ~1s of retries, then it throws. */
function readJsonRetry(path: string): unknown {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      if (i > 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function readBeads(db: string): Array<Record<string, unknown>> {
  return (readJsonRetry(db) as { rows: Array<Record<string, unknown>> }).rows;
}

/** A second git checkout beside `main` — git-initialized so
 *  gitCommonDir resolves, origin-derived rig `mesh://acme/<name>`, own
 *  beads store (`<dir>/.beads/beads.json` — the fake bd's per-checkout
 *  discovery picks it over FAKE_BD_DB). The cross-repo mesh/request
 *  fixtures' target side. */
export function initTarget(root: string, name: string): { dir: string; db: string } {
  const dir = join(root, name);
  git(['init', '-q', '-b', 'main', dir], root);
  git(['config', 'user.email', 't@t'], dir);
  git(['config', 'user.name', 't'], dir);
  git(['remote', 'add', 'origin', `https://github.com/acme/${name}.git`], dir);
  git(['commit', '-qm', 'init', '--allow-empty'], dir);
  const db = join(dir, '.beads', 'beads.json');
  mkdirSync(join(dir, '.beads'), { recursive: true });
  writeBeads(db, []);
  return { dir, db };
}

export function bead(db: string, id: string): Record<string, unknown> | undefined {
  return readBeads(db).find(r => r.id === id);
}

/** /proc proof the pid still runs OUR wrapper — the wrapper's argv
 *  carries the handle path as a positional arg, so the run token
 *  matches verbatim. This is what makes the group kill safe: a stale
 *  handle or registry row can name a pid the OS has since recycled,
 *  and a blind kill(-p) would land on a stranger's whole process
 *  group. Unreadable /proc (raced exit, non-Linux) is never a target —
 *  a leaked fixture process beats a killed foreign one. */
function pidRunsToken(pid: number, token: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(token);
  } catch {
    return false;
  }
}

/** The run's process tree — pid, group and starttime off one /proc
 *  scan, taken BEFORE the first signal: a setsid'd descendant leads its
 *  own session and group, so kill(-wrapperPgid) never reaches it, and
 *  the moment the wrapper dies it reparents to init — the parentage is
 *  the only way left to find it (spec bro-ybo8z; the same pre-signal
 *  snapshot the production `down` takes). pid+starttime keeps a
 *  recycled pid out of the kill list. Empty where /proc is absent
 *  (non-Linux). */
function descendantTree(root: number): Array<{ pid: number; pgrp: number; start: string }> {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return [];
  }
  const children = new Map<number, Array<{ pid: number; pgrp: number; start: string }>>();
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const row = { pid, pgrp: Number(rest[2]), start: rest[19] ?? '' };
      children.set(Number(rest[1]), [...(children.get(Number(rest[1])) ?? []), row]);
    } catch {
      // a process vanishing mid-scan belongs to no tree
    }
  }
  const tree: Array<{ pid: number; pgrp: number; start: string }> = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) {
    for (const row of children.get(cur) ?? []) {
      if (seen.has(row.pid)) {
        continue;
      }
      seen.add(row.pid);
      queue.push(row.pid);
      tree.push(row);
    }
  }
  return tree;
}

/** SIGKILL a run pid's whole group — detached workers lead their own
 *  group. Self/parent pids are never signaled: tests pin their own
 *  pid into registries to fake 'running'. A needle-verified pid is
 *  provably ours; without a needle the caller's own registry pid
 *  keeps the old trust — a FILE-derived pid never gets here without
 *  one. The tree snapshot rides BEFORE the signal: a setsid-escaped
 *  descendant (the `setsid sleep` fixture shape) leaves the wrapper's
 *  group, and after the wrapper dies it is unreachable — each snapshotted
 *  member still alive with its recorded starttime then gets its OWN
 *  group signaled, so an early assertion failure can never leak it. */
function killVerifiedGroup(pid: number, needle: string | undefined): void {
  if (
    pid === process.pid ||
    pid === process.ppid ||
    (needle !== undefined && !pidRunsToken(pid, needle))
  ) {
    return;
  }
  const tree = descendantTree(pid);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
  for (const m of tree) {
    // starttime-verified liveness: a recycled member pid (or the group
    // it would name) is a stranger's — never signal it
    if (m.pid === pid || m.start === '' || !pidAlive(m.pid, m.start)) {
      continue;
    }
    try {
      process.kill(-m.pgrp, 'SIGKILL');
    } catch {
      // already gone, or its group emptied with it
    }
  }
}

/** The pid a run-scoped handle names — absent file, absent run, or a
 *  pre-handshake run all read as none. */
function handlePid(main: string, token: string | undefined): number | undefined {
  // truthiness, not `=== undefined`: an empty token is equally absent
  // (the `.handle` file it would name never exists) and a string
  // comparison guard here reads as a timing-attack pattern to static
  // analysis without ever comparing secret bytes
  if (!token) {
    return undefined;
  }
  try {
    const owner = handleOwner(
      readFileSync(join(main, '.git', 'bro', 'agents', `${token}.handle`), 'utf8')
    );
    return owner?.pid;
  } catch {
    return undefined; // no handle — plain-shape run or pre-handshake
  }
}

/** SIGKILL a spawned run's whole unit — the recorded pid's group plus
 *  the run-scoped handle's group when the worker named a different
 *  pid (exec-style `systemd-run --scope` keeps them equal; a
 *  fork-style one would differ, bro-ybo8z). Pids are cmdline-verified
 *  against the run token before the group signal — the wrapper's argv
 *  carries the handle path, so `<id>.<runId>.` proves ownership and
 *  the trailing dot keeps a shared prefix from aliasing another run. */
export function killRun(
  main: string,
  run: { pid?: unknown; runId?: unknown; agentId?: unknown; id?: unknown }
): void {
  const agentId = [run.agentId, run.id].find((x): x is string => typeof x === 'string');
  const token =
    agentId !== undefined && typeof run.runId === 'string' ? `${agentId}.${run.runId}` : undefined;
  const pids = new Set<number>();
  if (typeof run.pid === 'number' && run.pid > 0) {
    pids.add(run.pid);
  }
  const h = handlePid(main, token);
  if (h !== undefined) {
    pids.add(h);
  }
  const needle = token ? `${token}.` : undefined;
  for (const p of pids) {
    killVerifiedGroup(p, needle);
  }
}

/** SIGKILL every live handle in the repo's agents dir — the reaper for
 *  runs whose registry row is already gone (a worker self-published
 *  before its launcher died, or the fixture only knows the log pid).
 *  Every handle read is verified against its own filename token —
 *  a leftover file outlives its run, and the pid it names may be a
 *  recycled stranger's by the time cleanup sweeps. */
export function killRunHandles(main: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(join(main, '.git', 'bro', 'agents'));
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.endsWith('.handle')) {
      continue;
    }
    try {
      const owner = handleOwner(readFileSync(join(main, '.git', 'bro', 'agents', n), 'utf8'));
      if (owner !== null) {
        killVerifiedGroup(owner.pid, n);
      }
    } catch {
      // unreadable handle — not a kill target
    }
  }
}

/** The landed-claim verdict every act settle path owes — the bead is
 *  closed with the merge link as its close reason; stderr (when the
 *  caller holds one) carries the `act: <id> closed` line. */
export function assertLandedBead(db: string, id: string, stderr?: string): void {
  if (stderr !== undefined) {
    assert.ok(stderr.includes(`${id} closed`));
  }
  const row = bead(db, id);
  assert.equal(row?.status, 'closed');
  assert.match(String(row?.close_reason), /landed via/);
}

export const FAKE_BEAD = {
  priority: 1,
  issue_type: 'task',
  status: 'open',
  created_at: '2026-01-01T00:00:00Z',
  labels: [] as string[],
};

/** The review-host connector the fixture repo loads as an external
 *  plugin — every facade probe reads host.json so tests and the fake
 *  agent can script the PR lifecycle mid-run (threads cleared by a fix
 *  round, a PR closed under the gate's feet, a merge that reports a
 *  queue hold). */
const FAKE_HOST_PLUGIN = `// e2e fixture — a review-host connector driven by host.json beside this file
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const STATE = join(dirname(fileURLToPath(import.meta.url)), 'host.json')
// a transient fs hiccup (EMFILE/EAGAIN on a loaded CI runner) must not
// read as a dead host — a one-shot load throw settles as 'lookup-error'
// and parks a member whose PR exists (the batch e2e's '4 landed'
// flake, bro-6u1tu). ~1s of retries; a deterministic bad state still
// throws, just late.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const retry = (fn) => {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) {
      if (i > 40) throw e
      pause(25)
    }
  }
}
const load = () => retry(() => JSON.parse(readFileSync(STATE, 'utf8')))
// host.json is shared by this process and every detached worker — a
// read-modify-write needs a cross-process critical section (mkdir is
// atomic), and every write goes through tmp+rename so a reader never
// sees a torn file. Without it the batch e2e flakes: a stale save
// resurrects a merged PR and concurrent spawns clobber each other's
// events.
const LOCK = STATE + '.lock'
const save = (s) => {
  const tmp = STATE + '.tmp.' + process.pid
  retry(() => {
    writeFileSync(tmp, JSON.stringify(s))
    renameSync(tmp, STATE)
  })
}
const withState = (fn) => {
  for (let i = 0; ; i++) {
    try { mkdirSync(LOCK); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (i > 2000) throw new Error('host state lock wedged')
      pause(5)
    }
  }
  try { const s = load(); const r = fn(s); save(s); return r }
  finally { rmSync(LOCK, { recursive: true, force: true }) }
}
// the loop run-record plane, snapshotted in-band (bro-wg896): the
// registry path must leave bro/loop/<slug>.json live while a worker
// runs and through the findPr settle window, retiring it once the
// armed watch marker owns custody — prsForBranch catches the settle
// read, checks the post-arm gate polls
const peekLoop = (s, at) => {
  const recs = {}
  try {
    const ld = join(process.cwd(), '.git', 'bro', 'loop')
    for (const f of readdirSync(ld).filter((f) => f.endsWith('.json'))) {
      recs[f.slice(0, -'.json'.length)] = JSON.parse(readFileSync(join(ld, f), 'utf8'))
    }
  } catch { /* no loop dir = an empty plane — still a real peek */ }
  s.loopPeeks = (s.loopPeeks ?? []).concat([{ at, records: recs }])
}
const facade = {
  resolveRepo: () => 'o/r',
  prLink: (_repo, pr) => '[#' + pr + '](https://example.test/o/r/pull/' + pr + ')',
  currentPr: () => null,
  prsForBranch: (branch, state) => withState((s) => {
    if (s.prLookupFails) throw new Error('host unreachable')
    peekLoop(s, 'pr-lookup')
    // per-branch PRs (stack e2e) — {prs: {'stack/s/1-x': {number, state, baseRef}}}
    // the map is authoritative: an unmapped branch has NO PR — falling
    // through to the global prOpened would lend an unrelated PR to a
    // stack branch
    if (s.prs) {
      const p = s.prs[branch]
      if (!p) return []
      if (state === 'all') return [p.number]
      return p.state === 'OPEN' ? [p.number] : []
    }
    return s.prOpened ? [s.pr ?? 7] : []
  }),
  // the fleet listing the ceiling + reconcile read — same projection
  // rules as prsForBranch (prs map authoritative, flat flag legacy)
  openPrs: () => withState((s) => {
    if (s.prs) {
      return Object.values(s.prs)
        .filter((p) => (p.state ?? s.prState ?? 'OPEN') === 'OPEN')
        .map((p) => ({ pr: p.number, headRef: p.headRef }))
    }
    return s.prOpened
      ? [{ pr: s.pr ?? 7, headRef: s.openPrHead ?? s.headRef ?? 'loop/fx-a' }]
      : []
  }),
  parsePrRef: () => null,
  prMeta: (t) => withState((s) => {
    // readQueues.meta — the same mid-flight race scripting as
    // readQueues.checks: each call shifts one partial-meta overlay, so a
    // test can script 'OPEN + head aaa at the gate, MERGED (or a moved
    // head) at the fixer's own re-probe'
    let over = {}
    const mq = s.readQueues?.meta
    if (Array.isArray(mq) && mq.length > 0) {
      s.readQueues.meta = mq.slice(1)
      over = mq[0] ?? {}
    }
    const per = s.prs
      ? Object.values(s.prs).find((p) => p.number === t.pr) ?? {}
      : {}
    return {
      state: per.state ?? s.prState ?? 'OPEN',
      isDraft: !!(per.isDraft ?? s.isDraft),
      url: 'https://example.test/o/r/pull/' + t.pr,
      headSha: per.headSha ?? s.headSha ?? 'abc123',
      headRef: per.headRef ?? s.headRef ?? 'loop/fx-a',
      baseRef: per.baseRef ?? s.baseRef ?? 'main',
      mergeable: per.mergeable ?? s.mergeable ?? 'MERGEABLE',
      mergeState: per.mergeState ?? s.mergeState ?? 'CLEAN',
      // who landed it — the host's merge record (GitHub's mergedBy.login)
      mergedBy: per.mergedBy ?? s.mergedBy,
      // the merge commit the host recorded once the PR landed
      mergeSha: per.mergeSha ?? s.mergeSha,
      // the review verdict axis (bro-n1foa) — seeded flat or per-PR
      reviewDecision: per.reviewDecision ?? s.reviewDecision,
      ...over,
    }
  }),
  mergedPrInfo: () => { throw new Error('not merged') },
  mergedPrs: () => [],
  checks: (t) => withState((s) => {
    // mid-poll snapshot of the watch-marker dir — a waitForGate caller
    // that armed watch: holds the marker for the fetch's duration, so
    // the loop's gate wait is observable exactly like act wait's
    try {
      const wd = join(process.cwd(), '.git', 'bro', 'watches')
      s.watchPeeks = (s.watchPeeks ?? []).concat(
        readdirSync(wd)
          .filter((f) => f.endsWith('.json'))
          .map((f) => ({ file: f, marker: JSON.parse(readFileSync(join(wd, f), 'utf8')) }))
      )
      peekLoop(s, 'gate')
    } catch {}
    // a readQueues.checks list overrides everything — each call shifts
    // one entry, so a test can script 'red at the gate snapshot, green
    // at the fixer re-probe' (the mid-flight resolution race, bro-atb2g)
    const cq = s.readQueues?.checks
    if (Array.isArray(cq) && cq.length > 0) {
      s.readQueues.checks = cq.slice(1)
      return cq[0]
    }
    // per-PR checks — a mapped entry carries its own check list (with a
    // clearAfterMerge trigger: once that PR lands in events, this one's
    // checks go green — the round-robin "A pending while B merges" cue)
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) {
        if (
          p.clearAfterMerge !== undefined &&
          (s.events ?? []).some((e) => e.merge === p.clearAfterMerge)
        ) {
          p.checks = []
        }
        return p.checks ?? s.checks ?? []
      }
    }
    return s.checks ?? []
  }),
  checkAnnotations: (_repo, sha, names) => withState((s) => {
    // record the sha each probe targeted — a fixer re-probe on a moved
    // head must read the LIVE sha, never the gate's stale one
    s.annotationReads = (s.annotationReads ?? []).concat([sha])
    // readQueues.annotations — each call shifts one map (the same
    // mid-flight race scripting as readQueues.checks)
    const aq = s.readQueues?.annotations
    let all = s.annotations ?? {}
    if (Array.isArray(aq) && aq.length > 0) {
      s.readQueues.annotations = aq.slice(1)
      all = aq[0] ?? {}
    }
    // names-given callers read exactly that set — an unrequested check
    // never appears (absent key = no annotations endpoint, like gh).
    // An explicit null is the fake's 'fetch failed' — it passes through
    // as sast_unknown; an absent name is a clean read
    const keys = names ? [...names] : Object.keys(all)
    return new Map(keys.map((k) => [k, Object.hasOwn(all, k) ? all[k]! : 0]))
  }),
  reviewedShas: () => load().reviewedShas ?? ['abc123'],
  reviewThreads: async () => withState((s) => {
    // readQueues.threads — the same mid-flight race scripting as
    // readQueues.checks: each call shifts one list, so a test can
    // script 'open at the gate snapshot, resolved at the fixer fetch'
    // (the skipped fix round's no-spawn refund, bro-36bhc review)
    const tq = s.readQueues?.threads
    if (Array.isArray(tq) && tq.length > 0) {
      s.readQueues.threads = tq.slice(1)
      return tq[0]
    }
    return s.threads ?? []
  }),
  resolveThread: () => {},
  replyThread: () => {},
  // the standing-veto probe + dismissal (bro-n1foa) — host.json carries
  // the reviews verbatim under vetoReviews; dismissReview records the
  // call and clears the entry, moving reviewDecision when the last
  // veto lifts so a post-dismiss act status reads the new world
  vetoReviews: async (t) =>
    withState((s) => {
      // readQueues.vetoReviews — the same mid-flight race scripting as
      // readQueues.threads: each call shifts one list, so a test can
      // script 'stale at the first probe, live at the pre-dismissal
      // re-read' (the TOCTOU narrowing, codeant/coderabbit round)
      const vq = s.readQueues?.vetoReviews
      if (Array.isArray(vq) && vq.length > 0) {
        s.readQueues.vetoReviews = vq.slice(1)
        return (vq[0] ?? []).map((v) => ({ ...v }))
      }
      const per = s.prs
        ? Object.values(s.prs).find((p) => p.number === t.pr) ?? {}
        : {}
      return ((per.vetoReviews ?? s.vetoReviews) ?? []).map((v) => ({ ...v }))
    }),
  dismissReview: (t, reviewId, message) =>
    withState((s) => {
      s.dismissals = (s.dismissals ?? []).concat([{ pr: t.pr, review: reviewId, message }])
      const drop = (list) => (list ?? []).filter((v) => v.id !== reviewId)
      const settle = (entry) => {
        // settle the SAME effective list vetoReviews() resolves —
        // entry.vetoReviews ?? s.vetoReviews — or an entry inheriting
        // the flat list drops to [] and its surviving live vetoes
        // vanish while reviewDecision still flips (codeant/coderabbit
        // on PR #1020). The filtered result persists on the selected
        // PR's entry only; s.vetoReviews stays for other inheritors.
        const vetoes = drop(entry.vetoReviews ?? s.vetoReviews)
        entry.vetoReviews = vetoes
        if (vetoes.length === 0 && entry.reviewDecision === 'CHANGES_REQUESTED') {
          entry.reviewDecision = 'REVIEW_REQUIRED'
        }
      }
      // only the targeted PR's entry settles — a dismissal on PR 7 must
      // never rewrite PR 8's standing veto (multi-PR gate fidelity)
      if (s.prs) {
        const p = Object.values(s.prs).find((p) => p.number === t.pr)
        if (p) settle(p)
      } else {
        settle(s)
      }
    }),
  // per-PR labels/body — the prs map's entries carry them; the flat
  // single-PR path uses s.labels/s.prBody (spec bro-c650l ownership)
  labels: (t) => {
    const s = load()
    if (s.labelsThrow) throw new Error('labels endpoint down')
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) return p.labels ?? []
    }
    return s.labels ?? []
  },
  prUpdatedAt: () => null,
  prBody: (t) => {
    const s = load()
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) return p.body ?? ''
    }
    return s.prBody ?? ''
  },
  updatePrBody: (t, body) => withState((s) => {
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) {
        p.body = body
        return
      }
    }
    s.prBody = body
  }),
  createLabel: () => {},
  addLabel: (t, label) => withState((s) => {
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) {
        p.labels = (p.labels ?? []).concat(label)
        return
      }
    }
    s.labels = (s.labels ?? []).concat(label)
  }),
  removeLabel: (t, label) => withState((s) => {
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) {
        p.labels = (p.labels ?? []).filter((l) => l !== label)
        return
      }
    }
    s.labels = (s.labels ?? []).filter((l) => l !== label)
  }),
  retargetPr: (t, base) => withState((s) => {
    s.retargets = (s.retargets ?? []).concat([{ pr: t.pr, base }])
    if (s.prs) {
      for (const p of Object.values(s.prs)) {
        if (p.number === t.pr) p.baseRef = base
      }
    }
    return true
  }),
  updateBranch: (t) => withState((s) => {
    if (s.updateFails) return false
    s.events = (s.events ?? []).concat([{ update: t.pr }])
    if (s.prs) {
      const p = Object.values(s.prs).find((p) => p.number === t.pr)
      if (p) {
        p.mergeState = 'CLEAN'
        p.headSha = 'updated-' + t.pr
        return true
      }
    }
    s.mergeState = 'CLEAN'
    s.headSha = 'updated-' + t.pr
    return true
  }),
  mergePr: (t, opts) => withState((s) => {
    // Refusals are not landings: check every scripted/structural refusal
    // before recording the success side effects tests assert on.
    if (s.mergeError !== undefined) throw new Error(String(s.mergeError))
    const per = s.prs
      ? Object.values(s.prs).find((p) => p.number === t.pr)
      : undefined
    const current = per?.headSha ?? s.headSha ?? 'abc123'
    if (opts?.expectedHeadSha !== undefined && opts.expectedHeadSha !== current) {
      throw new Error('head sha mismatch: expected ' + opts.expectedHeadSha + ', current ' + current)
    }
    s.merges = (s.merges ?? 0) + 1
    s.events = (s.events ?? []).concat([{ merge: t.pr }])
    s.mergeOpts = (s.mergeOpts ?? []).concat([{ pr: t.pr, opts }])
    // merge order is asserted in stack e2e — per-layer must go bottom→top
    s.mergeLog = (s.mergeLog ?? []).concat([t.pr])
    // a merge lands on the per-branch entry too — otherwise a mapped
    // stack member keeps reporting OPEN after its merge
    if (per !== undefined) {
      per.state = per.mergeResult ?? s.mergeResult ?? 'MERGED'
      if (per.state === 'MERGED') per.mergeSha = per.mergeSha ?? 'merge-' + current
      return per.state
    }
    s.prState = s.mergeResult ?? 'MERGED'
    if (s.prState === 'MERGED') s.mergeSha = s.mergeSha ?? 'merge-' + current
    return s.prState
  }),
}
// the stacks facade — host.json cascade: {retarget, rebase} scripts
// platform ownership for every PR-carrying member (GitLab-style
// retarget-only, GitHub-style retarget+remote-rebase). The stacks map
// is the host's stack registry: publish writes branch → stack id for
// every member, growing a shared id when some already belong;
// membership reads it back. Only claimed via connectors.stacks — the
// git connector's dir match wins unnamed.
const stacksFacade = {
  openHint: (m) => 'fake-mr create --base ' + m.base,
  cascade: (m) => {
    const s = load()
    return s.cascade !== undefined && m.pr !== undefined
      ? s.cascade
      : { retarget: false, rebase: false }
  },
  membership: (m) => {
    const id = load().stacks?.[m.branch]
    return id === undefined ? null : { id }
  },
  publish: (members) => withState((s) => {
    // publishGap scripts the unproven-publish shape — link "ran" but
    // the membership readback reports nothing, so the stack registry
    // stays empty and the verb returns null
    if (s.publishGap) {
      return null
    }
    s.stacks = s.stacks ?? {}
    const existing = members.map((m) => s.stacks[m.branch]).find((i) => i !== undefined)
    const id = existing ?? (s.nextStackId = (s.nextStackId ?? 900) + 1)
    for (const m of members) {
      s.stacks[m.branch] = id
    }
    return { id, size: members.length }
  }),
}
export default {
  name: 'fakehost-cmd',
  summary: 'e2e fixture',
  run: () => {},
  connectors: [{ name: 'fakehost', matchRemote: () => false, reviews: () => facade, stacks: () => stacksFacade }],
}
`;

/** The loop's spawned agent — a node script keyed off E2E_SCENARIO and
 *  the prompt file (a '<review-threads>' marker means it was respawned
 *  for a fix round). It commits real work in the worktree and mutates
 *  host.json — the PR exists because the agent "opened" it. */
const FAKE_AGENT = `const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const STATE = process.env.FAKE_HOST_STATE
const promptFile = process.env.BRO_PROMPT_FILE
if (!STATE || !promptFile) {
  console.error('fake agent: FAKE_HOST_STATE and BRO_PROMPT_FILE must be set')
  process.exit(1)
}
const scenario = process.env.E2E_SCENARIO || 'land'
// a transient fs/spawn hiccup (EMFILE/EAGAIN on a loaded CI runner)
// must not kill the worker — an early exit-1 parks a good bead as a
// 'crash' (the batch e2e's '4 landed' flake, bro-6u1tu). ~1s of
// retries; a deterministic failure still dies, just late.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const retry = (fn) => {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) {
      if (i > 40) throw e
      pause(25)
    }
  }
}
const load = () => retry(() => JSON.parse(fs.readFileSync(STATE, 'utf8')))
// same host.json contract as the plugin: workers are detached and the
// CLI probes mid-run, so mutations serialize on a mkdir lock and writes
// go through tmp+rename — an unlocked read-modify-write was the batch
// e2e's flake source (lost spawn events, resurrected PR state)
const LOCK = STATE + '.lock'
const save = (s) => {
  const tmp = STATE + '.tmp.' + process.pid
  retry(() => {
    fs.writeFileSync(tmp, JSON.stringify(s))
    fs.renameSync(tmp, STATE)
  })
}
const withState = (fn) => {
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(LOCK); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (i > 2000) throw new Error('host state lock wedged')
      pause(5)
    }
  }
  try { const s = load(); const r = fn(s); save(s); return r }
  finally { fs.rmSync(LOCK, { recursive: true, force: true }) }
}
// retry only spawn hiccups (EMFILE/EAGAIN — the error carries e.code
// and no exit status): the command never ran. A non-zero exit means it
// ran to completion — re-running a non-idempotent op ('git commit' →
// 'nothing to commit') would read a landed commit as a crash
const sh = (cmd, args) => {
  for (let i = 0; ; i++) {
    try { return execFileSync(cmd, args, { encoding: 'utf8' }) } catch (e) {
      if (e.code === undefined || i > 40) throw e
      pause(25)
    }
  }
}
// learn/retro evidence for the exit-harvest check (spec bro-xkv42.2):
// every exit — explicit or natural — leaves a retro bead born+closed
// inside the run window, satisfying the artifact contract without
// ever entering the ready queue. The 'exit' hook covers the break-out-
// of-switch paths process.exit never sees; gated on FAKE_BD_DB so
// real-bd fixtures don't write into a live store. Best-effort: a
// wedged store must not kill the worker.
process.on('exit', () => {
  if (!process.env.FAKE_BD_DB) return
  try {
    const retro = JSON.parse(
      sh('bd', ['create', '--title', 'retro: worker learn', '--labels', 'retro'])
    )
    sh('bd', ['close', String(retro.id)])
  } catch {}
})
const prompt = retry(() => fs.readFileSync(promptFile, 'utf8'))
const branch = sh('git', ['branch', '--show-current']).trim()
// stdout line — proves the loop's spawn tee lands agent output in the
// run record's <slug>.log, not the loop's own stream (bro-9lpn3)
console.log('agent ' + scenario + ' on ' + (process.env.BRO_BEAD_ID || '?'))
const log = (msg) => {
  const f = path.join(path.dirname(STATE), 'spawns.log')
  const kind = prompt.includes('review-threads')
    ? 'fix'
    : prompt.includes('merge conflicts')
      ? 'rebase'
      : prompt.includes('CI fixer')
        ? 'ci'
        : prompt.includes('SAST fixer')
          ? 'sast'
          : 'work'
  // provider/class provenance pins the loop sets — routing tests key
  // off them; the bracket suffix keeps the 'work opened pr' match intact
  const prov = ' [bead=' + (process.env.BRO_BEAD_ID || '-') +
    ' provider=' + (process.env.BRO_AGENT_PROVIDER || '-') +
    ' class=' + (process.env.BRO_AGENT_CLASS || '-') + ']'
  retry(() => fs.appendFileSync(f, kind + ' ' + msg + prov + '\\n'))
}
// in-band run-record peek (bro-wg896): the detached worker can't ask
// the loop mid-tick, so it snapshots bro/loop/ itself — the cwd is
// the worktree, whose .git is a file, so the common dir resolves via
// git. A registry-path spawn must leave a live record while it runs.
const peekLoop = (at) => {
  try {
    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8' }
    ).trim()
    const ld = path.join(common, 'bro', 'loop')
    const recs = {}
    for (const f of fs.readdirSync(ld).filter((f) => f.endsWith('.json'))) {
      recs[f.slice(0, -'.json'.length)] = JSON.parse(fs.readFileSync(path.join(ld, f), 'utf8'))
    }
    const s = load()
    s.loopPeeks = (s.loopPeeks ?? []).concat([{ at, records: recs }])
    save(s)
  } catch {}
}
// spawn resolves after the fork — the first peek may still see the
// claim-custody stamp; the scenario-end peek reads the worker stamp
peekLoop('worker-start')
// Some tests inspect the worker-end snapshot specifically to prove that
// custody has moved to the registry worker. The worker can finish its own
// work before the parent receives the spawn event and re-stamps the record,
// so make that inspection an event-driven barrier rather than a race with
// the parent. Other fixture users leave this opt-in unset.
const awaitRegistryRunRecord = () => {
  if (process.env.E2E_LOOP_RECORD_BARRIER !== '1') return
  const deadline = Date.now() + 10000
  for (;;) {
    try {
      const common = execFileSync(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { encoding: 'utf8' }
      ).trim()
      const p = path.join(common, 'bro', 'loop', 'fx-a.json')
      const r = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (typeof r.log === 'string') {
        const segs = r.log.split(/[\\/]/)
        if (segs.length >= 3 && segs[segs.length - 3] === 'bro' && segs[segs.length - 2] === 'agents') return
      }
    } catch {}
    if (Date.now() >= deadline) throw new Error('registry run record did not receive its agent log')
    pause(25)
  }
}
// register the "opened" PR — the per-branch map (seeded prs: {}) is
// authoritative when present; the flat prOpened flag feeds the legacy
// single-PR probes
const markPrOpened = (s) => {
  const headSha = sh('git', ['rev-parse', 'HEAD']).trim()
  if (s.prs) {
    s.prs[branch] = {
      ...(s.prs[branch] ?? {}),
      number: s.prs[branch]?.number ?? (s.nextPr = (s.nextPr ?? 10) + 1),
      state: 'OPEN',
      headRef: branch,
      baseRef: 'main',
      headSha,
    }
  }
  s.prOpened = true
  s.openPrHead = branch
  s.headSha = headSha
}
// a per-bead wall-clock delay — the fairness test's long worker: the
// detached spawn means the loop must service other members while this
// one sleeps (bro-zpa93)
const delayMs = Number((load().delays ?? {})[process.env.BRO_BEAD_ID] ?? 0)
if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
// Event-shaped holds beat wall-clock delays under a saturated shard: the
// fairness test's long worker waits until the fast member's merge exists,
// so CPU starvation cannot erase the overlap the assertion proves.
const holdForMerges = Number((load().holdForMerges ?? {})[process.env.BRO_BEAD_ID] ?? 0)
if (holdForMerges > 0) {
  const deadline = Date.now() + 15000
  for (;;) {
    const events = load().events ?? []
    if (events.filter((e) => e.merge !== undefined).length >= holdForMerges) break
    if (Date.now() >= deadline) throw new Error('timed out waiting for the fast member merge')
    pause(25)
  }
}
if (prompt.includes('review-threads')) {
  // fix round — resolve the threads and stop
  withState((s) => { s.threads = [] })
  log('resolved threads')
  process.exit(0)
}
if (prompt.includes('merge conflicts')) {
  // rebase round — clear the conflict and stop
  withState((s) => {
    s.mergeable = 'MERGEABLE'
    if (s.prs?.[branch]) s.prs[branch].mergeable = 'MERGEABLE'
    s.events = (s.events ?? []).concat([{ rebase: process.env.BRO_BEAD_ID || null, branch }])
  })
  log('rebased onto base')
  process.exit(0)
}
if (prompt.includes('CI fixer')) {
  // ci-fail round — clear the failing checks and stop. fixerNoop leaves
  // them red: the drive dedup test needs an ok-exit with nothing fixed.
  const cleared = withState((s) => {
    if (s.fixerNoop === true) return false
    s.checks = []
    if (s.prs?.[branch]) s.prs[branch].checks = []
    return true
  })
  log(cleared ? 'cleared checks' : 'left failing (noop)')
  process.exit(0)
}
if (prompt.includes('SAST fixer')) {
  // sast round — clear the annotation counts and stop
  const cleared = withState((s) => {
    if (s.fixerNoop === true) return false
    s.annotations = {}
    return true
  })
  log(cleared ? 'cleared annotations' : 'left findings (noop)')
  process.exit(0)
}
// a per-bead provider wall (bro-36bhc): the worker dies exactly like a
// provider-walled real run — the tail text on stderr is what the
// exit-cause classifier reads (rate-limit words + reset), the exit code
// only proves death. One-shot: consuming the wall lets the woken
// re-claim's worker run the normal scenario — the "wait the reset, then
// respawn" e2e gets its second act from the same fixture.
const wall = (load().walls ?? {})[process.env.BRO_BEAD_ID]
if (wall !== undefined) {
  withState((s) => { delete s.walls[process.env.BRO_BEAD_ID] })
  console.error(wall.tail)
  log('walled')
  process.exit(wall.exit ?? 1)
}
// a per-bead operator stop over a stale recorded death (bro-36bhc
// review): the worker patches its OWN registry entry stopped:true while
// a previous run's cause/resetAt stays on it — the settle must park on
// the flat parkedWakeMin cooldown, never that stale wall deadline. The
// patch goes through the registry's locked, atomic writer (same
// read-modify-write the parent's spawns/down take): a hand-rolled
// read+writeFileSync races that writer and loses updates, and a
// swallowed error logged 'stop-marked' for a stop that never landed
const stop = (load().stops ?? {})[process.env.BRO_BEAD_ID]
if (stop !== undefined) {
  const { patchAgentRegistry, readAgentRegistry, withAgentRegistryLock } =
    require(${JSON.stringify(CORE_DIST)})
  withAgentRegistryLock('.', () => {
    if (readAgentRegistry('.')[process.env.BRO_BEAD_ID] !== undefined) {
      patchAgentRegistry('.', process.env.BRO_BEAD_ID, {
        stopped: true,
        cause: stop.cause,
        resetAt: stop.resetAt,
      })
    }
  })
  log('stop-marked')
  process.exit(stop.exit ?? 1)
}
switch (scenario) {
  case 'land': {
    retry(() => fs.writeFileSync('work.txt', 'did the thing\\n'))
    sh('git', ['add', '-A'])
    sh('git', ['commit', '-qm', 'feat: the thing'])
    withState((s) => {
      s.events = (s.events ?? []).concat([{ spawn: process.env.BRO_BEAD_ID || null, branch }])
      markPrOpened(s)
    })
    log('opened pr')
    awaitRegistryRunRecord()
    peekLoop('worker-done')
    break
  }
  case 'batch': case 'batch-partial': {
    // one worker carrying the whole clump — per-bead commits NAMING the
    // id are the coverage contract (bro-nspj7). 'batch-partial' covers
    // only the lead: the tail is the unfinished-requeue case.
    const ids = String(process.env.BRO_BEAD_IDS || process.env.BRO_BEAD_ID || '')
      .split(',')
      .filter(Boolean)
    const cover = scenario === 'batch-partial' ? ids.slice(0, 1) : ids
    for (const id of cover) {
      retry(() => fs.writeFileSync('work-' + id + '.txt', 'did ' + id + '\\n'))
      sh('git', ['add', '-A'])
      sh('git', ['commit', '-qm', 'fix: ' + id + ' work (' + id + ')'])
    }
    withState((s) => {
      s.events = (s.events ?? []).concat([
        { spawn: process.env.BRO_BEAD_ID || null, ids: ids.join(','), branch },
      ])
      markPrOpened(s)
    })
    log('opened pr for ' + ids.join(','))
    peekLoop('worker-done')
    break
  }
  case 'verdict':
    sh('bd', ['close', process.env.BRO_BEAD_ID, '--reason', 'nothing to ship'])
    log('closed bead')
    break
  case 'wall': {
    // a provider rate wall that kills the FIRST spawn — wallDied marks
    // the death so the post-reset respawn lands (bro-36bhc). The reset
    // rides stderr like a real provider's rate-limit line, where the
    // .stderr tail the classifier reads picks it up. The tail must NOT
    // say 'Reached free model rate limit' — that phrase arms the
    // classifier's Devin rolling-window grace (+10min), and a 10min
    // wall can never fit the 60s e2e clock
    const walled = withState((s) => {
      if (s.wallDied === true) return false
      s.wallDied = true
      return true
    })
    if (walled) {
      const resetAt = new Date(Date.now() + 500).toISOString()
      withState((s) => {
        s.events = (s.events ?? []).concat([
          { wallSpawn: process.env.BRO_BEAD_ID || null, branch, at: Date.now(), resetAt },
        ])
      })
      log('hit the rate wall til ' + resetAt)
      console.error('HTTP 429 rate limit exceeded — resets at ' + resetAt)
      process.exit(1)
    }
    retry(() => fs.writeFileSync('work.txt', 'did the thing\\n'))
    sh('git', ['add', '-A'])
    sh('git', ['commit', '-qm', 'feat: the thing'])
    withState((s) => {
      s.events = (s.events ?? []).concat([
        { spawn: process.env.BRO_BEAD_ID || null, branch, at: Date.now() },
      ])
      markPrOpened(s)
    })
    log('opened pr')
    peekLoop('worker-done')
    break
  }
  case 'quota': {
    // the wall with no advertised end — a quota death must park, never
    // respawn into the account wall (bro-36bhc)
    log('hit the quota wall')
    withState((s) => {
      s.events = (s.events ?? []).concat([
        { wallSpawn: process.env.BRO_BEAD_ID || null, branch, at: Date.now() },
      ])
    })
    console.error('account quota exceeded — out of credits for this cycle')
    process.exit(1)
  }
  case 'fail':
    log('dying')
    process.exitCode = 3
    break
  case 'hang':
    // the silent-death shape — an agent that never returns; the loop
    // must stay alive behind its heartbeat, not vanish
    log('hanging forever')
    setInterval(() => {}, 60_000)
    break
  default:
    process.exit(1)
}
`;

/** Write the fake review-host plugin, its state file, and the fake agent
 *  into a fixture repo root. Returns the host state path. */
export function installFakeHost(root: string): { state: string; agent: string } {
  writeFileSync(join(root, 'fakehost.ts'), FAKE_HOST_PLUGIN);
  writeFileSync(join(root, 'fake-agent.js'), FAKE_AGENT);
  const state = join(root, 'host.json');
  writeHostState(state, { prOpened: false });
  return { state, agent: join(root, 'fake-agent.js') };
}

export function readHostState(state: string): Record<string, unknown> {
  return readJsonRetry(state) as Record<string, unknown>;
}

export interface HostFixture {
  root: string;
  main: string;
  db: string;
  hostState: string;
  run: (args: string[]) => CliResult;
}

/** Repo + fake bd + fake review host + connector wiring in one — the
 *  shared scaffold every review-host e2e (drive/act merges) builds on.
 *  `loopAgent` wires `loop.agent` to the fake agent — the fixer spawn's
 *  command fallback (agents.native.command unset). */
export function hostFixture(prefix: string, opts: { loopAgent?: boolean } = {}): HostFixture {
  const { root, main } = initRepo(prefix);
  const { binDir, db } = installFakeBd(root);
  const host = installFakeHost(main);
  writeFileSync(
    join(main, 'bro.config.json'),
    JSON.stringify({
      plugins: ['./fakehost.ts'],
      connectors: { reviews: 'fakehost' },
      // the fake host has no review bots — the green-settle window would
      // only burn the test timeout, so e2e fixtures opt out of it
      act: { reviewSettleMinutes: 0 },
      ...(opts.loopAgent === true ? { loop: { agent: `node ${host.agent}` } } : {}),
    })
  );
  const env = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    HOME: root,
    FAKE_BD_DB: db,
    FAKE_HOST_STATE: host.state,
  };
  return {
    root,
    main,
    db,
    hostState: host.state,
    run: args => runCli(args, { cwd: main, env }),
  };
}

/** Repo + fake bd + a PATH-pinned spawn env — the minimal scaffold for
 *  spawned-CLI e2e that doesn't need the fake review host. `rows` seeds
 *  the store at install (see installFakeBd). */
export function e2eRepo(
  prefix: string,
  rows: Array<Record<string, unknown>> = []
): { main: string; db: string; env: Record<string, string> } {
  const { root, main } = initRepo(prefix);
  const { binDir, db } = installFakeBd(root, rows);
  return {
    main,
    db,
    env: { PATH: `${binDir}:${process.env.PATH ?? ''}`, FAKE_BD_DB: db },
  };
}

/** A `tasks` connector over tasks.json beside the plugin — the
 *  configured-backend fixture half: `connectors.tasks` pins it and the
 *  facade's TaskStore ops land on this file instead of `bd`. Only the
 *  surface the bead-close path needs is implemented. */
const FAKE_TASKS_PLUGIN = `// e2e fixture — a tasks connector driven by tasks.json beside this file
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const DB = join(dirname(fileURLToPath(import.meta.url)), 'tasks.json')
// same CI-jitter shield as the host fakes — a transient fs throw
// inside tasks.close lands in the merge path's catch (bro-6u1tu)
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const retry = (fn) => {
  for (let i = 0; ; i++) {
    try { return fn() } catch (e) {
      if (i > 40) throw e
      pause(25)
    }
  }
}
const load = () => retry(() => JSON.parse(readFileSync(DB, 'utf8')))
const save = (db) => {
  const tmp = DB + '.tmp.' + process.pid
  retry(() => {
    writeFileSync(tmp, JSON.stringify(db))
    renameSync(tmp, DB)
  })
}
export default {
  name: 'faketasks-plugin',
  summary: 'e2e fixture',
  run: () => {},
  connectors: [
    {
      name: 'faketasks',
      matchRemote: () => false,
      tasks: () => ({
        get: (id) => load().rows.find((r) => r.id === id),
        close: (id, reason) => {
          const db = load()
          const r = db.rows.find((x) => x.id === id)
          if (r) {
            r.status = 'closed'
            if (reason) r.close_reason = reason
            save(db)
          }
        },
      }),
    },
  ],
}
`;

/** Write the fake tasks-connector plugin + its store into the fixture
 *  repo root; `db` is the tasks.json path `bead()` can read. */
export function installFakeTasks(
  root: string,
  rows: Array<Record<string, unknown>> = []
): { db: string } {
  writeFileSync(join(root, 'faketasks.ts'), FAKE_TASKS_PLUGIN);
  const db = join(root, 'tasks.json');
  writeBeads(db, rows);
  return { db };
}

// --- fake dolt — the beads-remote transport fixture -----------------------------
//
// `dolt clone <remote> <dir>` copies the remote's `db.json` into the
// replica's `.dolt/`; `dolt pull` re-copies it (the publish refresh);
// `dolt sql -q <q> -r json` answers the two queries mesh pulls run
// (mesh-labelled issues, labels-per-issue) from that file. The remote
// store is a plain directory holding `db.json` — the fixture stands in
// for `refs/dolt/data` on a git remote.

const FAKE_DOLT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const fail = (m) => { console.error('fake dolt: ' + m); process.exit(1) }
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const storeDir = process.cwd()
const storeFile = path.join(storeDir, '.dolt', 'db.json')
const load = () => JSON.parse(fs.readFileSync(storeFile, 'utf8'))
const args = process.argv.slice(2)
// FAKE_DOLT_WEDGE=<file> — the replica-side outage dial, same shape as
// FAKE_BD_WEDGE: 'hang:<cmd>' sleeps past the caller's slice so the
// spawn's own timeout lands the incident signature, a bare name fails
// fast. Absent file → healthy replica.
const WEDGE = process.env.FAKE_DOLT_WEDGE
if (WEDGE && fs.existsSync(WEDGE)) {
  const spec = fs.readFileSync(WEDGE, 'utf8').split('\\n').map((l) => l.trim()).filter(Boolean)
  if (spec.some((l) => l === 'hang:' + args[0])) { pause(20_000); process.exit(0) }
  if (spec.includes(args[0])) fail(args[0])
}
switch (args[0]) {
  case 'clone': {
    const src = path.join(args[1], 'db.json')
    const dst = args[2]
    fs.mkdirSync(path.join(dst, '.dolt'), { recursive: true })
    fs.copyFileSync(src, path.join(dst, '.dolt', 'db.json'))
    fs.writeFileSync(path.join(dst, '.dolt', 'remote'), args[1])
    break
  }
  case 'pull': {
    const src = fs.readFileSync(path.join(storeDir, '.dolt', 'remote'), 'utf8').trim()
    fs.copyFileSync(path.join(src, 'db.json'), storeFile)
    // copying over an existing db.json never bumps the .dolt dir mtime —
    // write the noms/manifest stamp replicaAgeMs checks first, so a pull
    // observably refreshes the replica
    fs.mkdirSync(path.join(storeDir, '.dolt', 'noms'), { recursive: true })
    fs.writeFileSync(path.join(storeDir, '.dolt', 'noms', 'manifest'), String(Date.now()))
    break
  }
  case 'sql': {
    const q = args[args.indexOf('-q') + 1]
    const db = load()
    // constant queries answer by shape — the replica SQL carries no
    // interpolated values anymore, so the fake matches the constant forms:
    // the shipped-check join, the per-issue label scan, then mesh-issues.
    if (q.includes("l.label like 'provides:%'")) {
      const rows = db.issues
        .filter((i) => i.status === 'closed')
        .flatMap((i) => (i.labels || []).filter((l) => l.startsWith('provides:')).map((l) => ({ id: i.id, label: l })))
      process.stdout.write(JSON.stringify({ rows }))
    } else if (q.includes('select l.issue_id as issue_id, l.label as label from labels')) {
      const meshIssues = db.issues.filter((i) => (i.labels || []).includes('mesh:v:1'))
      const rows = meshIssues.flatMap((i) => (i.labels || []).map((l) => ({ issue_id: i.id, label: l })))
      process.stdout.write(JSON.stringify({ rows }))
    } else if (q.includes('from issues')) {
      const want = /label = '([^']+)'/.exec(q)[1]
      const rows = db.issues
        .filter((i) => (i.labels || []).includes(want))
        .map(({ labels: _l, ...rest }) => rest)
      process.stdout.write(JSON.stringify({ rows }))
    } else fail('sql ' + q)
    break
  }
  default:
    fail(args[0])
}
`;

/** A bare "published dolt store" a peer would expose: `dir/db.json`
 *  holding `issues` rows with inline `labels`. Returns dir + a `publish`
 *  that rewrites it (what `bd dolt push` models). */
export function installFakeDoltRemote(
  dir: string,
  issues: Array<Record<string, unknown>>
): { remoteDir: string; publish: (issues: Array<Record<string, unknown>>) => void } {
  const remoteDir = join(dir, 'remote-dolt');
  mkdirSync(remoteDir, { recursive: true });
  const publish = (rows: Array<Record<string, unknown>>) =>
    writeFileSync(join(remoteDir, 'db.json'), JSON.stringify({ issues: rows }));
  publish(issues);
  return { remoteDir, publish };
}

/** Put the fake `dolt` binary next to a fake `bd` binDir (or alone). */
export function installFakeDolt(dir: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'dolt'), FAKE_DOLT);
  chmodSync(join(binDir, 'dolt'), 0o755);
  return binDir;
}

export function writeHostState(state: string, patch: Record<string, unknown>): void {
  // the same mkdir lock + tmp+rename the embedded fixtures serialize on
  // — a mid-run scripted write must not lose to a worker's mutation
  const lock = `${state}.lock`;
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (i > 2000) throw new Error('host state lock wedged');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const cur = existsSync(state) ? (readJsonRetry(state) as Record<string, unknown>) : {};
    const tmp = `${state}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ ...cur, ...patch }));
    renameSync(tmp, state);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// --- drive e2e scaffolding ------------------------------------------------
// The `bro drive` suites share the repo + fake bd + fake host wiring and
// the verdict/spawn assertions — declared once here, per the fixture-clone
// rule at the top of this file.

export interface DriveFixture {
  root: string;
  main: string;
  db: string;
  hostState: string;
  run: (args: string[]) => CliResult;
}

/** Repo + fake bd + fake host + bro.config wiring — `loop.agent` is the
 *  fixer spawn's command fallback (agents.native.command unset). */
export function driveFixture(prefix: string): DriveFixture {
  const { root, main } = initRepo(prefix);
  const { binDir, db } = installFakeBd(root);
  const host = installFakeHost(main);
  writeFileSync(
    join(main, 'bro.config.json'),
    JSON.stringify({
      plugins: ['./fakehost.ts'],
      connectors: { reviews: 'fakehost' },
      act: { reviewSettleMinutes: 0 },
      loop: { agent: `node ${host.agent}` },
      // the pass's litter sweep is off here: these suites script exact
      // host-read sequences (readQueues.meta), and since bro-imvu3 the
      // sweep legitimately spends prMeta reads on bare label branches
      // like the work/fx-a every test creates — one extra read shifts
      // the queue and the gate sees the scripted 'bbb' head itself
      drive: { litterSweepSec: 0 },
    })
  );
  const env = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    HOME: root,
    FAKE_BD_DB: db,
    FAKE_HOST_STATE: host.state,
  };
  return {
    root,
    main,
    db,
    hostState: host.state,
    run: args => runCli(['drive', ...args], { cwd: main, env }),
  };
}

/** The one `{"verdict": …}` row on `drive --json` stdout. */
export function driveVerdict(r: CliResult): { verdict?: string; detail?: string } {
  return (JSON.parse(
    r.stdout
      .trim()
      .split('\n')
      .find(l => l.includes('"verdict"')) ?? '{}'
  ) ?? {}) as { verdict?: string; detail?: string };
}

export async function waitFor(cond: () => boolean, ms = 15_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) {
      return true;
    }
    await new Promise(r => setTimeout(r, 25));
  }
  return false;
}

/** Wait for a detached fixture worker's observable condition rather than
 * guessing how long its spawn chain needs. The generous ceiling protects
 * loaded runners, while the condition lets the test continue immediately
 * when the worker publishes its marker. */
export async function waitForCondition(
  cond: () => boolean,
  description: string,
  ms = 30_000
): Promise<void> {
  if (await waitFor(cond, ms)) return;
  throw new Error(`condition not observed within ${ms}ms: ${description}`);
}

/** Bead rows labelled 'fixer' — the drive sweep's work-order ledger. */
export function fixerRows(db: string): Array<Record<string, unknown>> {
  return readBeads(db).filter(r => ((r.labels as string[] | undefined) ?? []).includes('fixer'));
}

/** A spawned fixer is detached — completion is its .exit record on the
 *  registry, never a process wait. */
export function exitRecorded(main: string): boolean {
  const agentsDir = join(main, '.git', 'bro', 'agents');
  return existsSync(agentsDir) && readdirSync(agentsDir).some(n => n.endsWith('.exit'));
}

/** A detached fixture worker completed successfully, rather than merely
 * publishing a prompt/log marker. The count lets tests distinguish a later
 * worker from an earlier attempt in the same fixture. */
export function successfulExitRecords(main: string, count = 1): boolean {
  const agentsDir = join(main, '.git', 'bro', 'agents');
  if (!existsSync(agentsDir)) return false;
  const exits = readdirSync(agentsDir).filter(n => n.endsWith('.exit'));
  return (
    exits.length >= count &&
    exits.every(name => readFileSync(join(agentsDir, name), 'utf8').trim() === '0')
  );
}

export function spawnLog(main: string): string {
  const log = join(main, 'spawns.log');
  return existsSync(log) ? readFileSync(log, 'utf8') : '';
}

/** A live session marker naming the branch — the occupancy guard's
 *  signal that a worker already owns it. */
export function occupyBranch(main: string, branch: string): void {
  const hooks = join(main, '.git', 'bro', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 's1.work'), `${Date.now()}\n${branch}\n`);
}

/** The verdict line plus the no-spawn ledger every declined/capped
 *  drive pass owes: no fixer bead, no spawn-log entry. */
export function assertNoSpawn(f: DriveFixture, r: CliResult, want: string): void {
  const v = driveVerdict(r);
  assert.equal(v.verdict, want, String(v.detail));
  assert.equal(fixerRows(f.db).length, 0);
  assert.equal(spawnLog(f.main), '');
}

/** The post-fixer pass: gate green → the orphan merged and its fixer
 *  bead closed 'merged via …'. */
export function assertOrphanMerged(f: DriveFixture, r: CliResult, fixerId: unknown): void {
  const v = driveVerdict(r);
  assert.equal(v.verdict, 'merged', String(v.detail));
  assert.equal(bead(f.db, String(fixerId))?.status, 'closed');
  assert.match(String(bead(f.db, String(fixerId))?.close_reason), /merged via/);
}

// --- shared in-process test helpers --------------------------------------
// Command tests that drive a runXCommand() in-process need the same
// console/exit capture and ambient-env scrub — declare them ONCE here;
// testrepo's own header rule applies (clones count as duplication).

/** process.exit interceptor — die()/usage() becomes a value, not a kill. */
export class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** Capture console + intercept process.exit — die()/usage() exit 1/2. */
export async function capture(
  fn: () => Promise<unknown>
): Promise<{ code: number; out: string[]; err: string[] }> {
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  const origUsageWrite = usageWriter.write;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => out.push(a.join(' '));
  console.error = (...a: unknown[]) => err.push(a.join(' '));
  // printUsage bypasses console.* via writeSync — capture through its seam
  usageWriter.write = (fd, t) => (fd === 1 ? out : err).push(t.replace(/\n$/, ''));
  process.exit = ((code?: number) => {
    throw new Exit(code ?? 0);
  }) as typeof process.exit;
  try {
    await fn();
    return { code: 0, out, err };
  } catch (e: any) {
    if (e instanceof Exit) {
      return { code: e.code, out, err };
    }
    const cmdResult = capturedCommandError(e, out, err);
    if (cmdResult !== undefined) {
      return cmdResult;
    }
    throw e;
  } finally {
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    usageWriter.write = origUsageWrite;
  }
}

/** The capture's CommandError arm — mirrors the dispatcher as the one
 *  render site: printUsage-thrown errors carry empty messages plus usage,
 *  everything else prints message and usage exactly once each — regardless
 *  of what the command already emitted before throwing. */
function capturedCommandError(
  e: any,
  out: string[],
  err: string[]
): { code: number; out: string[]; err: string[] } | undefined {
  if (!e || (e.name !== 'CommandError' && e.constructor?.name !== 'CommandError')) {
    return undefined;
  }
  const code = typeof e.code === 'number' ? e.code : 1;
  const target = code === 0 ? out : err;
  if (e.message && e.message !== e.usage) {
    target.push(String(e.message).replace(/\n$/, ''));
  }
  if (e.usage !== undefined && e.usage !== e.message) {
    target.push(String(e.usage).replace(/\n$/, ''));
  }
  return { code, out, err };
}

/** Delete ambient repo/agent pins from process.env (git-location and
 *  GIT_CONFIG* vars, BEADS_DIR, BRO_*, plus caller-named extras) and
 *  return a restore(). An in-process command test run inside a real work
 *  item inherits pins that redirect the fixture's git/beads lookups into
 *  the OUTER repo — same reason testrepo's git() strips them from the
 *  child's env. The same null-config pins are set so git children the
 *  in-process code spawns can't read host hooks/config either. */
export function scrubEnv(extra: string[] = []): () => void {
  const ambient = /^(BEADS_DIR|BRO_)/;
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (AMBIENT_GIT.test(k) || ambient.test(k) || extra.includes(k)) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  // a var that matched AMBIENT_GIT is only in saved when it was set —
  // record the pins too or they'd leak past the restore
  for (const k of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
    if (!(k in saved)) saved[k] = process.env[k];
  }
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = devNull;
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
}
