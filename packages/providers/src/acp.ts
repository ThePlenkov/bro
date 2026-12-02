/**
 * The `acp` provider binding — an agent process speaking ACP v1 over
 * stdio (spec: specs/bro-ribc.1.md §acp, milestone 4 — call surface;
 * the spawn surface lands with bro-5hx1.1). `command` is a CLI serving
 * ACP (`kilo --acp`, `devin -p --acp`) — operator-authored config
 * tokenized to argv and exec'd without a shell; `profile` lands as a
 * separate `--profile <value>` arg.
 *
 * One minimal session per decide(): initialize → session/new →
 * optional session/set_config_option for the entry's model (looked up
 * by category: "model", never a hardcoded configId) → session/prompt.
 * The caller's deadline bounds the whole round-trip; an expired budget
 * fails open and the peer process dies with the call.
 *
 * The call grade is 'auto' (PROVIDER_REGISTRY): a systemone-family
 * model (`typesafe/jev-*` or a bare `jev-*` pin) answers with the
 * typed contract natively — the provider is pure transport and the
 * binding serves `call`. Any other model serves `chat` — raw agent
 * text the judge prompt-and-parses and flags `:prose` in decidedBy,
 * so an uncalibrated answer never shares the provider's typed bucket.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type {
  ActiveSession,
  ClientApp,
  ClientCapabilities,
  ClientContext,
  ClientRequestHandler,
  ContentBlock,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SendRequestOptions,
  SessionConfigOption,
  SessionUpdate,
  StopReason,
  ActiveSessionMessage,
} from '@agentclientprotocol/sdk';
import { isSystemoneFamily, JudgeUnavailable, MAX_TIMER_MS, modelBase } from '@broject/core';
import { JUDGE_PROMPT_MARK } from '@broject/acp-session';
import { agentTurnPlane } from './acp-events.ts';
import { otelEvent, otelSpan } from './otel.ts';
import type { OtelCtx } from './otel.ts';
import type { DecideResult, JudgeQuestion, ProviderEntry } from '@broject/core';
import { AcpTerminals } from './acp-terminal.ts';
import { AcpDeadLoopError, type AcpGuardCtx } from './acp-guard.ts';
import { AcpCooldownError } from './acp-cooldown.ts';
import { objOr, remaining, splitShellWords } from './http.ts';
import type {
  AcpSeam,
  ProviderCall,
  ProviderChat,
  ProviderChatResult,
  ProviderClient,
} from './registry.ts';
import type { ProviderWireOpts } from './systemone.ts';
import { mapTypedAnswers } from './typed.ts';

type AcpEntry = Extract<ProviderEntry, { type: 'acp' }>;

/** The caller's config bug (interactive auth required, no model
 *  option advertised, a refused model, a non-v1 peer) — thrown as-is,
 *  never wrapped into JudgeUnavailable: a misconfigured provider is a
 *  startup error, not a backend outage. */
export class AcpConfigError extends Error {
  override name = 'AcpConfigError';
}

/** A requested model was not advertised by the live ACP session catalog. */
export class AcpUnknownModelError extends AcpConfigError {
  override name = 'AcpUnknownModelError';
}

// the family test lives in core (the api kind's parse-time wire
// inference consumes it) — re-exported so acp importers keep working
export { isSystemoneFamily } from '@broject/core';

/** JSON-RPC request-cancelled — the code both ends use for an aborted
 *  request. A cancel is availability (deadline, transport), never the
 *  peer refusing a value. */
const REQUEST_CANCELLED = -32800;

/** ACP categories that say "not the model picker" — 'model_config' is
 *  a model PARAMETER (its options are parameter values, not model
 *  ids), 'mode'/'thought_level' select session behavior. Absent or
 *  unknown categories stay ambiguous — the spec forbids requiring
 *  category for correctness, so they may still serve. */
const NON_MODEL_CATEGORIES = new Set(['mode', 'thought_level', 'model_config']);

type SelectOpt = Extract<SessionConfigOption, { type: 'select' }>;

/** The session's model select: category 'model' wins outright; a
 *  select whose category is absent or unknown still serves — a known
 *  non-model kind never does (the spec forbids requiring category for
 *  correctness). acpModels advertises and resolveModelPin resolves
 *  against the same pick — a listed id must always be pinnable. */
function modelSelect(configOptions: SessionConfigOption[]): SelectOpt | undefined {
  const selects = configOptions.filter((o): o is SelectOpt => o.type === 'select');
  return (
    selects.find(o => o.category === 'model') ??
    selects.find(o => o.category == null || !NON_MODEL_CATEGORIES.has(o.category))
  );
}

/** A `<provider>/` alias on an asked id is bro-side routing, never part
 *  of the agent's own model id — the first path segment strips before
 *  comparing against catalog leaves or a reported currentValue. */
function providerBare(id: string): string {
  return id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Minimal shell-words split for an operator-authored command line —
 *  whitespace-separated argv honoring '…', "…" and \x escapes. NOT a
 *  shell: no $expansion, globs, `;` or `|` — the provider command execs
 *  directly, so config text can never re-parse into a different
 *  program. An unclosed quote is a config error, named as such.
 *  Exported for the suite — the split IS the trust boundary. */
export function shellWords(command: string): string[] {
  try {
    return splitShellWords(command);
  } catch (err) {
    throw new AcpConfigError(
      `acp command has an ${err instanceof Error ? err.message : 'unclosed quote'}`
    );
  }
}

/** The spawned agent's env — `BRO_HOOKS=0` marks the child tree a
 *  machine backend (spec bro-ddksm): `bro hooks` no-ops there, so a
 *  session/new serving a disposable conductor/judge turn never pays
 *  session-start rehydrate probes written for a human session. A
 *  default, not a lock — an explicit ambient `BRO_HOOKS` wins. */
export function acpChildEnv(seam?: AcpSeam): NodeJS.ProcessEnv {
  return {
    BRO_HOOKS: '0',
    ...(seam?.parentToken === undefined ? {} : { BRO_ACP_PARENT_TOKEN: seam.parentToken }),
    ...(seam?.idleTtlMs === undefined ? {} : { BRO_ACP_IDLE_TTL_MS: String(seam.idleTtlMs) }),
    BRO_ACP_PARENT_PID: String(process.pid),
    ...process.env,
  };
}

/** The last bytes of peer stderr — the diagnostic that survives the
 *  process dying mid-turn (rate-limit walls, crash text). */
function stderrTail(child: ChildProcess): () => string {
  let tail = '';
  child.stderr?.on('data', (d: Buffer) => {
    tail = (tail + d.toString()).slice(-2048);
  });
  return () => tail.trim();
}

/** A denied/unserved agent→client call announces itself — one stderr
 *  line for whoever tails the process, plus an `acp.denied_call`
 *  journal/OTLP row for the store-side evidence trail (spec bro-mfruo).
 *  Silent denial is the trap, and the why differs per case: a
 *  permission prompt means the agent's env dropped its non-interactive
 *  pin, while an unserved method was never advertised — method-not-found
 *  is the honest answer, and blaming the pin there sends the operator
 *  to the wrong config. */
function deniedCall(by: string, method: string, what: string): void {
  const why =
    method === 'session/request_permission'
      ? 'the agent is prompting, so its non-interactive pin is missing from the provider command/env'
      : 'never advertised by this client — method-not-found by design';
  process.stderr.write(`${by}: ${method} (${what}) denied — ${why}\n`);
  otelEvent('acp.denied_call', { by, method, what });
}

/** A judge call has no user to ask — default-deny: take a reject
 *  option when the agent offers one, else cancel the request. Loud,
 *  not silent: the denial line is what turns "the agent stalled" into
 *  "the agent's permission mode is prompting" (spec bro-mfruo). */
const denyPermission =
  (by: string): ClientRequestHandler<RequestPermissionRequest, RequestPermissionResponse> =>
  ctx => {
    const what =
      ctx.params.toolCall?.title ?? ctx.params.toolCall?.toolCallId ?? 'unspecified tool';
    deniedCall(by, 'session/request_permission', String(what));
    const reject = ctx.params.options.find(
      o => o.kind === 'reject_once' || o.kind === 'reject_always'
    );
    return {
      outcome:
        reject === undefined
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: reject.optionId },
    };
  };

/** Agent→client methods an unbridged client never serves — fs is
 *  advertised false at initialize, elicitation and the mcp relay are
 *  never negotiated. (`terminal/*` IS served — `AcpTerminals` registers
 *  real handlers.) Same rule as acp-worker's UNADVERTISED_METHODS: a
 *  registered logger announces the attempt, then answers
 *  method-not-found — capability honesty beats partial emulation. */
const UNSERVED_METHODS = [
  'fs/read_text_file',
  'fs/write_text_file',
  'elicitation/create',
  'mcp/message',
] as const;

/** The shared unbridged client registration for one-shot (`withAcp`)
 *  and pooled (`acpOpen`) ACP links — one handler set, so the two
 *  paths can never drift apart on what they deny or how loudly they
 *  say it. A bridged link never gets this: every client-bound call
 *  forwards to the real client, whose answer is the honest one. */
function wiredClient(terminals: AcpTerminals, by: string): ClientApp {
  const app = client({ name: 'bro' }).onRequest('session/request_permission', denyPermission(by));
  for (const m of UNSERVED_METHODS) {
    app.onRequest<unknown, never>(
      m,
      p => p,
      (): never => {
        deniedCall(by, m, 'unadvertised capability');
        throw RequestError.methodNotFound(m);
      }
    );
  }
  return terminals.register(app);
}

/** The whole call under the caller's budget — a peer that outlives it
 *  is fail-open, and the process kill in the caller's finally is the
 *  backstop the cooperative cancellation may not reach. */
async function withDeadline<T>(deadline: number, run: () => Promise<T>): Promise<T> {
  const left = remaining(deadline);
  if (left <= 0) {
    throw new JudgeUnavailable('judge backend timed out (budget spent)');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new JudgeUnavailable('acp provider timed out')), left);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Model selection — `session/set_config_option` on the option
 *  categorized "model" (configIds are agent-defined). A requested
 *  model the agent can't apply fails the call — an unpinned model
 *  would be fidelity laundering. Returns the value the agent REPORTS
 *  as current — provenance says what ran, not what was asked. */
async function applyModel(
  ctx: ClientContext,
  sessionId: string,
  configOptions: SessionConfigOption[],
  by: string,
  model: string | undefined,
  req: () => SendRequestOptions
): Promise<string> {
  const modelOpt = modelSelect(configOptions);
  if (model === undefined) {
    const cur = modelOpt?.currentValue;
    return typeof cur === 'string' ? cur : 'unknown';
  }
  if (modelOpt === undefined) {
    throw new AcpConfigError(
      `${by}: model '${model}' requested but the acp agent advertises no model config option — refusing to run an unpinned model`
    );
  }
  const bare = providerBare(model);
  // a `model[<size>]` opt-in the session already serves verbatim is the
  // provider command's spawn-level pin — re-setting the base id would
  // silently drop it (the catalog only knows base ids). The agent's
  // own id may carry a namespace — compare both spellings.
  const cur = modelOpt.currentValue;
  if (modelBase(bare) !== bare && (cur === model || cur === bare)) {
    return cur;
  }
  // an agent may advertise the suffixed id as its own leaf — that takes
  // the value verbatim; else the `[<size>]` context opt-in strips, the
  // catalog only knows the base id (bro-0g2l3)
  const leaf = selectLeaves(modelOpt).find(o => o.value === model || o.value === bare);
  return applyOption(ctx, sessionId, modelOpt, leaf?.value ?? modelBase(model), by, req);
}

/** `session/set_config_option` on one advertised option + verify the
 *  agent's reported currentValue. A refused set is config, a cancelled
 *  or dropped transport is availability. For the model option a family
 *  swap is laundering — asked jev, served qwen must never parse; other
 *  categories must report exactly what was asked. */
async function applyOption(
  ctx: ClientContext,
  sessionId: string,
  opt: SessionConfigOption,
  value: string,
  by: string,
  req: () => SendRequestOptions
): Promise<string> {
  const res = await ctx
    .request('session/set_config_option', { sessionId, configId: opt.id, value }, req())
    .catch((err: unknown) => {
      if (err instanceof RequestError && err.code !== REQUEST_CANCELLED) {
        throw new AcpConfigError(
          `${by}: agent refused ${opt.category} '${value}' — ${errMsg(err)}`
        );
      }
      throw err;
    });
  const served = res.configOptions.find(o => o.id === opt.id)?.currentValue;
  const reported = typeof served === 'string' ? served : value;
  if (opt.category === 'model') {
    if (isSystemoneFamily(reported) !== isSystemoneFamily(value)) {
      throw new AcpConfigError(
        `${by}: asked for '${value}' but the agent reports '${reported}' — refusing a model-family swap`
      );
    }
  } else if (reported !== value) {
    throw new AcpConfigError(
      `${by}: asked for ${opt.category} '${value}' but the agent reports '${reported}'`
    );
  }
  return reported;
}

/** Model resolution for the CONVERSE surfaces (acpConverse,
 *  acpPooledTurn) — tool-less agents advertise no model option, so a
 *  configured pin cannot be applied or verified; it IS the provenance
 *  (the operator asserted the fixed model at config time — spec
 *  bro-wxfls). `model` is what gets applied when an option exists;
 *  `label` is served verbatim when none does (never the client's
 *  request id — provenance reports what ran, not what was asked).
 *  Unlike applyModel this never throws on a pin under a tool-less
 *  backend — the converse surface serves a chat turn, not a
 *  calibrated verdict, so an unverifiable label is honest. The judge
 *  path keeps applyModel's hard refusal. */
async function converseModel(
  ctx: ClientContext,
  sessionId: string,
  configOptions: SessionConfigOption[],
  by: string,
  model: string | undefined,
  label: string | undefined = model,
  req: () => SendRequestOptions
): Promise<string> {
  if (modelSelect(configOptions) === undefined) {
    // provenance reports the model, never the opt-in modifier
    return label === undefined ? 'unknown' : modelBase(label);
  }
  return applyModel(ctx, sessionId, configOptions, by, model, req);
}

interface AcpReply {
  /** Concatenated agent_message_chunk text. */
  text: string;
  /** The model the agent reports running — never the wish alone. */
  model: string;
  usage?: DecideResult['usage'];
}

/** The turn's token usage — the agent's OWN numbers, when it reports any.
 *  The ACP protocol carries usage on the prompt response; an agent that
 *  reports none leaves this undefined, and an undefined usage is NOT a
 *  zero (a free turn and an unreported one are different facts). */
export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** The usage of a prompt response — the reported numbers, or nothing. */
function acpUsage(response: PromptResponse): AcpUsage | undefined {
  const usage = response.usage;
  if (usage === undefined || usage === null) {
    return undefined;
  }
  const out: AcpUsage = {};
  if (Number.isSafeInteger(usage.inputTokens)) {
    out.inputTokens = usage.inputTokens;
  }
  if (Number.isSafeInteger(usage.outputTokens)) {
    out.outputTokens = usage.outputTokens;
  }
  if (Number.isSafeInteger(usage.totalTokens)) {
    out.totalTokens = usage.totalTokens;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The initialize handshake — once per connection, not per session.
 *  `req(d)` mints per-request cancel options against ANY deadline so a
 *  pooled caller's per-turn budget is what bounds its requests.
 *  `clientCaps` overrides the advertised clientCapabilities — the
 *  default all-false posture (spec bro-5hx1.1 §7) stands unless the
 *  caller is a brokered transport bridging the calls to a real client. */
async function acpInit(
  ctx: ClientContext,
  by: string,
  deadline: number,
  clientCaps?: ClientCapabilities
) {
  const req = (d = deadline): SendRequestOptions => ({
    cancellationSignal: AbortSignal.timeout(Math.max(1, remaining(d))),
  });
  const init = await ctx.request(
    'initialize',
    {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'bro', version: '1' },
      clientCapabilities: clientCaps ?? {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
      },
    },
    req()
  );
  if (init.protocolVersion !== PROTOCOL_VERSION) {
    throw new AcpConfigError(
      `${by}: agent negotiated protocol ${init.protocolVersion} — the binding speaks v${PROTOCOL_VERSION} only`
    );
  }
  // authMethods is an OFFER, not a requirement — an agent with stored
  // credentials (e.g. kilo's saved oauth) still advertises its login
  // methods and serves sessions fine. Only a session/prompt failure
  // that actually names auth is the operator's problem; keep the
  // advertised ids for the remediation line.
  const authMethods = init.authMethods ?? [];
  // prompt capabilities gate rich content — image blocks only go on
  // the wire when the agent says it can consume them (bro-7izjx)
  const caps = { image: init.agentCapabilities?.promptCapabilities?.image === true };
  const authHint = (): string =>
    authMethods.length > 0 ? ` (${authMethods.map(m => m.id).join(', ')})` : '';
  const asAuthError = (err: unknown): never => {
    // Error text is backend-controlled and often mentions auth for an
    // outage (for example, an auth gateway timeout). Only ACP's explicit
    // auth_required code is strong enough to identify an operator config
    // problem; all other failures stay availability failures for fallback.
    const isAuth = err instanceof RequestError && err.code === -32000;
    throw isAuth
      ? new AcpConfigError(
          `${by}: agent requires interactive auth${authHint()} — a judge call can't log in; authenticate the agent CLI itself`,
          // the brokered transport's asWireError unwraps the chain — a
          // downstream client recovers through `authenticate` only if
          // the upstream auth_required code survives
          { cause: err }
        )
      : err;
  };
  return { asAuthError, req, caps, init };
}

/** session/new on an ALREADY-initialized connection — the pooled path.
 *  `sessionRequest` is the brokered transport's verbatim client params
 *  (spec bro-ymbq1) — cwd, mcpServers, _meta all ride through; absent,
 *  the conductor posture stands: our cwd, no MCP composition. */
async function acpSessionOpen(
  ctx: ClientContext,
  opts: ProviderWireOpts,
  asAuthError: (err: unknown) => never,
  req: () => SendRequestOptions,
  sessionRequest?: NewSessionRequest,
  gc?: AcpGuardCtx
) {
  // the wall cooldown speaks BEFORE the session opens (spec
  // bro-i6811): the lane is under a provider wall, so this open would
  // cost a session and a quota for nothing. The refusal is free — it
  // happens before the spawn.
  const wall = gc?.cooldown?.refusal();
  if (wall !== undefined) {
    throw new AcpCooldownError(wall);
  }
  // the dead-loop guard speaks BEFORE the session opens: a refused
  // scope costs no session and no quota (spec bro-b961a). The charge
  // it hands back is THIS session's debt — the caller resolves it on
  // the first completed turn; a failed open leaves it counted (that
  // is the churn the budgets measure).
  const charge = gc?.guard?.open(gc);
  const session = await ctx
    .buildSession(sessionRequest ?? { cwd: opts.acp?.cwd ?? process.cwd(), mcpServers: [] })
    .start(req())
    .catch(asAuthError);
  return { session, charge };
}

async function acpSession(
  ctx: ClientContext,
  opts: ProviderWireOpts,
  by: string,
  deadline: number
) {
  const { asAuthError, req, caps } = await acpInit(ctx, by, deadline);
  const { session } = await acpSessionOpen(ctx, opts, asAuthError, req);
  return { session, asAuthError, req, caps };
}

/** initialize → session/new → model → prompt → collect chunks — the
 *  v1 flow over a connected context, shared by the typed and prose
 *  surfaces. */
async function acpOp(
  ctx: ClientContext,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  by: string,
  promptText: string,
  deadline: number
): Promise<AcpReply> {
  const { session, asAuthError, req } = await acpSession(ctx, opts, by, deadline);
  try {
    const model = await applyModel(
      ctx,
      session.sessionId,
      session.newSessionResponse.configOptions ?? [],
      by,
      opts.model ?? entry.model,
      req
    );
    // spec bro-d6mcd: drain session/update as it arrives — the
    // caller's onUpdate sink (streaming hosts) sees every chunk,
    // tool_call and plan update; absent sink = the same whole-turn
    // contract readText() gave before.
    const r = await pumpTurn(
      session,
      promptText,
      opts.acp?.onUpdate ?? (() => {}),
      asAuthError,
      req,
      undefined,
      by,
      undefined,
      opts.acp?.cwd,
      undefined,
      undefined,
      opts.provider,
      model
    );
    if (r.stopReason !== 'end_turn') {
      throw new JudgeUnavailable(`${by} (acp) turn stopped — ${r.stopReason}`);
    }
    const usage = acpUsage(r.response);
    return {
      text: r.text,
      model,
      usage:
        usage?.inputTokens === undefined && usage?.outputTokens === undefined
          ? undefined
          : {
              ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
              ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
            },
    };
  } finally {
    session.dispose();
  }
}

/** The in-process agent this op talks to — the seam names it outright
 *  or resolves it per spawn label, so a multi-provider gateway hands
 *  each lane its own agent. */
function seamPeer(
  opts: ProviderWireOpts,
  by: string
): import('@agentclientprotocol/sdk').AgentApp | undefined {
  const peer = opts.acp?.peer;
  if (peer === undefined) return undefined;
  return typeof peer === 'function' ? peer(by) : peer;
}

/** One connected ACP operation — `opts.acp.peer` is the in-process
 *  test seam; production execs the tokenized `entry.command` argv
 *  (profile as a separate arg — no shell) and kills the child when
 *  the op settles. `op` gets the connected context. */
async function withAcp<T>(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  deadline: number,
  op: (ctx: ClientContext) => Promise<T>
): Promise<T> {
  const terminals = new AcpTerminals();
  const app = wiredClient(terminals, by);
  const peer = seamPeer(opts, by);
  let child: ChildProcess | undefined;
  let tail = (): string => '';
  let spawnError: string | undefined;
  const run = (): Promise<T> => {
    if (peer !== undefined) {
      return app.connectWith(peer, op);
    }
    const argv = [
      ...shellWords(entry.command),
      ...(entry.profile === undefined ? [] : ['--profile', entry.profile]),
    ];
    const bin = argv[0];
    if (bin === undefined) {
      throw new AcpConfigError(`${by}: acp command is empty`);
    }
    // nosemgrep: AIK_js_shell_injection_child_process -- argv-array child process without shell; command is explicit operator/provider configuration
    const proc = spawn(bin, argv.slice(1), { stdio: 'pipe', env: acpChildEnv() });
    child = proc;
    // a binary that can't exec is operator misconfig — name it as such
    proc.once('error', e => {
      spawnError = e.message;
    });
    tail = stderrTail(proc);
    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>
    );
    return app.connectWith(stream, op);
  };
  try {
    return await withDeadline(deadline, run);
  } catch (err) {
    // a timed-out peer dies now — not whenever its prompt settles
    child?.kill('SIGKILL');
    if (err instanceof JudgeUnavailable || err instanceof AcpConfigError) {
      throw err;
    }
    if (spawnError !== undefined) {
      throw new AcpConfigError(`${by}: cannot exec acp command — ${spawnError}`);
    }
    const stderr = tail();
    const detail = stderr === '' ? '' : ` (${stderr})`;
    throw new JudgeUnavailable(`acp ${by} unavailable — ${errMsg(err)}${detail}`, {
      cause: err,
    });
  } finally {
    terminals.dispose();
    child?.kill('SIGKILL');
  }
}

/** One minimal ACP session for the prompt — the round-trip shape the
 *  call surfaces share. */
async function acpRoundTrip(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  promptText: string,
  deadline: number
): Promise<AcpReply> {
  return withAcp(by, entry, opts, deadline, ctx =>
    acpOp(ctx, entry, opts, by, promptText, deadline)
  );
}

/** The catalog surface — session/new's configOptions carries the
 *  agent's own model option; its `options` list IS the model picker
 *  `devin acp`/`kilo acp`/… would render. An agent advertising no
 *  model option returns an empty list (not an error — an agent may
 *  simply not expose model selection). */
export async function acpModels(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts = {},
  deadline = Date.now() + 30_000
): Promise<{ value: string; name?: string }[]> {
  return withAcp(by, entry, opts, deadline, async ctx => {
    const { session } = await acpSession(ctx, opts, by, deadline);
    try {
      const opt = modelSelect(session.newSessionResponse.configOptions ?? []);
      const options = opt?.options ?? [];
      // options may be grouped — a group's leaf options carry the values
      return options
        .flatMap(o => ('options' in o ? o.options : [o]))
        .map(o => ({ value: String(o.value), name: o.name }));
    } finally {
      session.dispose();
    }
  });
}

/** One conversational turn — the conductor's primitive (bro-xeozo).
 *  initialize → session/new → apply model → prompt → pump nextUpdate()
 *  until `stop`. `onUpdate` gets every session/update AS IT ARRIVES —
 *  the caller re-emits anthropic SSE per chunk; the final
 *  PromptResponse comes back in the return. Session is disposed, the
 *  spawned child killed, on settle — same lifecycle as every acp op. */
export async function acpConverse(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  promptText: string,
  onUpdate: (update: SessionUpdate) => void,
  deadline = Date.now() + 120_000,
  signal?: AbortSignal
): Promise<{ stopReason: StopReason; text: string; model: string; usage?: AcpUsage }> {
  const span = otelSpan('acp.turn', { 'acp.by': by, 'acp.requested_model': opts.model ?? '' });
  return withAcp(by, entry, opts, deadline, async ctx => {
    const sessSpan = otelSpan('acp.session', { 'acp.by': by }, { parent: span.ctx });
    // a refused/failed session open still owes both spans a terminal
    // status — an un-ended span pins the trace leg open in the
    // collector (review bro-xgejl.1)
    const { session, asAuthError, req } = await acpSession(ctx, opts, by, deadline).catch(
      (err: unknown) => {
        sessSpan.end({ error: errMsg(err) }, 'error');
        span.end({ error: errMsg(err) }, 'error');
        throw err;
      }
    );
    try {
      const model = await converseModel(
        ctx,
        session.sessionId,
        session.newSessionResponse.configOptions ?? [],
        by,
        opts.model ?? entry.model,
        undefined,
        req
      );
      const r = await pumpTurn(
        session,
        promptText,
        onUpdate,
        asAuthError,
        req,
        signal,
        by,
        sessSpan.ctx,
        opts.acp?.cwd,
        3_000,
        undefined,
        opts.provider,
        model
      );
      sessSpan.end({ 'acp.session_id': session.sessionId });
      span.end({
        'acp.session_id': session.sessionId,
        'acp.model': model,
        'acp.stop_reason': r.stopReason,
        'acp.reply_len': r.text.length,
      });
      return { ...r, model, usage: acpUsage(r.response) };
    } catch (err) {
      sessSpan.end({ 'acp.session_id': session.sessionId, error: errMsg(err) }, 'error');
      span.end({ 'acp.session_id': session.sessionId, error: errMsg(err) }, 'error');
      throw err;
    } finally {
      session.dispose();
    }
  });
}

/** Wrap an update sink so every tool_call opens an `acp.tool` span and
 *  every subagent_update an `acp.subagent` span (a child session inside
 *  the turn — the "each subagent, new span" edge). Spans end on the
 *  update's terminal status; anything still open at turn end flushes
 *  with the turn's own verdict. */
function tracedUpdates(
  onUpdate: (u: SessionUpdate) => void,
  parent: OtelCtx | undefined
): { sink: (u: SessionUpdate) => void; flush: (status: 'ok' | 'error') => void } {
  const open = new Map<string, ReturnType<typeof otelSpan>>();
  const terminal = (s: unknown): 'ok' | 'error' | undefined =>
    s === 'completed' ? 'ok' : s === 'failed' ? 'error' : undefined;
  return {
    sink: u => {
      if (u.sessionUpdate === 'tool_call') {
        const s = otelSpan(
          'acp.tool',
          {
            'tool.id': u.toolCallId,
            'tool.title': u.title ?? '',
            'tool.name': u.name ?? '',
            'tool.kind': u.kind ?? '',
          },
          { parent }
        );
        const done = terminal(u.status);
        if (done === undefined) open.set(u.toolCallId, s);
        else s.end({ 'tool.status': String(u.status) }, done);
      } else if (u.sessionUpdate === 'tool_call_update') {
        const done = terminal(u.status);
        const s = open.get(u.toolCallId);
        if (s !== undefined && done !== undefined) {
          s.end({ 'tool.status': String(u.status) }, done);
          open.delete(u.toolCallId);
        }
      } else if (u.sessionUpdate === 'subagent_update') {
        // a child session — its own span under this turn's ctx; ended
        // with the turn (subagent updates carry no terminal status)
        if (!open.has(`sub:${u.sessionId}`)) {
          open.set(
            `sub:${u.sessionId}`,
            otelSpan(
              'acp.subagent',
              {
                'sub.session_id': u.sessionId,
                'sub.title': u.title ?? '',
                'sub.role': u.description ?? '',
              },
              { parent }
            )
          );
        }
      }
      // a throwing sink is an observer bug, not a turn failure —
      // swallow it so the pump keeps draining updates to stop
      try {
        onUpdate(u);
      } catch {
        /* observer must not kill the turn pump */
      }
    },
    flush: status => {
      for (const [, s] of open) s.end({ 'tool.status': 'turn_end' }, status);
      open.clear();
    },
  };
}

/** The prompt→updates loop shared by one-shot and pooled turns — and
 *  the single chokepoint the 'agent' event plane hangs off (bro-0ppt0):
 *  every ACP turn (conductor pool, fleet worker, judge) funnels here,
 *  so the plane observer is attached once, not per transport. `cwd`
 *  anchors the bus socket + the per-agent .events.jsonl archive. */
/** `string | ContentBlock[]` → the journaled prompt text. Text blocks
 *  carry their text, links and embedded resources their URI, media a
 *  `[type]` marker — the archive row says what was asked, it is not a
 *  byte-exact request echo. */
export const promptText = (prompt: string | ContentBlock[]): string => {
  if (typeof prompt === 'string') return prompt;
  return prompt
    .map(b => {
      switch (b.type) {
        case 'text':
          return b.text;
        case 'resource_link':
          return b.uri;
        case 'resource':
          return b.resource.uri;
        default:
          return `[${b.type}]`;
      }
    })
    .join('\n');
};

/** A peer refusal breaks the peer — the loop may live inside the child,
 *  and a fresh child is the only cure for a loop that survived in the
 *  old one. The child dies with the link; the pool respawns on the next
 *  request. A scope refusal leaves the peer alone. */
function breakPeer(err: unknown, peer: AcpPeer): void {
  if (!(err instanceof AcpDeadLoopError) || err.kind !== 'peer') {
    return;
  }
  try {
    peer.close();
  } catch {
    // the kill is the point — one stubborn peer can't block the rest
  }
}

/** A failed turn — the peer's own churn may now be systemic: the loop
 *  can live inside the child, and a fresh child is the only cure for a
 *  loop that survived in the old one. Over the peer's budget the child
 *  dies HERE — waiting for the next open to refuse it leaves the
 *  loop's host alive between requests. The trip is thrown in place of
 *  the failure: it names what actually went wrong. A healthy peer is
 *  left alone. */
function guardFail(gc: AcpGuardCtx | undefined, peer: AcpPeer): void {
  if (gc?.peer === undefined || gc.guard === undefined) {
    return;
  }
  const trip = gc.guard.peerTrip(gc);
  if (trip === undefined) {
    return;
  }
  breakPeer(trip, peer);
  throw trip;
}

/** The stall bound — a turn that produces no `session/update` for this
 *  long is ended (spec bro-b961a). The promise rejects; the caller
 *  cancels the turn. */
function stallWatchdog(ms: number, by: string): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new JudgeUnavailable(
            `acp ${by} unavailable — turn stalled: no session/update for ${ms}ms`
          )
        ),
      ms
    );
    // the watchdog must not hold the event loop open
    timer.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}

export async function pumpTurn(
  session: ActiveSession,
  prompt: string | ContentBlock[],
  onUpdate: (update: SessionUpdate) => void,
  asAuthError: (err: unknown) => never,
  req: () => SendRequestOptions,
  signal: AbortSignal | undefined,
  by: string,
  parent?: OtelCtx,
  cwd?: string,
  drainTimeoutMs?: number,
  // the silence bound — a direct caller that omits it gets the default
  // five minutes, so a turn that never reports cannot hang forever. An
  // explicit 0 still disables the watchdog.
  stallMs = 300_000,
  provider?: string,
  model?: string
): Promise<{ stopReason: StopReason; text: string; response: PromptResponse }> {
  // an already-cancelled caller never gets a turn — the prompt send
  // below would start billable agent work the later abort race can only
  // interrupt mid-flight (tools may already have run)
  if (signal?.aborted === true) {
    throw new JudgeUnavailable(`${by}: caller aborted the turn`);
  }
  const traced = tracedUpdates(onUpdate, parent);
  const plane = agentTurnPlane({ cwd, by, sessionId: session.sessionId, provider, model });
  plane.start(promptText(prompt));
  // prompt() enqueues `stop` into the SAME updates stream in order —
  // updates drain first, `stop` arrives last, so trailing chunks can't
  // be lost by racing the response promise (bro-d6mcd). The turn's
  // own rejection lands on the queue as a reject — swallow it on the
  // direct promise so it can't fire unhandled; the pump reads and
  // classifies the same failure through nextUpdate.
  void session.prompt(prompt, req()).catch(() => {});
  // a gone caller cancels the turn: the caller's dispose ends the
  // session — no orphan work on the agent
  const aborted = new Promise<never>((_, reject) => {
    const drop = () => reject(new JudgeUnavailable(`${by}: caller aborted the turn`));
    if (signal?.aborted === true) drop();
    signal?.addEventListener('abort', drop, { once: true });
  });
  let text = '';
  try {
    for (;;) {
      // the silence bound — a turn that reports nothing for stallMs is
      // ended (spec bro-b961a). The window resets on every update, so a
      // long tool call that reports itself is untouched.
      // a window above Node's timer ceiling wraps and fires at once —
      // clamp it: late is honest, instant is a stall watchdog that never
      // waited
      const watchdog =
        stallMs <= 0 ? undefined : stallWatchdog(Math.min(stallMs, MAX_TIMER_MS), by);
      const race: Array<Promise<ActiveSessionMessage>> = [
        // prompt failures surface on the queue itself — classify the
        // rejection through asAuthError the same as a direct throw
        session.nextUpdate().catch(asAuthError),
        aborted,
      ];
      if (watchdog !== undefined) {
        race.push(watchdog.promise);
      }
      let msg: ActiveSessionMessage;
      try {
        msg = await Promise.race(race);
      } finally {
        watchdog?.cancel();
      }
      if (msg.kind === 'stop') {
        traced.flush('ok');
        plane.stop(msg.stopReason, { replyLen: text.length });
        return { stopReason: msg.stopReason, text, response: msg.response };
      }
      plane.update(msg.update);
      traced.sink(msg.update);
      if (msg.update.sessionUpdate === 'agent_message_chunk') {
        const c = msg.update.content;
        if (c.type === 'text') text += c.text;
      }
    }
  } catch (err) {
    traced.flush('error');
    plane.stop(undefined, { error: errMsg(err) });
    throw err;
  } finally {
    // the acp-worker driver exits right after the turn — settle the
    // queued publishes first or the turn's last events die with it
    await plane.drain(drainTimeoutMs);
  }
}

/** A long-lived acp connection — the conductor's warm pool leg (bro-xeozo).
 *  `connect` keeps the child alive across requests: spawn+initialize cost
 *  is paid once per listener, `session/new` per request is the cheap part.
 *  `closed`/`signal` report transport death so callers can respawn. */
export interface AcpPeer {
  ctx: ClientContext;
  /** Aborts when the transport dies — pooled callers respawn on next use. */
  signal: AbortSignal;
  close: () => void;
  tail: () => string;
  /** Per-request cancel options against any deadline (init one is default). */
  req: (deadline?: number) => SendRequestOptions;
  asAuthError: (err: unknown) => never;
  /** The upstream initialize result — protocolVersion is already
   *  v-checked; agentCapabilities/authMethods/agentInfo are what a
   *  brokered transport answers its own downstream initialize with
   *  (spec bro-ymbq1). */
  init: InitializeResponse;
  /** Prompt capabilities negotiated at initialize — `image` gates
   *  whether image content blocks may go on the wire (bro-7izjx).
   *  Optional: external peers built before the field existed are
   *  treated as image-incapable (codeant #558). */
  caps?: { image: boolean };
  /** The link's terminal registry — the agent's shells run as this
   *  process's children, and the serve surface reads their buffers
   *  through it (bro-eua0d). Optional: peers built outside acpOpen
   *  carry no registry. */
  terminals?: AcpTerminals;
  /** The spawned child's pid — the peer's lock-row identity on hosts
   *  whose session plane counts processes (a lane census excludes it:
   *  every session inside the peer is claim-covered, so the peer's
   *  own deduped lock would charge the same sessions twice — spec
   *  bro-x601l). Absent on peers built outside `acpOpen` (test
   *  seams, externally supplied links). */
  pid?: number;
}

/** The client-bound methods a brokered link relays (spec bro-ymbq1):
 *  the SDK's full client-method set plus `mcp/message`, the MCP relay
 *  some agents emit. Every one rides `opts.acp.bridge` — refusals come
 *  back from the real client, never invented here. */
const BRIDGED_METHODS = [
  'session/request_permission',
  'fs/write_text_file',
  'fs/read_text_file',
  'terminal/create',
  'terminal/output',
  'terminal/release',
  'terminal/wait_for_exit',
  'terminal/kill',
  'elicitation/create',
  'mcp/message',
] as const;

/** The client app for a pooled link — deny-permission posture by
 *  default (bro-5hx1.1 §7), announced loudly (bro-mfruo);
 *  `opts.acp.bridge` flips it to passthrough,
 *  forwarding every client-bound call to the delegate. Unbridged links
 *  also register the local terminal registry — a bridged link forwards
 *  terminal/* to the real client instead, so it must not shadow it. */
function pooledClientApp(opts: ProviderWireOpts, terminals: AcpTerminals, by: string) {
  const bridge = opts.acp?.bridge;
  const app = client({ name: 'bro' });
  if (bridge === undefined) {
    return wiredClient(terminals, by);
  }
  for (const m of BRIDGED_METHODS) {
    app.onRequest<Record<string, unknown>, unknown>(
      m,
      p => p as Record<string, unknown>,
      async ctx =>
        // a void-returning client answer still owes the wire a result
        // object — `result` absent is not a legal JSON-RPC response
        (await bridge.request(m, ctx.params, ctx.signal)) ?? {}
    );
  }
  app.onNotification<Record<string, unknown>>(
    'elicitation/complete',
    p => p as Record<string, unknown>,
    ctx => bridge.notify('elicitation/complete', ctx.params)
  );
  return app;
}

/** fs caps advertised with no bridge to serve them — the unbridged app
 *  has no fs handler, so every agent fs call would answer
 *  method-not-found. */
function fsCapsWithoutBridge(opts: ProviderWireOpts): boolean {
  const acp = opts.acp;
  if (acp === undefined || acp.bridge !== undefined) {
    return false;
  }
  const fs = acp.clientCapabilities?.fs;
  return fs?.readTextFile === true || fs?.writeTextFile === true;
}

/** Spawn the acp child and wire its stdio into `app` — the unref'd
 *  process can't pin the host's event loop (server close drains it;
 *  'exit' still fires for the close hook to reap). `spawnError` is a
 *  getter: the 'error' event lands after spawn returns, and the caller
 *  only needs it if the handshake fails. */
function spawnAcpChild(
  app: ReturnType<typeof pooledClientApp>,
  entry: AcpEntry,
  by: string,
  fail: (err: unknown) => never,
  seam?: AcpSeam
): {
  conn: ReturnType<typeof app.connect>;
  child: ChildProcess;
  tail: () => string;
  spawnError: () => string | undefined;
} {
  const argv = [
    ...shellWords(entry.command),
    ...(entry.profile === undefined ? [] : ['--profile', entry.profile]),
  ];
  const bin = argv[0];
  if (bin === undefined) {
    fail(new AcpConfigError(`${by}: acp command is empty`));
  }
  // detached: the child leads its own process group — the pool's close
  // must take the whole group: a backend that forked children holding
  // an account lane frees it only when every descendant dies
  // nosemgrep: AIK_js_shell_injection_child_process -- argv-array child process without shell; command is explicit operator/provider configuration
  const proc = spawn(bin, argv.slice(1), {
    stdio: 'pipe',
    env: acpChildEnv(seam),
    detached: true,
  });
  proc.unref();
  for (const s of proc.stdio) {
    (s as unknown as { unref?: () => void } | null)?.unref?.();
  }
  let spawnError: string | undefined;
  proc.once('error', e => {
    spawnError = e.message;
  });
  const stream = ndJsonStream(
    Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>
  );
  return {
    conn: app.connect(stream),
    child: proc,
    tail: stderrTail(proc),
    spawnError: () => spawnError,
  };
}

export async function acpOpen(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  deadline: number,
  parent?: OtelCtx
): Promise<AcpPeer> {
  const span = otelSpan('acp.open', { 'acp.by': by, 'acp.command': entry.command }, { parent });
  function fail(err: unknown): never {
    span.end({ error: errMsg(err) }, 'error');
    throw err;
  }
  // fs has no local handler — the unbridged app serves only
  // request_permission(deny) + terminal/*(AcpTerminals); advertising it
  // anyway makes every agent fs call answer method-not-found. Terminal
  // is served locally either way, so it never factors here.
  if (fsCapsWithoutBridge(opts)) {
    fail(
      new AcpConfigError(
        `${by}: clientCapabilities advertises fs without acp.bridge — the unbridged link cannot serve it`
      )
    );
  }
  /** Map an init failure onto the availability vocabulary — spawn's
   *  'error' event is async, so a binary that can't exec is only
   *  knowable once the handshake on the dead transport has failed. */
  function openErr(err: unknown): Error {
    if (err instanceof JudgeUnavailable || err instanceof AcpConfigError) {
      return err;
    }
    const spawnErr = spawnError();
    if (spawnErr !== undefined) {
      return new AcpConfigError(`${by}: cannot exec acp command — ${spawnErr}`);
    }
    // a live child that still failed the handshake — dead transport,
    // protocol violation — is an availability fault, same vocabulary
    // withAcp/acpPooledTurn use: JudgeUnavailable, never a raw error
    const stderr = tail();
    const detail = stderr === '' ? '' : ` (${stderr})`;
    return new JudgeUnavailable(`acp ${by} unavailable — ${errMsg(err)}${detail}`);
  }
  const terminals = new AcpTerminals();
  const app = pooledClientApp(opts, terminals, by);
  const peer = seamPeer(opts, by);
  let child: ChildProcess | undefined;
  let tail = (): string => '';
  // spawn's 'error' event is async — the getter reads it whenever the
  // handshake below fails, not at spawn time
  let spawnError = (): string | undefined => undefined;
  let conn: Awaited<ReturnType<typeof app.connect>>;
  if (peer !== undefined) {
    conn = app.connect(peer);
  } else {
    const spawned = spawnAcpChild(app, entry, by, fail, opts.acp);
    conn = spawned.conn;
    child = spawned.child;
    tail = spawned.tail;
    spawnError = spawned.spawnError;
  }
  const close = (): void => {
    conn.close();
    terminals.dispose();
    if (child === undefined) {
      return;
    }
    try {
      // detached at spawn: the child leads its own group — kill the
      // group so descendants it forked (and the lanes they hold) die
      // with it; a group signal miss falls back to the child alone
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  // a dead transport is itself a close: pooled callers only drop their
  // peer refs on abort — without this, terminals the agent spawned (and
  // the child) outlive the dead connection they were created under
  conn.signal.addEventListener('abort', close, { once: true });
  // the pool's teardown signal: a close here rejects the pending init
  // below, which releases the ref'd deadline timer — a half-open link
  // can no longer pin the event loop past serve shutdown
  const cancel = opts.acp?.signal;
  if (cancel?.aborted === true) {
    close();
    fail(new JudgeUnavailable(`${by}: acp open cancelled`));
  }
  cancel?.addEventListener('abort', close, { once: true });
  try {
    const { asAuthError, req, caps, init } = await withDeadline(deadline, () =>
      acpInit(conn.agent, by, deadline, opts.acp?.clientCapabilities)
    );
    span.end({ 'acp.pid': child?.pid ?? 0 });
    return {
      ctx: conn.agent,
      signal: conn.signal,
      close,
      tail,
      req,
      asAuthError,
      caps,
      init,
      terminals,
      pid: child?.pid,
    };
  } catch (err) {
    close();
    fail(openErr(err));
  }
}

/** Flatten a select config option's (possibly grouped) leaf entries. */
function selectLeaves(opt: SessionConfigOption): { name: string; value: string }[] {
  if (opt.type !== 'select') return [];
  return opt.options.flatMap(o => ('options' in o ? o.options : [o]));
}

/** Resolve a caller's model name against the agent's advertised select
 *  options: `<provider>/` prefixes strip, exact value/name wins, a unique
 *  `<id>-` prefix match resolves family shorthand — anything else is a
 *  loud config error naming the catalog, never a silent fallback. */
function resolveModelPin(
  want: string,
  configOptions: SessionConfigOption[],
  by: string
): string | undefined {
  const opt = modelSelect(configOptions);
  if (opt === undefined) {
    return undefined; // no catalog to resolve against — the session check decides
  }
  const leaves = selectLeaves(opt);
  const bare = providerBare(want);
  const exact = leaves.find(o => o.value === bare || o.name.toLowerCase() === bare.toLowerCase());
  if (exact !== undefined) return exact.value;
  const prefixed = leaves.filter(o => o.value.startsWith(`${bare}-`));
  if (prefixed.length === 1) return prefixed[0]!.value;
  if (prefixed.length > 1) {
    throw new AcpConfigError(
      `${by}: model '${want}' is ambiguous — the agent offers ` +
        prefixed.map(o => o.value).join(', ')
    );
  }
  return undefined;
}

/** `<base>-<level>` composite pin — <level> names a thought_level leaf,
 *  never a model id (devin's swe-2 family maps -medium/-high/-max onto
 *  the thinking dimension — 'swe-2-max' is model swe-2-high + level
 *  max, never its own catalog id). Sets model + level when the pair
 *  differs from what the session already serves; returns the asked id
 *  when the catalog admits <base>, undefined otherwise. */
async function applyCompositeLevel(
  ctx: ClientContext,
  sessionId: string,
  modelOpt: SessionConfigOption,
  configOptions: SessionConfigOption[],
  bare: string,
  by: string,
  req: () => SendRequestOptions
): Promise<string | undefined> {
  const thought = configOptions.find(o => o.category === 'thought_level');
  const dash = bare.lastIndexOf('-');
  const level = dash > 0 ? bare.slice(dash + 1) : '';
  const baseResolved =
    thought !== undefined && dash > 0 && selectLeaves(thought).some(o => o.value === level)
      ? resolveModelPin(bare.slice(0, dash), configOptions, by)
      : undefined;
  if (thought === undefined || baseResolved === undefined) {
    return undefined;
  }
  if (modelOpt.currentValue !== baseResolved || thought.currentValue !== level) {
    await applyOption(ctx, sessionId, modelOpt, baseResolved, by, req);
    await applyOption(ctx, sessionId, thought, level, by, req);
  }
  return bare; // the asked id names this exact (model, level) pair
}

/** Resolve a wanted pin against a live session — a verbatim currentValue
 *  match (a spawn-level `model[<size>]` pin), an exact catalog value (the
 *  raw id first, then the base), a unique family prefix, a composite
 *  `<base>-<level>` (thought_level leaf), or a spawn-level pin the
 *  session reports stripped. Returns the provenance label (the asked id
 *  when it names the (model, level) pair exactly). */
async function resolveTurnModel(
  ctx: ClientContext,
  sessionId: string,
  configOptions: SessionConfigOption[],
  want: string | undefined,
  configuredLabel: string | undefined,
  by: string,
  req: () => SendRequestOptions
): Promise<string> {
  const modelOpt = modelSelect(configOptions);
  const asked = want === undefined ? undefined : modelBase(want);
  // an asked `model[<size>]` the session already reports verbatim is
  // the provider command's spawn-level pin — normalizing to the base
  // and re-pinning would silently drop the opt-in. The agent's own id
  // may carry a namespace the ask aliases away — compare both spellings.
  if (want !== undefined && asked !== want) {
    const cur = modelOpt?.currentValue;
    if (cur === want || cur === providerBare(want)) {
      return cur;
    }
  }
  // the raw id tries the catalog first — an agent may advertise
  // `model[1m]` as its own option value — then the base id (a
  // `[<size>]` suffix is a client-side opt-in, bro-0g2l3)
  let resolved: string | undefined;
  if (want !== undefined) {
    resolved =
      resolveModelPin(want, configOptions, by) ??
      (asked === want ? undefined : resolveModelPin(modelBase(want), configOptions, by));
  }
  if (asked === undefined || resolved !== undefined || modelOpt === undefined) {
    // direct path — or a tool-less backend (no model option): the
    // reported label is the configured pin, never the ask
    return converseModel(ctx, sessionId, configOptions, by, resolved, configuredLabel, req);
  }
  // the agent advertises a catalog that doesn't contain the ask.
  // Two honest ways it can still be served:
  //  - composite variant: `<base>-<level>` where <level> is a leaf of
  //    the agent's thought_level option
  //  - spawn-level pin: the provider command's --model already set
  //    state the session reports back verbatim
  const bare = providerBare(asked);
  const composite = await applyCompositeLevel(
    ctx,
    sessionId,
    modelOpt,
    configOptions,
    bare,
    by,
    req
  );
  if (composite !== undefined) {
    return composite;
  }
  // the session reports its running pin verbatim — a spawn-level
  // `model[<size>]` opt-in still serves the asked base id
  const cur = modelOpt?.currentValue;
  const served = typeof cur === 'string' ? modelBase(cur) : cur;
  if (served !== bare) {
    throw new AcpUnknownModelError(
      `${by}: model '${want}' is not in the agent's catalog and the session serves ` +
        `'${typeof cur === 'string' ? cur : 'unknown'}' — pick a catalog id or pin ` +
        `the model in the provider command`
    );
  }
  return bare;
}

export interface PooledTurnOpts {
  /** Session updates sink — default drops them (the conductor parses). */
  onUpdate?: (update: SessionUpdate) => void;
  signal?: AbortSignal;
  by?: string;
  /** The API caller's `model` field — outranks the configured pin. */
  requestModel?: string;
  /** Parent span context — nests `acp.turn` under the caller's trace. */
  parent?: OtelCtx;
  /** A verbatim client `session/new` request — the brokered transport
   *  (spec bro-ymbq1) passes the downstream client's cwd/mcpServers/
   *  _meta through instead of the synthesized {cwd, mcpServers:[]}. */
  sessionRequest?: NewSessionRequest;
  /** The dead-loop guard (spec bro-b961a) — the conversation scope this
   *  session belongs to and the peer behind it. Absent = the caller
   *  does not attribute its sessions (a one-shot flow opens one). */
  guard?: AcpGuardCtx;
  /** The silence bound for the turn, ms — a turn that produces no
   *  `session/update` for this long is ended (spec bro-b961a). 0 = off. */
  stallMs?: number;
  /** Fires the moment `session/new` is accepted — the caller's spend
   *  accounting boundary: a failure before this point opened nothing
   *  (its charge is refundable); a failure after it was paid for
   *  (spec bro-ezboq). */
  onSessionOpened?: () => void;
}

/** One conversational turn on an already-open acp link — session/new,
 *  model pin, prompt pump, session dispose. The link itself survives. */
export async function acpPooledTurn(
  peer: AcpPeer,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  prompt: string | ContentBlock[],
  deadline: number,
  turn: PooledTurnOpts = {}
): Promise<{ stopReason: StopReason; text: string; model: string }> {
  const ctx = peer.ctx;
  const req = () => peer.req(deadline);
  const by = turn.by ?? 'conductor';
  const span = otelSpan(
    'acp.turn',
    { 'acp.by': by, 'acp.requested_model': turn.requestModel ?? '' },
    { parent: turn.parent }
  );
  let ended = false;
  const end = (a: Record<string, string | number | boolean>, status?: 'ok' | 'error'): void => {
    if (ended) return;
    ended = true;
    span.end(a, status);
  };
  try {
    const sessSpan = otelSpan('acp.session', { 'acp.by': by }, { parent: span.ctx });
    const { session, charge } = await acpSessionOpen(
      ctx,
      opts,
      peer.asAuthError,
      req,
      turn.sessionRequest,
      turn.guard
    );
    const endSession = (a: Record<string, string | number | boolean> = {}): void =>
      sessSpan.end({ 'acp.session_id': session.sessionId, ...a });
    try {
      const configOptions = session.newSessionResponse.configOptions ?? [];
      const model = await resolveTurnModel(
        ctx,
        session.sessionId,
        configOptions,
        turn.requestModel ?? opts.model ?? entry.model,
        // a request pin cannot be honored under a tool-less backend —
        // the reported label is the configured pin, never the ask
        opts.model ?? entry.model,
        by,
        req
      );
      const r = await pumpTurn(
        session,
        prompt,
        turn.onUpdate ?? (() => {}),
        peer.asAuthError,
        req,
        turn.signal,
        by,
        sessSpan.ctx,
        opts.acp?.cwd,
        3_000,
        turn.stallMs,
        opts.provider,
        model
      );
      // the turn answered — the session's own charge settles (spec
      // bro-b961a); a failed turn leaves it counted as abandoned
      charge?.resolve();
      endSession();
      end({
        'acp.session_id': session.sessionId,
        'acp.model': model,
        'acp.stop_reason': r.stopReason,
        'acp.reply_len': r.text.length,
      });
      return { ...r, model };
    } catch (err) {
      endSession({ error: errMsg(err) });
      end({ 'acp.session_id': session.sessionId, error: errMsg(err) }, 'error');
      throw err;
    } finally {
      session.dispose();
    }
  } catch (err) {
    // the pooled link skips withAcp's error mapping — same contract here:
    // config problems stay config, everything else is availability
    end({ error: errMsg(err) }, 'error');
    if (err instanceof AcpDeadLoopError) {
      // the refusal cost no session — a peer refusal breaks the peer
      breakPeer(err, peer);
      throw err;
    }
    if (err instanceof AcpCooldownError) {
      // the refusal cost no session (spec bro-i6811) — and the peer is
      // fine: the LANE is cooling down, not the transport. Nothing is
      // broken and nothing is charged.
      throw err;
    }
    // a stalled or failed turn counts against the peer the same — over
    // budget the loop lives in the child: kill it BEFORE the failure
    // surfaces, or further requests keep opening sessions on it
    guardFail(turn.guard, peer);
    if (err instanceof JudgeUnavailable || err instanceof AcpConfigError) {
      throw err;
    }
    const tail = peer.tail();
    throw new JudgeUnavailable(
      `acp ${by} unavailable — ${errMsg(err)}${tail === '' ? '' : ` (${tail})`}`,
      { cause: err }
    );
  }
}

/** A session kept alive across turns — the conductor's Messages-API
 *  reuse leg (bro-whn25). The caller owns `dispose()` — a failed turn,
 *  an eviction, or peer death all end the session's cacheability, and
 *  the caller drops it from any reuse map. */
export interface AcpRetainedSession {
  sessionId: string;
  /** The verbatim `session/new` response — a brokered transport answers
   *  its downstream session/new with it (modes, configOptions, meta). */
  newSessionResponse: NewSessionResponse;
  /** One more user turn on the live session — the pooled pump minus
   *  session/new+dispose. A differing requestModel re-pins on the
   *  live session's config options. `response` is the verbatim
   *  PromptResponse the wire answered — the brokered transport returns
   *  it downstream untouched. */
  prompt(
    prompt: string | ContentBlock[],
    deadline: number,
    turn?: PooledTurnOpts
  ): Promise<{ stopReason: StopReason; text: string; model: string; response: PromptResponse }>;
  /** Re-resolve a request model on the live session without a turn —
   *  a resend that pins a different model still owns the session. */
  repin(requestModel: string, deadline: number): Promise<string>;
  dispose(): void;
}

/** session/new WITHOUT the per-request dispose — the model pin is
 *  resolved at open and re-resolvable per prompt. Error surface is
 *  acpPooledTurn's: config stays config, everything else is a
 *  JudgeUnavailable naming the backend. */
export async function acpSessionRetain(
  peer: AcpPeer,
  entry: AcpEntry,
  opts: ProviderWireOpts,
  deadline: number,
  turn: PooledTurnOpts = {}
): Promise<AcpRetainedSession> {
  const ctx = peer.ctx;
  const req = () => peer.req(deadline);
  const by = turn.by ?? 'conductor';
  const span = otelSpan(
    'acp.session.retain',
    { 'acp.by': by, 'acp.requested_model': turn.requestModel ?? '' },
    { parent: turn.parent }
  );
  try {
    const { session, charge } = await acpSessionOpen(
      ctx,
      opts,
      peer.asAuthError,
      req,
      turn.sessionRequest,
      turn.guard
    );
    // the open was accepted — anything that fails past this point
    // already cost the provider a session (spec bro-ezboq)
    turn.onSessionOpened?.();
    const configOptions = session.newSessionResponse.configOptions ?? [];
    const base = opts.model ?? entry.model;
    // the RAW requested id (possibly a composite like 'swe-2-max') —
    // prompt() compares raw-to-raw so a resubmitted request id doesn't
    // re-pin a model the open already resolved
    const requested = turn.requestModel ?? base;
    let model: string;
    try {
      model = await resolveTurnModel(
        ctx,
        session.sessionId,
        configOptions,
        requested,
        base,
        by,
        req
      );
    } catch (err) {
      // the session opened but can't run the pin — it is not
      // cacheable, and no caller ever sees the handle to dispose it
      try {
        session.dispose();
      } catch {
        // already gone — the drop is the point
      }
      throw err;
    }
    // what the session currently RUNS — a mid-conversation re-pin moves
    // the cursor so the same new pin isn't applied twice
    let curReq = requested;
    let curModel = model;
    span.end({ 'acp.session_id': session.sessionId, 'acp.model': model });
    // dispose is idempotent — the prompt failure path already drops the
    // handle, and the cache caller drops it again on eviction; a second
    // cancel on a dead session is a no-op, not an error
    let disposed = false;
    const dispose = () => {
      if (disposed) {
        return;
      }
      disposed = true;
      session.dispose();
    };
    /** The shared wire classification: config stays config (a refused
     *  pin names the caller's mistake); everything else is a
     *  JudgeUnavailable naming the backend and the last transport
     *  lines. */
    const classifyWire = (err: unknown): Error => {
      if (
        err instanceof JudgeUnavailable ||
        err instanceof AcpConfigError ||
        err instanceof AcpDeadLoopError ||
        err instanceof AcpCooldownError
      ) {
        return err;
      }
      const tail = peer.tail();
      const detail = tail === '' ? '' : ` (${tail})`;
      return new JudgeUnavailable(`acp ${by} unavailable — ${errMsg(err)}${detail}`, {
        cause: err,
      });
    };
    /** Resolve a request pin on the live session and move the cursor —
     *  shared by prompt() and repin(); a refused pin surfaces config
     *  and keeps the session, a dead wire disposes + goes unavailable. */
    const applyPin = async (want: string | undefined, dl: number): Promise<string> => {
      try {
        const m = await resolveTurnModel(
          ctx,
          session.sessionId,
          configOptions,
          want,
          base,
          by,
          () => peer.req(dl)
        );
        curReq = want;
        curModel = m;
        return m;
      } catch (err) {
        const classified = classifyWire(err);
        if (!(classified instanceof JudgeUnavailable)) {
          throw classified;
        }
        try {
          dispose();
        } catch {
          // already gone — the drop is the point
        }
        throw classified;
      }
    };
    return {
      sessionId: session.sessionId,
      newSessionResponse: session.newSessionResponse,
      prompt: async (prompt, dl, t = {}) => {
        try {
          const r2 = () => peer.req(dl);
          const want = t.requestModel ?? curReq;
          const effective = want === curReq ? curModel : await applyPin(want, dl);
          const r = await pumpTurn(
            session,
            prompt,
            t.onUpdate ?? (() => {}),
            peer.asAuthError,
            r2,
            t.signal,
            by,
            t.parent,
            undefined,
            undefined,
            t.stallMs ?? turn.stallMs,
            opts.provider,
            effective
          );
          // the session opened once — its own charge settles on the
          // first turn that answers. resolve() is idempotent: a later
          // prompt must not decrement another session's charge (spec
          // bro-b961a)
          charge?.resolve();
          return { ...r, model: effective };
        } catch (err) {
          // a failed turn leaves the session's context in doubt — the
          // session is dead weight; the caller evicts its cache entry
          // but the acp-side handle is dropped here and now
          try {
            dispose();
          } catch {
            // already gone — the drop is the point
          }
          if (err instanceof AcpDeadLoopError) {
            breakPeer(err, peer);
          } else if (err instanceof AcpCooldownError) {
            // the lane is cooling down (spec bro-i6811) — the peer is
            // healthy and no session was opened, so nothing is broken
            // and no churn is charged
          } else {
            // the peer's churn may now be systemic — kill it and name it
            guardFail(turn.guard, peer);
          }
          throw classifyWire(err);
        }
      },
      repin: (requestModel, dl) =>
        requestModel === curReq ? Promise.resolve(curModel) : applyPin(requestModel, dl),
      dispose,
    };
  } catch (err) {
    span.end({ error: errMsg(err) }, 'error');
    if (err instanceof AcpDeadLoopError) {
      // the refusal cost no session — a peer refusal breaks the peer
      breakPeer(err, peer);
      throw err;
    }
    if (err instanceof AcpCooldownError) {
      // the refusal cost no session (spec bro-i6811) — the lane is
      // cooling down, the peer is fine: nothing is broken, nothing is
      // charged, and the refusal reaches the caller as itself
      throw err;
    }
    // the peer's churn may now be systemic — a failed retain still
    // counts against it (the open was measured): kill it and name it
    guardFail(turn.guard, peer);
    if (err instanceof JudgeUnavailable || err instanceof AcpConfigError) {
      throw err;
    }
    const tail = peer.tail();
    const detail = tail === '' ? '' : ` (${tail})`;
    throw new JudgeUnavailable(`acp ${by} unavailable — ${errMsg(err)}${detail}`, {
      cause: err,
    });
  }
}

/** The typed reply contract — the agent's message text IS the
 *  `{answers: {…}}` payload (a jev-family model speaks it natively).
 *  Strict JSON: a fenced or prosaic reply is drift, fail-open. */
function typedReply(text: string, by: string): { answers: unknown; model?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new JudgeUnavailable(`${by} (acp) returned a non-JSON reply — not a typed answer`);
  }
  const body = objOr(parsed);
  if (typeof body.answers !== 'object' || body.answers === null) {
    throw new JudgeUnavailable(`${by} (acp) returned no answers map`);
  }
  return {
    answers: body.answers,
    model: typeof body.model === 'string' ? body.model : undefined,
  };
}

/** The typed contract as prompt preamble — an ACP session is a chat
 *  surface, so unlike the systemone HTTP endpoint the wire format isn't
 *  baked in; the body alone gets answered as an agent task (the model
 *  even ran tools in dogfooding). The preamble states the shapes
 *  mapAnswer validates — field names are the wire's, not aliases. */
const TYPED_PREAMBLE = [
  `You are a ${JUDGE_PROMPT_MARK}. The user message below is a JSON body {state, questions}.`,
  'Reply with STRICT JSON only — no prose, no markdown fences:',
  '{"answers": {"<question-id>": <answer>, ...}}',
  'Answer shape per question type — copy the question\'s "type":',
  '- "noul":   {"type":"noul","noul":<0..1 probability the answer is yes>}',
  '- "choice": {"type":"choice","choice":"<one criteria key>","probabilities":{"<key>":<p>, ...}}',
  '- "score":  {"type":"score","score":<0..N-1 probability-weighted level>,"probabilities":{"<level index>":<p>, ...}}',
  'Add "confidence": <0..1> to every answer. Answer EVERY question id exactly once.',
  'BODY:',
].join('\n');

/** The typed call surface for an `acp` entry on a systemone-family
 *  model — `{state, questions}` in, typed judgments out. */
export function acpCall(by: string, entry: AcpEntry, opts: ProviderWireOpts = {}): ProviderCall {
  return async (
    state: unknown,
    questions: Record<string, JudgeQuestion>,
    deadline: number
  ): Promise<DecideResult> => {
    const started = Date.now();
    const reply = await acpRoundTrip(
      by,
      entry,
      opts,
      `${TYPED_PREAMBLE}\n${JSON.stringify({ state, questions })}`,
      deadline
    );
    const body = typedReply(reply.text, by);
    return {
      answers: mapTypedAnswers(body.answers, questions, by, `${by} (acp)`),
      model: body.model ?? reply.model,
      latencyMs: Date.now() - started,
      usage: reply.usage,
      // the chain owns thresholding — a raw backend reports none
      lowConfidence: [],
    };
  };
}

/** The raw prose surface for an `acp` entry on a general model — the
 *  rendered prompt in, the agent's message text out; parsing and the
 *  uncalibrated stamp are the consumer's (the judge's proseDecide). */
export function acpChat(by: string, entry: AcpEntry, opts: ProviderWireOpts = {}): ProviderChat {
  return async (prompt, deadline): Promise<ProviderChatResult> => {
    const reply = await acpRoundTrip(by, entry, opts, prompt, deadline);
    return { content: reply.text, model: reply.model, usage: reply.usage };
  };
}

/** Shell-quote for the profile render — `command` is a trusted config
 *  string (sh -c'd inside the driver), and the profile lands on it as a
 *  separate `--profile <value>` (spec bro-5hx1.1: the field exists so
 *  operators don't hand-edit profile variants into `command`). */
const shQ = (s: string): string => `'${s.replaceAll("'", String.raw`'\''`)}'`;

/** The spawn surface — argv for `bro acp-worker` (spec bro-5hx1.1).
 *  Rendered fully at spawn time so the worker never re-reads config;
 *  `broBin` is the resolver's PATH-first `['bro']` or the
 *  `npx -y @broject/bro@0` fallback. `opts` carries the EFFECTIVE
 *  values — model/autoApprove already resolved through the spawn →
 *  profile → entry ladder (entry fields are the final fallback, so a
 *  bare call still lands the configured values). The backend appends
 *  the prepared prompt file as the LAST element — the SpawnWorker
 *  argv contract — and never string-concats this into `sh -c`: a
 *  model value carrying shell metachars must not escape its argv
 *  slot. */
export function acpWorkerArgv(
  broBin: string[],
  entry: AcpEntry,
  opts: { model?: string; autoApprove?: boolean } = {}
): string[] {
  const command =
    entry.profile === undefined
      ? entry.command
      : `${entry.command} --profile ${shQ(entry.profile)}`;
  const argv = [...broBin, 'acp-worker', '--command', command];
  const model = opts.model ?? entry.model;
  if (model !== undefined) {
    argv.push('--model', model);
  }
  if (opts.autoApprove ?? entry.autoApprove) {
    argv.push('--auto-approve');
  }
  // sessionRm never rides the worker argv — the template renders at
  // PR settlement via settleAcpSessions (spec bro-5qsnr)
  return argv;
}

/** The 'auto' capability resolves on the served model: systemone-family
 *  → typed `call`; anything else (or no pin at all — an unpinned model
 *  can never be trusted typed) → prose `chat`. */
export function acpClient(
  by: string,
  entry: AcpEntry,
  opts: ProviderWireOpts = {}
): ProviderClient {
  return isSystemoneFamily(opts.model ?? entry.model)
    ? { call: acpCall(by, entry, opts) }
    : { chat: acpChat(by, entry, opts) };
}
