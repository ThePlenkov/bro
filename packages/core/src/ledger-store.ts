/**
 * Ledger store — the default `LedgerFacade` backend: `node:sqlite`
 * (WAL) at `$XDG_STATE_HOME/bro/ledger.db` (epic spec
 * specs/sessions/bro-izpyk.md "Ledger (default backend)", implementation
 * spec specs/bro-izpyk.1.1.md).
 *
 * LAZY by contract: nothing here is a resident process. `drainHookSpool`
 * runs on invocation (today: `bro hooks status`), and the facade's read
 * methods opportunistically drain pending spool rows first — the
 * inode+offset cursor makes the no-op case a couple of `stat`s.
 *
 * `node:sqlite` is imported dynamically: unflagged on Node ≥23 and on
 * 22.x only behind a flag, so a missing module degrades to
 * `{ ok: false }` — the numbers cost the run, never the hook (same
 * pattern as packages/devin/src/usage.ts).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitTry } from './git.ts';
import { readAgentRegistry, type AgentRegistryEntry } from './agents.ts';
import {
  hookSpoolFiles,
  parseSpoolLine,
  resolveHookSpoolPath,
  type SpoolRow,
} from './hook-spool.ts';
import type {
  HookStat,
  InstallRow,
  LedgerEventRow,
  LedgerFacade,
  LedgerInstallRow,
  LedgerRow,
  LedgerSessionRow,
  Mode,
  RegisterSessionInput,
  SessionKey,
  SessionQuery,
  SessionOrigin,
  SessionRow,
  SessionState,
  StatsQuery,
} from './ledger.ts';
import { isMode, isSessionOrigin } from './ledger.ts';
import { projectProbeAsync, projectId } from './project-id.ts';

/** The sqlite handle — node:sqlite's shape, narrowed to what the store
 *  uses (same narrowing as devin/usage.ts). */
interface SqliteStatement {
  run: (...params: unknown[]) => { changes: number };
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
}
interface SqliteDatabase {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

/** `$XDG_STATE_HOME/bro/ledger.db` (`~/.local/state` fallback) — the
 *  machine-wide ledger home, same resolution family as the spool. */
export function ledgerDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state');
  return join(stateHome, 'bro', 'ledger.db');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS installs(
  host TEXT NOT NULL,
  adapter_version TEXT,
  plugin_root TEXT NOT NULL DEFAULT '',
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY(host, plugin_root)
);
CREATE TABLE IF NOT EXISTS sessions(
  host TEXT NOT NULL,
  sid TEXT NOT NULL,
  project TEXT,
  cwd TEXT,
  branch TEXT,
  mode TEXT NOT NULL DEFAULT 'observe',
  state TEXT NOT NULL DEFAULT 'live',
  pid INTEGER,
  pid_start TEXT,
  started INTEGER,
  last_seen INTEGER NOT NULL,
  spawned_by TEXT,
  parent_sid TEXT,
  parent_host TEXT,
  origin TEXT,
  trace_id TEXT,
  PRIMARY KEY(host, sid)
);
CREATE TABLE IF NOT EXISTS events(
  ts INTEGER NOT NULL,
  host TEXT NOT NULL,
  sid TEXT,
  project TEXT,
  event TEXT NOT NULL,
  phase TEXT NOT NULL,
  ms INTEGER,
  outcome TEXT,
  launcher TEXT,
  detail_json TEXT,
  pair TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_pair ON events(pair);
CREATE INDEX IF NOT EXISTS events_host_event ON events(host, event, ts);
CREATE TABLE IF NOT EXISTS claims(
  resource TEXT NOT NULL,
  host TEXT NOT NULL,
  sid TEXT NOT NULL,
  project TEXT,
  exclusive INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  claimed_at INTEGER NOT NULL,
  pid INTEGER,
  pid_start TEXT,
  ttl_ms INTEGER,
  detail TEXT,
  PRIMARY KEY(resource, host, sid)
);
CREATE TABLE IF NOT EXISTS hook_stats_daily(
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  event TEXT NOT NULL,
  n INTEGER NOT NULL,
  p50 INTEGER,
  p95 INTEGER,
  timeouts INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day, host, event)
);
`;

/** Spool outcome → canonical ledger vocabulary (epic spec: `ok |
 *  fastpath | timeout | killed | error | no-cli`). */
const OUTCOME_MAP: Record<string, string> = {
  ok: 'ok',
  fastpath: 'fastpath',
  watchdog: 'timeout',
  timeout: 'timeout',
  nonzero: 'error',
  error: 'error',
  killed: 'killed',
  'no-cli': 'no-cli',
};

const EVENT_RETENTION_MS = 14 * 86_400_000;
const STATS_RETENTION_MS = 180 * 86_400_000;
/** A start with no end this long after launch is a host kill — the same
 *  margin the spool reader uses (watchdog + 5s). */
const KILLED_GRACE_SECONDS = 5;
/** Kill synthesis + stats rollup + retention scan the whole retained
 *  window — on a quiet ledger that would make every facade read pay for
 *  rows that did not change. Maintenance runs when rows landed or the
 *  last pass is older than this; a synthesized kill may lag its horizon
 *  by at most this much, which the +5s grace already treats as noise. */
const LEDGER_MAINTENANCE_MS = 60_000;

export interface IngestContext {
  nowMs: number;
  watchdogSeconds: number;
  /** cwd → {project, branch} resolved once per drain (git calls stay out
   *  of the write transaction). */
  projects: Map<string, { project?: string; branch?: string }>;
  /** pid → process start stamp, best-effort `ps`, once per drain. */
  pidStarts: Map<number, string | undefined>;
  /** cwd → the project's agent registry, read once per drain (spec
   *  bro-w1i's spawn-edge back-fill). Optional: a context built without
   *  the pre-pass resolves lazily on the first spawned_by lookup. */
  registries?: Map<string, Record<string, AgentRegistryEntry> | undefined>;
}

export interface FileBatch {
  /** Cursor key — inode (+birthtime) survives the hooks.spool →
   *  hooks.spool.1 rename. */
  ino: string;
  /** Cursor value observed when the batch was read — the ingest
   *  transaction skips the batch when the stored cursor moved on
   *  (a concurrent drain already ingested it). */
  start: number;
  /** Byte offset after the last complete line ingested. */
  offset: number;
  rows: SpoolRow[];
}

export interface IngestResult {
  rows: number;
  events: number;
  sessions: number;
  installs: number;
  killed: number;
  pruned: number;
}

/** What the store exposes — the LedgerFacade contract plus the worker's
 *  ingest/drain surface (not part of the facade: read commands never
 *  see it). `claims` is the F3 claims-plane primitive set — the
 *  ClaimFacade provider (`claims-store.ts`) wraps it with liveness and
 *  task:* delegation; liveness stays OUT of the store so the SQL layer
 *  never learns pid/session semantics. */
export interface ClaimsStoreOps {
  /** Insert or renew one claim row. Same (resource, host, sid) keeps
   *  its first `claimed_at`; every other field takes the new value. */
  upsert(row: {
    resource: string;
    host: string;
    sid: string;
    project: string | null;
    exclusive: boolean;
    leaseUntil: number | null;
    ttlMs: number | null;
    pid: number | null;
    pidStart: string | null;
    detail: string | null;
    nowMs: number;
  }): void;
  /** Drop one (resource, host, sid) row — release + stale sweep. */
  remove(resource: string, host: string, sid: string): void;
  /** Raw claim rows for the liveness pass — no dead-row filtering here;
   *  the facade decides what "live" means (pid proof, session state). */
  rows(q: { project?: string; host?: string; sid?: string; resourcePrefix?: string }): ClaimDbRow[];
  /** Every claim row on one resource — the conflict probe. */
  resourceRows(resource: string): ClaimDbRow[];
  /** Heartbeat: push each ttl-bearing claim of (host, sid) out to
   *  `nowMs + ttl_ms`. Returns rows touched. */
  renewSession(host: string, sid: string, nowMs: number): number;
  /** Atomic section for check-then-write — claim()'s conflict probe
   *  and upsert must not interleave with a racing claimant. Optional:
   *  single-writer callers may omit it (the facade falls back to
   *  unserialized ops). */
  withLock?<T>(fn: () => T): T;
}

/** One claims-table row as stored — epoch-ms stamps, sqlite ints. */
export interface ClaimDbRow {
  resource: string;
  host: string;
  sid: string;
  project: string | null;
  exclusive: boolean;
  leaseUntil: number | null;
  claimedAt: number;
  pid: number | null;
  pidStart: string | null;
  ttlMs: number | null;
  detail: string | null;
}

export interface LedgerStore extends LedgerFacade {
  ingest(batches: FileBatch[], ctx: IngestContext): IngestResult;
  loadCursor(): Record<string, number>;
  /** Direct registration of one session row (spec bro-w1i Route 1) —
   *  required on the store backend; the facade marks it optional so a
   *  registration-less backend can still serve the read planes. */
  registerSession(input: RegisterSessionInput): Promise<void>;
  /** `PRAGMA wal_checkpoint(TRUNCATE)` — folds the WAL into the main
   *  file after a drain so readers on other connections see a compact
   *  db. Best-effort: a busy checkpoint just defers to the next drain. */
  checkpoint(): void;
  claims: ClaimsStoreOps;
  close(): void;
}

export type LedgerStoreResult =
  { ok: true; store: LedgerStore; close: () => void } | { ok: false; path: string; reason: string };

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/** Canonicalize the caller's checkout path — canonicalization of an
 *  inherently dynamic path is the entire purpose, so the scanner's
 *  literal-path heuristic cannot apply; suppressed once here instead of
 *  at every call site. */
function canonicalRealpath(cwd: string): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- cwd is the caller-supplied checkout path; canonicalizing it is the function's purpose
  return realpathSync(cwd);
}

/** Project identity per the epic spec — `projectId` (remote hash, else
 *  git-common-dir realpath) with the no-git fallback of the folder's own
 *  realpath. */
export function sessionProject(cwd: string): string | undefined {
  try {
    return projectId(cwd);
  } catch {
    // no remote and no git common dir — the folder itself is the project
  }
  try {
    return digest(canonicalRealpath(cwd));
  } catch {
    return undefined;
  }
}

/** Bounded async twin of sessionProject — the serve path anchors
 *  client-supplied cwds, where a spawnSync with no deadline could stall
 *  the event loop; both probes carry the sync probe budget, and the
 *  folder fallback canonicalizes asynchronously too. A slow git leaves
 *  the project UNSET (never a folder hash the synchronous path will
 *  disagree with — the next hook row re-anchors it); a confirmed no-git
 *  dir falls back to the folder digest, the same identity the sync
 *  fallback computes. An unexpected probe failure degrades the same
 *  way — the row still registers. */
export async function sessionProjectAsync(cwd: string): Promise<string | undefined> {
  const probe = await projectProbeAsync(cwd).catch(() => undefined);
  if (probe === undefined || probe.kind === 'slow') {
    return undefined;
  }
  if (probe.kind === 'remote') {
    return probe.id;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- cwd is the caller-supplied checkout path; canonicalizing it is the fallback's purpose, same boundary as the sync twin
    return digest(await realpath(cwd));
  } catch {
    return undefined;
  }
}

/** Snapshot identity for a checkout. Linked worktrees share a project id but
 * may carry different bro.config files, so Tier-1 renders must not cross
 * checkout boundaries. */
export function sessionSnapshotProject(cwd: string): string | undefined {
  const project = sessionProject(cwd);
  if (project === undefined) {
    return undefined;
  }
  try {
    return `${project}-${digest(canonicalRealpath(cwd))}`;
  } catch {
    return project;
  }
}

function sessionBranch(cwd: string): string | undefined {
  const r = gitTry(['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], 1000);
  if (r.code !== 0) {
    return undefined;
  }
  const branch = r.out.trim();
  return branch === '' || branch === 'HEAD' ? undefined : branch;
}

/** Best-effort process start stamp for pid-reuse safety (claims, F3).
 *  `ps -o lstart=` is the portable spelling; failure is a missing
 *  fact, not an error. */
function pidStart(pid: number): string | undefined {
  try {
    const out = execFileSync(
      'ps', // NOSONAR — PATH lookup is the contract
      ['-p', String(pid), '-o', 'lstart='],
      {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
    return out === '' ? undefined : out;
  } catch {
    return undefined;
  }
}

/** Batch-resolve start stamps for many pids in ONE `ps` call. Semantics
 *  match `pidStart`: a live pid maps to its `lstart=` string, a dead or
 *  unresolvable one to undefined. A cold drain of a long-lived spool can
 *  carry thousands of distinct pids — paying a fork per pid blew every
 *  hook deadline under WSL (fork ≈ 10ms × 6.5k pids ≈ 60s, probe budget
 *  15s), and since the drain cursor only advances on a completed drain,
 *  the same rows were re-forked on every attempt. Falls back to per-pid
 *  probes when the bulk listing fails wholesale — a missing `ps` must
 *  degrade, not throw the drain. */
function pidStartsMany(pids: number[]): Map<number, string | undefined> {
  const out = new Map<number, string | undefined>();
  if (pids.length === 0) {
    return out;
  }
  // The bulk `ps` table lists EVERY process on the host — only the
  // drain's requested pids may enter the map; otherwise ctx.pidStarts
  // inflates with thousands of irrelevant rows on a busy host.
  const wanted = new Set(pids);
  try {
    const text = execFileSync(
      'ps', // NOSONAR — PATH lookup is the contract; the table is bulk-parsed below
      // `-e`, not `-a`: `-a` omits session leaders on Linux, and a spool
      // row's pid often IS one — those rows would lose their start stamp
      // and fail open on pid reuse. maxBuffer is sized for ~200k processes
      // at ~40 bytes a row — the 1MiB default ENOBUFSes on big hosts and
      // drops into the per-pid fallback, resurrecting the fork storm.
      ['-eo', 'pid=,lstart='],
      {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    for (const line of text.split('\n')) {
      const row = line.trim();
      const sep = row.indexOf(' ');
      if (row === '' || sep <= 0) {
        continue;
      }
      const pid = Number(row.slice(0, sep));
      const lstart = row.slice(sep + 1).trim();
      if (Number.isInteger(pid) && pid > 0 && lstart !== '' && wanted.has(pid)) {
        out.set(pid, lstart);
      }
    }
  } catch {
    // bounded fallback, in count AND wall-clock: a fork is ~10ms but a
    // wedged probe can burn its full timeout, and 200 worst-case probes
    // would blow the 15s hook deadline. Probes stop at the earlier of
    // 200 pids or the time budget; the rest degrade to undefined (drain
    // still advances; reuse protection fails open for exactly those rows)
    const deadline = Date.now() + 5000;
    let budgeted = 0;
    for (const pid of pids) {
      if (budgeted < 200 && Date.now() < deadline) {
        budgeted += 1;
        out.set(pid, pidStart(pid));
      } else {
        out.set(pid, undefined);
      }
    }
    return out;
  }
  for (const pid of pids) {
    if (!out.has(pid)) {
      out.set(pid, undefined);
    }
  }
  return out;
}

interface EventInsert {
  ts: number;
  host: string;
  sid?: string;
  project?: string;
  event: string;
  phase: string;
  ms?: number;
  outcome?: string;
  launcher?: string;
  pair?: string;
  detail?: unknown;
}

function insertEvent(db: SqliteDatabase, e: EventInsert): void {
  db.prepare(
    `INSERT INTO events(ts, host, sid, project, event, phase, ms, outcome, launcher, detail_json, pair)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    e.ts,
    e.host,
    e.sid ?? null,
    e.project ?? null,
    e.event,
    e.phase,
    e.ms ?? null,
    e.outcome ?? null,
    e.launcher ?? null,
    e.detail === undefined ? null : JSON.stringify(e.detail),
    e.pair ?? null
  );
}

/** The tree-field SET fragments of the session upsert — built once. The
 *  hook-enrichment variant fills only unset fields (recorded ancestry
 *  is never replaced by a later hook row); the default lets an explicit
 *  incoming value win. */
const TREE_INCOMING_WINS = [
  'parent_sid = COALESCE(excluded.parent_sid, sessions.parent_sid)',
  'parent_host = COALESCE(excluded.parent_host, sessions.parent_host)',
  'origin = COALESCE(excluded.origin, sessions.origin)',
  'trace_id = COALESCE(excluded.trace_id, sessions.trace_id)',
].join(',\n       ');
const TREE_FILL_IF_ABSENT = [
  'parent_sid = COALESCE(sessions.parent_sid, excluded.parent_sid)',
  'parent_host = COALESCE(sessions.parent_host, excluded.parent_host)',
  'origin = COALESCE(sessions.origin, excluded.origin)',
  'trace_id = COALESCE(sessions.trace_id, excluded.trace_id)',
].join(',\n       ');

function upsertSession(
  db: SqliteDatabase,
  s: {
    host: string;
    sid: string;
    project?: string;
    cwd?: string;
    branch?: string;
    mode?: Mode;
    pid?: number;
    pidStart?: string;
    started?: number;
    lastSeen?: number;
    state?: SessionState;
    spawnedBy?: string;
    parentSid?: string;
    parentHost?: string;
    origin?: SessionOrigin;
    traceId?: string;
  },
  /** Hook-enrichment mode: the four tree fields FILL only when unset —
   *  recorded ancestry is never replaced by a later hook row (the
   *  spec's "hook ingest never overwrites them" rule). The default
   *  (append/registration rows) lets an explicit incoming value win. */
  opts: { enrich?: boolean } = {}
): void {
  const now = s.lastSeen ?? Date.now();
  // the two tree-field fragments are constants, built once — enrich
  // flips the COALESCE (the stored side wins over a non-null incoming
  // value, exactly the fill-if-absent shape) without per-call SQL work
  const tree = opts.enrich === true ? TREE_FILL_IF_ABSENT : TREE_INCOMING_WINS;
  db.prepare(
    `INSERT INTO sessions(host, sid, project, cwd, branch, mode, state, pid, pid_start, started, last_seen, spawned_by,
       parent_sid, parent_host, origin, trace_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(host, sid) DO UPDATE SET
       project = COALESCE(excluded.project, sessions.project),
       cwd = COALESCE(excluded.cwd, sessions.cwd),
       branch = COALESCE(excluded.branch, sessions.branch),
       pid = COALESCE(excluded.pid, sessions.pid),
       pid_start = COALESCE(excluded.pid_start, sessions.pid_start),
       started = CASE
         WHEN sessions.started IS NULL OR excluded.started < sessions.started THEN excluded.started
         ELSE sessions.started END,
       last_seen = MAX(sessions.last_seen, excluded.last_seen),
       spawned_by = COALESCE(excluded.spawned_by, sessions.spawned_by),
       ${tree},
       state = CASE WHEN sessions.state = 'ended' THEN sessions.state ELSE excluded.state END`
  ).run(
    s.host,
    s.sid,
    s.project ?? null,
    s.cwd ?? null,
    s.branch ?? null,
    s.mode ?? 'observe',
    s.state ?? 'live',
    s.pid ?? null,
    s.pidStart ?? null,
    s.started ?? null,
    now,
    s.spawnedBy ?? null,
    s.parentSid ?? null,
    s.parentHost ?? null,
    s.origin ?? null,
    s.traceId ?? null
  );
}

function upsertInstall(
  db: SqliteDatabase,
  i: {
    host: string;
    adapterVersion?: string;
    pluginRoot?: string;
    seenAt?: number;
  }
): void {
  const seen = i.seenAt ?? Date.now();
  db.prepare(
    `INSERT INTO installs(host, adapter_version, plugin_root, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(host, plugin_root) DO UPDATE SET
       adapter_version = COALESCE(excluded.adapter_version, installs.adapter_version),
       first_seen = MIN(installs.first_seen, excluded.first_seen),
       last_seen = MAX(installs.last_seen, excluded.last_seen)`
  ).run(i.host, i.adapterVersion ?? null, i.pluginRoot ?? '', seen, seen);
}

function dayOf(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function percentileOf(sorted: number[], fraction: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  // indices are provably in-range for fraction in [0,1] — the contract —
  // and the linter proves it; out-of-contract fractions are caller bugs
  const position = (sorted.length - 1) * fraction;
  const low = sorted[Math.floor(position)];
  const high = sorted[Math.ceil(position)];
  return Math.round(low + (high - low) * (position - Math.floor(position)));
}

/** Recompute one UTC day's hook_stats_daily row set from the events
 *  table — end-phase rows only (a start is not a completed run). */
function rollupDay(db: SqliteDatabase, day: string): void {
  const dayStart = Date.parse(`${day}T00:00:00.000Z`);
  const dayEnd = dayStart + 86_400_000;
  db.prepare(`DELETE FROM hook_stats_daily WHERE day = ?`).run(day);
  const rows = db
    .prepare(
      `SELECT host, event, ms, outcome FROM events
       WHERE phase = 'end' AND ts >= ? AND ts < ?`
    )
    .all(dayStart, dayEnd) as Array<{
    host: string;
    event: string;
    ms: number | null;
    outcome: string | null;
  }>;
  const groups = new Map<
    string,
    { host: string; event: string; n: number; durs: number[]; timeouts: number; errors: number }
  >();
  for (const r of rows) {
    // length-prefixed pair key — a bare `${host}${event}` concat lets
    // ("foo","bar") collide with ("foobar","") and merges distinct
    // host×event stats into one group
    const key = `${r.host.length}:${r.host}${r.event}`;
    let g = groups.get(key);
    if (g === undefined) {
      g = { host: r.host, event: r.event, n: 0, durs: [], timeouts: 0, errors: 0 };
      groups.set(key, g);
    }
    g.n += 1;
    if (r.ms !== null) {
      g.durs.push(r.ms);
    }
    if (r.outcome === 'timeout' || r.outcome === 'killed') {
      g.timeouts += 1;
    }
    if (r.outcome === 'error') {
      g.errors += 1;
    }
  }
  const ins = db.prepare(
    `INSERT INTO hook_stats_daily(day, host, event, n, p50, p95, timeouts, errors)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const g of groups.values()) {
    const durs = [...g.durs].sort((a, b) => a - b);
    ins.run(
      day,
      g.host,
      g.event,
      g.n,
      percentileOf(durs, 0.5),
      percentileOf(durs, 0.95),
      g.timeouts,
      g.errors
    );
  }
}

/** Per-drain ingest state — the counts the caller returns plus the
 *  in-batch pair map and touched-day set the maintenance pass needs. */
interface IngestState {
  counts: IngestResult;
  /** start ts by pair id — end rows resolve `ms` against it before
   *  falling back to the events table. */
  pairStarts: Map<string, number>;
  /** UTC days touched this drain — stats rollup re-runs per day. */
  days: Set<string>;
}

/** cwd → {project, branch} once per drain. drainIntoStore primes the
 *  ctx cache outside the write transaction; a miss means ingest ran
 *  without that pre-pass, so resolve lazily — still cached either way. */
function recordProjectBranch(
  rec: SpoolRow,
  ctx: IngestContext
): { project?: string; branch?: string } {
  if (rec.cwd === undefined) {
    return {};
  }
  let pc = ctx.projects.get(rec.cwd);
  if (pc === undefined) {
    pc = { project: sessionProject(rec.cwd), branch: sessionBranch(rec.cwd) };
    ctx.projects.set(rec.cwd, pc);
  }
  return pc;
}

/** pid → process start stamp, once per drain (best-effort `ps`). */
function recordPidStart(rec: SpoolRow, ctx: IngestContext): string | undefined {
  if (rec.pid === undefined) {
    return undefined;
  }
  if (!ctx.pidStarts.has(rec.pid)) {
    ctx.pidStarts.set(rec.pid, pidStart(rec.pid));
  }
  return ctx.pidStarts.get(rec.pid);
}

/** `ms` for one record — start rows register their ts in the in-batch
 *  pair map; end rows resolve against it, then the events table for a
 *  start ingested by an earlier drain. */
function pairMs(
  db: SqliteDatabase,
  rec: SpoolRow,
  pairStarts: Map<string, number>,
  tsMs: number
): number | undefined {
  if (rec.phase === 'start') {
    pairStarts.set(rec.id, tsMs);
    return undefined;
  }
  let startTs = pairStarts.get(rec.id);
  if (startTs === undefined) {
    const row = db
      .prepare(`SELECT ts FROM events WHERE pair = ? AND phase = 'start' ORDER BY ts LIMIT 1`)
      .get(rec.id) as { ts: number } | undefined;
    startTs = row?.ts;
  }
  return startTs !== undefined && tsMs >= startTs ? tsMs - startTs : undefined;
}

/** claims heartbeat (bro-izpyk.3): any hook event from the holder
 *  renews its leases — push every ttl-bearing claim of this session
 *  out to event-time + its own ttl. No-expiry claims (ttl_ms NULL)
 *  are untouched; dead rows are the sweeper's problem, not ours.
 *  One rule, two callers: ingestSessionRow and
 *  ClaimsStoreOps.renewSession — keep them on this single statement. */
function renewClaimsHeartbeat(
  db: SqliteDatabase,
  host: string,
  sid: string,
  nowMs: number
): number {
  return db
    .prepare(
      `UPDATE claims SET lease_until = MAX(COALESCE(lease_until, 0), ? + ttl_ms)
         WHERE host = ? AND sid = ? AND ttl_ms IS NOT NULL`
    )
    .run(nowMs, host, sid).changes;
}

/** The spawn-edge fields a registry entry carries into a session row
 *  (spec bro-w1i Route 2) — the parent key, the session plane and the
 *  trace the spawn handed down. */
interface RegistryEdge {
  parentSid?: string;
  parentHost?: string;
  origin?: SessionOrigin;
  traceId?: string;
}

function isRegistryEdge(value: unknown): value is RegistryEdge {
  return typeof value === 'object' && value !== null;
}

/** cwd → the project's agent registry, once per drain (lazy resolve
 *  when the pre-pass did not prime the cache — a direct `ingest` call
 *  still pays at most one read per distinct cwd). undefined = not a
 *  git repo / unresolvable; a thrown read degrades the same way — the
 *  back-fill is enrichment, never a failed drain. */
function registryFor(
  rec: SpoolRow,
  ctx: IngestContext
): Record<string, AgentRegistryEntry> | undefined {
  if (rec.cwd === undefined) {
    return undefined;
  }
  ctx.registries ??= new Map();
  if (ctx.registries.has(rec.cwd)) {
    return ctx.registries.get(rec.cwd);
  }
  let reg: Record<string, AgentRegistryEntry> | undefined;
  try {
    reg = readAgentRegistry(rec.cwd);
  } catch {
    reg = undefined;
  }
  ctx.registries.set(rec.cwd, reg);
  return reg;
}

/** spawned_by (a BRO_AGENT_ID badge) → that agent's registry entry —
 *  the one join hook ingest needs to enrich a spawned session row.
 *  Attempts share the agentId, and a respawn re-stamps the edge, so the
 *  entry's spawnedAt scopes the match: a hook row older than the
 *  current attempt's stamp belongs to an earlier run and gets NO edge
 *  (an unknown-parent root beats another attempt's ancestry). A full
 *  attempt key on the spool wire is a v3-format change, out of scope
 *  here. */
function registryEdgeFor(rec: SpoolRow, ctx: IngestContext): RegistryEdge | undefined {
  if (rec.agent === undefined || rec.agent === '') {
    return undefined;
  }
  const reg = registryFor(rec, ctx);
  if (reg === undefined) {
    return undefined;
  }
  const tsMs = rec.ts * 1000;
  for (const entry of Object.values(reg)) {
    if (entry.agentId === rec.agent && isRegistryEdge(entry)) {
      const spawnedAtMs = Date.parse(String(entry.spawnedAt));
      // second precision both sides — the spool stores whole seconds, so
      // a millisecond stamp would reject a fast worker's hooks fired in
      // the spawn second; ambiguity inside that second is acceptable
      const tsSec = Math.floor(tsMs / 1000);
      if (Number.isFinite(spawnedAtMs) && tsSec < Math.floor(spawnedAtMs / 1000)) {
        continue; // the hook predates this attempt — not its edge
      }
      const e = entry as AgentRegistryEntry & RegistryEdge;
      return {
        ...(typeof e.parentSid === 'string' && e.parentSid !== ''
          ? { parentSid: e.parentSid }
          : {}),
        ...(typeof e.parentHost === 'string' && e.parentHost !== ''
          ? { parentHost: e.parentHost }
          : {}),
        ...(isSessionOrigin(e.origin) ? { origin: e.origin } : {}),
        ...(typeof e.traceId === 'string' && e.traceId !== '' ? { traceId: e.traceId } : {}),
      };
    }
  }
  return undefined;
}

/** Session upsert for one record — only rows carrying a sid touch the
 *  sessions table (v1 rows and sid-less v2 rows skip it). A row whose
 *  spawned_by resolves to a registry entry is back-filled from that
 *  entry's spawn edge (spec bro-w1i): one row per session, keyed by the
 *  hook-native (host, sid), enriched once the hooks land. */
function ingestSessionRow(
  db: SqliteDatabase,
  rec: SpoolRow,
  ctx: IngestContext,
  tsMs: number,
  resolved: { project?: string; branch?: string; pidStart?: string },
  st: IngestState
): void {
  if (rec.sid === undefined || rec.sid === '') {
    return;
  }
  const edge = registryEdgeFor(rec, ctx);
  upsertSession(
    db,
    {
      host: rec.host,
      sid: rec.sid,
      project: resolved.project,
      cwd: rec.cwd,
      branch: resolved.branch,
      pid: rec.pid,
      pidStart: resolved.pidStart,
      started: tsMs,
      lastSeen: tsMs,
      spawnedBy: rec.agent,
      parentSid: edge?.parentSid,
      parentHost: edge?.parentHost,
      origin: edge?.origin,
      traceId: edge?.traceId,
    },
    { enrich: true }
  );
  renewClaimsHeartbeat(db, rec.host, rec.sid, tsMs);
  st.counts.sessions += 1;
}

/** One spool record → installs/sessions/events rows. Runs inside the
 *  drain's write transaction; the ctx caches keep the per-record work
 *  to map lookups + prepared inserts. */
function ingestRecord(
  db: SqliteDatabase,
  rec: SpoolRow,
  ctx: IngestContext,
  st: IngestState
): void {
  st.counts.rows += 1;
  const tsMs = rec.ts * 1000;
  st.days.add(dayOf(tsMs));
  // installs — every firing proves the wiring, fields or not
  upsertInstall(db, {
    host: rec.host,
    adapterVersion: rec.adapter,
    pluginRoot: rec.pluginRoot,
    seenAt: tsMs,
  });
  st.counts.installs += 1;
  const { project, branch } = recordProjectBranch(rec, ctx);
  const pidStartStamp = recordPidStart(rec, ctx);
  ingestSessionRow(db, rec, ctx, tsMs, { project, branch, pidStart: pidStartStamp }, st);
  const ms = pairMs(db, rec, st.pairStarts, tsMs);
  const outcome = rec.outcome === undefined ? undefined : (OUTCOME_MAP[rec.outcome] ?? rec.outcome);
  insertEvent(db, {
    ts: tsMs,
    host: rec.host,
    sid: rec.sid,
    project,
    event: rec.event,
    phase: rec.phase,
    ms,
    outcome,
    launcher: rec.launcher,
    pair: rec.id,
    detail: rec.rc === undefined ? undefined : { rc: rec.rc },
  });
  st.counts.events += 1;
}

/** Killed synthesis + per-day stats rollup + retention — the expensive
 *  half of a drain, gated on fresh rows or a stale last pass so an empty
 *  drain stays a couple of stats (see LEDGER_MAINTENANCE_MS). */
function runMaintenance(
  db: SqliteDatabase,
  ctx: IngestContext,
  counts: IngestResult,
  days: Set<string>
): void {
  const maintRow = db.prepare(`SELECT value FROM meta WHERE key = 'ledger_maint_at'`).get() as
    | { value: string }
    | undefined;
  const lastMaintRaw = maintRow === undefined ? 0 : Number(maintRow.value);
  const lastMaint = Number.isFinite(lastMaintRaw) ? lastMaintRaw : 0;
  if (counts.rows === 0 && ctx.nowMs - lastMaint < LEDGER_MAINTENANCE_MS) {
    return;
  }
  counts.killed = synthesizeKilled(db, ctx, days);
  for (const day of days) {
    rollupDay(db, day);
  }
  counts.pruned = prune(db, ctx.nowMs);
  db.prepare(
    `INSERT INTO meta(key, value) VALUES ('ledger_maint_at', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(ctx.nowMs));
}

/** The guarded-ALTER shape both post-freeze migrations share — PRAGMA
 *  table_info checks each column before its ADD, so re-opening an
 *  already-migrated ledger is a no-op, never a duplicate-column error.
 *  Two openers can both see a column missing — the loser's ALTER fails
 *  duplicate-column, which is the benign race, not a reason to refuse
 *  the ledger. */
function migrateAddedColumns(
  db: SqliteDatabase,
  table: string,
  columns: ReadonlyArray<readonly [string, string]>
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const have = new Set(cols.map(c => c.name));
  for (const [name, type] of columns) {
    if (have.has(name)) {
      continue;
    }
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    } catch (err) {
      if (!/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) {
        throw err;
      }
    }
  }
}

/** claims columns added after the F1a schema froze — ALTER TABLE for
 *  databases created before bro-izpyk.3; fresh databases get them from
 *  SCHEMA and this is a no-op. */
const CLAIMS_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['pid', 'INTEGER'],
  ['pid_start', 'TEXT'],
  ['ttl_ms', 'INTEGER'],
  ['detail', 'TEXT'],
];

function migrateClaimsColumns(db: SqliteDatabase): void {
  migrateAddedColumns(db, 'claims', CLAIMS_ADDED_COLUMNS);
}

/** Session-tree columns (spec bro-w1i) added after the F1a schema froze —
 *  the same guarded shape as the claims migration. The parent index is
 *  created HERE, after the columns exist — a legacy database's SCHEMA
 *  pass cannot reference columns it is about to add, and the IF NOT
 *  EXISTS form is idempotent for every later open. */
const SESSION_TREE_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['parent_sid', 'TEXT'],
  ['parent_host', 'TEXT'],
  ['origin', 'TEXT'],
  ['trace_id', 'TEXT'],
];

function migrateSessionTreeColumns(db: SqliteDatabase): void {
  migrateAddedColumns(db, 'sessions', SESSION_TREE_ADDED_COLUMNS);
  db.exec('CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_host, parent_sid)');
}

function claimDbRow(r: Record<string, unknown>): ClaimDbRow {
  return {
    resource: String(r.resource),
    host: String(r.host),
    sid: String(r.sid),
    project: (r.project as string | null) ?? null,
    exclusive: Number(r.exclusive) !== 0,
    leaseUntil: (r.lease_until as number | null) ?? null,
    claimedAt: Number(r.claimed_at),
    pid: (r.pid as number | null) ?? null,
    pidStart: (r.pid_start as string | null) ?? null,
    ttlMs: (r.ttl_ms as number | null) ?? null,
    detail: (r.detail as string | null) ?? null,
  };
}

const CLAIM_COLS = `resource, host, sid, project, exclusive, lease_until, claimed_at,
  pid, pid_start, ttl_ms, detail`;

function buildClaimsOps(db: SqliteDatabase): ClaimsStoreOps {
  return {
    upsert(row) {
      db.prepare(
        `INSERT INTO claims(resource, host, sid, project, exclusive, lease_until, claimed_at,
           pid, pid_start, ttl_ms, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(resource, host, sid) DO UPDATE SET
           project = excluded.project,
           exclusive = excluded.exclusive,
           lease_until = excluded.lease_until,
           pid = excluded.pid,
           pid_start = excluded.pid_start,
           ttl_ms = excluded.ttl_ms,
           detail = excluded.detail`
      ).run(
        row.resource,
        row.host,
        row.sid,
        row.project,
        row.exclusive ? 1 : 0,
        row.leaseUntil,
        row.nowMs,
        row.pid,
        row.pidStart,
        row.ttlMs,
        row.detail
      );
    },
    remove(resource, host, sid) {
      db.prepare(`DELETE FROM claims WHERE resource = ? AND host = ? AND sid = ?`).run(
        resource,
        host,
        sid
      );
    },
    rows(q) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.project !== undefined) {
        where.push('project = ?');
        params.push(q.project);
      }
      if (q.host !== undefined) {
        where.push('host = ?');
        params.push(q.host);
      }
      if (q.sid !== undefined) {
        where.push('sid = ?');
        params.push(q.sid);
      }
      if (q.resourcePrefix !== undefined) {
        // literal case-sensitive prefix — substr equality needs no
        // wildcard escaping and, unlike LIKE, does not fold ASCII case
        // (claim identity is exact: `path:src/Foo` ≠ `path:src/foo`)
        where.push('substr(resource, 1, ?) = ?');
        params.push(q.resourcePrefix.length, q.resourcePrefix);
      }
      const sql = `SELECT ${CLAIM_COLS} FROM claims${
        where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
      }`;
      return (db.prepare(sql).all(...params) as Array<Record<string, unknown>>).map(claimDbRow);
    },
    resourceRows(resource) {
      return (
        db.prepare(`SELECT ${CLAIM_COLS} FROM claims WHERE resource = ?`).all(resource) as Array<
          Record<string, unknown>
        >
      ).map(claimDbRow);
    },
    renewSession(host, sid, nowMs) {
      return renewClaimsHeartbeat(db, host, sid, nowMs);
    },
    withLock(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
        throw err;
      }
    },
  };
}

function buildStore(db: SqliteDatabase): LedgerStore {
  const loadCursor = (): Record<string, number> => {
    const row = db.prepare(`SELECT value FROM meta WHERE key = 'spool_cursor'`).get() as
      | { value: string }
      | undefined;
    if (row === undefined) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {};
      }
      return Object.fromEntries(
        Object.entries(parsed).filter(
          ([, v]) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
        )
      ) as Record<string, number>;
    } catch {
      return {};
    }
  };

  const ingest = (batches: FileBatch[], ctx: IngestContext): IngestResult => {
    const counts: IngestResult = {
      rows: 0,
      events: 0,
      sessions: 0,
      installs: 0,
      killed: 0,
      pruned: 0,
    };
    const state: IngestState = { counts, pairStarts: new Map(), days: new Set() };
    db.exec('BEGIN IMMEDIATE');
    try {
      // reload inside the write lock — a concurrent drain that beat us
      // here already advanced the cursor; re-ingesting its batches
      // would double every count (no uniqueness on events)
      const cursor = loadCursor();
      for (const batch of batches) {
        if ((cursor[batch.ino] ?? 0) !== batch.start) {
          continue;
        }
        for (const rec of batch.rows) {
          ingestRecord(db, rec, ctx, state);
        }
        cursor[batch.ino] = batch.offset;
      }
      db.prepare(
        `INSERT INTO meta(key, value) VALUES ('spool_cursor', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(JSON.stringify(cursor));
      runMaintenance(db, ctx, counts, state.days);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    }
    return counts;
  };

  return {
    ingest,
    loadCursor,
    claims: buildClaimsOps(db),
    checkpoint: () => {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // busy or unsupported — frames stay for the next drain
      }
    },
    close: () => db.close(),
    async append(rows: LedgerRow[]): Promise<void> {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          if (row.kind === 'event') {
            const e = row as LedgerEventRow;
            insertEvent(db, {
              ts: e.ts,
              host: e.host,
              sid: e.sid,
              project: e.project,
              event: e.event,
              phase: e.phase,
              ms: e.ms,
              outcome: e.outcome,
              launcher: e.launcher,
              pair: e.pair,
              detail: e.detail,
            });
          } else if (row.kind === 'session') {
            const s = row as LedgerSessionRow;
            upsertSession(db, {
              host: s.host,
              sid: s.sid,
              project: s.project,
              cwd: s.cwd,
              branch: s.branch,
              mode: s.mode,
              pid: s.pid,
              pidStart: undefined,
              started: s.started,
              lastSeen: s.lastSeen,
              state: s.state,
              spawnedBy: s.spawnedBy,
              parentSid: s.parentSid,
              parentHost: s.parentHost,
              origin: s.origin,
              traceId: s.traceId,
            });
          } else {
            const i = row as LedgerInstallRow;
            upsertInstall(db, {
              host: i.host,
              adapterVersion: i.adapterVersion,
              pluginRoot: i.pluginRoot,
              seenAt: i.seenAt,
            });
          }
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
        throw err;
      }
    },
    async registerSession(input: RegisterSessionInput): Promise<void> {
      // Direct registration (spec bro-w1i Route 1) — the caller owns the
      // (host, sid) key, so its `state` is the authoritative lifecycle
      // verdict: a retry re-registers 'live' over a row its own close
      // marked 'ended', which the hook-fed upsert must not do. Parent
      // fields/origin/trace stay COALESCE — a write that omits them
      // never blanks what an earlier registration recorded. cwd/project
      // anchor the row for project-scoped reads (the same identity
      // ingest computes).
      db.prepare(
        `INSERT INTO sessions(host, sid, mode, state, last_seen, origin, parent_sid, parent_host, trace_id, project, cwd)
           VALUES (?, ?, 'observe', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(host, sid) DO UPDATE SET
             state = excluded.state,
             last_seen = MAX(sessions.last_seen, excluded.last_seen),
             origin = COALESCE(excluded.origin, sessions.origin),
             parent_sid = COALESCE(excluded.parent_sid, sessions.parent_sid),
             parent_host = COALESCE(excluded.parent_host, sessions.parent_host),
             trace_id = COALESCE(excluded.trace_id, sessions.trace_id),
             project = COALESCE(excluded.project, sessions.project),
             cwd = COALESCE(excluded.cwd, sessions.cwd)`
      ).run(
        input.host,
        input.sid,
        input.state ?? 'live',
        Date.now(),
        input.origin ?? null,
        input.parentSid ?? null,
        input.parentHost ?? null,
        input.traceId ?? null,
        input.project ?? null,
        input.cwd ?? null
      );
    },
    async sessions(q: SessionQuery = {}): Promise<SessionRow[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.project !== undefined) {
        where.push('project = ?');
        params.push(q.project);
      }
      if (q.host !== undefined) {
        where.push('host = ?');
        params.push(q.host);
      }
      if (q.sid !== undefined) {
        where.push('sid = ?');
        params.push(q.sid);
      }
      if (q.state !== undefined) {
        where.push('state = ?');
        params.push(q.state);
      }
      const sql = `SELECT host, sid, project, cwd, branch, mode, state, pid, pid_start, started, last_seen, spawned_by,
         parent_sid, parent_host, origin, trace_id
         FROM sessions${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY last_seen DESC`;
      const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        host: String(r.host),
        sid: String(r.sid),
        project: (r.project as string | null) ?? null,
        cwd: (r.cwd as string | null) ?? null,
        branch: (r.branch as string | null) ?? null,
        mode: isMode(r.mode) ? r.mode : 'observe',
        state: (r.state as SessionState) ?? 'live',
        pid: (r.pid as number | null) ?? null,
        pidStart: (r.pid_start as string | null) ?? null,
        started: (r.started as number | null) ?? null,
        lastSeen: Number(r.last_seen),
        spawnedBy: (r.spawned_by as string | null) ?? null,
        parentSid: (r.parent_sid as string | null) ?? null,
        parentHost: (r.parent_host as string | null) ?? null,
        origin: isSessionOrigin(r.origin) ? r.origin : null,
        traceId: (r.trace_id as string | null) ?? null,
      }));
    },
    async installs(): Promise<InstallRow[]> {
      const rows = db
        .prepare(
          `SELECT host, adapter_version, plugin_root, first_seen, last_seen
           FROM installs ORDER BY host, plugin_root`
        )
        .all() as Array<Record<string, unknown>>;
      return rows.map(r => ({
        host: String(r.host),
        adapterVersion: (r.adapter_version as string | null) ?? null,
        pluginRoot: (r.plugin_root as string | null) ?? null,
        firstSeen: Number(r.first_seen),
        lastSeen: Number(r.last_seen),
      }));
    },
    async stats(q: StatsQuery = {}): Promise<HookStat[]> {
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.day !== undefined) {
        where.push('day = ?');
        params.push(q.day);
      }
      if (q.host !== undefined) {
        where.push('host = ?');
        params.push(q.host);
      }
      if (q.event !== undefined) {
        where.push('event = ?');
        params.push(q.event);
      }
      const sql = `SELECT day, host, event, n, p50, p95, timeouts, errors
         FROM hook_stats_daily${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}
         ORDER BY day DESC, host, event`;
      const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      return rows.map(r => ({
        day: String(r.day),
        host: String(r.host),
        event: String(r.event),
        n: Number(r.n),
        p50: (r.p50 as number | null) ?? null,
        p95: (r.p95 as number | null) ?? null,
        timeouts: Number(r.timeouts),
        errors: Number(r.errors),
      }));
    },
    async setMode(s: SessionKey, mode: Mode): Promise<void> {
      db.prepare(
        `INSERT INTO sessions(host, sid, mode, state, last_seen)
         VALUES (?, ?, ?, 'live', ?)
         ON CONFLICT(host, sid) DO UPDATE SET mode = excluded.mode`
      ).run(s.host, s.sid, mode, Date.now());
    },
  };
}

/** Start events old enough to be unpaired kills — synthesize the missing
 *  end row so "firing but killed" is ledger data, not a spool-side guess.
 *  Deduped by `pair`: the synthetic row IS the end, so a second drain
 *  finds it and skips. */
function synthesizeKilled(db: SqliteDatabase, ctx: IngestContext, days: Set<string>): number {
  const killBeforeMs = ctx.nowMs - (ctx.watchdogSeconds + KILLED_GRACE_SECONDS) * 1000;
  const horizonMs = ctx.nowMs - EVENT_RETENTION_MS;
  const starts = db
    .prepare(
      `SELECT pair, ts, host, sid, project, event, launcher FROM events
       WHERE phase = 'start' AND pair IS NOT NULL AND ts <= ? AND ts >= ?`
    )
    .all(killBeforeMs, horizonMs) as Array<{
    pair: string;
    ts: number;
    host: string;
    sid: string | null;
    project: string | null;
    event: string;
    launcher: string | null;
  }>;
  const hasEnd = db.prepare(`SELECT 1 FROM events WHERE pair = ? AND phase = 'end' LIMIT 1`);
  const hasKilled = db.prepare(
    `SELECT 1 FROM events WHERE pair = ? AND outcome = 'killed' LIMIT 1`
  );
  const ins = db.prepare(
    `INSERT INTO events(ts, host, sid, project, event, phase, ms, outcome, launcher, detail_json, pair)
     VALUES (?, ?, ?, ?, ?, 'end', ?, 'killed', ?, ?, ?)`
  );
  let n = 0;
  for (const s of starts) {
    if (hasEnd.get(s.pair) !== undefined || hasKilled.get(s.pair) !== undefined) {
      continue;
    }
    const killTs = s.ts + ctx.watchdogSeconds * 1000;
    ins.run(
      killTs,
      s.host,
      s.sid,
      s.project,
      s.event,
      ctx.watchdogSeconds * 1000,
      s.launcher,
      JSON.stringify({ synthesized: 'host-kill', watchdog_s: ctx.watchdogSeconds }),
      s.pair
    );
    // the synthetic end can land on a day no ingested row touched — its
    // stats rollup must run too
    days.add(dayOf(killTs));
    n += 1;
  }
  return n;
}

function prune(db: SqliteDatabase, nowMs: number): number {
  const eventCutoff = nowMs - EVENT_RETENTION_MS;
  const statsCutoff = dayOf(nowMs - STATS_RETENTION_MS);
  const ev = db.prepare(`DELETE FROM events WHERE ts < ?`).run(eventCutoff);
  const st = db.prepare(`DELETE FROM hook_stats_daily WHERE day < ?`).run(statsCutoff);
  return (ev.changes ?? 0) + (st.changes ?? 0);
}

/** Open (or create) the ledger at `path`. Never throws — the caller gets
 *  the reason instead; every write is best-effort like router-store. */
export async function openLedgerStore(path: string): Promise<LedgerStoreResult> {
  try {
    const mod = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (p: string) => SqliteDatabase;
    };
    mkdirSync(dirname(path), { recursive: true });
    const client = new mod.DatabaseSync(path);
    client.exec('PRAGMA journal_mode = WAL');
    client.exec('PRAGMA busy_timeout = 3000');
    client.exec(SCHEMA);
    migrateClaimsColumns(client);
    migrateSessionTreeColumns(client);
    return { ok: true, store: buildStore(client), close: () => client.close() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, path, reason: msg };
  }
}

export type DrainResult =
  ({ ok: true } & IngestResult & { files: number }) | { ok: false; reason: string };

export interface DrainOptions {
  /** Spool file — defaults to the env-resolved hooks.spool (`.1` + live
   *  are both drained). `BRO_HOOK_SPOOL=0` resolves null → ok/no-op. */
  spoolPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  watchdogSeconds?: number;
}

/** Cursor identity for a spool file — inode alone is not enough:
 *  rotation frees the live inode and the filesystem may hand it to
 *  the next spool file, whose earlier bytes would then read as
 *  "already consumed". birthtime survives the spool → spool.1 rename
 *  (same file, same identity) but differs on any recreated file, so
 *  `ino:birthtime` pins the cursor to the file's actual lineage.
 *  Filesystems reporting birthtime 0 fall back to the bare inode —
 *  no worse than the pre-fix key. Exported so read-side probes
 *  (doctor's drain-freshness row, bro-izpyk.1.3) compute identical
 *  keys instead of drifting a second copy. */
export function spoolCursorKey(st: { ino: number; birthtimeMs: number }): string {
  return st.birthtimeMs > 0 ? `${st.ino}:${st.birthtimeMs}` : String(st.ino);
}

/** Read new complete lines from each spool file into FileBatches —
 *  inode-keyed offsets, partial-tail holdback. Batches with zero
 *  parseable rows still advance the cursor: consumed garbage must not
 *  be re-read on every drain. */
function readBatches(store: LedgerStore, spoolPath: string): FileBatch[] {
  const cursor = store.loadCursor();
  return hookSpoolFiles(spoolPath)
    .map(path => readSpoolBatch(path, cursor))
    .filter((batch): batch is FileBatch => batch !== undefined);
}

function readSpoolBatch(path: string, cursor: Record<string, number>): FileBatch | undefined {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return undefined;
  }
  if (!st.isFile()) {
    return undefined;
  }
  const ino = spoolCursorKey(st);
  const seen = cursor[ino] ?? 0;
  const offset = st.size < seen ? 0 : seen;
  if (st.size === offset) {
    return undefined;
  }
  const buf = readSpoolSlice(path, offset, st.size - offset);
  if (buf === undefined) {
    return undefined;
  }
  const text = buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) {
    return undefined; // no complete line yet — hold the offset
  }
  const complete = text.slice(0, lastNl + 1);
  return {
    ino,
    start: seen,
    offset: offset + Buffer.byteLength(complete, 'utf8'),
    rows: parseCompleteRows(complete),
  };
}

function readSpoolSlice(path: string, offset: number, length: number): Buffer | undefined {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, buf.length, offset);
      return buf;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function parseCompleteRows(text: string): SpoolRow[] {
  return text
    .split('\n')
    .slice(0, -1)
    .map(line => parseSpoolLine(line))
    .filter((row): row is SpoolRow => row !== undefined);
}

export interface DrainIntoResult extends IngestResult {
  files: number;
}

/** Drain one spool path into an already-open store — the shared core of
 *  `drainHookSpool` (which owns open/close) and the facade's opportunistic
 *  read-path drain. Synchronous: sqlite is sync and the file slice is
 *  bounded by the spool's rotation size. Throws on ingest failure —
 *  callers own the degrade policy. */
export function drainIntoStore(
  store: LedgerStore,
  spoolPath: string,
  opts: { nowMs?: number; watchdogSeconds?: number } = {}
): DrainIntoResult {
  const batches = readBatches(store, spoolPath);
  const ctx: IngestContext = {
    nowMs: opts.nowMs ?? Date.now(),
    watchdogSeconds: opts.watchdogSeconds ?? 8,
    projects: new Map(),
    pidStarts: new Map(),
    // the spawn-edge registry is read outside the write transaction too —
    // one file read per distinct cwd, primed here so ingestSessionRow's
    // lazy path only fires for direct `ingest` callers
    registries: new Map(),
  };
  // pre-resolve project/branch/pid_start OUTSIDE the write transaction —
  // git/ps spawns must not hold the single-writer lock
  const pids: number[] = [];
  for (const batch of batches) {
    for (const r of batch.rows) {
      if (r.cwd !== undefined && !ctx.projects.has(r.cwd)) {
        ctx.projects.set(r.cwd, { project: sessionProject(r.cwd), branch: sessionBranch(r.cwd) });
      }
      if (r.pid !== undefined && !ctx.pidStarts.has(r.pid)) {
        ctx.pidStarts.set(r.pid, undefined); // placeholder — batch-resolved below
        pids.push(r.pid);
      }
    }
  }
  // spawn-edge registries prime alongside — same one-read-per-cwd rule
  for (const batch of batches) {
    for (const r of batch.rows) {
      if (r.agent !== undefined && r.agent !== '' && r.cwd !== undefined) {
        registryFor(r, ctx);
      }
    }
  }
  // ONE `ps` call for every distinct pid in the drain (see pidStartsMany):
  // the per-pid fork made a large spool unre-drainable — every probe
  // timed out before the cursor could advance, so the same rows (and the
  // same thousands of forks) were paid again on every attempt.
  for (const [pid, start] of pidStartsMany(pids)) {
    ctx.pidStarts.set(pid, start);
  }
  const counts = store.ingest(batches, ctx);
  store.checkpoint();
  return { files: batches.length, ...counts };
}

/** The lazy worker: drain `hooks.spool` → `ledger.db`. On-read cadence —
 *  `bro hooks status` awaits this; F1b read surfaces call it too. Never
 *  throws: a missing sqlite, an unwritable dir, or a malformed spool all
 *  degrade to `{ ok: false }`/`{ ok: true, rows: 0 }`. */
export async function drainHookSpool(opts: DrainOptions = {}): Promise<DrainResult> {
  const env = opts.env ?? process.env;
  const spoolPath = opts.spoolPath ?? resolveHookSpoolPath(env);
  if (spoolPath === null) {
    return {
      ok: true,
      files: 0,
      rows: 0,
      events: 0,
      sessions: 0,
      installs: 0,
      killed: 0,
      pruned: 0,
    };
  }
  const dbPath = opts.dbPath ?? ledgerDbPath(env);
  const opened = await openLedgerStore(dbPath);
  if (!opened.ok) {
    return { ok: false, reason: opened.reason };
  }
  try {
    return { ok: true, ...drainIntoStore(opened.store, spoolPath, opts) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    opened.close();
  }
}

/** The `facade('ledger')` backend — lazily opens the db on first use and
 *  caches the handle for the process. Read methods drain pending spool
 *  rows first (best-effort, never fatal) so a reader always sees a fresh
 *  ledger without a separate worker tick. */
export function ledgerFacade(
  opts: { dbPath?: string; env?: NodeJS.ProcessEnv } = {}
): LedgerFacade {
  const env = opts.env ?? process.env;
  const dbPath = opts.dbPath ?? ledgerDbPath(env);
  let opening: Promise<LedgerStoreResult> | undefined;
  const open = (): Promise<LedgerStoreResult> => (opening ??= openLedgerStore(dbPath));
  const store = async (): Promise<LedgerStore> => {
    const h = await open();
    if (!h.ok) {
      // a failed open must not poison the process — a transient SQLite
      // lock during the first open would otherwise fail every later
      // write for the lifetime of the serve process. Clearing the cache
      // makes the next call reopen; a successful open is unaffected.
      opening = undefined;
      throw new Error(`ledger store unavailable at ${h.path}: ${h.reason}`);
    }
    return h.store;
  };
  /** Opportunistic drain on the same connection — the size/ino cursor
   *  check makes the no-op case a couple of stats. A failed drain costs
   *  freshness, never the read — but the reason is kept so read surfaces
   *  can say the listing may be stale instead of implying it is fresh. */
  let drainError: string | undefined;
  const fresh = (s: LedgerStore): void => {
    const spoolPath = resolveHookSpoolPath(env);
    if (spoolPath === null) {
      drainError = undefined;
      return;
    }
    try {
      drainIntoStore(s, spoolPath);
      drainError = undefined;
    } catch (err) {
      drainError = err instanceof Error ? err.message : String(err);
    }
  };
  return {
    append: async rows => (await store()).append(rows),
    registerSession: async input => {
      await (await store()).registerSession(input);
    },
    drainWarning: () => drainError,
    sessions: async (q?: SessionQuery) => {
      const s = await store();
      fresh(s);
      return s.sessions(q);
    },
    installs: async () => {
      const s = await store();
      fresh(s);
      return s.installs();
    },
    stats: async (q?: StatsQuery) => {
      const s = await store();
      fresh(s);
      return s.stats(q);
    },
    setMode: async (s: SessionKey, mode: Mode) => (await store()).setMode(s, mode),
  };
}
