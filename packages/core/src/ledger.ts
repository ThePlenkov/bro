/**
 * LedgerFacade — bro's machine-wide store of installs, sessions, hook
 * events, claims and modes (epic spec specs/sessions/bro-izpyk.md, "Ledger
 * (default backend)"). The hot path (`hooks/run.sh`) never touches a
 * facade — it writes the versioned spool wire format; only the lazy worker
 * and read commands go through this contract, which is why the database
 * can be swapped without touching the hooks.
 *
 * Default backend: `node:sqlite` (WAL) under `$XDG_STATE_HOME/bro/` —
 * `ledger-store.ts`. Swappable for jsonl-only, an OTLP sink, or a remote
 * ledger (mesh, later) behind the same facade.
 */

/** One session's identity — `(host, nativeSessionId)` per the epic
 *  spec's vocabulary. */
export interface SessionKey {
  host: string;
  sid: string;
}

/** Per-session behaviour switch — `observe` is the implicit default. */
export type Mode = 'observe' | 'plan' | 'code' | 'review' | 'orchestrate';

export const MODES: readonly Mode[] = ['observe', 'plan', 'code', 'review', 'orchestrate'];

export function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

/** Session lifecycle as the ledger records it. `interrupted` is derived
 *  at read time (last event older than boot, no end/stop) — the worker
 *  only ever writes `live`. */
export type SessionState = 'live' | 'idle' | 'ended' | 'interrupted';

/** The session plane that produced a row (spec bro-w1i). NULL means
 *  "unknown/legacy row" — never coerced to `interactive`. */
export type SessionOrigin = 'interactive' | 'subagent' | 'acp-child' | 'herdr-worker';

export const SESSION_ORIGINS: readonly SessionOrigin[] = [
  'interactive',
  'subagent',
  'acp-child',
  'herdr-worker',
];

export function isSessionOrigin(value: unknown): value is SessionOrigin {
  return typeof value === 'string' && (SESSION_ORIGINS as readonly string[]).includes(value);
}

export interface SessionQuery {
  project?: string;
  host?: string;
  sid?: string;
  state?: SessionState;
}

export interface SessionRow {
  host: string;
  sid: string;
  project: string | null;
  cwd: string | null;
  branch: string | null;
  mode: Mode;
  state: SessionState;
  pid: number | null;
  pidStart: string | null;
  /** Epoch ms of the session's first seen event. */
  started: number | null;
  /** Epoch ms of the most recent event. */
  lastSeen: number;
  /** BRO_AGENT_ID when bro spawned the session. */
  spawnedBy: string | null;
  /** The parent's sid — set at spawn/registration time; hook ingest
   *  never overwrites it (spec bro-w1i). */
  parentSid: string | null;
  /** The parent's host; NULL means same-host (the common subagent
   *  case) — set whenever the parent lives on another plane. */
  parentHost: string | null;
  /** The session plane that produced the row (spec bro-w1i). */
  origin: SessionOrigin | null;
  /** The trace the session's spans join — the TRACEPARENT trace pinned
   *  at spawn; NULL when telemetry is off. */
  traceId: string | null;
}

export interface InstallRow {
  host: string;
  adapterVersion: string | null;
  pluginRoot: string | null;
  /** Epoch ms. */
  firstSeen: number;
  lastSeen: number;
}

export interface StatsQuery {
  /** UTC day `YYYY-MM-DD`; absent = all retained days. */
  day?: string;
  host?: string;
  event?: string;
}

export interface HookStat {
  day: string;
  host: string;
  event: string;
  n: number;
  p50: number | null;
  p95: number | null;
  timeouts: number;
  errors: number;
}

/** One event row — `phase` is the spool's start|end (plus the worker's
 *  synthesized `killed` end), `outcome` the canonical ledger vocabulary
 *  `ok | fastpath | timeout | killed | error | no-cli`. `ms` is the
 *  start→end wall time for paired ends. `pair` is the run.sh launch id. */
export interface LedgerEventRow {
  kind: 'event';
  /** Epoch ms. */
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

export interface LedgerSessionRow {
  kind: 'session';
  host: string;
  sid: string;
  project?: string;
  cwd?: string;
  branch?: string;
  mode?: Mode;
  state?: SessionState;
  pid?: number;
  pidStart?: string;
  /** Epoch ms. */
  started?: number;
  lastSeen?: number;
  spawnedBy?: string;
  parentSid?: string;
  parentHost?: string;
  origin?: SessionOrigin;
  traceId?: string;
}

export interface LedgerInstallRow {
  kind: 'install';
  host: string;
  adapterVersion?: string;
  pluginRoot?: string;
  /** Epoch ms. */
  seenAt?: number;
}

/** Worker-side batch insert unit — the `append` contract's row. */
export type LedgerRow = LedgerEventRow | LedgerSessionRow | LedgerInstallRow;

/** One direct session registration (spec bro-w1i) — the serve plane's
 *  `session/new` (Route 1) and any surface that owns a session's
 *  identity register through it. The parent fields and origin are
 *  COALESCE writes: values written at registration/spawn time win and
 *  are never overwritten by a later call that omits them (the same
 *  rule `spawned_by` follows). `state` is the caller's authoritative
 *  lifecycle verdict — a re-registration may move an ended row back to
 *  live over the same key (a spawn retry), which hook ingest may not.
 *  `cwd`/`project` anchor the row for project-scoped reads — the
 *  client's working directory when the registering surface knows it. */
export interface RegisterSessionInput {
  host: string;
  sid: string;
  origin?: SessionOrigin;
  parentSid?: string;
  parentHost?: string;
  traceId?: string;
  state?: SessionState;
  cwd?: string;
  project?: string;
}

export interface LedgerFacade {
  /** Worker-side batch insert. */
  append(rows: LedgerRow[]): Promise<void>;
  /** Direct registration of one session row (spec bro-w1i) — Route 1
   *  of the session-tree design; the caller owns the (host, sid) key.
   *  Optional: backends without a registration path have nothing to
   *  answer (the default store always does). */
  registerSession?(input: RegisterSessionInput): Promise<void>;
  /** `bro sessions` read surface (bro-izpyk.1.2 consumes). */
  sessions(q?: SessionQuery): Promise<SessionRow[]>;
  /** Where bro is wired + firing (bro-izpyk.1.2/.1.3 consume). */
  installs(): Promise<InstallRow[]>;
  /** p50/p95, timeouts, errors per host×event×day. */
  stats(q?: StatsQuery): Promise<HookStat[]>;
  setMode(s: SessionKey, mode: Mode): Promise<void>;
  /** Why the last opportunistic spool drain failed, when it did —
   *  read surfaces warn "the listing may be stale" instead of
   *  presenting a silently-old ledger as fresh. Optional: backends
   *  without a spool drain have nothing to report. */
  drainWarning?(): string | undefined;
}
