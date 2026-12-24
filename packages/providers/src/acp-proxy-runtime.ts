/**
 * `bro acp proxy -- <agent cmd>` — the cascading ACP edge (specs
 * bro-rs8sp.md §decision, bro-bhyo1.md, bro-u2eps.md, bro-9qopj.md).
 * bro is the ACP agent to the client on its own stdin/stdout and the
 * ACP client to the spawned downstream — verbatim forwarding by
 * default, with the hook seam injected into the session's first
 * `session/prompt`, the tool-call arming/guard pass on
 * `session/update`, the stop gate holding a `session/prompt` response
 * at turn end, and the permission policy deciding
 * `session/request_permission` at the one seam every client shares.
 *
 * The transport is a message pump over the SDK's `Stream`/`ndJsonStream`
 * — deliberately NOT the typed `agent()`/`client()` apps: those parse
 * params against generated schemas and silently narrow the wire. The
 * pump moves the parsed `{jsonrpc, id, method, params}` objects across
 * untouched, so `_`-methods, future v1 additions, `_meta`, and error
 * envelopes cross without a handler list that can rot. Request ids
 * forward verbatim too — each direction's outbound id space is
 * single-sourced (client-originated on the downstream leg,
 * agent-originated on the upstream leg), so nothing translates.
 *
 * Writes carry the peer's own backpressure (bro-0w2tg): a leg whose
 * sink stops accepting queues outbound writes only to a high-water
 * mark, pausing the pump that feeds it until drain — and a leg with
 * no write progress for `writeStallMs` is declared dead, so a stalled
 * peer ends in the normal verdict/teardown path, not a memory climb.
 * Intake is bounded the same way — a pump whose consumed-but-unrouted
 * hold reaches its own mark stops reading — while liveness traffic
 * (request answers, session/cancel) still routes past a full queue:
 * the gate must never sit between a peer and the message that frees
 * it. The bypass moves the control message only — the queued data it
 * overtakes keeps its bound, and a cancel still settles the work it
 * jumped straight out of the hold.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable';
import type {
  AnyMessage,
  AvailableCommand,
  ContentBlock,
  JsonRpcId,
  SessionUpdate,
  Stream,
} from '@agentclientprotocol/sdk/unstable';
import { acpChildEnv } from './acp.ts';
import { agentTurnPlane, type AgentTurnPlane } from './acp-events.ts';

import {
  ACP_PROXY_READ_HIGH_WATER,
  ACP_PROXY_WRITE_STALL_MS,
  CLOSE_GRACE_MS,
  latch,
  wire,
  isRecord,
  isRequest,
  isNotification,
  isResponse,
  str,
  errText,
  paramsOf,
  sessionIdOf,
  promptText,
  runStopGateProbe,
} from './acp-proxy-types.ts';
import type {
  AcpProxyOptions,
  AcpProxySeam,
  AcpProxyPermissionCall,
  AcpProxyPermissionVerdict,
  AcpProxyToolCall,
  AcpAgentOverlay,
  ProxySession,
  PendingRequest,
  PendingA2C,
  OverlayPrompt,
} from './acp-proxy-types.ts';
import { outbound, type Outbound } from './acp-proxy-outbound.ts';
import {
  runPump,
  type PumpOpts,
  type PromptInjectionParams,
  type PermissionSettlementParams,
} from './acp-proxy-pump.ts';
import { otelSpan } from './otel.ts';

export async function acpProxy(
  upstream: Stream,
  downstream: Stream,
  opts: AcpProxyOptions = {}
): Promise<number> {
  const log =
    opts.log ??
    ((line: string) => {
      console.error(line);
    });
  const sessions = new Map<string, ProxySession>();
  const pending = new Map<JsonRpcId, PendingRequest>();
  /** a2c requests in flight — the second pending table (spec
   *  bro-9qopj). Every agent→client request registers before it
   *  crosses upstream; a permission ask registers BEFORE its eval so
   *  a cancel/close/teardown racing the eval settles it. */
  const pendingA2C = new Map<JsonRpcId, PendingA2C>();
  /** The pumps' intake holds — caller-owned arrays (not pump-private)
   *  so the route layer can settle what a leapfrogged control
   *  overtook: the c2a hold is read by the session/cancel and
   *  $/cancel_request sweeps for work queued ahead of the cancel
   *  that must still not cross; the a2c hold is read by the cancel's
   *  intake-ask sweep (a parked ask still settles cancelled) and by
   *  the pump's own ordering pull — a response must not overtake
   *  held messages of the session it ends. */
  const heldC2A: AnyMessage[] = [];
  const heldA2C: AnyMessage[] = [];
  const downDead = latch();
  const upDead = latch();
  const downWriter = downstream.writable.getWriter();
  const upWriter = upstream.writable.getWriter();
  /** BRO_HOOKS=0 → the proxy is a pure transport: no tool-call
   *  arming/guards and no turn-end gate (machine-backend trees spawn
   *  their agents with it so the child's hooks and the proxy's in-process
   *  pass never double up — spec bro-u2eps §3). */
  const hooksOff = process.env.BRO_HOOKS === '0';
  const seamCallback = <K extends keyof AcpProxySeam>(key: K): AcpProxySeam[K] =>
    (opts.seam === undefined ? undefined : Reflect.get(opts.seam, key)) as AcpProxySeam[K];
  /** Proxy-originated gate re-prompt ids — namespaced strings so they
   *  can never collide with a client's numeric id space. */
  let gateSeq = 0;

  /** Per-leg backpressure ledgers — the pumps pause on room(), the
   *  writes themselves keep their fire-and-forget shape (order-
   *  preserved, errors fire the leg's dead latch). The stall bound is
   *  clamped into Node's timer range — a delay past 2^31-1 (Infinity
   *  included) coerces to ~1ms, which would declare healthy legs dead
   *  almost immediately instead of "much later" as configured. */
  const MAX_TIMER_MS = 2_147_483_647;
  const rawStall = opts.writeStallMs ?? ACP_PROXY_WRITE_STALL_MS;
  const stallMs = Number.isNaN(rawStall)
    ? ACP_PROXY_WRITE_STALL_MS
    : Math.min(Math.max(rawStall, 1), MAX_TIMER_MS);
  const downOut = outbound(downWriter, downDead, stallMs);
  const upOut = outbound(upWriter, upDead, stallMs);
  const isDownDead = (): boolean => downDead.fired;
  const writeDown = (m: AnyMessage): void => {
    void downOut.send(m);
  };
  const writeUp = (m: AnyMessage): void => {
    void upOut.send(m);
  };

  /** Set the moment a pump's EOF/death wins the verdict — BEFORE the
   *  teardown sweep aborts in-flight turns. A prompt still queued in
   *  a session writeQ has no abort armed yet, and on an upstream
   *  close nothing discharges its pending entry: without this flag a
   *  queued slash command would spawn AFTER the client died. The
   *  latch twin releases a pump parked on outbound backpressure —
   *  an EOF verdict never touches the dead latches, and a parked pump
   *  must not linger for the stalled leg's writeStallMs. */
  let wireDone = false;
  const wireDoneLatch = latch();

  /** Answer an upstream request ourselves — only the held-prompt
   *  cancel path uses this; the proxy never synthesizes success. */
  const answerUpstream = (id: JsonRpcId, result: unknown): void => {
    writeUp({ jsonrpc: '2.0', id, result } as AnyMessage);
  };

  /** The `_bro/` interception (spec bro-acpx §5) — the pump's ONE
   *  deliberate deviation from verbatim forwarding. The prefix is a
   *  closed set, not a handler list that can rot: every `_bro/` method
   *  is answered locally, none ever crosses downstream. The seam's
   *  `broLocal` leg owns the archive surface behind it; absent or
   *  throwing, the client still gets an answer — a hang is the one
   *  outcome a local intercept may never produce. */
  const BRO_PREFIX = '_bro/';
  const isBroRequest = (m: AnyMessage): boolean =>
    isRequest(m) && (wire(m).method ?? '').startsWith(BRO_PREFIX);
  const answerBroLocal = (m: AnyMessage, id: JsonRpcId): void => {
    const method = wire(m).method as string;
    const params = paramsOf(m);
    const sessionId = sessionIdOf(m);
    const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
    // A `_bro/` request never consumes downstream room: its locally
    // synthesized reply owns the UP leg from accept until the response
    // write issues (the write's own depth then takes the slot over). The
    // c2a pump routes these messages against upOut through outFor, so a
    // client that stops reading replies backpressures further local
    // intake instead of queueing unbounded answers here.
    const release = upOut.hold();
    const writeLocal = (response: AnyMessage): void => {
      release();
      writeUp(response);
    };
    const fail = (code: number, message: string): void => {
      writeLocal({ jsonrpc: '2.0', id, error: { code, message } } as AnyMessage);
    };
    // The seam object itself is untrusted input: `Reflect.get` can run a
    // throwing getter. Read it behind the same ownership discipline as the
    // handler invocation — a synchronous escape takes the ordinary error
    // path through writeLocal, so the up-leg hold charged above releases on
    // every failure before the response write takes the slot over.
    let local: AcpProxySeam['broLocal'];
    try {
      local = seamCallback('broLocal');
    } catch (err) {
      fail(-32603, errText(err));
      return;
    }
    if (local === undefined) {
      fail(-32601, `${method}: no local handler`);
      return;
    }
    // Invoke through a promise chain even though the seam type says it
    // returns Promise: a JavaScript implementation can still throw before
    // returning, and a synchronous escape here would strand the client's
    // request inside the pump. The throw becomes an ordinary rejection —
    // no try/catch around a non-awaited promise invocation.
    void Promise.resolve()
      .then(() =>
        local(method, params, {
          ...(ses?.cwd === undefined ? {} : { cwd: ses.cwd }),
          ...(sessionId === undefined ? {} : { sessionId }),
        })
      )
      .then(
        result => {
          writeLocal({ jsonrpc: '2.0', id, result: result ?? null } as AnyMessage);
        },
        (err: unknown) => {
          fail(-32603, errText(err));
        }
      );
  };

  /** Session-scoped downstream writes queue through the session's
   *  writeQ so nothing overtakes a first prompt still collecting its
   *  injection. Non-session methods write immediately — a session id
   *  is the only ordering key the wire gives us. The queue is charged
   *  against the down leg's bound at accept: a prompt backed up behind
   *  a slow seam has not written yet, so without the hold the wire
   *  count would read zero while the session's backlog — and the
   *  intake feeding it — grew without bound. Both then-arms run the
   *  task so a writeQ rejection can never strand a queued write AND
   *  its charged slot; the release fires when the write issues (its
   *  own depth takes the slot over) or the dead leg skips it. */
  const writeDownFor = (sessionId: string | undefined, m: AnyMessage): void => {
    const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
    if (ses === undefined) {
      writeDown(m);
      return;
    }
    const release = downOut.hold();
    const queued = (): void => {
      release();
      if (!isDownDead()) {
        writeDown(m);
      }
    };
    ses.writeQ = ses.writeQ.then(queued, queued);
  };

  /** One seam call — both seam legs are optional and fail-open: a
   *  throwing collector is an unsettled probe, never a dead prompt. A
   *  session without a cwd skips the seam entirely — the proxy's own
   *  cwd is not a fallback, it is a different repo. */
  const seamCall = async (
    fn:
      | ((cwd: string, sessionId: string, prompt: string) => Promise<string | undefined>)
      | undefined,
    session: ProxySession,
    sessionId: string,
    prompt: string
  ): Promise<string | undefined> => {
    if (fn === undefined || session.cwd === undefined) return undefined;
    try {
      return (await fn(session.cwd, sessionId, prompt)) ?? undefined;
    } catch {
      return undefined;
    }
  };

  /** The sessionContext leg — same fail-open rule, but a throw is an
   *  UNSETTLED collection (retry next prompt) while a cwd-less session
   *  or absent seam settles immediately: nothing can ever collect. */
  const seamSessionCall = async (
    fn: AcpProxySeam['sessionContext'],
    session: ProxySession,
    sessionId: string
  ): Promise<{ text?: string; settled: boolean }> => {
    if (fn === undefined || session.cwd === undefined) return { settled: true };
    try {
      const r = await fn(session.cwd, sessionId);
      return { text: r?.text ?? undefined, settled: r?.settled ?? true };
    } catch {
      return { settled: false };
    }
  };

  /** The one rewrite the wire ever sees: while the session's start
   *  context is still owed, the session seam runs — an unsettled
   *  collection (timeout/error) contributes what it has, but the slot
   *  stays open so the next prompt retries; the slot closes only when
   *  a settled collection actually CROSSES downstream — the caller
   *  marks it at write time, so a prompt cancelled mid-collection
   *  doesn't lose the session's start context. An empty join injects
   *  nothing — byte-identical forwarding is the default. */
  const injectPrompt = async ({
    message,
    params,
    sessionId,
    session,
  }: PromptInjectionParams): Promise<{ m: AnyMessage; sessionCtxSettled: boolean }> => {
    const text = promptText(params);
    const [sessionCtx, promptCtx] = await Promise.all([
      session.sessionCtxDone
        ? Promise.resolve<{ text?: string; settled: boolean }>({
            settled: true,
          })
        : seamSessionCall(seamCallback('sessionContext'), session, sessionId),
      seamCall(seamCallback('promptContext'), session, sessionId, text),
    ]);
    // an unsettled collection still contributes what it has — the hook
    // emits partial output the same way — but the slot stays open so
    // the next prompt retries a full collection (the session's start
    // context closes only when a settled run crosses downstream). The
    // advisory buffer drains here too — guard `say` lines and gate
    // hints ride the crossed prompt as the same advisory text block.
    const advisory = session.advisory.splice(0);
    const combined = [sessionCtx.text, promptCtx, ...advisory]
      .filter(s => s !== undefined && s !== '')
      .join('\n');
    if (combined === '') return { m: message, sessionCtxSettled: sessionCtx.settled };
    const blocks = Array.isArray(params['prompt']) ? params['prompt'] : [];
    const block: ContentBlock = { type: 'text', text: combined };
    return {
      m: { ...message, params: { ...params, prompt: [block, ...blocks] } },
      sessionCtxSettled: sessionCtx.settled,
    };
  };

  /** Session-open methods — a successful response stamps session state
   *  (the response's sessionId wins — session/fork's params carry the
   *  source id). */
  const OPEN_METHODS = new Set(['session/new', 'session/load', 'session/fork', 'session/resume']);

  /** Track and forward a client request that does not need prompt handling. */
  const onClientControlRequest = (m: AnyMessage, method: string, id: JsonRpcId): void => {
    const params = paramsOf(m);
    const sessionId = sessionIdOf(m);
    const pendingRequest: PendingRequest = {
      method,
      ...(OPEN_METHODS.has(method)
        ? {
            bind: {
              cwd: str(params?.['cwd']),
              sessionId: str(params?.['sessionId']),
            },
          }
        : {}),
      ...(method === 'session/close' && sessionId !== undefined ? { close: sessionId } : {}),
    };
    pending.set(id, pendingRequest);
    writeDownFor(sessionId, m);
  };

  /** c2a request — verbatim forward plus the session/prompt seam. The
   *  `_bro/` prefix never reaches this path's forwarding: it is the
   *  closed local surface, answered upstream and never registered on
   *  the pending table (nothing downstream will ever respond). */
  const onClientRequest = (m: AnyMessage): void => {
    const method = wire(m).method as string;
    const id = wire(m).id as JsonRpcId;
    if (isBroRequest(m)) {
      answerBroLocal(m, id);
      return;
    }
    if (method === 'session/prompt') {
      onPromptRequest(m, id);
      return;
    }
    onClientControlRequest(m, method, id);
  };

  /** The stamped session a prompt rides — undefined when the client
   *  skipped session/new, named an unknown session, or sent no params:
   *  an unstamped prompt forwards untouched (there is no cwd to probe
   *  inside). */
  const promptSession = (
    m: AnyMessage
  ): { params: Record<string, unknown>; sessionId: string; ses: ProxySession } | undefined => {
    const params = paramsOf(m);
    const sessionId = sessionIdOf(m);
    if (params === undefined || sessionId === undefined) {
      return undefined;
    }
    const ses = sessions.get(sessionId);
    return ses === undefined ? undefined : { params, sessionId, ses };
  };

  /** c2a session/prompt — on a stamped session the prompt is a HELD
   *  write: queued behind the session's serialized writeQ so the seam
   *  collection can't stall the read loop (session/cancel lands during
   *  collection) and nothing overtakes it on the downstream wire.
   *  `held` marks it from enqueue until the write attempt — a
   *  per-prompt flag would lose every prompt queued behind the first
   *  (the cancel path aborts held prompts by deleting their pending
   *  entry). */
  /** The pending entry a stamped prompt registers before it queues —
   *  the slot charge and the payload cell live on it so a settle can
   *  free the slot (release) or drop the payload (detach). */
  const promptEntry = (
    sessionId: string,
    cell: { m?: AnyMessage; params?: Record<string, unknown> },
    parentCtx?: NonNullable<Parameters<typeof otelSpan>[2]>['parent']
  ): PendingRequest => ({
    method: 'session/prompt',
    prompt: {
      sessionId,
      span: otelSpan('acp.proxy.turn', { 'acp.session': sessionId }, { parent: parentCtx }),
      // charge the down leg's bound AT ACCEPT — a prompt waiting on the
      // seam has no wire depth yet, so without the hold a prompt flood
      // parks nothing while pending/writeQ/held grow past the mark.
      // The slot lives on the entry: a session/cancel settling this
      // prompt while it still waits in the writeQ frees the slot at
      // settle (abortHeld), not whenever the seam ahead of it returns.
      release: downOut.hold(),
      // the queued cross reads its payload through a cell the settle
      // path clears via `detach` — a prompt cancelled while still
      // queued behind a stuck writeQ is discharged from `pending`, and
      // without the detach its message and params would stay retained
      // by this closure for the life of the queue (the chain itself
      // can't be unlinked, the payload it would act on can)
      detach: () => {
        cell.m = undefined;
        cell.params = undefined;
      },
    },
  });

  const onPromptRequest = (m: AnyMessage, id: JsonRpcId): void => {
    const target = promptSession(m);
    if (target === undefined) {
      pending.set(id, { method: 'session/prompt' });
      writeDown(m);
      return;
    }
    const cell: { m?: AnyMessage; params?: Record<string, unknown> } = {
      m,
      params: target.params,
    };
    const entry = promptEntry(target.sessionId, cell, target.ses.span?.ctx);
    pending.set(id, entry);
    target.ses.held.add(id);
    const { sessionId, ses } = target;
    const release = entry.prompt?.release;
    // the entry is captured AT ENQUEUE — if a cancel discharges the
    // id and a new request reuses it before this queued write runs,
    // `pending.get(id)` inside crossPrompt would return the NEW
    // request's entry and every identity check would pass for the
    // stale turn. Both then-arms dispatch so a writeQ rejection can
    // never strand the charged slot
    const queued = (): Promise<void> => {
      const cm = cell.m;
      const cp = cell.params;
      cell.m = undefined;
      cell.params = undefined;
      return cm === undefined || cp === undefined || release === undefined
        ? Promise.resolve()
        : crossPrompt({
            m: cm,
            id,
            own: entry,
            release,
            params: cp,
            sessionId,
            ses,
          });
    };
    target.ses.writeQ = target.ses.writeQ.then(queued, queued);
  };

  /** Still writable? pending discharged → the cancel path already
   *  answered this prompt upstream; downstream dead → nothing crosses
   *  anyway; the wire closed → queued work never starts. Identity,
   *  not presence: a reused id belongs to the newer request. The two
   *  check points bracket the seam collection — the abortable
   *  window. */
  const crossable = (id: JsonRpcId, own: PendingRequest): boolean =>
    pending.get(id) === own && !isDownDead() && !wireDone;

  /** Up-leg room for a LOCAL turn's answer — the c2a intake bound
   *  watches the DOWN leg only, so a client that keeps prompting but
   *  stops reading replies would let local results queue on upOut
   *  past the mark until the stall bound declared the leg dead (the
   *  stall limits duration, not count). Parking the answer inside the
   *  session's writeQ IS the intake pause: cancellation and reply
   *  processing stay live — a session/cancel answers the entry
   *  upstream through abortHeld and the discharged entry fails the
   *  post-wait recheck — and a dead leg or shutdown releases the
   *  wait outright. (Mid-turn `emit` writes keep their
   *  fire-and-forget depth charge — one turn's emit volume is the
   *  residual the stall bound still owns.) */
  const upRoom = (): Promise<unknown> => Promise.race([upOut.room(), wireDoneLatch.promise]);

  type OverlayOutcome =
    | { kind: 'failed'; failure: unknown }
    | { kind: 'answered'; result: { stopReason: string } }
    | { kind: 'declined' };

  const runOverlay = async (context: {
    overlay: OverlayPrompt;
    id: JsonRpcId;
    own: PendingRequest;
    sessionId: string;
    ses: ProxySession;
    params: Record<string, unknown>;
  }): Promise<OverlayOutcome> => {
    const { overlay, id, own, sessionId, ses, params } = context;
    const ctrl = new AbortController();
    own.abort = () => {
      ctrl.abort();
    };
    try {
      const result = await overlay({
        sessionId,
        cwd: ses.cwd,
        text: promptText(params),
        emit: update => {
          if (pending.get(id) === own && !upDead.fired) {
            writeUp({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            } as AnyMessage);
          }
        },
        signal: ctrl.signal,
      });
      return result === undefined ? { kind: 'declined' } : { kind: 'answered', result };
    } catch (failure) {
      return { kind: 'failed', failure };
    } finally {
      own.abort = undefined;
    }
  };

  const settleOverlayFailure = async (
    id: JsonRpcId,
    own: PendingRequest,
    ses: ProxySession,
    failure: unknown
  ): Promise<void> => {
    if (pending.get(id) !== own) return;
    await upRoom();
    if (pending.get(id) !== own) return;
    ses.held.delete(id);
    pending.delete(id);
    own.prompt?.span.end({ 'acp.proxy.local': true, 'acp.error': true }, 'error');
    writeUp({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: `acp agent: local turn failed — ${failure instanceof Error ? failure.message : String(failure)}`,
      },
    } as AnyMessage);
  };

  const settleOverlayResult = async (
    id: JsonRpcId,
    own: PendingRequest,
    ses: ProxySession,
    result: { stopReason: string }
  ): Promise<void> => {
    if (pending.get(id) !== own) return;
    await upRoom();
    if (pending.get(id) !== own) return;
    ses.held.delete(id);
    pending.delete(id);
    own.prompt?.span.end({
      'acp.proxy.local': true,
      'acp.stop_reason': result.stopReason,
    });
    answerUpstream(id, result);
  };

  const forwardPrompt = async (context: {
    m: AnyMessage;
    id: JsonRpcId;
    own: PendingRequest;
    params: Record<string, unknown>;
    sessionId: string;
    ses: ProxySession;
  }): Promise<void> => {
    const { m, id, own, params, sessionId, ses } = context;
    const first = !ses.seenPrompt;
    const injected = await injectPrompt({
      message: m,
      params,
      sessionId,
      session: ses,
    });
    if (!crossable(id, own)) return;
    if (own.prompt !== undefined) own.prompt.first = first;
    ses.seenPrompt = true;
    // A settled collection that crosses closes the slot; an
    // unsettled one stays owed — the next prompt retries.
    ses.sessionCtxDone = ses.sessionCtxDone || injected.sessionCtxSettled;
    ses.plane?.start();
    writeDown(injected.m);
  };

  const handleOverlayPrompt = async (held: {
    id: JsonRpcId;
    own: PendingRequest;
    params: Record<string, unknown>;
    sessionId: string;
    ses: ProxySession;
  }): Promise<boolean> => {
    const overlay =
      opts.agent === undefined
        ? undefined
        : (Reflect.get(opts.agent, 'prompt') as AcpAgentOverlay['prompt']);
    if (overlay === undefined) return false;

    const { id, own, params, sessionId, ses } = held;
    const outcome = await runOverlay({ overlay, id, own, sessionId, ses, params });
    if (outcome.kind === 'failed') {
      await settleOverlayFailure(id, own, ses, outcome.failure);
      return true;
    }
    if (outcome.kind === 'answered') {
      await settleOverlayResult(id, own, ses, outcome.result);
      return true;
    }
    return !crossable(id, own);
  };

  /** The held write, run inside the session's writeQ: "first prompt" =
   *  first to actually CROSS, decided here under the serialized queue —
   *  a cancelled held prompt never claims the slot, and two queued
   *  prompts can't both take it. `release` frees the bound slot the
   *  accept charged — the crossed write's own depth takes it over. */
  const crossPrompt = async (held: {
    m: AnyMessage;
    id: JsonRpcId;
    own: PendingRequest;
    release: () => void;
    params: Record<string, unknown>;
    sessionId: string;
    ses: ProxySession;
  }): Promise<void> => {
    const { m, id, own, release, params, sessionId, ses } = held;
    try {
      if (!crossable(id, own)) {
        return;
      }
      // The overlay's local turn handler gets the prompt before the
      // injection/forward path. A handled turn answers upstream and
      // stops here; a declined turn resumes the verbatim path after
      // its cancellation window.
      if (await handleOverlayPrompt({ id, own, sessionId, ses, params })) return;
      await forwardPrompt({ m, id, own, params, sessionId, ses });
    } finally {
      // the charged slot frees with the write attempt — a crossed
      // prompt's depth took it over inside the try, every other exit
      // leaves no write to claim it
      release();
      // drop the held marker only while the id still names THIS
      // request — a reused id's marker belongs to the newer request
      if (pending.get(id) === own) {
        ses.held.delete(id);
      }
    }
  };

  /** Answer every held prompt of the session upstream with
   *  `stopReason:'cancelled'` — held prompts never cross, so the wire
   *  never shows a prompt after its cancel/close. No plane events here:
   *  a held prompt never started a downstream turn (the plane's
   *  start/stop bookends only crossed work). Returns the abort count. */
  const abortHeld = (ses: ProxySession, sessionId: string): number => {
    let aborted = 0;
    // held is the session's own prompt-id set — iterating it touches
    // only this session's held writes, never a sibling session's
    for (const id of ses.held) {
      const req = pending.get(id);
      const pr = req?.prompt;
      if (pr === undefined || pr.sessionId !== sessionId) {
        continue;
      }
      pending.delete(id);
      // the charged bound slot frees WITH the settle — the queued
      // cross would hold it until every prompt ahead of it finished
      // its seam wait, and holds never arm the stall clock: a
      // cancelled backlog behind a stuck seam would pin the leg full
      // (and every sibling session's intake with it) for dead work.
      // Idempotent — the queued cross's own exit release is a no-op
      pr.release?.();
      // the queued cross's payload goes with the settle — a prompt
      // still parked behind a stuck queue must not pin its message
      // for the life of the wait
      pr.detach?.();
      // agent mode: a local turn in flight dies with its answer — the
      // SIGTERM lands before `cancelled` crosses
      req?.abort?.();
      aborted++;
      pr.span.end({ 'acp.stop_reason': 'cancelled' });
      answerUpstream(id, { stopReason: 'cancelled' });
    }
    return aborted;
  };

  /** Answer every GATE-HELD prompt of the session upstream with
   *  `stopReason:'cancelled'` — the held response never crosses and
   *  the pending entry drops, so a mid-eval gate verdict lands on an
   *  empty slot and an in-flight gate turn's response finds no client
   *  id to answer for. Returns the abort count. */
  const abortGateHeld = (sessionId: string): number => {
    let aborted = 0;
    for (const [pid, p] of pending) {
      if (p.prompt?.sessionId === sessionId && p.heldResponse !== undefined) {
        pending.delete(pid);
        aborted++;
        answerUpstream(pid, { stopReason: 'cancelled' });
      }
    }
    return aborted;
  };

  /** Answer every INTAKE-held session/prompt of the session upstream
   *  `stopReason:'cancelled'` — a control message that overtook the
   *  c2a pump's hold must still reach the prompts queued ahead of it:
   *  they never routed, so there is no pending entry, span, or
   *  writeQ slot to discharge — the settle is the same upstream
   *  answer the writeQ-held prompts get, minus the bookkeeping.
   *  Pulling them out of the hold keeps the wire's own rule: never a
   *  prompt after its cancel. Returns the count — the pulls count as
   *  proxy-handled exactly like the writeQ-held ones. */
  const abortIntakePrompts = (sessionId: string): number => {
    let aborted = 0;
    for (let i = heldC2A.length - 1; i >= 0; i--) {
      const m = heldC2A.at(i);
      if (m === undefined) continue;
      if (wire(m).method !== 'session/prompt' || sessionIdOf(m) !== sessionId) {
        continue;
      }
      heldC2A.splice(i, 1);
      aborted++;
      answerUpstream(wire(m).id as JsonRpcId, { stopReason: 'cancelled' });
    }
    return aborted;
  };

  /** Answer every INTAKE-held permission ask of the session
   *  downstream `cancelled` — an ask still parked in heldA2C behind
   *  a full upstream ledger never reached pendingA2C, so
   *  abortHeldAsks cannot see it: a cancel that overtook the hold
   *  must pull it here or the eval would later show the client a
   *  permission prompt for a turn it already cancelled. Other
   *  sessions' asks stay in order; asks already forwarded upstream
   *  keep their relay — same rule as the held prompts, one
   *  direction over. Returns the count. */
  const abortIntakeAsks = (sessionId: string, reason: string): number => {
    let aborted = 0;
    for (let i = heldA2C.length - 1; i >= 0; i--) {
      const m = heldA2C.at(i);
      if (m === undefined) continue;
      if (wire(m).method !== PERMISSION_METHOD || wire(m).id === undefined) {
        continue;
      }
      if (sessionIdOf(m) !== sessionId) {
        continue;
      }
      heldA2C.splice(i, 1);
      const tc = paramsOf(m)?.['toolCall'];
      const toolCall = isRecord(tc) ? tc : undefined;
      aborted++;
      notePermission(sessions.get(sessionId), {
        title: str(toolCall?.['title']) ?? str(toolCall?.['toolCallId']) ?? 'permission request',
        toolCallId: str(toolCall?.['toolCallId']),
        decidedBy: 'proxy',
        verdict: 'cancelled',
        reason,
      });
      answerPermission(wire(m).id as JsonRpcId, { outcome: 'cancelled' });
    }
    return aborted;
  };

  /** Release a session — held prompts answered, state dropped, span
   *  ended, plane drained. Runs on a successful session/close response
   *  (a failed close leaves the session live — the close never took). */
  const releaseSession = (sessionId: string, ses: ProxySession): void => {
    abortHeld(ses, sessionId);
    abortGateHeld(sessionId);
    abortHeldAsks(sessionId, 'session closed while the policy evaluated');
    abortIntakeAsks(sessionId, 'session closed before the ask crossed');
    sessions.delete(sessionId);
    ses.span?.end({ 'acp.proxy.close': true });
    void ses.plane?.drain().then(undefined, () => {});
  };

  /** Should this session/cancel cross? It first answers every held
   *  prompt of the session upstream `stopReason:'cancelled'` (held
   *  prompts never cross — the wire never shows a prompt after its
   *  cancel). The cancel itself crosses only while crossed work still
   *  runs downstream — it is session-scoped, so in-flight prompts are
   *  its real targets; a cancel whose whole target set was held
   *  prompts is fully handled by the proxy, and forwarding it would
   *  show a cancel without its prompt. */
  const cancelCrosses = (m: AnyMessage): boolean => {
    const sessionId = sessionIdOf(m);
    // intake-held prompts first — a cancel that overtook the pump's
    // hold still reaches the prompts queued ahead of it, and the pull
    // counts as proxy-handled exactly like the writeQ-held settle
    // below (their whole target set never crossed either)
    const intakeAborted = sessionId === undefined ? 0 : abortIntakePrompts(sessionId);
    const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
    if (ses === undefined || sessionId === undefined) {
      return true;
    }
    // gate-held prompts answer upstream the same way held ones do —
    // a cancel settles the client's request 'cancelled' and the gate
    // eval (or the gate turn's late response) lands on an empty slot.
    // Held permission asks settle downstream the same way — the wire
    // never shows an ask after its cancel either — including asks
    // still parked in the a2c intake hold (no pending entry yet)
    const aborted =
      intakeAborted +
      abortHeld(ses, sessionId) +
      abortGateHeld(sessionId) +
      abortHeldAsks(sessionId, 'session cancelled while the policy evaluated') +
      abortIntakeAsks(sessionId, 'session cancelled before the ask crossed');
    if (aborted === 0) {
      return true;
    }
    return [...pending.values()].some(p => p.prompt?.sessionId === sessionId);
  };

  /** A $/cancel_request whose TARGET still sits in the c2a intake
   *  hold settles it right there — a control message that overtook
   *  the hold must still reach the request queued ahead of it. The
   *  request never crossed, so the proxy answers it upstream itself:
   *  a prompt gets the wire's own cancelled outcome, anything else
   *  the JSON-RPC -32800 the SDK's abort path emits for a cancelled
   *  request. The notification still forwards verbatim — a target
   *  that already crossed is the agent's to cancel. */
  const settleIntakeCancel = (m: AnyMessage): void => {
    const target = paramsOf(m)?.['id'];
    if (target === undefined) {
      return;
    }
    const idx = heldC2A.findIndex(h => wire(h).id === target);
    if (idx < 0) {
      return;
    }
    const req = heldC2A.splice(idx, 1)[0] as AnyMessage;
    const id = wire(req).id as JsonRpcId;
    if (wire(req).method === 'session/prompt') {
      answerUpstream(id, { stopReason: 'cancelled' });
      return;
    }
    writeUp({
      jsonrpc: '2.0',
      id,
      error: { code: -32800, message: 'request cancelled' },
    } as AnyMessage);
  };

  /** c2a notification — verbatim modulo the cancel checks. */
  const onClientNotification = (m: AnyMessage): void => {
    if (wire(m).method === '$/cancel_request') {
      settleIntakeCancel(m);
    }
    if (wire(m).method !== 'session/cancel' || cancelCrosses(m)) {
      const sid = sessionIdOf(m);
      // a gate turn in flight is the cancel's real target — queueing
      // behind its discharge would make the abort unreachable exactly
      // when it matters (a stalled turn never receives its cancel).
      // The gate prompt already crossed, so writing immediately keeps
      // the cancel-after-prompt order the writeQ exists to enforce.
      const gateInFlight =
        wire(m).method === 'session/cancel' &&
        [...pending.values()].some(p => p.gateFor !== undefined && p.prompt?.sessionId === sid);
      if (gateInFlight) {
        writeDown(m);
      } else {
        writeDownFor(sid, m);
      }
    }
  };

  /** Feed one session/update to the session's turn plane — telemetry
   *  is advisory: a malformed update must not cost the wire. */
  const feedPlane = (m: AnyMessage): void => {
    const sessionId = sessionIdOf(m);
    const update = paramsOf(m)?.['update'];
    const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
    if (ses === undefined || update === undefined) {
      return;
    }
    try {
      ses.plane?.update(update as SessionUpdate);
    } catch {
      /* telemetry is advisory */
    }
  };

  /** Tool-call statuses that end a call — a `tool_call_update` only
   *  fires the hook seam's `end` phase once the call actually finished
   *  (in-progress deltas carry no outcome to arm or match against). */
  const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed']);

  /** Route one tool_call-ish session/update into the seam's in-process
   *  hook pass (spec bro-u2eps §1): `tool_call` announces the call —
   *  'start' journals and arms it; a TERMINAL `tool_call_update` (or an
   *  announce that already carries a terminal status) is 'end' — the
   *  post-tool analog whose journal entry carries the outcome and whose
   *  guard sweep sees the post-call repo state. The eval chains onto
   *  the session's writeQ: it is session-scoped work that must not race
   *  the prompts whose injection drains the lines it produces. Any
   *  throw is a log line — a crashed eval never touches the wire. */
  const feedToolCall = (
    update: Record<string, unknown>,
    ses: ProxySession,
    sessionId: string
  ): void => {
    const toolCall = seamCallback('toolCall');
    const cwd = ses.cwd;
    if (hooksOff || toolCall === undefined || cwd === undefined) {
      return;
    }
    const kind = update['sessionUpdate'];
    const status = str(update['status']);
    const phase: 'start' | 'end' | undefined =
      kind === 'tool_call'
        ? status !== undefined && TERMINAL_TOOL_STATUS.has(status)
          ? 'end'
          : 'start'
        : kind === 'tool_call_update' && status !== undefined && TERMINAL_TOOL_STATUS.has(status)
          ? 'end'
          : undefined;
    if (phase === undefined) {
      return;
    }
    const toolCallId = str(update['toolCallId']);
    if (toolCallId === undefined) {
      return;
    }
    const call: AcpProxyToolCall = {
      phase,
      toolCallId,
      name: str(update['name']),
      title: str(update['title']),
      kind: str(update['kind']),
      status,
      input: update['rawInput'],
      output: update['rawOutput'],
    };
    ses.writeQ = ses.writeQ.then(async () => {
      try {
        const lines = await toolCall(cwd, sessionId, call);
        if (lines !== undefined && lines.length > 0) {
          ses.advisory.push(...lines);
        }
      } catch (e) {
        log(`acp proxy: tool_call hook eval failed (session ${sessionId}) — ${errText(e)}`);
      }
    });
  };

  /** Compose the overlay's surface with the downstream's last-announced
   *  list — a local name shadows a same-named downstream command,
   *  matching the precedence the local-turn handler gives it (a /name
   *  bro serves never reaches the agent). */
  const mergedCommands = (ses: ProxySession): AvailableCommand[] => {
    const local = opts.agent?.commands ?? [];
    const names = new Set(local.map(c => c.name));
    return [...local, ...ses.downstreamCommands.filter(c => !names.has(c.name))];
  };

  /** One upstream available_commands_update announcing the merged list. */
  const commandsUpdate = (sessionId: string, commands: AvailableCommand[]): AnyMessage =>
    ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: commands,
        },
      },
    }) as AnyMessage;

  // --- permission policy at the protocol seam (spec bro-9qopj) -----------

  const PERMISSION_METHOD = 'session/request_permission';

  /** The offered option set, reduced to the two fields the seam needs
   *  — optionId to answer, kind to pick and journal. */
  const permissionOptionsOf = (params: Record<string, unknown> | undefined) => {
    const raw = Array.isArray(params?.['options']) ? params['options'] : [];
    const out: { optionId: string; kind?: string }[] = [];
    for (const o of raw) {
      if (isRecord(o)) {
        const optionId = str(o['optionId']);
        if (optionId !== undefined) {
          out.push({ optionId, kind: str(o['kind']) });
        }
      }
    }
    return out;
  };

  /** The wire pick for a verdict's polarity (spec bro-rs8sp's selection
   *  rule): the `*_once` variant wins whenever offered; `*_always`
   *  only when it is the polarity's sole offered variant — refusing a
   *  sole offered option fails an answerable request. */
  const pickPermissionOption = (
    options: { optionId: string; kind?: string }[],
    polarity: 'allow' | 'reject'
  ): string | undefined => {
    const once = options.find(o => o.kind === `${polarity}_once`);
    if (once !== undefined) {
      return once.optionId;
    }
    const always = options.find(o => o.kind === `${polarity}_always`);
    return always?.optionId;
  };

  /** The proxy's own answer to a permission ask — a normal
   *  `selected`/`cancelled` outcome, indistinguishable from the
   *  client's own answer. That is the point: every client gets the
   *  policy, no client needs a hook dialect for it. */
  const answerPermission = (id: JsonRpcId, outcome: unknown): void => {
    writeDown({ jsonrpc: '2.0', id, result: { outcome } } as AnyMessage);
  };

  /** One journal row per ask — through the session's plane so an
   *  unbadged proxy run still archives under `bro/proxy/` (a session
   *  without a cwd has no plane and journals nothing — same posture
   *  as the rest of the archive). */
  const notePermission = (
    ses: ProxySession | undefined,
    row: {
      title: string;
      toolCallId?: string;
      decidedBy: 'proxy' | 'client';
      verdict: string;
      optionId?: string;
      reason?: string;
    }
  ): void => {
    try {
      ses?.plane?.note({ kind: 'permission', ...row });
    } catch {
      /* telemetry is advisory — a journaling crash never touches the wire */
    }
  };

  /** Settle a held ask with the seam's verdict — the bro-rs8sp
   *  permission row: allow → allow_once; deny → reject_once
   *  (`cancelled` when no reject is offered); ask → forward verbatim.
   *  The pending entry is re-read: a cancel/close/teardown racing the
   *  eval already settled the ask, and the verdict lands on an empty
   *  slot. */
  const settlePermission = (params: PermissionSettlementParams): void => {
    const { message, id, session, sessionId, outcome } = params;
    const req = pendingA2C.get(id);
    if (req?.permission === undefined) {
      return; // a cancel/close/teardown already answered it
    }
    if (outcome?.hints !== undefined) {
      session.advisory.push(...outcome.hints);
    }
    const verdict = outcome?.verdict ?? 'ask';
    if (verdict === 'ask' || upDead.fired) {
      // forward the ask verbatim — the client's own answer relays back
      // through the pending entry (held flips: the ask crossed)
      req.permission.held = false;
      writeUp(message);
      return;
    }
    pendingA2C.delete(id);
    const perm = req.permission;
    const title = perm.title ?? perm.toolCallId ?? 'permission request';
    const allow = verdict === 'allow' ? pickPermissionOption(perm.options, 'allow') : undefined;
    if (allow !== undefined) {
      notePermission(session, {
        title,
        toolCallId: perm.toolCallId,
        decidedBy: 'proxy',
        verdict: 'approved',
        optionId: allow,
        ...(outcome?.reason !== undefined ? { reason: outcome.reason } : {}),
      });
      answerPermission(id, { outcome: 'selected', optionId: allow });
      return;
    }
    // deny — or an allow verdict the option set cannot honor: the
    // acp-worker autoApprove rule says an agent offering no allow
    // option still gets denied, never an invented approval
    const reason =
      outcome?.reason ??
      (verdict === 'allow' ? 'policy allowed but no allow option was offered' : undefined);
    const reject = pickPermissionOption(perm.options, 'reject');
    if (reject !== undefined) {
      notePermission(session, {
        title,
        toolCallId: perm.toolCallId,
        decidedBy: 'proxy',
        verdict: 'denied',
        optionId: reject,
        ...(reason !== undefined ? { reason } : {}),
      });
      answerPermission(id, { outcome: 'selected', optionId: reject });
    } else {
      // no reject option offered — the denyPermission shape: the ask
      // ends cancelled, never an invented reject
      notePermission(session, {
        title,
        toolCallId: perm.toolCallId,
        decidedBy: 'proxy',
        verdict: 'cancelled',
        ...(reason !== undefined ? { reason } : {}),
      });
      answerPermission(id, { outcome: 'cancelled' });
    }
  };

  /** a2c session/request_permission — register held, then evaluate the
   *  seam free-standing. The eval must NEVER queue on the session's
   *  writeQ: an ask inside a gate turn would deadlock behind the
   *  discharge it exists to unblock (the gate turn holds the writeQ
   *  slot until its response lands; the response can't land until the
   *  ask is answered). The entry registers synchronously so a
   *  cancel/close/teardown racing the eval settles it — the
   *  `crossable` discipline the held prompt uses, one level up. */
  const onPermissionRequest = (m: AnyMessage, id: JsonRpcId): void => {
    const params = paramsOf(m);
    const sessionId = sessionIdOf(m);
    const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
    const toolCall = isRecord(params?.['toolCall']) ? params['toolCall'] : undefined;
    const perm = {
      title: str(toolCall?.['title']) ?? str(toolCall?.['toolCallId']),
      toolCallId: str(toolCall?.['toolCallId']),
      held: true,
      options: permissionOptionsOf(params),
    };
    const entry: PendingA2C = {
      method: PERMISSION_METHOD,
      sessionId,
      permission: perm,
    };
    pendingA2C.set(id, entry);
    const fn = seamCallback('permission');
    const cwd = ses?.cwd;
    if (
      hooksOff ||
      fn === undefined ||
      ses === undefined ||
      cwd === undefined ||
      sessionId === undefined
    ) {
      // no policy — the ask crosses verbatim; the pending entry still
      // relays the client's answer into the journal
      perm.held = false;
      writeUp(m);
      return;
    }
    const call: AcpProxyPermissionCall = {
      toolCallId: perm.toolCallId ?? '',
      name: str(toolCall?.['name']),
      title: str(toolCall?.['title']),
      kind: str(toolCall?.['kind']),
      input: toolCall?.['rawInput'],
    };
    // charge the up leg's bound AT ACCEPT — a held ask mid-eval has no
    // wire depth yet, so without the hold an ask flood parks nothing
    // while pendingA2C entries and detached evals grow past the mark.
    // The slot lives on the entry so a settle that lands mid-eval —
    // cancel, close, teardown — frees it at settle time instead of
    // whenever the policy returns
    const release = upOut.hold();
    entry.release = release;
    void (async () => {
      try {
        let outcome: AcpProxyPermissionVerdict | undefined;
        try {
          outcome = await fn(cwd, sessionId, call);
        } catch (e) {
          log(`acp proxy: permission eval failed (session ${sessionId}) — ${errText(e)}`);
        }
        settlePermission({ message: m, id, session: ses, sessionId, outcome });
      } finally {
        // the slot frees with the settle — a forwarded ask's own write
        // depth took it over, an answered one left nothing on the leg
        release();
      }
    })().catch((e: unknown) => {
      // a settle crash must not escape as an unhandled rejection —
      // and a still-held ask must not strand the agent on its
      // question: the seam's own fail-open posture, the ask crosses
      // verbatim (an entry already discharged has nothing to settle)
      try {
        log(`acp proxy: permission settle failed (session ${sessionId}) — ${errText(e)}`);
        const req = pendingA2C.get(id);
        if (req?.permission?.held === true) {
          req.permission.held = false;
          writeUp(m);
        }
      } catch {
        /* the writer is gone — the teardown sweep answers what it can */
      }
    });
  };

  /** Answer every held permission ask of the session downstream
   *  `cancelled` — a cancel/close settles the ask where it stands:
   *  held asks never crossed, so the wire never shows an ask after
   *  its cancel. Forwarded asks keep their pending entry — the
   *  client's own answer is owed the relay. `reason` is the caller's
   *  why: a session/cancel and a clean session/close settle the same
   *  held ask with different semantics, and the journal row should
   *  say which it was. The loop iterates a snapshot — the body
   *  deletes from the table it walks (the `[...pending]` discipline
   *  the downstream sweep already uses). Returns the count. */
  const abortHeldAsks = (sessionId: string, reason: string): number => {
    let aborted = 0;
    for (const [id, req] of [...pendingA2C]) {
      if (req.sessionId !== sessionId || req.permission?.held !== true) {
        continue;
      }
      pendingA2C.delete(id);
      // the charged slot frees WITH the settle — a policy eval still
      // parked after its ask was cancelled must not keep the ledger
      // full (the idempotent release makes the eval's own exit a
      // no-op, never a double-free)
      req.release?.();
      aborted++;
      notePermission(sessions.get(sessionId), {
        title: req.permission.title ?? req.permission.toolCallId ?? 'permission request',
        toolCallId: req.permission.toolCallId,
        decidedBy: 'proxy',
        verdict: 'cancelled',
        reason,
      });
      answerPermission(id, { outcome: 'cancelled' });
    }
    return aborted;
  };

  /** a2c request — verbatim forward plus the permission seam. Every
   *  request registers: the response relay, the cancel settle, and
   *  the dead-client sweep all read the table. */
  const onAgentRequest = (m: AnyMessage): void => {
    const method = wire(m).method as string;
    const id = wire(m).id as JsonRpcId;
    if (method === PERMISSION_METHOD) {
      onPermissionRequest(m, id);
      return;
    }
    pendingA2C.set(id, { method, sessionId: sessionIdOf(m) });
    writeUp(m);
  };

  /** c2a response — discharge the a2c entry and relay verbatim. A
   *  forwarded ask's answer lands its journal row here: the human's
   *  verdict mapped back through the offered option kinds. */
  const onClientResponse = (m: AnyMessage): void => {
    const id = wire(m).id;
    const req = id === undefined ? undefined : pendingA2C.get(id);
    if (req === undefined || id === undefined) {
      writeDownFor(undefined, m);
      return;
    }
    pendingA2C.delete(id);
    // a response can land for a still-held ask (a raced/forged client
    // reply — a held ask never crossed, so no legit client could
    // answer it): the early discharge frees its slot the same way
    req.release?.();
    if (req.permission !== undefined) {
      const ses = req.sessionId === undefined ? undefined : sessions.get(req.sessionId);
      const result = wire(m).result;
      const outcome = isRecord(result) ? result['outcome'] : undefined;
      const perm = req.permission;
      const title = perm.title ?? perm.toolCallId ?? 'permission request';
      let verdict = 'cancelled';
      let optionId: string | undefined;
      if (wire(m).error !== undefined) {
        verdict = 'error';
      } else if (isRecord(outcome) && outcome['outcome'] === 'selected') {
        optionId = str(outcome['optionId']);
        // exact kind match — pickPermissionOption's own discipline: a
        // closed enum, never a prefix read ('allowance' is not allow)
        const kind = perm.options.find(o => o.optionId === optionId)?.kind;
        if (kind === 'allow_once' || kind === 'allow_always') {
          verdict = 'approved';
        } else if (kind === 'reject_once' || kind === 'reject_always') {
          verdict = 'denied';
        } else {
          verdict = 'selected';
        }
      }
      notePermission(ses, {
        title,
        toolCallId: perm.toolCallId,
        decidedBy: 'client',
        verdict,
        ...(optionId !== undefined ? { optionId } : {}),
      });
    }
    writeDownFor(undefined, m);
  };

  /** a2c notification — verbatim; session/update feeds the turn plane
   *  and the tool-call hook seam (in-process arming + guard eval —
   *  never a subprocess). */
  const onAgentNotification = (m: AnyMessage): void => {
    if (wire(m).method === 'session/update') {
      feedPlane(m);
      const sessionId = sessionIdOf(m);
      const update = paramsOf(m)?.['update'];
      const ses = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (ses !== undefined && sessionId !== undefined && isRecord(update)) {
        feedToolCall(update, ses, sessionId);
        // agent mode: an available_commands_update is the session's
        // CURRENT command list, not a delta — forwarding the
        // downstream's verbatim would drop bro's surface exactly like
        // bro's own announce dropped its. Cache it and publish the
        // merge instead (spec bro-tegz2).
        if (
          opts.agent?.commands !== undefined &&
          update['sessionUpdate'] === 'available_commands_update'
        ) {
          ses.downstreamCommands = Array.isArray(update['availableCommands'])
            ? (update['availableCommands'] as AvailableCommand[])
            : [];
          writeUp(commandsUpdate(sessionId, mergedCommands(ses)));
          return;
        }
      }
    }
    writeUp(m);
  };

  /** Stamp session state on a successful session-open response — the
   *  RESPONSE's sessionId wins: session/fork's params carry the SOURCE
   *  id, the fork's own id only exists in the result. load/resume
   *  responses may omit it → the request param is the fallback.
   *  Returns the newly stamped session id — a repeat id (reused open,
   *  a fork the client already opened) stamps nothing and returns
   *  undefined. */
  const stampSession = (bind: PendingRequest['bind'], result: unknown): string | undefined => {
    if (bind === undefined) {
      return undefined;
    }
    const sid = (isRecord(result) ? str(result['sessionId']) : undefined) ?? bind.sessionId;
    if (sid === undefined || sessions.has(sid)) {
      return undefined;
    }
    const cwd = bind.cwd;
    sessions.set(sid, {
      cwd,
      seenPrompt: false,
      sessionCtxDone: seamCallback('sessionContext') === undefined,
      held: new Set(),
      writeQ: Promise.resolve(),
      advisory: [],
      downstreamCommands: [],
      plane:
        cwd === undefined
          ? undefined
          : agentTurnPlane({
              cwd,
              by: 'acp proxy',
              sessionId: sid,
              plane: 'proxy',
            }),
      span: otelSpan('acp.proxy.session', { 'acp.session': sid }),
    });
    return sid;
  };

  /** Release the session a successful session/close named — a failed
   *  close never ran, so the session stays live. */
  const releaseOnClose = (closeId: string | undefined): void => {
    if (closeId === undefined) {
      return;
    }
    const ses = sessions.get(closeId);
    if (ses !== undefined) {
      releaseSession(closeId, ses);
    }
  };

  /** Span attrs for a finished turn — first_prompt only when the
   *  prompt actually crossed (a cancelled held prompt never got the
   *  slot), stop_reason/error when the wire carried them. */
  const turnAttrs = (
    pr: NonNullable<PendingRequest['prompt']>,
    stopReason: string | undefined,
    failed: boolean
  ): Record<string, string | number | boolean> => ({
    ...(pr.first !== undefined ? { 'acp.proxy.first_prompt': pr.first } : {}),
    ...(stopReason !== undefined ? { 'acp.stop_reason': stopReason } : {}),
    ...(failed ? { 'acp.error': true } : {}),
  });

  /** Land the turn's bookkeeping — span attrs + plane stop — for the
   *  prompt a response discharges. Runs on error responses too: a
   *  failed prompt still ends its turn. */
  const finishTurn = (req: PendingRequest, m: AnyMessage): void => {
    const pr = req.prompt;
    if (pr === undefined) {
      return;
    }
    const result = wire(m).result;
    const stopReason = isRecord(result) ? str(result['stopReason']) : undefined;
    const failed = wire(m).error !== undefined;
    pr.span.end(turnAttrs(pr, stopReason, failed), failed ? 'error' : 'ok');
    sessions
      .get(pr.sessionId)
      ?.plane?.stop(stopReason, failed ? { error: 'session/prompt error' } : {});
  };

  /** The turn-end stop gate (spec bro-u2eps §2). The client prompt's
   *  response is HELD — the pending entry stays so session/cancel can
   *  still settle it — while the seam evaluates on the session's
   *  writeQ (the gate's own re-prompt and the client's next prompt
   *  keep downstream wire order behind the verdict). Outcomes:
   *  - pass / throw / downstream dead → the held response crosses
   *    verbatim; an eval crash is a log line, never a wire break.
   *  - block → exactly ONE proxy-originated `session/prompt` carrying
   *    the gate's message (plus any advisory lines the turn produced),
   *    under a namespaced string id that cannot collide with client
   *    ids. The held response is DISCARDED — when the gate turn's
   *    response lands it answers the client's id: the client asked
   *    for a turn, the turn that actually ends the session's work is
   *    the answer. The gate turn's own end-of-turn is never gated —
   *    "gates, not loops": a repeated stop lets through, the same
   *    rule as the hook Stop gate's stop_hook_active. */
  const stopProbeOutages = new Map<string, number>();
  const evalStopGate = (clientId: JsonRpcId, ses: ProxySession, sessionId: string): void => {
    const gate = seamCallback('stopGate');
    const cwd = ses.cwd;
    if (gate === undefined || cwd === undefined) {
      return;
    }
    ses.writeQ = ses.writeQ.then(async () => {
      if (!pending.has(clientId) || isDownDead()) {
        return;
      }
      const outcome = await runStopGateProbe({
        gate,
        cwd,
        sessionId,
        outages: stopProbeOutages,
        log,
      });
      // a cancel raced the eval — its 'cancelled' already landed
      if (!pending.has(clientId) || isDownDead()) {
        return;
      }
      const held = pending.get(clientId)?.heldResponse;
      if (outcome?.block === undefined || outcome.block === '') {
        if (outcome?.hints !== undefined) {
          ses.advisory.push(...outcome.hints);
        }
        pending.delete(clientId);
        if (held !== undefined) {
          writeUp(held);
        }
        return;
      }
      const gateId: JsonRpcId = `bro-gate-${++gateSeq}`;
      // the re-prompt is a real downstream turn — it gets its own
      // span (documented choice, spec §2): folding it into the client
      // turn's span would hide the gate's work inside a turn that
      // already ended, and the plane's start/stop pair would lose its
      // bookend for the crossed work.
      const gateSpan = otelSpan(
        'acp.proxy.turn',
        { 'acp.session': sessionId, 'acp.proxy.gate': true },
        { parent: ses.span?.ctx }
      );
      const done = latch();
      pending.set(gateId, {
        method: 'session/prompt',
        prompt: { sessionId, span: gateSpan },
        gateFor: clientId,
        gateDone: done.fire,
      });
      const prompt: ContentBlock[] = [{ type: 'text', text: outcome.block }];
      for (const line of ses.advisory.splice(0)) {
        prompt.push({ type: 'text', text: line });
      }
      ses.plane?.start();
      writeDown({
        jsonrpc: '2.0',
        id: gateId,
        method: 'session/prompt',
        params: { sessionId, prompt },
      } as AnyMessage);
      // the gate turn is crossed work — session-scoped writes that
      // arrive while it runs (the client's next prompt) queue behind
      // its discharge, never interleave mid-turn on the downstream
      // leg. This callback IS the writeQ slot — awaiting the turn
      // inside it holds the position for every writer, whenever it
      // enqueued; a .then() chained here would only guard writers
      // that arrive after this line, letting a prompt that queued
      // during eval race the gate turn (PR #1067 review).
      await done.promise;
    });
  };

  type StopGateCandidate = {
    request: PendingRequest;
    session: ProxySession | undefined;
    message: AnyMessage;
  };
  type ActiveStopGateCandidate = StopGateCandidate & {
    request: PendingRequest & { prompt: NonNullable<PendingRequest['prompt']> };
    session: ProxySession;
  };
  const isStopGateCandidate = (
    candidate: StopGateCandidate
  ): candidate is ActiveStopGateCandidate => {
    if (candidate.request.prompt === undefined) {
      return false;
    }
    if (candidate.session === undefined) {
      return false;
    }
    if (hooksOff) {
      return false;
    }
    if (opts.seam?.stopGate === undefined) {
      return false;
    }
    if (candidate.session.cwd === undefined) {
      return false;
    }
    return wire(candidate.message).error === undefined;
  };

  const rewriteInitializeResponse = (m: AnyMessage, req: PendingRequest): AnyMessage => {
    const overlayInfo = opts.agent?.agentInfo;
    if (overlayInfo === undefined || req.method !== 'initialize' || wire(m).error !== undefined) {
      return m;
    }
    const result = wire(m).result;
    if (!isRecord(result)) return m;
    const meta = isRecord(result['_meta']) ? result['_meta'] : {};
    const bro = isRecord(meta['bro']) ? meta['bro'] : {};
    return {
      ...m,
      result: {
        ...result,
        agentInfo: overlayInfo,
        _meta: {
          ...meta,
          bro: { ...bro, downstreamAgent: result['agentInfo'] },
        },
      },
    } as AnyMessage;
  };

  const handleGateResponse = (req: PendingRequest, m: AnyMessage): boolean => {
    if (req.gateFor === undefined) return false;
    const clientReq = pending.get(req.gateFor);
    pending.delete(req.gateFor);
    finishTurn(req, m);
    req.gateDone?.();
    if (clientReq !== undefined) {
      writeUp({ ...m, id: req.gateFor } as AnyMessage);
    }
    return true;
  };

  const finishAgentResponse = (id: JsonRpcId, req: PendingRequest, m: AnyMessage): void => {
    let stamped: string | undefined;
    if (wire(m).error === undefined) {
      stamped = stampSession(req.bind, wire(m).result);
      releaseOnClose(req.close);
    }
    const ses = req.prompt === undefined ? undefined : sessions.get(req.prompt.sessionId);
    const gateCandidate: StopGateCandidate = { request: req, session: ses, message: m };
    if (isStopGateCandidate(gateCandidate)) {
      finishTurn(req, m);
      req.heldResponse = m;
      pending.set(id, req);
      evalStopGate(id, gateCandidate.session, gateCandidate.request.prompt.sessionId);
      return;
    }
    finishTurn(req, m);
    writeUp(m);
    if (stamped !== undefined && opts.agent?.commands !== undefined) {
      const stampedSession = sessions.get(stamped);
      if (stampedSession !== undefined) {
        writeUp(commandsUpdate(stamped, mergedCommands(stampedSession)));
      }
    }
  };

  /** a2c response — route verbatim; the bookkeeping it lands (session
   *  bind, turn span) rides on the pending entry it discharges. The
   *  two exceptions (spec bro-u2eps §2): a gate re-prompt's response
   *  answers the CLIENT id it was sent for, and a hooked session's
   *  prompt response holds for the turn-end stop gate. */
  const onAgentResponse = (m: AnyMessage): void => {
    const id = wire(m).id as JsonRpcId;
    const req = pending.get(id);
    if (req === undefined) {
      // every crossed request registers a pending entry, so an a2c
      // response with none is a wire anomaly — a duplicate, or an
      // answer to an already-discharged id. The proxy is the wire:
      // forward verbatim, but name it so the stderr log can see it.
      log(`acp proxy: unmatched agent response id ${String(id)} — forwarding`);
      writeUp(m);
      return;
    }
    pending.delete(id);
    // Gate re-prompts answer the original client request and never re-enter
    // the normal response path.
    if (handleGateResponse(req, m)) return;
    finishAgentResponse(id, req, rewriteInitializeResponse(m, req));
  };

  /** c2a routing — a malformed message is dropped, never answered:
   *  the proxy is not a peer, it is the wire. */
  const routeC2A = (m: AnyMessage): void => {
    if (isRequest(m)) {
      onClientRequest(m);
    } else if (isNotification(m)) {
      onClientNotification(m);
    } else if (isResponse(m)) {
      onClientResponse(m);
    }
  };

  /** a2c routing — requests register on the a2c pending table (the
   *  permission seam may hold or answer them); responses discharge
   *  the c2a table; notifications cross untouched. */
  const routeA2C = (m: AnyMessage): void => {
    if (isNotification(m)) {
      onAgentNotification(m);
    } else if (isResponse(m)) {
      onAgentResponse(m);
    } else if (isRequest(m)) {
      onAgentRequest(m);
    }
  };

  /** Read `stream` until EOF or wire shutdown, routing each message
   *  through `route`. `out` is the writable leg this pump feeds: once
   *  its ledger reaches the high-water mark the ROUTE side pauses —
   *  consumed intake waits in `held` — and once `held` reaches its own
   *  mark the READ side pauses too, so a stalled leg bounds the wire's
   *  whole in-flight footprint instead of growing a backlog no stall
   *  clock governs. The already-issued read stays out so an EOF queued
   *  behind the flood still surfaces the moment drain makes room (a
   *  stalled read sees a close only when its own queue position
   *  arrives).
   *
   *  `ctrl` names the leg's control plane — intake that exists only
   *  to stop or finish work the wire already accepted. A full ledger
   *  must never sit between a peer and the message that frees it:
   *  the local turn a session/cancel aborts can be the very thing
   *  the ledger is full OF, so a control message routes immediately,
   *  pause or not — but the hold it passes is NOT flushed on its
   *  account. What room allows drains in stream order ahead of it;
   *  under saturation it simply overtakes the rest (flushing the
   *  hold regardless turned every control into an intake amplifier —
   *  the hold drained, the read refilled it, the next control
   *  flushed again, and queued writes grew without bound until the
   *  stall). `held` is a caller-owned array for exactly this: the
   *  route layer can still settle what a leapfrogged control
   *  overtook — a session/cancel pulls that session's held prompts
   *  and answers them cancelled upstream, a $/cancel_request pulls
   *  its named request — so the wire keeps its rule that no work
   *  shows after its cancel. The one residual a single FIFO cannot
   *  fix: control queued BEHIND a saturated hold is unreachable
   *  until drain — jumping it ahead means reading the data first,
   *  which is the memory this bound refuses to spend.
   *
   *  The bypass itself is bounded too: controls routed past a full
   *  ledger are accepted in-flight work the hold cannot see, so they
   *  count into the same read-side mark — enough bypasses pause the
   *  read exactly like a saturated hold, and a control flood meets
   *  the bound instead of writing past the ledger without limit.
   *
   *  Shutdown wakes every wait below through ONE latch subscription —
   *  each wait parks a removable resolver in `wakes`, never a
   *  per-message callback on the shared latch — and the exit drains
   *  the hold so every accepted message lands in the table the
   *  teardown sweep answers from — including the read still
   *  outstanding at the exit: one that already resolved IS an
   *  accepted message (its sender's write completed), so it is routed
   *  into the same table rather than dropped with the pump. */
  const pump = (
    stream: Stream,
    route: (m: AnyMessage) => void,
    tag: string,
    out: Outbound,
    ctrl: (m: AnyMessage) => boolean,
    held: AnyMessage[],
    precede?: (heldMsg: AnyMessage, ctrl: AnyMessage) => boolean,
    outFor?: (m: AnyMessage) => Outbound
  ): Promise<void> =>
    runPump({
      stream,
      route,
      tag,
      out,
      ctrl,
      held,
      outFor,
      precede,
      isDone: () => wireDone,
      done: wireDoneLatch.promise,
      log,
    });

  /** The control plane each direction's pump bypasses the route gate
   *  for — intake that only ever stops or finishes work already
   *  accepted. Responses qualify on BOTH legs: the id-keyed terminal
   *  half of a request the wire took, owed its discharge however full
   *  the data path ahead of it is. c2a adds the liveness notifications
   *  — session/cancel and JSON-RPC's own $/cancel_request — whose
   *  whole job is ending accepted work, the one message class that
   *  can release the holds a saturated ledger is made of. */
  const c2aCtrl = (m: AnyMessage): boolean =>
    isResponse(m) ||
    (isNotification(m) &&
      (wire(m).method === 'session/cancel' || wire(m).method === '$/cancel_request'));
  const a2cCtrl = (m: AnyMessage): boolean => isResponse(m);

  /** a2c ordering — a response bypassing the route gate must not
   *  overtake held messages of its OWN session: the turn's updates
   *  reach the client before the response that ends it (other
   *  sessions' held traffic it may pass — no ordering owed). The
   *  response's session comes from the pending entry it discharges —
   *  a prompt's sessionId or a close's target; a response with no
   *  entry can't be ordered and jumps alone. */
  const a2cPrecede = (heldMsg: AnyMessage, ctrlMsg: AnyMessage): boolean => {
    const id = wire(ctrlMsg).id;
    const req = id === undefined ? undefined : pending.get(id);
    const sessionId = req?.prompt?.sessionId ?? req?.close;
    return sessionId !== undefined && sessionIdOf(heldMsg) === sessionId;
  };

  const c2aOwner = (m: AnyMessage): Outbound => (isBroRequest(m) ? upOut : downOut);
  const pumpUp = pump(upstream, routeC2A, 'c→a', downOut, c2aCtrl, heldC2A, undefined, c2aOwner);
  const pumpDown = pump(downstream, routeA2C, 'a→c', upOut, a2cCtrl, heldA2C, a2cPrecede);
  const verdict = await Promise.race([
    pumpUp.then(
      () => 'up' as const, // client closed its side of the wire
      () => 'up' as const
    ),
    pumpDown.then(
      () => 'down' as const, // agent closed its side of the wire
      () => 'down' as const
    ),
    downDead.promise.then(() => 'down' as const),
    upDead.promise.then(() => 'up' as const),
  ]);

  // the wire is closing — a local turn still in flight dies with the
  // proxy: the abort hook only fires from abortHeld (session/cancel),
  // so a client or downstream close mid-turn would leave the slash
  // child running until its own timeout, holding the CLI open. The
  // flag lands FIRST: a prompt still queued in a session writeQ has
  // no abort armed yet, and without it crossPrompt would start that
  // queued slash command after the client already died. The latch
  // twin wakes any pump parked on backpressure for its own cleanup.
  wireDone = true;
  wireDoneLatch.fire();
  for (const req of pending.values()) {
    req.abort?.();
  }

  // a pump parked on backpressure may still hold consumed-but-unrouted
  // intake — let both pumps drain before the sweeps read the tables,
  // so a request the wire accepted is answered, never dropped silently
  await Promise.allSettled([pumpUp, pumpDown]);

  // a leg already declared dead aborts NOW — before the sweeps queue
  // their answers on the live leg: a dead writer left writable through
  // the live leg's close grace lets a peer that resumes mid-teardown
  // execute writes whose callers already ate the sweep's error. The
  // close loop still skips the dead leg's close handling; the abort
  // is idempotent there (an in-flight write may still complete —
  // abort() does not cancel a write the sink already took)
  for (const { w, dead } of [
    { w: upWriter, dead: upDead },
    { w: downWriter, dead: downDead },
  ]) {
    if (dead.fired) {
      void w.abort().catch(() => {});
    }
  }

  // downstream dead → every request still in flight fails visibly on
  // the upstream wire; a dead agent never silently eats a prompt
  if (verdict === 'down') {
    for (const [id, req] of [...pending]) {
      if (!pending.delete(id)) {
        continue; // already discharged — a gate pair's client half
      }
      // a still-held prompt's charged slot frees with the sweep — the
      // queued cross's own release would wait on the seam ahead of it;
      // its payload goes too — the wire ended before it crossed
      req.prompt?.release?.();
      req.prompt?.detach?.();
      if (req.gateFor !== undefined) {
        // the gate re-prompt's id is proxy-originated — the owed
        // upstream answer lands under the CLIENT's id, and the held
        // pending entry discharges with it (one answer per request).
        // `owed` is false when the client entry already discharged
        // itself — a second write under its id would be a duplicate
        // response.
        const owed = pending.delete(req.gateFor);
        req.gateDone?.();
        req.prompt?.span.endDetached({ 'acp.error': 'downstream closed' }, 'error');
        if (owed) {
          writeUp({
            jsonrpc: '2.0',
            id: req.gateFor,
            error: {
              code: -32603,
              message: 'acp proxy: downstream agent closed',
            },
          } as AnyMessage);
        }
        continue;
      }
      // a gate-held response's turn span already ended at hold time —
      // only the upstream answer is still owed
      if (req.heldResponse === undefined) {
        req.prompt?.span.endDetached({ 'acp.error': 'downstream closed' }, 'error');
      }
      writeUp({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'acp proxy: downstream agent closed' },
      } as AnyMessage);
    }
  }

  // upstream dead → every a2c request still in flight is answered
  // downstream: a client that can never answer must not leave the
  // agent stalled on its question (the mirror of the sweep above).
  // Permission asks get the wire's honest outcome — cancelled;
  // anything else gets the same internal error a dead peer earns.
  if (verdict === 'up') {
    for (const [id, req] of [...pendingA2C]) {
      pendingA2C.delete(id);
      req.release?.();
      if (req.permission !== undefined) {
        notePermission(req.sessionId === undefined ? undefined : sessions.get(req.sessionId), {
          title: req.permission.title ?? req.permission.toolCallId ?? 'permission request',
          toolCallId: req.permission.toolCallId,
          decidedBy: 'proxy',
          verdict: 'cancelled',
          reason: 'upstream client closed',
        });
        // the same denyPermission/cancelled shape answerPermission
        // writes everywhere else — result.outcome is the ACP
        // RequestPermissionOutcome union, its own `outcome`
        // discriminant is the second nesting level
        answerPermission(id, { outcome: 'cancelled' });
      } else {
        writeDown({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: 'acp proxy: upstream client closed' },
        } as AnyMessage);
      }
    }
  }

  for (const ses of sessions.values()) {
    // endDetached — the process exits right after this return, an
    // in-flight fetch here never lands (spec bro-huy5o.11 §endDetached)
    ses.span?.endDetached({ 'acp.proxy.verdict': verdict });
    await ses.plane?.drain();
  }
  // both legs close — the writer locks release and the streams
  // settle. A leg the stall bound already declared dead must never
  // flush its queue: a peer resuming mid-close would execute writes
  // whose callers already ate the error, so it aborts outright. A
  // live leg's close() queues behind pending writes — it gets
  // CLOSE_GRACE_MS of silence to land what was owed, the clock
  // resetting on every write that still drains (a slow peer making
  // progress is owed its replies; only a full grace of none abandons
  // the queue). An unflushed writer can't be aborted — abort() on a
  // writer with a queued close rejects — so the lock releases and the
  // stream itself dies; the abandoned close settles on its own (it
  // may pend forever on a pure-JS sink, so it must not be awaited).
  for (const { w, out, dead, writable } of [
    { w: upWriter, out: upOut, dead: upDead, writable: upstream.writable },
    {
      w: downWriter,
      out: downOut,
      dead: downDead,
      writable: downstream.writable,
    },
  ]) {
    if (dead.fired) {
      void w.abort().catch(() => {});
      continue;
    }
    const closed = w.close().then(
      () => true,
      () => true // already closed / broken pipe — teardown is best-effort
    );
    let last = out.lastProgressAt();
    let flushed = false;
    for (;;) {
      flushed = await Promise.race([
        closed,
        new Promise<boolean>(r => {
          const grace = setTimeout(() => {
            r(false);
          }, CLOSE_GRACE_MS);
          grace.unref();
        }),
      ]);
      if (flushed) {
        break;
      }
      const progress = out.lastProgressAt();
      if (progress <= last) {
        break; // a full grace without a landed write — the peer isn't draining
      }
      last = progress;
    }
    if (!flushed) {
      void w.abort().catch(() => {
        try {
          w.releaseLock();
          void writable.abort().catch(() => {});
        } catch {
          /* lock already gone — the abandoned close settles alone */
        }
      });
    }
  }
  return verdict === 'up' ? 0 : 1;
}

/**
 * The CLI entry — spawn `<cmd>`, wire the proxy's own stdio as the
 * upstream transport and the child's stdio as downstream, run the pump,
 * then reap. `command` is already tokenized (everything after `--`),
 * exec'd directly — never through a shell.
 */
export async function runAcpProxy(command: string[], opts: AcpProxyOptions = {}): Promise<number> {
  const log =
    opts.log ??
    ((line: string) => {
      console.error(line);
    });
  if (command.length === 0) {
    log('acp proxy: empty downstream command');
    return 2;
  }
  const bin = command[0];
  const child: ChildProcess = spawn(bin, command.slice(1), {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: acpChildEnv(),
  });
  // a failed exec answers 'error' ASYNC — the stream wrap below must
  // not synchronously unwrap null stdio first, and the proxy must not
  // wait for the client's EOF to report a spawn that never happened:
  // the exit race ends the run with the downstream-dead verdict.
  const execFailed = new Promise<number>(resolve => {
    child.once('error', e => {
      log(`acp proxy: cannot exec '${bin}' — ${e.message}`);
      resolve(1);
    });
  });
  if (child.stdin === null || child.stdout === null) {
    log(`acp proxy: cannot exec '${bin}' — no stdio pipes`);
    child.kill();
    return 1;
  }
  const downstream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  );
  const upstream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  );
  const code = await Promise.race([acpProxy(upstream, downstream, opts), execFailed]);
  // upstream end → close the agent; a wedged child still dies on the
  // process exit that follows
  try {
    child.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  return code;
}
