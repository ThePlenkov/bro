/**
 * claimsFacade — the ClaimFacade provider seam (epic spec
 * specs/sessions/bro-izpyk.md "Claims and conflicts"; impl spec
 * specs/bro-izpyk.3.md). Production non-`task:*` resource claims now compose
 * BRO-71 coordinate leases/state in the machine-scoped coordinate-claims
 * store. `task:*` still delegates to the tasks facade so the configured task
 * claim stays the source of truth. The sqlite implementation below remains
 * the explicit-dbPath compatibility seam and the task-plane delegate.
 *
 * Legacy lease semantics (spec):
 *  - TTL + heartbeat — any hook event from the holder renews its leases
 *    (the ingest path does this in ledger-store); `ttlMs` defaults to
 *    CLAIM_DEFAULT_TTL_MS, 0 means no time expiry.
 *  - Release — the session ends (state `ended` or derived
 *    `interrupted`, the same rule `bro sessions` applies), the holder
 *    pid is provably dead, or the TTL expired and the pid-less holder's
 *    session has gone silent.
 *  - Conflict — a different live session already holds the resource and
 *    either side is exclusive → `{ ok:false, conflict }`. Shared+shared
 *    coexist. `role:*` URIs default exclusive.
 *
 * Liveness deliberately lives HERE, not in the store: the SQL layer
 *  never learns pid/session semantics, and tests inject `now`,
 *  `pidAlive`, and `bootTimeMs` without touching /proc or the clock.
 */
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CLAIM_DEFAULT_TTL_MS,
  type ClaimFacade,
  type ClaimOptions,
  type ClaimQuery,
  type ClaimReleaseOptions,
  type ClaimResult,
  type ClaimRow,
} from './claims.ts';
import { createCoordinateClaimsFacade } from './coordinate-claims.ts';
import { resolveHookSpoolPath } from './hook-spool.ts';
import type { LedgerFacade, SessionKey, SessionRow } from './ledger.ts';
import {
  type ClaimDbRow,
  drainIntoStore,
  type LedgerStore,
  ledgerDbPath,
  ledgerFacade,
  openLedgerStore,
} from './ledger-store.ts';
import { pidAlive } from './proc.ts';
import { claimRemote, type TaskRow, type TaskStore, taskStore } from './tasks.ts';

/** A pid-less claim whose TTL expired dies only when its session has
 *  been silent this long — the same freshness horizon the `.work`
 *  marker liveness window uses (proc-owner LIVE_MARKER_MS). */
const CLAIM_SESSION_FRESH_MS = 24 * 60 * 60 * 1000;

export interface ClaimsFacadeOptions {
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  /** `task:*` delegation — dir → TaskStore. Defaults to taskStore(dir). */
  tasksForDir?: (dir: string) => TaskStore;
  /** Test seams — production reads the wall clock, /proc, and boot time. */
  now?: () => number;
  pidAliveFn?: (pid: number, pidStart?: string) => boolean;
  bootTimeMs?: () => number;
}

interface LiveCtx {
  now: number;
  bootTimeMs: number;
  sessions: Map<string, SessionRow>;
  pidAliveFn: (pid: number, pidStart?: string) => boolean;
}

interface TaskClaimContext {
  resource: string;
  session: SessionKey;
  options: ClaimOptions;
}

interface TaskReleaseContext {
  resource: string;
  session: SessionKey;
  options: ClaimReleaseOptions;
}

function sessKey(host: string, sid: string): string {
  return `${host}\0${sid}`;
}

/** The session row's death verdict — `ended` stored, or `live` whose
 *  last event predates this boot (the derived `interrupted` rule from
 *  `bro sessions`; the store never writes `interrupted` itself). */
function sessionDead(s: SessionRow | undefined, bootTimeMs: number): boolean {
  if (s === undefined) {
    return false;
  }
  if (s.state === 'ended') {
    return true;
  }
  return s.state === 'live' && s.lastSeen < bootTimeMs;
}

/** Is this claim row still a live lease? Order matters: session death
 *  releases first (spec: "released when the session ends"), then the
 *  holder pid is the definitive liveness proof when present, and only
 *  pid-less rows fall back to the TTL×session-freshness rule. */
function claimDead(row: ClaimDbRow, ctx: LiveCtx): boolean {
  const sess = ctx.sessions.get(sessKey(row.host, row.sid));
  if (sessionDead(sess, ctx.bootTimeMs)) {
    return true;
  }
  if (row.pid !== null) {
    // provable holder death releases immediately — stricter than the
    // spec's "TTL expires and the pid is dead" on purpose: pidAlive
    // fail-opens (unverifiable reads alive), so a false here is a real
    // corpse, and a dead orchestrator must free its role promptly.
    return !ctx.pidAliveFn(row.pid, row.pidStart ?? undefined);
  }
  if (row.leaseUntil !== null && row.leaseUntil <= ctx.now) {
    // TTL expired with no pid proof — dead unless the session is
    // provably fresh (a live session's heartbeat would have renewed).
    return sess === undefined || sess.lastSeen < ctx.now - CLAIM_SESSION_FRESH_MS;
  }
  return false;
}

function toClaimRow(row: ClaimDbRow): ClaimRow {
  return {
    resource: row.resource,
    host: row.host,
    sid: row.sid,
    project: row.project,
    exclusive: row.exclusive,
    leaseUntil: row.leaseUntil,
    claimedAt: row.claimedAt,
    pid: row.pid,
    pidStart: row.pidStart,
    ttlMs: row.ttlMs,
    detail: row.detail,
  };
}

/** `@<project>` suffix of a `role:<name>@<project>` URI — the project
 *  fallback when neither opts.project nor the session row names one. */
function roleProjectSuffix(resource: string): string | null {
  if (!resource.startsWith('role:')) {
    return null;
  }
  const at = resource.lastIndexOf('@');
  return at > 'role:'.length ? resource.slice(at + 1) : null;
}

const TASK_PREFIX = 'task:';

/** A `task:*` conflict row — the standing claim is a bd assignee, not a
 *  ledger row; the synthesized shape keeps ClaimResult honest without
 *  pretending the tasks store is the claims table. */
function taskConflict(resource: string, assignee: string): ClaimRow {
  return {
    resource,
    host: 'tasks',
    sid: assignee,
    project: null,
    exclusive: true,
    leaseUntil: null,
    claimedAt: 0,
  };
}

/** Remote-atomic task claim (spec bro-4i4q4): publish + verify on
 *  the shared head — a raced verdict names the standing holder;
 *  thrown store/sync errors propagate as infra, never a fake refusal. */
function remoteTaskClaim(ts: TaskStore, resource: string, id: string, actor: string): ClaimResult {
  return claimRemote(ts, id) ? { ok: true } : taskClaimAfterRefusal(ts, resource, id, actor);
}

/** The store refused between our read and its write — re-read the
 *  holder so the conflict names who actually won. */
function taskClaimAfterRefusal(
  ts: TaskStore,
  resource: string,
  id: string,
  actor: string
): ClaimResult {
  const after = ts.get<TaskRow>(id);
  const holder = (after?.assignee ?? '').trim();
  return holder === '' || holder === actor
    ? { ok: false, conflict: null }
    : { ok: false, conflict: taskConflict(resource, holder) };
}

function isClosedStatus(status: string | undefined): boolean {
  const s = (status ?? '').toLowerCase();
  return s === 'closed' || s === 'done' || s === 'cancelled' || s === 'canceled';
}

/** Release guard — only OUR claim on an OPEN bead may be reopened;
 *  a missing row or a foreign assignee is never ours to clear, and a
 *  closed bead keeps its assignee (reopening would resurrect it). */
function taskReleasable(ts: TaskStore, id: string, actor: string): boolean {
  const row = ts.get<TaskRow>(id);
  if (row === undefined) {
    return false;
  }
  if ((row.assignee ?? '').trim() !== actor) {
    return false;
  }
  return !isClosedStatus(row.status);
}

/** Does this standing row block our claim? Same-session rows renew
 *  instead of conflicting; a conflict needs either side exclusive. */
function blocksClaim(row: ClaimDbRow, session: SessionKey, exclusive: boolean): boolean {
  if (row.host === session.host && row.sid === session.sid) {
    return false;
  }
  return exclusive || row.exclusive;
}

/** `task:*` delegation needs a project dir — the session row's ledger
 *  cwd is authoritative; opts.dir is the fallback for sessions with no
 *  ledger row (spec specs/bro-izpyk.3.md declares it the fallback). */
async function taskDirFor(
  s: LedgerStore,
  session: SessionKey,
  o: { dir?: string }
): Promise<string | undefined> {
  // the session's ledger cwd is the authority — a claim belongs to the
  // session's project even when the CLI ran from another directory;
  // opts.dir is the fallback for sessions with no ledger row (spec
  // specs/bro-izpyk.3.md declares it the fallback, not an override)
  const rows = await s.sessions({ host: session.host, sid: session.sid });
  const cwd = rows.at(0)?.cwd;
  if (cwd !== undefined && cwd !== null && cwd.trim() !== '') {
    return cwd;
  }
  if (o.dir !== undefined && o.dir.trim() !== '') {
    return o.dir;
  }
  return undefined;
}

/** claimsFacade — lazy sqlite handle like ledgerFacade: the store
 *  opens on first use and caches for the process; every read drains
 *  pending spool rows first (best-effort) so session liveness is fresh.
 *  Machine-scoped: ctx.dir only matters as the `task:*` fallback. */
function legacyClaimsFacade(opts: ClaimsFacadeOptions = {}): ClaimFacade {
  const env = opts.env ?? process.env;
  const dbPath = opts.dbPath ?? ledgerDbPath(env);
  const now = opts.now ?? (() => Date.now());
  const pidAliveFn = opts.pidAliveFn ?? pidAlive;
  const bootTimeMs = opts.bootTimeMs ?? (() => Date.now() - Math.floor(uptime() * 1000));
  const tasksForDir = opts.tasksForDir ?? ((dir: string) => taskStore(dir));

  let opening: Promise<LedgerStore> | undefined;
  const store = async (): Promise<LedgerStore> => {
    if (opening !== undefined) {
      return opening;
    }
    const p = (async () => {
      const h = await openLedgerStore(dbPath);
      if (!h.ok) {
        throw new Error(`claims store unavailable at ${h.path}: ${h.reason}`);
      }
      return h.store;
    })();
    opening = p;
    try {
      return await p;
    } catch (err) {
      // a transient open failure must not poison the facade for the
      // process — clear the cached rejection so the next call retries
      if (opening === p) {
        opening = undefined;
      }
      throw err;
    }
  };
  /** Same opportunistic drain the ledger facade runs — a failed drain
   *  costs freshness, never the call. */
  const fresh = (s: LedgerStore): void => {
    const spoolPath = resolveHookSpoolPath(env);
    if (spoolPath === null) {
      return;
    }
    try {
      drainIntoStore(s, spoolPath);
    } catch {
      // stale reads beat no reads — claims degrade like the ledger
    }
  };

  /** Liveness context — one sessions scan per call; the claims table
   *  is small (per-session resource leases) so a full scan is honest. */
  const liveCtx = async (s: LedgerStore): Promise<LiveCtx> => {
    const sessions = new Map(
      (await s.sessions({})).map(row => [sessKey(row.host, row.sid), row] as const)
    );
    return { now: now(), bootTimeMs: bootTimeMs(), sessions, pidAliveFn };
  };

  const sweep = (s: LedgerStore, rows: ClaimDbRow[], ctx: LiveCtx): ClaimDbRow[] => {
    const live: ClaimDbRow[] = [];
    for (const row of rows) {
      // `rows` may have been read before the write lock was acquired.
      // Re-read the identity under that lock before deleting: a heartbeat
      // can renew a pid-less lease in the meantime.
      const current = s.claims
        .resourceRows(row.resource)
        .find(candidate => candidate.host === row.host && candidate.sid === row.sid);
      if (current === undefined || claimDead(current, ctx)) {
        if (current !== undefined) {
          s.claims.remove(current.resource, current.host, current.sid);
        }
      } else {
        live.push(current);
      }
    }
    return live;
  };

  /** `task:*` delegation — the bd claim is the source of truth. The
   *  facade verifies/assigns through the tasks store; it never writes
   *  a claims-table row for these URIs. */
  const taskClaim = async ({
    resource,
    session,
    options: o,
  }: TaskClaimContext): Promise<ClaimResult> => {
    const id = resource.slice(TASK_PREFIX.length).trim();
    if (id === '') {
      throw new Error(`malformed task claim resource: ${JSON.stringify(resource)}`);
    }
    const s = await store();
    fresh(s);
    const dir = await taskDirFor(s, session, o);
    if (dir === undefined) {
      throw new Error(
        `task claim ${resource} needs a project dir — the session has no ledger cwd; pass opts.dir`
      );
    }
    const ts = tasksForDir(dir);
    const actor = ts.actor?.() ?? '';
    const row = ts.get<TaskRow>(id);
    if (row === undefined) {
      return { ok: false, conflict: null };
    }
    const assignee = (row.assignee ?? '').trim();
    // actor '' is "unverifiable, never a match" (TaskStore.actor) —
    // empty==empty must not read as already-ours: it would return ok
    // without ever calling ts.claim, reporting a hold that never was.
    // A CLOSED task keeping our assignee is not a live hold either —
    // fall through so the refusal reports the real state.
    if (actor !== '' && assignee === actor && !isClosedStatus(row.status)) {
      return { ok: true };
    }
    if (assignee !== '') {
      return { ok: false, conflict: taskConflict(resource, assignee) };
    }
    return remoteTaskClaim(ts, resource, id, actor);
  };

  const taskRelease = async ({
    resource,
    session,
    options: o,
  }: TaskReleaseContext): Promise<void> => {
    const id = resource.slice(TASK_PREFIX.length).trim();
    if (id === '') {
      return;
    }
    const s = await store();
    fresh(s);
    // same dir rule as taskClaim — a claim made with opts.dir must be
    // releasable without a ledger session row carrying a cwd
    const dir = await taskDirFor(s, session, o);
    if (dir === undefined) {
      return; // no project to resolve the store against — nothing to release
    }
    const ts = tasksForDir(dir);
    const actor = ts.actor?.() ?? '';
    if (actor === '' || !taskReleasable(ts, id, actor)) {
      return;
    }
    // a failed reopen is a real failure — swallowing it would print
    // `released` while the assignee stays set; let it propagate so the
    // CLI reports the error and the caller can retry
    ts.reopen(id);
  };

  return {
    async claim(resource, session, o = {}): Promise<ClaimResult> {
      const uri = resource.trim();
      if (uri === '' || session.host === '' || session.sid === '') {
        throw new Error('claim needs a non-empty resource URI and session key');
      }
      if (uri.startsWith(TASK_PREFIX)) {
        return taskClaim({ resource: uri, session, options: o });
      }
      const s = await store();
      fresh(s);
      const ctx = await liveCtx(s);
      const sessRow = ctx.sessions.get(sessKey(session.host, session.sid));
      const exclusive = o.exclusive ?? uri.startsWith('role:');
      const ttlMs = o.ttlMs === undefined ? CLAIM_DEFAULT_TTL_MS : o.ttlMs;
      const nowMs = ctx.now;
      // conflict check + write are one critical section — two sessions
      // racing `role:orchestrator@<project>` must not both read "free".
      // withLock serializes across processes; a store that omits it
      // runs the same ops unserialized — the fallback must EXECUTE,
      // never skip to a false ok (ClaimsStoreOps contract).
      let outcome: ClaimResult = { ok: true };
      const critical = (): void => {
        const standing = sweep(s, s.claims.resourceRows(uri), ctx);
        const blocker = standing.find(r => blocksClaim(r, session, exclusive));
        if (blocker !== undefined) {
          outcome = { ok: false, conflict: toClaimRow(blocker) };
          return;
        }
        s.claims.upsert({
          resource: uri,
          host: session.host,
          sid: session.sid,
          project: o.project ?? sessRow?.project ?? roleProjectSuffix(uri),
          exclusive,
          leaseUntil: ttlMs > 0 ? nowMs + ttlMs : null,
          ttlMs: ttlMs > 0 ? ttlMs : null,
          pid: o.pid ?? null,
          pidStart: o.pidStart ?? null,
          detail: o.detail ?? null,
          nowMs,
        });
      };
      if (s.claims.withLock === undefined) {
        critical();
      } else {
        s.claims.withLock(critical);
      }
      return outcome;
    },

    async release(resource, session, o = {}): Promise<void> {
      const uri = resource.trim();
      if (uri === '') {
        return;
      }
      if (uri.startsWith(TASK_PREFIX)) {
        await taskRelease({ resource: uri, session, options: o });
        return;
      }
      const s = await store();
      fresh(s);
      s.claims.remove(uri, session.host, session.sid);
    },

    async list(q: ClaimQuery = {}): Promise<ClaimRow[]> {
      const s = await store();
      fresh(s);
      const ctx = await liveCtx(s);
      const query = {
        ...(q.project !== undefined ? { project: q.project } : {}),
        ...(q.session !== undefined ? { host: q.session.host, sid: q.session.sid } : {}),
        ...(q.resource !== undefined ? { resourcePrefix: q.resource } : {}),
      };
      const collect = (): ClaimDbRow[] => sweep(s, s.claims.rows(query), ctx);
      const rows = s.claims.withLock === undefined ? collect() : s.claims.withLock(collect);
      return rows.map(toClaimRow);
    },
  };
}

/** A task-plane-only ClaimFacade delegate. task:* resources were never rows
 *  in the sqlite claims table; keeping this exact legacy delegate preserves
 *  their configured-store claim/release semantics while coordinate leases own
 *  the non-task resource plane. */
export function createTaskClaimDelegate(
  opts: ClaimsFacadeOptions = {}
): Pick<ClaimFacade, 'claim' | 'release'> {
  return legacyClaimsFacade(opts);
}

async function ledgerSessionRow(
  ledger: LedgerFacade,
  session: SessionKey
): Promise<SessionRow | undefined> {
  return (await ledger.sessions({ host: session.host, sid: session.sid })).at(0);
}

async function ledgerProjectForSession(
  ledger: LedgerFacade,
  session: SessionKey
): Promise<string | null | undefined> {
  return (await ledgerSessionRow(ledger, session))?.project;
}

async function ledgerLivenessForSession(
  ledger: LedgerFacade,
  session: SessionKey
): Promise<{ state: string; lastSeen: number } | undefined> {
  const row = await ledgerSessionRow(ledger, session);
  return row === undefined ? undefined : { state: row.state, lastSeen: row.lastSeen };
}

function defaultBootTimeMs(): number {
  return Date.now() - Math.floor(uptime() * 1000);
}

/** Default production claims provider. Explicit dbPath remains the legacy
 *  sqlite test/store seam; otherwise non-task resource claims use the BRO-71
 *  coordinate lease/state implementation. The task-plane delegate above is
 *  composed only for `task:*` URIs, so both planes keep their pre-migration
 *  ownership boundaries. */
export function claimsFacade(opts: ClaimsFacadeOptions = {}): ClaimFacade {
  if (opts.dbPath !== undefined) {
    return legacyClaimsFacade(opts);
  }
  const env = opts.env ?? process.env;
  const dbPath = ledgerDbPath(env);
  const ledger = ledgerFacade({ env, dbPath });
  return createCoordinateClaimsFacade({
    beadsDir: join(dirname(dbPath), 'coordinate-claims'),
    taskClaims: createTaskClaimDelegate({
      ...opts,
      env,
      dbPath,
    }),
    projectForSession: session => ledgerProjectForSession(ledger, session),
    sessionFor: session => ledgerLivenessForSession(ledger, session),
    bootTimeMs: opts.bootTimeMs ?? defaultBootTimeMs,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.pidAliveFn !== undefined ? { pidAliveFn: opts.pidAliveFn } : {}),
  });
}
