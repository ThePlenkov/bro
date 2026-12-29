/** Native ACP transport (spec bro-ymbq1) — `/api/v1/acp` brokers
 *  ACP-capable clients onto the same pooled `devin acp` peer the
 *  conductor warms, but WITHOUT translation: JSON-RPC messages pass
 *  through in both directions. The wire shape is ACP Streamable HTTP —
 *  the SDK's AcpServer + createNodeHttpHandler own connection
 *  bookkeeping (`Acp-Connection-Id`), per-session outbound streams
 *  (`Acp-Session-Id`), pending-response routes, and the
 *  buffered-bytes/output-stall limits:
 *
 *    POST /api/v1/acp   one JSON-RPC message; initialize answers
 *                       synchronously with Acp-Connection-Id, later
 *                       calls answer 202 and their response rides the
 *                       SSE stream
 *    GET  /api/v1/acp   Accept: text/event-stream — the agent→client
 *                       stream (connection-level, or per-session when
 *                       Acp-Session-Id is sent)
 *    DELETE /api/v1/acp drop the connection — its brokered sessions
 *                       close upstream best-effort
 *
 *  One logical link serves the whole transport (`initialize` opens it
 *  eagerly so the downstream answer is the upstream handshake with the
 *  unbrokered capability flags masked); every brokered session
 *  multiplexes on it. Client-bound calls — session/request_permission,
 *  fs/*, terminal/*, elicitation/create, mcp/message — arrive on the
 *  link's bridge and are routed to the session's owning connection by
 *  params.sessionId.
 */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { agent, RequestError } from '@agentclientprotocol/sdk/unstable';
import { AcpServer } from '@agentclientprotocol/sdk/experimental/server';
import { createNodeHttpHandler } from '@agentclientprotocol/sdk/experimental/node';
import type {
  AgentCapabilities,
  AgentContext,
  AgentRequestContext,
  ClientCapabilities,
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  SessionCapabilities,
} from '@agentclientprotocol/sdk/unstable';
import {
  acpSessionRetain,
  AcpDeadLoopError,
  AcpDeadLoopGuard,
  ACP_COOLDOWN_DEFAULT_MS,
  AcpLaneCooldown,
  AcpCooldownError,
  armWallFromError,
  otelEndpoint,
  otelEvent,
  otelParent,
  otelSpan,
} from '@broject/providers';
import type {
  AcpClientBridge,
  AcpPeer,
  AcpRetainedSession,
  ProviderWireOpts,
} from '@broject/providers';
import { LockTimeout, SpawnError, ledgerFacadeAsync, sessionProjectAsync } from '@broject/core';
import type { LedgerFacade } from '@broject/core';
import {
  acpLinkPool,
  admitLaneCap,
  admitLaneCapUnlocked,
  claimRigChild,
  disposeQuiet,
  type ConductorConfig,
} from './serve-conductor.ts';
import { peerAttrs } from './peer.ts';
import { sessionParentOf } from '../hook-host.ts';
import { loadBroConfig } from '../plugins.ts';

/** A session one downstream connection owns — the retained upstream
 *  handle, the peer it lives on, and the connection state back-pointer
 *  so teardown clears both indexes and every sessionId-taking handler
 *  can verify the CALLER owns the session (the map is transport-wide). */
interface BrokeredSession {
  retained: AcpRetainedSession;
  peer: AcpPeer;
  client: AgentContext;
  conn: ConnState;
  /** A prompt turn is in flight — a second concurrent prompt is an
   *  error: the update queue is per-session single-reader, a second
   *  pump would steal the first turn's updates (spec §wire table). */
  busy: boolean;
  /** The sweep's TTL + LRU cursor — touched on every hit so an idle
   *  session ages out but a working one doesn't. */
  lastSeen: number;
  /** The provider-cap claims this session holds (spec bro-x601l) —
   *  the lane's slot goes back when the session dies. */
  releaseCap?: () => void;
  /** The session's own span (spec bro-w1i) — opened at registration;
   *  its trace id is the ledger row's trace join and it ends with the
   *  session. */
  sessSpan?: ReturnType<typeof otelSpan>;
}

/** Per-connection state — minted inside `buildAgent` so it is exactly
 *  one downstream connection's (the SDK hands each request a FRESH
 *  AgentContext wrapper — `ctx.client` identity can't key a map; the
 *  per-connection app closure can). */
interface ConnState {
  /** initialize's clientInfo.name — otel attribution. */
  clientName: string;
  /** The connection's churn scope (spec bro-b961a) — one client
   *  connection's own session churn is measured against it. */
  scope: string;
  sessions: Set<string>;
  /** conn.closed settled and dropConn ran — a session/new still mid-
   *  retain lands with no cleanup path left but this flag. */
  dropped: boolean;
}

/** What the brokered link advertises upstream: the union — every
 *  client-served surface MAY reach a downstream client, so the upstream
 *  agent must see it all offered. A client that advertised less simply
 *  refuses the call and the refusal rides back verbatim. */
const BROKER_CLIENT_CAPS: ClientCapabilities = {
  fs: { readTextFile: true, writeTextFile: true },
  terminal: true,
  // the bridge serves elicitation/create — advertise both modes or a
  // conforming agent will never send one and the route goes unused
  elicitation: { form: {}, url: {} },
};

/** Present capability entries as an object — undefined and null both mean
 *  "not advertised" in the schema, so they never reach the wire. */
function capabilityObject(
  entries: readonly (readonly [string, unknown])[]
): Record<string, unknown> {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined && value !== null));
}

/** A capability object's `_meta` is annotation, not support. Anything
 *  else non-null means at least one registered surface remains. */
function hasBackedCapability(value: Record<string, unknown>): boolean {
  return Object.entries(value).some(
    ([key, entry]) => key !== '_meta' && entry !== undefined && entry !== null
  );
}

/** The compile-time upgrade guard tying this projection to the SDK's
 *  capability keys: each Record is exhaustive over `keyof`, so a v2 bump
 *  that adds a capability key fails typecheck HERE until a human classifies
 *  it as advertised or masked — a newly-supported capability can never hide
 *  behind the allowlist silently. `mask` is the default-safe verdict for
 *  surfaces the broker does not register. */
const AGENT_CAP_PROJECTION: Record<keyof AgentCapabilities, 'advertise' | 'mask'> = {
  loadSession: 'mask',
  promptCapabilities: 'advertise',
  mcpCapabilities: 'advertise',
  // the session table rides verbatim in session/new but is filtered
  // separately through SESSION_CAP_PROJECTION
  sessionCapabilities: 'advertise',
  auth: 'mask',
  providers: 'mask',
  quota: 'mask',
  _meta: 'advertise',
};

/** Session-capability flags the brokered surface can back — `close` is
 *  registered; `additionalDirectories` and `systemPrompt` ride verbatim in
 *  session/new. Same exhaustive-guard posture as the top-level table. */
const SESSION_CAP_PROJECTION: Record<keyof SessionCapabilities, 'advertise' | 'mask'> = {
  list: 'mask',
  delete: 'mask',
  additionalDirectories: 'advertise',
  systemPrompt: 'advertise',
  fork: 'mask',
  archive: 'mask',
  status: 'mask',
  options: 'mask',
  title: 'mask',
  resume: 'mask',
  close: 'advertise',
  _meta: 'advertise',
};

/** The keys a projection advertises — derived from the table by entries,
 *  never restated and never a computed access, so the table above is the
 *  single source of truth. */
const advertisedKeySet = (projection: Record<string, 'advertise' | 'mask'>): ReadonlySet<string> =>
  new Set(
    Object.entries(projection)
      .filter(([, verdict]) => verdict === 'advertise')
      .map(([key]) => key)
  );

const SESSION_CAP_ADVERTISED = advertisedKeySet(SESSION_CAP_PROJECTION);
const AGENT_CAP_ADVERTISED = advertisedKeySet(AGENT_CAP_PROJECTION);

function maskSessionCapabilities(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const source = value as Record<string, unknown>;
  const kept = capabilityObject(
    Object.entries(source).filter(([key]) => SESSION_CAP_ADVERTISED.has(key))
  );
  return hasBackedCapability(kept) ? kept : undefined;
}

/** The broker never advertises a call that answers method-not-found. This
 *  top-level capability table is likewise an allowlist: prompt/MCP capabilities
 *  are transport-independent, the session table is filtered separately, and
 *  loadSession/providers/quota/auth stay masked until the broker registers the
 *  methods they promise. */
function maskAgentCapabilities(
  agentCapabilities: unknown
): InitializeResponse['agentCapabilities'] {
  if (typeof agentCapabilities !== 'object' || agentCapabilities === null) return undefined;
  const source = agentCapabilities as Record<string, unknown>;
  const masked = capabilityObject(
    Object.entries(source).filter(
      ([key]) => key !== 'sessionCapabilities' && AGENT_CAP_ADVERTISED.has(key)
    )
  );
  const maskedSession = maskSessionCapabilities(source.sessionCapabilities);
  if (maskedSession !== undefined) masked.sessionCapabilities = maskedSession;
  return hasBackedCapability(masked) ? masked : undefined;
}

/** Server-defined (-32000..-32099 is implementation's): the session
 *  exists but is mid-turn — a caller-side conflict a client can retry,
 *  not the broker breaking (-32603) and not auth_required (-32000) or
 *  resource_not_found (-32002), which the SDK already assigns. */
const SESSION_BUSY = -32001;

/** The dead-loop refusal (spec bro-b961a) — the client's own churn was
 *  stopped before it cost a session. v2 unstable names -32003
 *  quota_exceeded; the deliberate interpretation here is a LOCAL churn
 *  quota, not upstream account quota. The client waits and retries. */
const DEAD_LOOP = -32003;

/** The wall cooldown's refusal (spec bro-i6811) — the ACCOUNT refused
 *  the work, so no session was opened. v2 unstable names -32004
 *  overloaded; the cooldown is exactly retry-later overload. The client
 *  waits out the retry-after the message names and comes back. */
const COOLDOWN = -32004;

/** The provider lane cap's refusal (spec bro-x601l) — the account's
 *  session budget is full. Kept distinct from upstream quota_exceeded
 *  (-32003): this is broker lane capacity, not the account quota meter.
 *  If upstream later standardizes structured quota error data, revisit
 *  this implementation-private split rather than overloading it silently. */
const PROVIDER_CAP = -32005;

/** A brokered turn is session-scoped — thinking, tool calls, subagents
 *  routinely run past the per-request `timeoutMs` the conductor gives
 *  one Messages-API call. The floor keeps a wedged agent from parking
 *  the turn forever; client cancel/disconnect still cuts it short. */
const TURN_TIMEOUT_MS = 30 * 60_000;

/** The conductor's conversation-map posture, mirrored: a brokered
 *  session pins real upstream context + cost, so the map can't grow
 *  unbounded — TTL first, then oldest-out to the cap. */
const SESS_TTL_MS = 10 * 60_000;
const SESS_CAP = 32;

/** Thrown handler errors land on the wire as JSON-RPC errors — a plain
 *  Error becomes "Internal error" and loses the detail. Provider
 *  wrappers (AcpConfigError, JudgeUnavailable) keep the upstream error
 *  as `cause`: the FIRST RequestError down the chain is the agent's
 *  own answer — its code is what a client recovers on (auth_required
 *  → authenticate), so rethrow it verbatim. */
function asWireError(err: unknown): never {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof RequestError) {
      throw e;
    }
    if (e instanceof AcpDeadLoopError) {
      // the refusal is the guard's own answer — it keeps its code, so the
      // client can tell a dead loop from a broker failure
      throw new RequestError(DEAD_LOOP, e.message);
    }
    if (e instanceof AcpCooldownError) {
      // the refusal is the lane's own answer — the account is under a
      // wall, and no session was opened to hear it
      throw new RequestError(COOLDOWN, e.message);
    }
    if (e instanceof SpawnError && e.kind === 'cap') {
      // the provider lane cap / session quota's own answer — a park,
      // never a broker failure: the client retries on the schedule
      // the refusal names
      throw new RequestError(PROVIDER_CAP, e.message);
    }
  }
  throw new RequestError(-32603, err instanceof Error ? err.message : String(err));
}

const idOf = (params: Record<string, unknown>): string | undefined =>
  typeof params.sessionId === 'string' ? params.sessionId : undefined;

/** Error codes a session/close rejection may carry that still mean
 *  "closed" — method-not-found (the agent never implemented close) and
 *  resource-not-found (the session is already gone). Everything else
 *  may be transient; the caller keeps the mapping for a retry. */
const GONE_CLOSE_CODES: ReadonlySet<number> = new Set([-32601, -32002]);

const closeMeansGone = (err: unknown): boolean =>
  err instanceof RequestError && GONE_CLOSE_CODES.has(err.code);

export function acpTransport(
  cfg: ConductorConfig,
  opts: ProviderWireOpts = {},
  deps: { ledger?: LedgerFacade } = {}
): ((req: IncomingMessage, res: ServerResponse) => void) & { dispose: () => void } {
  const by = `acp-transport:${cfg.backend}`;
  // the session-tree ledger (spec bro-w1i Route 1) — the serve plane owns
  // the child's session identity, so `session/new` registers the row at
  // the same (host, sid) every later turn addresses, and release marks it
  // 'ended'. Injectable for tests; production resolves the machine-wide
  // ledger lazily so a listener that never brokers a session never opens
  // the db. Registration is telemetry-adjacent state, not the wire: a
  // ledger failure degrades the row, never the session.
  /** Best-effort — a ledger hiccup must not fail the session it observes.
   *  The writes run through ONE promise chain: an open's registration
   *  may defer past the response (the bounded project probe), and a
   *  close that lands meanwhile must not overtake it — live→ended in
   *  call order, never the reverse. The FACADE resolves inside the
   *  chain too (its connector probe is a git call, and the accept path
   *  must never pay an unbudgeted spawnSync) — resolved ONCE and
   *  cached: every write lands on the same facade instance. */
  let ledgerResolved: Promise<LedgerFacade> | undefined;
  let ledgerChain: Promise<void> = Promise.resolve();
  const withLedger = (fn: (ledger: LedgerFacade) => Promise<void> | undefined): void => {
    ledgerChain = ledgerChain
      .then(async () => {
        const ledger =
          deps.ledger !== undefined
            ? deps.ledger
            : await (ledgerResolved ??= ledgerFacadeAsync(
                cfg.cwd,
                loadBroConfig(cfg.cwd).connectors
              ));
        await fn(ledger);
      })
      .catch(() => {
        // the row stays whatever it was — never a wire failure. A FAILED
        // resolution (a transient SQLite lock during first open) must not
        // stay cached: dropping it lets the next write re-resolve. A
        // successful facade re-resolves to the same singleton, so the
        // reset is harmless on ordinary write failures.
        ledgerResolved = undefined;
      });
  };
  // the churn accounting (spec bro-b961a) — one guard for the transport;
  // each connection carries its own scope inside it
  const guard = new AcpDeadLoopGuard({
    maxOpens: cfg.acpMaxOpens ?? 8,
    maxAbandoned: cfg.acpMaxAbandoned ?? 32,
  });
  // the account's wall cooldown (spec bro-i6811) — the transport rides
  // the SAME account as the conductor, so a wall that closed the
  // conductor's lane closes this one too: the refusal happens before
  // the session opens, and costs no quota
  // the SHARED instance when the conductor handed one over: the two
  // surfaces ride the same account, so a wall that closed one must close
  // the other — a private cooldown here would just move the retry
  // storm to the other surface.
  const cooldown =
    cfg.cooldown ??
    new AcpLaneCooldown({
      cooldownMs: cfg.acpCooldownMs ?? ACP_COOLDOWN_DEFAULT_MS,
    });
  /** The account said no — close the lane so the next session is
   * refused instead of bought. */
  const armWall = (err: unknown): void => {
    if (err instanceof AcpCooldownError) {
      return;
    }
    // the arming POLICY lives in the provider layer — the conductor and
    // this transport cannot drift apart
    const armed = armWallFromError(cooldown, err);
    if (armed === undefined) {
      return;
    }
    otelEvent('acp.cooldown', {
      backend: cfg.backend,
      reason: armed.wall.reason,
      retry_after: armed.wall.retryAfterSec,
      walls: cooldown.wallCount(),
      armed: armed.armed,
    });
  };
  /** The lane is cooling down — the refusal costs no session. */
  const refusal = (): AcpCooldownError | undefined => {
    const wall = cooldown.refusal();
    return wall === undefined ? undefined : new AcpCooldownError(wall);
  };
  // upstream sessionId → the brokered session; the upstream id is used
  // verbatim downstream, so one key serves both directions
  const sessions = new Map<string, BrokeredSession>();
  /** Touch a session for LRU — insertion order IS the sweep's LRU
   *  order (delete + reinsert moves it to the end). */
  const touchSession = (sid: string, sess: BrokeredSession): void => {
    sess.lastSeen = Date.now();
    sessions.delete(sid);
    sessions.set(sid, sess);
  };

  /** `conn` scopes the hit to the owning connection — the map is
   *  transport-wide, so an unscoped lookup would let one connection
   *  drive or close a FOREIGN session by id (codeant #581). The bridge
   *  calls it unscoped: routing BY sessionId is its job. */
  const sessionOf = (
    params: Record<string, unknown>,
    conn?: ConnState
  ): BrokeredSession | undefined => {
    const sid = idOf(params);
    if (sid === undefined) {
      return undefined;
    }
    const sess = sessions.get(sid);
    if (sess === undefined) {
      return undefined;
    }
    if (conn !== undefined && sess.conn !== conn) {
      return undefined;
    }
    touchSession(sid, sess);
    return sess;
  };

  /** Agent→client calls arrive on the link's bridge — route by
   *  params.sessionId to the owning connection and let the downstream
   *  client answer (or refuse; the error rides back upstream). */
  const bridge: AcpClientBridge = {
    request: (method, params, signal) => {
      const sess = sessionOf(params);
      if (sess === undefined) {
        // the method exists — the SESSION doesn't; a method-not-found
        // tells the agent to stop calling, not that a session died
        throw RequestError.resourceNotFound(idOf(params));
      }
      return sess.client.request(method, params, { cancellationSignal: signal });
    },
    notify: (method, params) => {
      const sess = sessionOf(params);
      if (sess === undefined) {
        return;
      }
      sess.client.notify(method, params).catch(() => {
        // a dead downstream stream is not the agent's problem — the
        // conn.closed cleanup drops the session anyway
      });
    },
  };

  // teardown handle for a link still mid-handshake — dispose aborts it
  // (conductorProxy's poolAbort convention)
  const poolAbort = new AbortController();
  const wireOpts: ProviderWireOpts = {
    ...opts,
    model: opts.model ?? cfg.model,
    acp: {
      cwd: cfg.cwd,
      clientCapabilities: BROKER_CLIENT_CAPS,
      signal: poolAbort.signal,
      parentToken: randomUUID(),
      idleTtlMs: 0,
      ...opts.acp,
      bridge,
    },
  };
  // the brokered plane is conversation-scoped: the client asked for a
  // long-lived ACP link, so the idle release stays OFF here (spec
  // bro-7ira8) — killing the peer mid-conversation breaks the contract
  // the client holds.
  const pool = acpLinkPool(by, cfg.entry, wireOpts, cfg.timeoutMs, 0, {
    claimSpawn: async () => claimRigChild(cfg.cwd, cfg.rigChildCap),
  });

  /** Out of every index + the local handle dropped — the caller owns
   *  whether upstream gets a session/close first (it can't once the
   *  link itself is dead). */
  const release = (sid: string): void => {
    const sess = sessions.get(sid);
    if (sess === undefined) {
      return;
    }
    sessions.delete(sid);
    sess.conn.sessions.delete(sid);
    sess.releaseCap?.();
    disposeQuiet(sess.retained);
    // the session's own span closes with it — the ledger row's trace_id
    // names the trace this span rode (spec bro-w1i)
    sess.sessSpan?.end({ 'acp.session_id': sid });
    sess.sessSpan = undefined;
    // the ACP child is gone — mark its ledger row 'ended' (spec bro-w1i):
    // a child that finishes without client hooks must not stay live
    withLedger(ledger => ledger.registerSession?.({ host: 'acp', sid, state: 'ended' }));
  };

  /** Best-effort upstream close, then release — shared by disconnect
   *  teardown, the sweep, a failed turn's eviction, and a session that
   *  landed after its conn died. Fire-and-forget: a dead upstream must
   *  not stall the drop, but even a wedged one answers inside the
   *  request budget (peer.req is a deadline, not a hang).
   *
   *  The lane's cap claim frees only when the close SETTLES — a
   *  session still open upstream still draws on the provider cap, so
   *  freeing the claim at fire time would admit a replacement over the
   *  cap while the session it counted lives on. A dead link rejects
   *  the request into the same settle (the pool death callback covers
   *  every session still indexed then), so no path wedges the claim. */
  const closeUpstream = (sess: BrokeredSession, sid: string): void => {
    const releaseCap = sess.releaseCap;
    sess.releaseCap = undefined;
    void sess.peer.ctx
      .request('session/close', { sessionId: sid }, sess.peer.req(Date.now() + cfg.timeoutMs))
      .catch(() => {
        // dead upstream — the local drop is the point
      })
      .finally(() => {
        releaseCap?.();
      });
    release(sid);
  };

  const shouldEvict = (s: BrokeredSession, now: number, overflow: number): boolean => {
    if (s.busy) return false;
    const expired = now - s.lastSeen > SESS_TTL_MS;
    return expired || overflow > 0;
  };

  /** Idle-beyond-TTL and oldest-over-cap eviction — the same posture
   *  the conductor's sweepSessions takes. Runs where the map grows
   *  (session/new); a mid-turn session is off-limits — its own failure
   *  path evicts it. */
  const sweep = (): void => {
    const now = Date.now();
    // expired always goes, and its freed slot counts toward the cap —
    // then oldest-out until one slot is free for the session/new in
    // flight (the +1 reservation a bare cap check misses)
    let overflow = sessions.size - SESS_CAP + 1;
    for (const [sid, s] of sessions) {
      if (!shouldEvict(s, now, overflow)) continue;
      closeUpstream(s, sid);
      overflow--;
    }
  };

  /** Client disconnect (DELETE, socket death, the SDK's output-stall
   *  close) → close each owned session upstream best-effort, then drop
   *  the local handles — a disconnect never leaks a peer session. */
  const dropConn = (st: ConnState): void => {
    // re-entry must never re-close upstream sessions already dropped —
    // the flag also tells a still-landing session/new it has no owner
    if (st.dropped) {
      return;
    }
    st.dropped = true;
    for (const sid of st.sessions) {
      const sess = sessions.get(sid);
      if (sess === undefined) {
        continue;
      }
      closeUpstream(sess, sid);
    }
    st.sessions.clear();
    // the connection's churn scope dies with it — a per-connection key
    // kept forever leaks one guard entry per client that ever
    // connected (codeant #963)
    guard.forgetScope({ scope: st.scope });
  };

  // link death ⇒ every session it carried is dead weight — drop them
  // through the same release path a close takes (the conductor's
  // dropSessions convention), so the session spans end and the ledger
  // rows read 'ended' instead of outliving the peer; the next client
  // request respawns the link and re-registers 'live' over the key
  pool.onDeath(() => {
    for (const sid of [...sessions.keys()]) {
      release(sid);
    }
    // the peer's churn died with it — the respawned child is a fresh
    // peer, not refused for its predecessor's abandoned sessions
    guard.forgetPeer({ scope: by, peer: by });
  });

  /** A session-scoped method forwarded verbatim — set_config_option and
   *  set_mode ride the session's own peer. */
  const forwardSession = async (
    method: string,
    params: Record<string, unknown>,
    conn: ConnState
  ): Promise<unknown> => {
    const sess = sessionOf(params, conn);
    if (sess === undefined) {
      throw RequestError.resourceNotFound(idOf(params));
    }
    try {
      // every forwarded request rides the same per-request budget the
      // provider mints — a wedged peer fails fast instead of parking
      // the JSON-RPC call forever
      return (
        (await sess.peer.ctx.request(method, params, sess.peer.req(Date.now() + cfg.timeoutMs))) ??
        {}
      );
    } catch (err) {
      armWall(err);
      asWireError(err);
    }
  };

  /** Raw passthrough — the identity parser keeps client params
   *  byte-for-byte (a typed registration would run the SDK schema and
   *  could strip fields newer than this binding knows). */
  const raw = (p: unknown): Record<string, unknown> => p as Record<string, unknown>;

  /** initialize → the upstream handshake verbatim, with the capability
   *  flags masked to what the broker actually registers — a flag a
   *  client sees is a call it may make. */
  const onInitialize = async (
    st: ConnState,
    params: Record<string, unknown>
  ): Promise<InitializeResponse> => {
    const req = params as unknown as InitializeRequest;
    st.clientName = req.clientInfo?.name ?? '';
    try {
      const peer = await pool.link();
      otelEvent('acp.transport.connect', {
        backend: cfg.backend,
        'acp.client': st.clientName,
      });
      return {
        ...peer.init,
        agentCapabilities: maskAgentCapabilities(peer.init.agentCapabilities),
      };
    } catch (err) {
      asWireError(err);
    }
  };

  /** Displace a previous brokered session that collided on the same id
   *  (e.g. upstream reissues ids across a link death+respawn). */
  const displacePrevious = (sid: string): void => {
    const prev = sessions.get(sid);
    if (prev === undefined) return;
    prev.conn.sessions.delete(sid);
    prev.releaseCap?.();
    disposeQuiet(prev.retained);
    // the displaced run is gone — its span closes un-emitted otherwise,
    // and the next registration over the same key re-stamps the row
    prev.sessSpan?.end({ 'acp.session_id': sid, displaced: true }, 'error');
    prev.sessSpan = undefined;
  };

  const extractBead = (params: Record<string, unknown>): string | undefined => {
    const beadCwd = typeof params.cwd === 'string' ? params.cwd : '';
    return /--([a-z0-9]+-[a-z0-9]+)/i.exec(beadCwd)?.[1];
  };

  /** session/new → retain one upstream session per brokered id. The
   *  client's params pass verbatim (cwd, mcpServers, _meta) — the model
   *  pin lives inside acpSessionRetain; the map grows only here so the
   *  TTL + cap sweep rides along. */
  const onSessionNew = async (
    st: ConnState,
    params: Record<string, unknown>,
    client: AgentContext
  ): Promise<unknown> => {
    try {
      sweep();
      // the lane is under a provider wall (spec bro-i6811) — the refusal
      // is spoken BEFORE the session opens, so it costs no quota
      const cooling = refusal();
      if (cooling !== undefined) {
        throw cooling;
      }
      // the lane caps (spec bro-x601l + the kind quota) — the account's
      // budget judges before the session opens: a refusal is the same
      // park class as the cooldown's, and the claims ride the
      // brokered session's lifecycle
      let releaseCap: () => void;
      try {
        releaseCap = await admitLaneCap(cfg, `acp-${randomUUID()}`);
      } catch (err) {
        if (!(err instanceof LockTimeout)) {
          throw err;
        }
        // the admission mutex outlived the wait — the same contention
        // degrade the conductor runs: an un-locked claim+judge that
        // can over-refuse under a burst but never over-admit, never a
        // silent bypass of an armed cap
        releaseCap = admitLaneCapUnlocked(cfg, `acp-${randomUUID()}`);
      }
      let peer: AcpPeer;
      let retained: AcpRetainedSession;
      try {
        // a link that never lands opens no session either — its
        // failure takes the same claims-back path a failed retain does
        peer = await pool.link();
        retained = await acpSessionRetain(peer, cfg.entry, wireOpts, Date.now() + cfg.timeoutMs, {
          by,
          sessionRequest: params as NewSessionRequest,
          // the churn accounting (spec bro-b961a) — the session is
          // charged to the connection that opened it
          guard: { guard, scope: st.scope, peer: by, cooldown },
          stallMs: cfg.acpStallMs ?? 300_000,
        });
      } catch (err) {
        // a session that never opened holds no lane — the claims go
        // back before the error rides the wire
        releaseCap();
        throw err;
      }
      // upstream reissues ids across a link death+respawn — a
      // colliding set must not leak the displaced handle (and the
      // old owner must not later close the NEW session under the
      // reused id)
      displacePrevious(retained.sessionId);
      const brokered: BrokeredSession = {
        retained,
        peer,
        client,
        conn: st,
        busy: false,
        lastSeen: Date.now(),
        releaseCap,
      };
      sessions.set(retained.sessionId, brokered);
      st.sessions.add(retained.sessionId);
      // Route 1 registration (spec bro-w1i) — the session IS accepted:
      // the row keys on the same (host='acp', upstream sid) the serve
      // plane addresses on every later turn, so no reconciliation
      // exists or is needed. The session's own span carries the trace
      // the row joins — recorded only when telemetry would actually
      // emit (a trace id that joins no spans sends readers looking for
      // a trace that was never sent). Parent identity comes from the
      // serve process's env chain — the spawn-site knowledge this
      // plane has, never a guessed child key. cwd/project anchor the
      // row for the project-scoped reads (the same identity ingest
      // computes).
      const sessSpan = otelSpan('acp.session', {
        'acp.by': by,
        'acp.client': st.clientName,
        'acp.session_id': retained.sessionId,
      });
      brokered.sessSpan = sessSpan;
      const parent = sessionParentOf(process.env);
      const acpCwd = typeof params.cwd === 'string' && params.cwd !== '' ? params.cwd : undefined;
      withLedger(async ledger => {
        // the project probe is a bounded async git call — off the
        // synchronous accept path: the client picks `cwd`, and a hung
        // network mount there must never stall the serve loop
        const project = acpCwd === undefined ? undefined : await sessionProjectAsync(acpCwd);
        await ledger.registerSession?.({
          host: 'acp',
          sid: retained.sessionId,
          origin: 'acp-child',
          parentSid: parent.parentSid,
          parentHost: parent.parentHost,
          ...(otelEndpoint() !== undefined ? { traceId: sessSpan.ctx.traceId } : {}),
          state: 'live',
          cwd: acpCwd,
          project,
        });
      });
      // conn.closed may have settled mid-retain — dropConn already
      // ran and can never see this session: close it upstream +
      // drop the handle now or it orphans on a dead connection
      if (st.dropped) {
        closeUpstream(brokered, retained.sessionId);
      }
      // a bro--<bead-id>-shaped session cwd attributes the
      // session (dirs are named <repo>--<beadId>, the bead id
      // itself is <prefix>-<slug>)
      const bead = extractBead(params);
      otelEvent('acp.transport.session', {
        backend: cfg.backend,
        'acp.client': st.clientName,
        'acp.session_id': retained.sessionId,
        ...(bead !== undefined ? { bead } : {}),
      });
      return retained.newSessionResponse;
    } catch (err) {
      armWall(err);
      asWireError(err);
    }
  };

  /** A failed turn's cleanup — retained.prompt already dropped its
   *  handle, so the brokered entry is dead weight: close upstream
   *  best-effort and unindex it or the next call on this id talks to a
   *  session whose context the agent already forgot. */
  const evictDeadTurn = (sid: string | undefined, sess: BrokeredSession): void => {
    if (sid !== undefined && sessions.get(sid) === sess) {
      closeUpstream(sess, sid);
    }
  };

  /** Forward updates from the upstream turn to the owning downstream
   *  client — backpressure lives on the peer's per-request streams; this
   *  fan-out must not block the pump. */
  const forwardUpdate = (sess: BrokeredSession, sid: string | undefined) => (update: unknown) => {
    // forward each update as it arrives — notify queues onto the session's
    // SSE stream and the SDK's buffered-bytes/output-stall limits are the
    // backpressure contract
    if (sid === undefined) return;
    sess.client.notify('session/update', { sessionId: sid, update }).catch(() => {
      // the client went away mid-turn — conn.closed
      // cleanup owns the session drop
    });
  };

  /** session/prompt → the turn on the session's own retained handle —
   *  updates fan out as they arrive. A second concurrent prompt is an
   *  error, never a queue: the update stream is single-reader. */
  const onPrompt = async (
    st: ConnState,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined
  ): Promise<unknown> => {
    const sid = idOf(params);
    const sess = sessionOf(params, st);
    if (sess === undefined) {
      throw RequestError.resourceNotFound(sid);
    }
    if (sess.busy) {
      throw new RequestError(SESSION_BUSY, `session ${sid} is mid-turn — one prompt at a time`);
    }
    sess.busy = true;
    try {
      const r = await sess.retained.prompt(
        params.prompt as ContentBlock[],
        // a turn's budget is session-scoped, not the per-request
        // timeoutMs — thinking + tools + subagents legitimately
        // outrun the conductor's HTTP budget
        Date.now() + Math.max(cfg.timeoutMs, TURN_TIMEOUT_MS),
        {
          signal,
          by,
          onUpdate: forwardUpdate(sess, sid),
        }
      );
      return r.response;
    } catch (err) {
      evictDeadTurn(sid, sess);
      armWall(err);
      asWireError(err);
    } finally {
      sess.busy = false;
      // a just-finished turn isn't "idle since prompt start" —
      // reset the TTL cursor or the next sweep evicts a live
      // session that merely ran long
      sess.lastSeen = Date.now();
      // the row's last_seen tracks activity, not just open/close — an
      // active session without client hooks stays honest in `bro
      // sessions`. Only a STILL-OWNED session refreshes: a failed
      // turn's eviction queued `ended` on the same chain, and a live
      // write after it would resurrect a dead child.
      if (sid !== undefined && sessions.get(sid) === sess) {
        withLedger(ledger => ledger.registerSession?.({ host: 'acp', sid, state: 'live' }));
      }
    }
  };

  /** session/close → forwarded upstream; the brokered handle is done
   *  either way — the close IS the release. */
  const onClose = async (st: ConnState, params: Record<string, unknown>): Promise<unknown> => {
    const sid = idOf(params);
    const sess = sessionOf(params, st);
    if (sess === undefined) {
      throw RequestError.resourceNotFound(sid);
    }
    const releaseKnown = (): void => {
      if (sid !== undefined) {
        release(sid);
      }
    };
    try {
      const r = await sess.peer.ctx.request(
        'session/close',
        params,
        sess.peer.req(Date.now() + cfg.timeoutMs)
      );
      // the close IS the release — but only once upstream confirms it:
      // on failure the mapping stays so the client's retry can land
      releaseKnown();
      return r ?? {};
    } catch (err) {
      // a session already gone upstream IS closed — not-found and
      // not-implemented answer as success and drop the handle; any
      // other error may be transient, so keep the mapping mapped
      if (closeMeansGone(err)) {
        releaseKnown();
        return {};
      }
      asWireError(err);
    }
  };

  /** authenticate → a client-level call, not a session's — it rides
   *  the link itself. */
  const onAuthenticate = async (params: Record<string, unknown>): Promise<unknown> => {
    try {
      const peer = await pool.link();
      return (
        (await peer.ctx.request('authenticate', params, peer.req(Date.now() + cfg.timeoutMs))) ?? {}
      );
    } catch (err) {
      asWireError(err);
    }
  };

  const attachDisconnectHandler = (app: ReturnType<typeof agent>, st: ConnState): void => {
    // AcpServer runs onConnect after initialize answers — the
    // disconnect cleanup attaches there. Settle-either-way: a rejected
    // `closed` still means the connection is gone — no session leaks.
    app.onConnect(conn => {
      void conn.closed.then(
        () => {
          dropConn(st);
        },
        () => {
          dropConn(st);
        }
      );
    });
  };

  const registerAgentRequests = (app: ReturnType<typeof agent>, st: ConnState): void => {
    const req = (
      method: string,
      handler: (ctx: AgentRequestContext<Record<string, unknown>>) => unknown
    ): void => {
      app.onRequest<Record<string, unknown>, unknown>(method, raw, handler);
    };
    req('initialize', ctx => onInitialize(st, ctx.params));
    req('session/new', ctx => onSessionNew(st, ctx.params, ctx.client));
    req('session/prompt', ctx => onPrompt(st, ctx.params, ctx.signal));
    req('session/close', ctx => onClose(st, ctx.params));
    req('session/set_config_option', ctx =>
      forwardSession('session/set_config_option', ctx.params, st)
    );
    req('session/set_mode', ctx => forwardSession('session/set_mode', ctx.params, st));
    req('authenticate', ctx => onAuthenticate(ctx.params));
  };

  const registerAgentNotifications = (app: ReturnType<typeof agent>, st: ConnState): void => {
    app.onNotification<Record<string, unknown>>('session/cancel', raw, ctx => {
      const sess = sessionOf(ctx.params, st);
      sess?.peer.ctx.notify<Record<string, unknown>>('session/cancel', ctx.params).catch(() => {});
    });
    // session/load · resume · fork · list · delete · archive ·
    // unarchive · status · options · set_title · rewind · providers_* ·
    // quota/status · auth/status · logout · MCP-over-ACP agent methods ·
    // nes_* · document_* stay unregistered — the SDK answers
    // method-not-found and advertised capabilities never offer them
  };

  /** One agent app per accepted downstream connection — `st` is that
   *  connection's state for its whole life (the SDK gives handlers a
   *  fresh AgentContext wrapper per request, so the app closure is the
   *  only stable conn-scope). */
  const buildAgent = () => {
    const st: ConnState = {
      clientName: '',
      // the connection's churn scope (spec bro-b961a) — minted per
      // connection, so one client's churn never implicates another's
      scope: `acp:${randomUUID()}`,
      sessions: new Set(),
      dropped: false,
    };
    const app = agent({ name: 'bro-acp' });
    attachDisconnectHandler(app, st);
    registerAgentRequests(app, st);
    registerAgentNotifications(app, st);
    return app;
  };

  const handle = createNodeHttpHandler(new AcpServer({ createAgent: buildAgent }));
  return Object.assign(
    (req: IncomingMessage, res: ServerResponse) => {
      const t0 = Date.now();
      const method = req.method ?? 'GET';
      const httpSpan = otelSpan(
        `serve.http ${method} /api/v1/acp`,
        {
          backend: cfg.backend,
          'http.method': method,
          'http.route': '/api/v1/acp',
          ...peerAttrs(req.socket),
        },
        { parent: otelParent(req.headers.traceparent) }
      );
      // a GET SSE stream stays open for the connection's life — 'close'
      // fires on finish AND on a dropped socket, so it bounds both
      res.once('close', () => {
        httpSpan.end(
          { 'http.status': res.statusCode, 'http.duration_ms': Date.now() - t0 },
          res.statusCode >= 500 ? 'error' : 'ok'
        );
        otelEvent('serve.request', {
          route: `${method} /api/v1/acp`,
          status: res.statusCode,
          duration_ms: Date.now() - t0,
          backend: cfg.backend,
        });
      });
      handle(req, res);
    },
    {
      dispose: (): void => {
        poolAbort.abort();
        pool.dispose();
      },
    }
  );
}
