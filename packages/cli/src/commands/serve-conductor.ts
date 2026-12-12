/** Conductor (spec bro-xeozo) — `/v1/*` answers from a configured
 * `providers.<name>` acp entry instead of an HTTP upstream. The model
 * is an agent: `devin acp` carries claude-class models through the
 * operator's existing devin auth — no Anthropic key in the loop.
 *
 *   BRO_PROVIDER_BACKEND=<name>   providers.<name> entry — must be
 *                                 `type: "acp"` (cli entries can't
 *                                 stream a session). Set = conductor;
 *                                 unset = the byte proxy keeps /v1.
 *   BRO_PROVIDER_MODEL=<id>       optional pin — wins over entry.model;
 *                                 the client's requested id is never
 *                                 trusted (provenance maps to served).
 *   BRO_PROVIDER_CATALOG=<name>   optional providers.<name> entry whose
 *                                 catalog answers GET /v1/models
 *                                 instead of the backend's — for
 *                                 tool-less backends (a summarizer
 *                                 advertises no model option) the
 *                                 catalog is what clients may pick.
 *                                 Any provider kind works (spec
 *                                 bro-wxfls).
 *   BRO_PROVIDER_TIMEOUT_MS       per-call deadline (default 120000).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import type { AgentApp, SessionUpdate } from '@agentclientprotocol/sdk/unstable';
import type { ProviderEntry, ServeLaneLimits } from '@broject/core';
import {
  admitProviderSlotAsync,
  admitSessionStartAsync,
  countSessionReservations,
  estimateTokens,
  isIntegerIndexKey,
  type LaneRateGate,
  LockTimeout,
  laneGateTake,
  loadConfig,
  MAX_TIMER_MS,
  type ProviderCapLane,
  planesStartingSessions,
  providerCapCensus,
  providerCapHeldRefusal,
  providerSlotsDir,
  providerSlotsKind,
  releaseSessionStart,
  reserveSessionStart,
  type SessionPlane,
  type SessionStartAdmission,
  SpawnError,
  sessionCapHeldRefusal,
  sessionCapViews,
  sessionStartCensusDir,
  stateCommonDir,
} from '@broject/core';
import type {
  AcpContentBlock,
  AcpGuardCtx,
  AcpPeer,
  AcpRetainedSession,
  AcpTerminals,
  OtelCtx,
  PooledTurnOpts,
  ProviderWireOpts,
  Toolish,
} from '@broject/providers';
import {
  ACP_COOLDOWN_DEFAULT_MS,
  AcpCooldownError,
  AcpDeadLoopError,
  AcpDeadLoopGuard,
  AcpLaneCooldown,
  AcpUnknownModelError,
  acpOpen,
  acpPooledTurn,
  acpSessionRetain,
  armWallFromError,
  otelEvent,
  otelJournal,
  otelJournalPath,
  otelParent,
  otelSpan,
  toolPayload,
} from '@broject/providers';
import { peerAttrs } from './peer.ts';
import { type CatalogModel, catalogModels } from './providers.ts';
import { clientCall, OPEN_CONTRACT, type ToolContract } from './serve-conductor-bridge.ts';
import { type ClientTool, clientTools } from './serve-conductor-tools.ts';
import { forwardBody, type ProviderConfig, providerConfig } from './serve-provider.ts';
import { resolveSurface, SURFACE_ENDPOINTS, surfaceAddress } from './serve-surfaces.ts';
import { conductorSessionRefusal, pendingOpensBeyondClaim } from './session-cap.ts';

type AcpEntry = Extract<ProviderEntry, { type: 'acp' }>;

/** One PUBLIC route — the name a client asks for, and the ENTRY it
 *  reaches. A route is the first segment of a requested model id; the
 *  entry is the private config name of the provider's configuration.
 *  The two are separate things: the route names a DESTINATION, the
 *  entry names a CONFIGURATION (spec bro-jxw7p). */
export interface RouteBinding {
  /** The route name — the first segment of a requested model id. */
  name: string;
  /** The ENTRY key — the private config name this route reaches. */
  entry: string;
  /** The route was DECLARED by the operator. The default lane's own key
   *  is routable without a declaration — so a declared alias takes over
   *  the advertisement and the implicit key never does. */
  declared: boolean;
}

export interface ConductorConfig {
  backend: string;
  entry: AcpEntry;
  /** The OTHER acp entries the gateway exposes — ENTRY key → entry. A
   *  request whose model carries one of their ROUTES routes there, so
   *  one listener serves every provider's models. */
  providers?: Record<string, AcpEntry>;
  /** The PUBLIC routes the gateway answers to, in order — the default
   *  lane's own key first, then the declared routes. Several routes may
   *  name one entry: that entry keeps ONE lane (one agent, one set of
   *  conversations) under every name it answers to. */
  routes?: RouteBinding[];
  /** The /v1/models source — defaults to the backend itself; a
   *  BRO_PROVIDER_CATALOG pin points at a different providers entry
   *  (a tool-less backend advertises nothing, the catalog still can). */
  catalog?: { name: string; entry: ProviderEntry };
  model?: string;
  cwd: string;
  /** The session-workspace pin (spec bro-sx4hr) — `serve.acpCwd` /
   *  `BRO_PROVIDER_ACP_CWD` names the cwd ACP sessions anchor at when
   *  the listener has no repo root of its own (the host gateway). Only
   *  the host listener consumes it — repo-scoped serve anchors at the
   *  repo root regardless. */
  acpCwd?: string;
  timeoutMs: number;
  /** SSE ping cadence while a streamed turn is open — claude's read
   *  timeout is the real constraint on slow acp turns. */
  keepaliveMs?: number;
  /** The fast lane (spec bro-6asnu) — classifier-shaped calls
   *  byte-forward to the direct upstream instead of paying
   *  session/new. Absent when the lane is disabled or no upstream
   *  key is configured. */
  fast?: FastLane;
  /** Set when FAST_LANE=off|0|false or serve.fastLane:false killed the
   *  lane — a disabled lane is intentional routing, not a missing
   *  upstream key, so `unrouted` must not claim one. */
  fastDisabled?: boolean;
  /** The `agents.<kind>` bags — the session cap's knobs (spec
   *  bro-bww9v). Read once at startup: the cap is a policy, not a
   *  per-request config reload. */
  agents: Record<string, Record<string, unknown>>;
  /** `fleet.providerCaps` — the account-wide lane caps (spec
   *  bro-x601l), keyed by providers entry name. The conductor judges
   *  its own lane's cap before a session opens, on the census the
   *  entry's command resolves. Read once at startup like `agents`. */
  providerCaps?: Record<string, number>;
  /** The per-entry quota budgets (spec bro-ezboq) — `serve.limits`
   *  keyed by lane entry. Absent/empty ⇒ every lane ungated. */
  limits?: Record<string, ServeLaneLimits>;
  /** Maximum live ACP children owned by this rig. 0 disables the wall. */
  rigChildCap?: number;
  /** The dead-loop budgets (spec bro-b961a) — sessions opened and not
   *  completed, per conversation (maxOpens) and per peer
   *  (maxAbandoned). Absent = the defaults. */
  acpMaxOpens?: number;
  acpMaxAbandoned?: number;
  /** The silence bound per turn, ms — a turn that produces no
   *  `session/update` for this long is ended. 0 disables the watchdog. */
  acpStallMs?: number;
  /** The provider wall's cooldown (spec bro-i6811) — how long a lane
   *  stays closed after the account refused a request. 0 disables the
   *  cooldown (the lane spawns through walls as before). */
  acpCooldownMs?: number;
  /** The lane's wall cooldown — SHARED between the surfaces that ride
   *  the same account: the conductor's default lane and the brokered
   *  transport (/api/v1/acp). A wall that closed one must close the
   *  other, or the retry storm simply moves to the other surface. */
  cooldown?: AcpLaneCooldown;
  /** The idle window — the pooled peer is released after it (spec
   *  bro-7ira8). 0 disables the release; the /api/v1/acp transport keeps
   *  its peer (the client owns that conversation's lifetime). */
  idleReleaseMs?: number;
}

/** The fast lane — the byte proxy's upstream pair plus the routing
 *  knobs: `model` rewrites the forwarded body when the client names
 *  a conductor-only id (devin/swe-2-max), `maxTokens` is the
 *  classifier shape's output cap. */
export interface FastLane extends ProviderConfig {
  model?: string;
  maxTokens: number;
}

/** The routes a config answers to — the config's own table, or the
 *  ARRAY form's implicit one: every exposed entry under its own name,
 *  the default lane under its own key. A config that declares no routes
 *  behaves exactly as it did before the route table existed. */
export function routeBindings(cfg: ConductorConfig): RouteBinding[] {
  if (cfg.routes !== undefined) return cfg.routes;
  return [
    { name: cfg.backend, entry: cfg.backend, declared: false },
    ...Object.keys(cfg.providers ?? {}).map(entry => ({
      name: entry,
      entry,
      declared: true,
    })),
  ];
}

/** A positive-int env pin, else the fallback — 0, negative and NaN are
 *  not pins (a zero deadline is a hang, not a deadline). */
function positiveEnvInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = Number(env[key]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** A whole-number env pin, else the fallback — a budget is a COUNT, and
 *  a fractional one is not a count (0.5 would refuse the first open). */
function positiveIntEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : fallback;
}

/** The idle window (spec bro-7ira8) — the env pin wins over the file,
 *  and 0 is a deliberate "keep the peer". A fractional value is not a
 *  window; a window above the timer ceiling is clamped (late, not
 *  instant). */
function idleWindow(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.BRO_PROVIDER_IDLE_RELEASE_MS?.trim();
  if (raw === undefined || raw === '') {
    return Math.min(fallback, MAX_TIMER_MS);
  }
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0
    ? Math.min(num, MAX_TIMER_MS)
    : Math.min(fallback, MAX_TIMER_MS);
}

/** The silence bound (spec bro-b961a) — the env pin wins over the file,
 *  and 0 is a deliberate "off". A negative or fractional value is not a
 *  window at all, so the fallback wins (a fractional 0.5 must not floor
 *  into 0 and silently switch the watchdog OFF). A window above the
 *  timer ceiling is clamped — late, not instant (the watchdog would
 *  fire at once on a wrapped delay). */
function stallWindow(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.BRO_PROVIDER_ACP_STALL_MS?.trim();
  if (raw === undefined || raw === '') {
    return Math.min(fallback, MAX_TIMER_MS);
  }
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0
    ? Math.min(num, MAX_TIMER_MS)
    : Math.min(fallback, MAX_TIMER_MS);
}

/** The provider wall's cooldown (spec bro-i6811) — the env pin wins
 * over the file, and 0 is a deliberate "off" (the lane spawns through
 * walls as before). A negative or fractional value is not a window at
 * all, so the fallback wins — a fractional 0.5 must not floor into 0
 * and silently switch the cooldown OFF. */
function cooldownWindow(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.BRO_PROVIDER_ACP_COOLDOWN_MS?.trim();
  if (raw === undefined || raw === '') {
    return Math.min(fallback, MAX_TIMER_MS);
  }
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0
    ? Math.min(num, MAX_TIMER_MS)
    : Math.min(fallback, MAX_TIMER_MS);
}

/** The session-workspace pin (spec bro-sx4hr) — a path string, so only
 *  a non-empty value counts; the env pin wins over the file like every
 *  other serve knob. The pin lands in `session/new`'s cwd, which ACP
 *  requires absolute — a relative value resolves against the listener's
 *  working directory rather than reaching the wire relative. */
function acpCwdPin(env: NodeJS.ProcessEnv, configured: string | undefined): string | undefined {
  const raw = env.BRO_PROVIDER_ACP_CWD?.trim() || configured?.trim();
  if (raw === undefined || raw === '') return undefined;
  return resolve(raw);
}

/** The backend pin — env wins over the repo's serve.backend. Absent or
 *  blank means no conductor: the byte proxy keeps /v1. */
function resolveBackend(
  env: NodeJS.ProcessEnv,
  configured: string | undefined
): string | undefined {
  const backend = env.BRO_PROVIDER_BACKEND?.trim() || configured?.trim();
  return backend === undefined || backend === '' ? undefined : backend;
}

/** The backend's acp entry — a name no registry knows is a loud startup
 *  error naming what IS configured, never a silent fall back to the byte
 *  proxy; a non-acp entry is a loud error too (cli entries spawn once,
 *  they don't converse). */
function requireAcpEntry(backend: string, providers: Record<string, ProviderEntry>): AcpEntry {
  const entry = providers[backend];
  if (entry === undefined) {
    throw new Error(
      `provider backend '${backend}' (BRO_PROVIDER_BACKEND or serve.backend) — ` +
        `providers.${backend} is not configured ` +
        `(configured: ${Object.keys(providers).join(', ') || 'none'})`
    );
  }
  if (entry.type !== 'acp') {
    throw new Error(
      `providers.${backend} is type '${entry.type}' — the conductor needs an 'acp' entry ` +
        `(session-grade wire; cli entries spawn once, they don't converse)`
    );
  }
  return entry;
}

/** A served provider's NAME is a model prefix — the first path segment
 *  of the id a client asks for. The router reads that segment, so a
 *  name carrying a slash can never be matched: the lane would be
 *  advertised and unreachable. A name that cannot be routed is a
 *  loud config error, never a silent drop. */
function requireLaneName(name: string): string {
  if (name.includes('/')) {
    throw new Error(
      `provider '${name}' — a served provider name is a model prefix and cannot contain '/'`
    );
  }
  // a numeric index keeps no declared order — the JSON object's own
  // iteration puts it ahead of its siblings, so "the first declared
  // route" would name a different lane than the operator wrote
  if (isIntegerIndexKey(name)) {
    throw new Error(
      `provider '${name}' — a served provider name cannot be a numeric index ` +
        `(it would lose its declared order)`
    );
  }
  return name;
}

/** The model pin — env wins over the entry's own model; the client's
 *  requested id is never trusted (provenance maps to served). */
function resolveModel(env: NodeJS.ProcessEnv, entry: AcpEntry): string | undefined {
  const model = env.BRO_PROVIDER_MODEL?.trim();
  return model === undefined || model === '' ? entry.model : model;
}

/** The /v1/models catalog — a second providers entry answering GET
 *  /v1/models; absent = the backend answers /v1/models itself. */
function resolveCatalog(
  env: NodeJS.ProcessEnv,
  providers: Record<string, ProviderEntry>
): ConductorConfig['catalog'] {
  const name = env.BRO_PROVIDER_CATALOG?.trim();
  if (name === undefined || name === '') {
    return undefined;
  }
  const entry = providers[name];
  if (entry === undefined) {
    throw new Error(
      `BRO_PROVIDER_CATALOG=${name} — providers.${name} is not configured ` +
        `(configured: ${Object.keys(providers).join(', ') || 'none'})`
    );
  }
  return { name, entry };
}

/** BRO_PROVIDER_BACKEND resolves to the conductor's acp entry — a name
 *  no registry knows is a loud startup error naming what IS configured,
 *  never a silent fall back to the byte proxy. */
/** The fast-lane resolution (spec bro-6asnu) — the direct upstream is
 *  the byte proxy's own pair: the conductor intercepts `/v1/*` ahead of
 *  it, so the same env that would have proxied becomes the lane.
 *  `BRO_PROVIDER_FAST_LANE=off|0|false` or `serve.fastLane:false`
 *  returns every call to the session lane; no upstream key leaves the
 *  lane unarmed (fast-shaped calls still conduct). */
/** The disable half of the lane's arming — kept apart so `unrouted`
 *  means "no upstream key", never "operator turned it off". */
function fastLaneDisabled(env: NodeJS.ProcessEnv, serve: { fastLane?: boolean }): boolean {
  const flag = env.BRO_PROVIDER_FAST_LANE?.trim().toLowerCase();
  return flag === 'off' || flag === '0' || flag === 'false' || serve.fastLane === false;
}

function resolveFastLane(
  env: NodeJS.ProcessEnv,
  serve: { upstream?: string; apiKeyEnv?: string; fastModel?: string; fastLane?: boolean }
): FastLane | undefined {
  if (fastLaneDisabled(env, serve)) {
    return undefined;
  }
  // the file layer's upstream/apiKeyEnv resolves exactly like the byte
  // proxy's — a config-only upstream must steer the lane, never send
  // credentials to the default host instead
  const pair = providerConfig(env, serve);
  if (pair === undefined) {
    return undefined;
  }
  const model = env.BRO_PROVIDER_FAST_MODEL?.trim();
  return {
    ...pair,
    model: model === undefined || model === '' ? serve.fastModel : model,
    maxTokens: positiveEnvInt(env, 'BRO_PROVIDER_FAST_MAX_TOKENS', FAST_MAX_TOKENS),
  };
}

export function conductorConfig(
  env: NodeJS.ProcessEnv,
  dir: string,
  providers?: Record<string, ProviderEntry>,
  /** 'global' restricts the file scan to the global layer — the host
   *  gateway's backend must never be re-rooted by a checkout enclosing
   *  the state dir (dotfiles $HOME, XDG_STATE_HOME inside a repo). */
  scope?: 'global'
): ConductorConfig | undefined {
  const cfg = loadConfig(dir, {}, scope === 'global' ? ['global'] : undefined);
  // env pins the backend explicitly; a repo whose conductor is not
  // ambient (an apiKeyHelper-spawned serve never sees settings.env)
  // carries it as serve.backend — env still wins over config. An
  // injected providers registry owns the whole name space — the file
  // layer's serve.backend must not leak a name it does not define.
  const configured = providers === undefined ? cfg.serve.backend : undefined;
  const backend = resolveBackend(env, configured);
  if (backend === undefined) {
    return undefined;
  }
  const registry = providers ?? ((cfg.providers ?? {}) as Record<string, ProviderEntry>);
  const entry = requireAcpEntry(backend, registry);
  // the gateway's other providers — each one an acp entry of its own,
  // named so a request can route to it by model. An injected registry
  // owns the whole name space: the file layer's serve.providers must
  // not leak a name it does not define, exactly like serve.backend.
  const declared = providers === undefined ? (cfg.serve.providers ?? []) : [];
  // the ROUTE table — the public name a client asks for, beside the
  // private name of the entry it reaches. Two spellings declare the
  // same thing: an array of entry names (route ≡ entry) or a map of
  // route → entry (the public name is chosen).
  const bindings: RouteBinding[] = [
    // the default lane's own key is routable WITHOUT a declaration — the
    // one exception, so `devin-acp/…` keeps working whatever the
    // operator declared.
    { name: backend, entry: backend, declared: false },
  ];
  const byRoute = new Map<string, RouteBinding>([[backend, bindings[0]!]]);
  const bind = (route: string, entryKey: string): void => {
    requireLaneName(route);
    const prior = byRoute.get(route);
    if (prior !== undefined) {
      if (prior.entry !== entryKey) {
        throw new Error(
          `provider route '${route}' names two entries ('${prior.entry}' and '${entryKey}') — ` +
            `a route must name exactly one provider`
        );
      }
      // the same route reaching the same entry — the declaration just
      // makes it DECLARED, so it takes over the advertisement
      prior.declared = true;
      return;
    }
    const binding: RouteBinding = { name: route, entry: entryKey, declared: true };
    byRoute.set(route, binding);
    bindings.push(binding);
  };
  // the exposed LANES — the entries the declared routes reach, minus the
  // default's own. A lane is per ENTRY: two routes naming one entry
  // share its agent, its pool and its conversations.
  // a null-prototype bag — an entry named '__proto__' must land as an own
  // key, not reach Object.prototype's setter and vanish
  const exposed: Record<string, AcpEntry> = Object.create(null) as Record<string, AcpEntry>;
  const entries = new Set<string>();
  if (Array.isArray(declared)) {
    for (const name of declared) {
      bind(name, name);
      entries.add(name);
    }
  } else {
    for (const [route, entryKey] of Object.entries(declared)) {
      bind(route, entryKey);
      entries.add(entryKey);
    }
  }
  for (const entryKey of entries) {
    if (entryKey === backend) continue;
    exposed[entryKey] = requireAcpEntry(entryKey, registry);
  }
  return {
    backend,
    entry,
    providers: exposed,
    routes: bindings,
    catalog: resolveCatalog(env, registry),
    model: resolveModel(env, entry),
    cwd: dir,
    acpCwd: acpCwdPin(env, cfg.serve?.acpCwd),
    fast: resolveFastLane(env, cfg.serve),
    fastDisabled: fastLaneDisabled(env, cfg.serve),
    timeoutMs: positiveEnvInt(env, 'BRO_PROVIDER_TIMEOUT_MS', 120_000),
    keepaliveMs: positiveEnvInt(env, 'BRO_CONDUCTOR_KEEPALIVE_MS', 10_000),
    // the dead-loop budgets (spec bro-b961a) — the env pin wins over the
    // file, like BRO_PROVIDER_TIMEOUT_MS
    acpMaxOpens: positiveIntEnv(env, 'BRO_PROVIDER_ACP_MAX_OPENS', cfg.serve?.acpMaxOpens ?? 8),
    acpMaxAbandoned: positiveIntEnv(
      env,
      'BRO_PROVIDER_ACP_MAX_ABANDONED',
      cfg.serve?.acpMaxAbandoned ?? 32
    ),
    acpStallMs: stallWindow(env, cfg.serve?.acpStallMs ?? 300_000),
    // the wall cooldown (spec bro-i6811) — the env pin wins over the
    // file, and 0 is a deliberate "off"
    acpCooldownMs: cooldownWindow(env, cfg.serve?.acpCooldownMs ?? ACP_COOLDOWN_DEFAULT_MS),
    idleReleaseMs: idleWindow(env, cfg.serve?.idleReleaseMs ?? 300_000),
    agents: (cfg.agents ?? {}) as Record<string, Record<string, unknown>>,
    // the account-wide lane caps (spec bro-x601l) — global config only,
    // the same map the spawn facade reads
    providerCaps: cfg.fleet?.providerCaps,
    // the per-entry quota budgets (spec bro-ezboq) — the file's own
    // section, no env pin: a budget is policy, like the session cap
    limits: cfg.serve?.limits,
    rigChildCap: cfg.fleet?.maxConcurrent,
    // the wall cooldown (spec bro-i6811) — ONE instance for the whole
    // conductor: the default lane and the brokered transport ride the
    // same account, so a wall that closed one must close the other.
    cooldown: new AcpLaneCooldown({
      cooldownMs: cooldownWindow(env, cfg.serve?.acpCooldownMs ?? ACP_COOLDOWN_DEFAULT_MS),
    }),
  };
}

// --- anthropic request shapes (the subset claude-code sends) ----------

interface TextBlock {
  type: 'text';
  text: string;
}
interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}
interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content?: string | { text?: string }[];
}
type InBlock = TextBlock | ToolUseBlock | ToolResultBlock | { type: string };

interface ImageBlock {
  type: 'image';
  source?: { type?: string; media_type?: string; data?: string; url?: string };
}

interface MessagesThinking {
  type?: 'enabled' | 'disabled';
  budget_tokens?: number;
}

interface MessagesRequest {
  model?: string;
  metadata?: { user_id?: string };
  /** Accepted for Anthropic compatibility, but intentionally ignored:
   *  ACP exposes a session-level thought_level pin rather than a
   *  per-request token budget (spec bro-bvipw). */
  thinking?: MessagesThinking;
  system?: string | { text?: string }[];
  messages?: { role?: string; content?: string | InBlock[] }[];
  /** `role:'system'` turns lifted out of `messages` — context the client
   *  sent INSIDE the conversation, not a speaker (claude 2.1.309 sends
   *  its environment block that way). The chat and responses dialects
   *  already claim those roles for the system slot; the messages gate
   *  does the same instead of 400-ing on a shape the client sends. */
  systemTurns?: string[];
  tools?: { name?: string; description?: string; input_schema?: unknown }[];
  tool_choice?: { type?: string; name?: string };
  stop_sequences?: string[];
  stream?: boolean;
  /** API-required output cap — the fast lane's shape signal (spec
   *  bro-6asnu): internal calls cap ≤ ~1k, session turns ask 32k. */
  max_tokens?: number;
}

// --- translation -----------------------------------------------------

function blockText(b: InBlock): string {
  if (b.type === 'text') return (b as TextBlock).text;
  if (b.type === 'tool_use') {
    const t = b as ToolUseBlock;
    return `<tool_call>${JSON.stringify({ name: t.name, input: t.input })}</tool_call>`;
  }
  if (b.type === 'tool_result') {
    const r = b as ToolResultBlock;
    const body =
      typeof r.content === 'string' ? r.content : (r.content ?? []).map(c => c.text ?? '').join('');
    return `<tool_result for="${r.tool_use_id}">${body}</tool_result>`;
  }
  return `[${b.type}]`;
}

/** The tool contract — the agent's only way to answer tool_use.
 *  tool_choice steers the contract tail: any/tool carry a must-call
 *  line (none withholds the whole contract upstream in prefixText). */
function toolContract(
  tools: NonNullable<MessagesRequest['tools']>,
  choice: MessagesRequest['tool_choice']
): string {
  const defs = tools
    .filter(t => typeof t.name === 'string')
    .map(
      t =>
        `- ${t.name}: ${t.description ?? ''} input_schema: ${JSON.stringify(t.input_schema ?? {})}`
    )
    .join('\n');
  const must = mustText(choice);
  return [
    '<tools>',
    'Call tools by emitting exactly, one per call:',
    '<tool_call>{"name":"<name>","input":{<args>}}</tool_call>',
    defs === '' ? 'No tools available.' : `Available tools:\n${defs}`,
    ...(must !== undefined ? [must] : []),
    '</tools>',
  ].join('\n');
}

/** The request's tool choice → the contract the BRIDGE honours: may a
 *  call be bridged at all, and which tool did the request name? The
 *  contract TEXT above is the agent's half; this is the client's. */
function clientToolContract(choice: MessagesRequest['tool_choice']): ToolContract {
  if (choice?.type === 'none') return { allowed: false };
  if (choice?.type === 'tool' && typeof choice.name === 'string') {
    return { allowed: true, name: choice.name };
  }
  return { allowed: true };
}

/** tool_choice → the MUST clause of the injected contract — the one
 *  source of truth toolContract delegates to. */
function mustText(choice: MessagesRequest['tool_choice']): string | undefined {
  if (choice?.type === 'any') return 'You MUST respond with a tool call.';
  if (choice?.type === 'tool' && typeof choice.name === 'string') {
    return `You MUST call the tool "${choice.name}".`;
  }
  return undefined;
}

/** tool_choice → canonical choice. The openai dialects differ only in
 *  WHERE the named tool lives (responses: choice.name; chat:
 *  choice.function.name) — the kind→choice mapping itself is this one
 *  helper so the dialects cannot drift. */
function wireToolChoice(
  kind: string | undefined,
  name: string | undefined
): MessagesRequest['tool_choice'] {
  if (kind === 'required' || kind === 'any') return { type: 'any' };
  if (kind === 'none') return { type: 'none' };
  if (kind === 'function') {
    // a named-function choice without the name is a malformed request —
    // folding it to 'any' would let the agent call anything instead
    if (typeof name !== 'string' || name === '') {
      throw new Error("tool_choice: a 'function' choice requires the tool's name");
    }
    return { type: 'tool', name };
  }
  return undefined;
}

const turnRole = (m: { role?: string }): string => (m.role === 'assistant' ? 'assistant' : 'user');

/** stop_sequences on the wire is an array of non-empty strings —
 *  anything else is a 400-class request error, never a 500. */
function stopSeqsOf(body: MessagesRequest): string[] | undefined {
  const raw = body.stop_sequences;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some(s => typeof s !== 'string' || s === '')) {
    return undefined;
  }
  return raw;
}

/** The request's stop settings as one hashable string — part of the
 *  conversation identity: changed markers must not replay a reply
 *  recorded under different ones. */
const stopKeyOf = (seqs: string[]): string => JSON.stringify(seqs);

type ClientMessage = NonNullable<MessagesRequest['messages']>[number];

/** One turn's text — its blocks rendered in order (an image collapses
 *  to its `[image]` marker). Shared by the turn serialization and the
 *  system-slot lift, so both read a turn the same way. */
function turnText(m: ClientMessage): string {
  return typeof m.content === 'string' ? m.content : (m.content ?? []).map(blockText).join('');
}

/** One message's canonical serialization — shared by serializeRequest
 *  (the cold prompt) and the conversation-fingerprint hashes, so a
 *  resent byte-identical turn always matches. */
function serTurn(m: ClientMessage): string {
  const text = turnText(m);
  return `<turn role="${turnRole(m)}">${text}</turn>`;
}

/** A `role:'system'` turn is context, not a speaker — claude 2.1.309
 *  sends its environment block that way. The chat and responses
 *  dialects already claim those roles for the system slot (never a
 *  downgraded user turn); the messages gate does the same, so the
 *  transcript keeps its documented shape: `<system>` block, tool
 *  contract, then `<turn role="user|assistant">` segments.
 *
 *  The lifted turns come from the MESSAGES only — `systemTurns` is the
 *  conductor's own field, never something the wire may dictate. Every
 *  system turn leaves the conversation, even an empty one: a turn that
 *  stayed would ride the transcript as a user turn. */
function liftSystemTurns(body: MessagesRequest): MessagesRequest {
  const system = (body.messages ?? []).filter(m => m.role === 'system');
  // nothing to lift — but a wire-sent `systemTurns` must still die
  // here: `prefixText` reads the field, and a body passed through
  // unchanged would let the client dictate the system slot
  if (system.length === 0) return { ...body, systemTurns: undefined };
  return {
    ...body,
    messages: (body.messages ?? []).filter(m => m.role !== 'system'),
    systemTurns: system.map(turnText),
  };
}

/** system + tools — the transcript prefix shared by serializeRequest
 *  (one merged text block) and turnsToBlocks (its own leading block). */
function prefixText(body: MessagesRequest): string {
  const parts: string[] = [];
  const system =
    typeof body.system === 'string'
      ? body.system
      : (body.system ?? []).map(s => s.text ?? '').join('');
  if (system !== '') {
    parts.push(`<system>\n${system}\n</system>`);
  }
  // the lifted `role:'system'` turns join ONE block — the agent can
  // tell the client's standing context from the top-level system field
  const lifted = Array.isArray(body.systemTurns) ? body.systemTurns.join('\n\n') : '';
  if (lifted !== '') {
    parts.push(`<system>\n${lifted}\n</system>`);
  }
  if (body.tools !== undefined && body.tools.length > 0 && body.tool_choice?.type !== 'none') {
    parts.push(toolContract(body.tools, body.tool_choice));
  }
  return parts.join('\n\n');
}

function serializeRequest(body: MessagesRequest): string {
  const parts = [prefixText(body)];
  for (const m of body.messages ?? []) {
    parts.push(serTurn(m));
  }
  return parts.filter(p => p !== '').join('\n\n');
}

/** An inbound image block → ACP image content. Only base64 sources
 *  carry the payload ACP needs (`data` + `mimeType`) — url/file
 *  sources degrade to the `[image]` marker rather than a block the
 *  agent can't read. */
function acpImage(b: InBlock): AcpContentBlock | undefined {
  const s = (b as ImageBlock).source;
  if (s?.type === 'base64' && s.data !== undefined && s.media_type !== undefined) {
    return { type: 'image', data: s.data, mimeType: s.media_type };
  }
  return undefined;
}

/** The request as ACP content blocks — same transcript as
 *  serializeRequest, but when the agent advertised
 *  promptCapabilities.image the wire carries real image content;
 *  without the capability the request stays one text block with the
 *  `[image]` marker exactly as before (bro-7izjx). */
function serializeBlocks(body: MessagesRequest, imageOk: boolean): AcpContentBlock[] {
  return imageOk ? turnsToBlocks(body) : [{ type: 'text', text: serializeRequest(body) }];
}

/** The image-capable path: the prefix leads, then every turn is its
 *  own text block followed by that turn's image blocks. <turn> tags
 *  stay balanced inside a single text block (amazon-q #558) and
 *  source order holds. */
function turnsToBlocks(body: MessagesRequest): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  const prefix = prefixText(body);
  if (prefix !== '') {
    blocks.push({ type: 'text', text: prefix });
  }
  for (const m of body.messages ?? []) {
    const { text, imgs } = turnParts(m.content);
    blocks.push({ type: 'text', text: `<turn role="${turnRole(m)}">${text}</turn>` }, ...imgs);
  }
  return blocks;
}

/** A turn's content → its serialized text (passed-through image
 *  blocks stripped) plus the mappable ACP image blocks, in source
 *  order. Unmappable images stay inline as `[image]`. */
function turnParts(content: string | InBlock[] | undefined): {
  text: string;
  imgs: AcpContentBlock[];
} {
  if (typeof content === 'string') {
    return { text: content, imgs: [] };
  }
  const imgs: AcpContentBlock[] = [];
  const text = (content ?? [])
    .map(b => {
      const img = b.type === 'image' ? acpImage(b) : undefined;
      if (img === undefined) {
        return blockText(b);
      }
      imgs.push(img);
      return '';
    })
    .join('');
  return { text, imgs };
}

const TOOL_CALL = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;

// --- conversation reuse (bro-whn25) ------------------------------------
//
// The Messages API is stateless but claude resends full history anyway:
// keep a retained acp session per conversation and feed ONLY the tail.
// Identity: explicit `x-bro-session` for clients that can send it, then the
// native Anthropic `metadata.user_id`, else a fingerprint of prefix+first
// turn. Correctness is never key-trusted —
// a candidate re-proves the consumed prefix byte-for-byte (hash over the
// first `consumed` serializations) before its tail is sliced, so an
// edited or replayed history falls back to a fresh session instead of
// poisoning a live one.

/** A live conversation: the retained session plus just enough client
 *  state to slice the next delta and to replay the last reply when a
 *  resent history carries nothing new. */
export interface ConvSession {
  live: AcpRetainedSession;
  peer: AcpPeer;
  /** body.messages count fully accounted for — sent user turns AND
   *  assistant echoes the session already holds. */
  consumed: number;
  /** sha256 over prefix+turnHashInput(messages[0..consumed-1]) — the
   *  prefix proof; a changed system/tools fails it and evicts. */
  historyHash: string;
  /** raw request-model id the session currently runs — a resend that
   *  pins a different model re-pins instead of replaying. */
  requestModel?: string;
  /** sha256 of the prefix (system+tools) the session last ran under —
   *  a chained request carrying changed instructions injects them
   *  instead of silently answering under the old ones. */
  prefixHash?: string;
  /** Set once the wire trimmed a reply (output cap / stop cut): the
   *  session's own context now holds text the client never received.
   *  Replay still answers the recorded view; a continuation would
   *  generate off hidden context, so the session retires instead
   *  (bro-vfbyc). */
  divergent?: true;
  lastReply: ReplyView;
  busy: boolean;
  lastSeen: number;
  /** Set on the lane's dedicated probe session (bro-5xm9g) — probes
   *  are independent liveness turns, so the conversation proofs
   *  (consumed/historyHash/replay) never apply; each probe sends its
   *  full body on the retained session. */
  probe?: true;
  /** The session-cap claim this session holds — released when the
   *  session is disposed (spec bro-b961a): a claim that outlived its
   *  session ate the cap's budget until the TTL expired it. */
  releaseCap?: () => void;
}

/** One settled reply as the wire renders it — buffered, streamed, or
 *  replayed from conv.lastReply. Bundling keeps the emit/settle
 *  signatures under the parameter cap. */
interface ReplyView {
  blocks: OutBlock[];
  model: string;
  stopReason: string;
  stopSequence?: string;
  inputTokens: number;
}

const CONV_TTL_MS = 10 * 60_000;
/** Named (h:) sessions asked for persistence explicitly — a probe or
 *  live-check that names itself wants reuse across its own cadence,
 *  which routinely exceeds the anonymous TTL (bro-5xm9g: ~16min probe
 *  cadence vs 10min TTL → every probe paid a fresh session/new, ~11k
 *  input tokens of system+tool re-ingest each). An hour covers several
 *  probe rounds while CONV_CAP still bounds the pool. */
const CONV_TTL_NAMED_MS = 60 * 60_000;
const CONV_CAP = 32;

/** The telemetry namespace of a conversation key — `session_key_ns` on
 *  conductor.turn splits named reuse traffic from anonymous probes so
 *  quota burn is attributable (bro-5xm9g). `probe:` keys are the
 *  lane's dedicated probe session — their own namespace, not 'named'. */
const keyNs = (k: string | undefined): 'named' | 'fingerprint' | 'probe' | 'none' =>
  k === undefined
    ? 'none'
    : k.startsWith('probe:')
      ? 'probe'
      : k.startsWith('h:')
        ? 'named'
        : 'fingerprint';

/** Keys that outlive the anonymous TTL — named sessions asked for
 *  persistence, and the lane's probe session exists precisely to be
 *  reused across a probe cadence that exceeds 10 min. */
const persistentKey = (k: string): boolean => k.startsWith('h:') || k.startsWith('probe:');

/** What the fingerprint/history proofs hash: the canonical turn text
 *  PLUS a digest of any image payload — `serTurn` collapses images to
 *  `[image]`, so without this two histories differing only in pixels
 *  would collide (codeant #569). */
const turnHashInput = (m: ClientMessage): string => {
  const imgs =
    typeof m.content === 'string'
      ? ''
      : (m.content ?? [])
          .filter(b => b.type === 'image' && typeof (b as ImageBlock).source?.data === 'string')
          .map(b =>
            createHash('sha256')
              .update((b as ImageBlock).source?.data ?? '')
              .digest('hex')
          )
          .join(',');
  return `${serTurn(m)}\x00${imgs}`;
};

const hashTurns = (prefix: string, msgs: ClientMessage[], n: number, stopKey: string): string =>
  createHash('sha256')
    .update(`${prefix}\n${stopKey}\n${msgs.slice(0, n).map(turnHashInput).join('\n')}`)
    .digest('hex');

/** Prefix-only digest — chained requests carry no client history to
 *  hash, so the system+tools freshness is proven standalone. */
const prefixSha = (prefix: string): string => createHash('sha256').update(prefix).digest('hex');

/** The probe marker (bro-5xm9g) — `x-bro-probe` classifies the request
 *  as probe traffic: health/live-check turns that must not each pay a
 *  fresh `session/new` on a shared quota lane. The header's value is an
 *  optional label for telemetry (`live-check`, `health`, …); absent or
 *  empty reads as `probe`. Bounded — a label is a tag, not a payload. */
function probeLabelOf(req: IncomingMessage): string | undefined {
  const hdr = req.headers['x-bro-probe'];
  const raw = Array.isArray(hdr) ? hdr[0] : hdr;
  if (raw === undefined) return undefined;
  const label = raw.trim().slice(0, 40);
  return label === '' ? 'probe' : label;
}

/** Where the conversation id comes from: an explicit `x-bro-session`
 *  wins (clients that can pin), then Anthropic's native `metadata.user_id`.
 *  The fingerprint is only the fallback birth certificate — prefix + first
 *  turn — stable across the whole conversation since clients prepend, never
 *  rewrite the start. The first turn is still re-proved before continuation;
 *  identity selects a candidate but never grants it trust. */
function conversationKey(req: IncomingMessage, body: MessagesRequest): string | undefined {
  const hdr = req.headers['x-bro-session'];
  const named = (Array.isArray(hdr) ? hdr[0] : hdr)?.trim();
  if (named !== undefined && named !== '') {
    // client values ALWAYS land in the h: namespace — accepting a
    // client-supplied f: verbatim would let a caller inject into the
    // fingerprint namespace and collide with another conversation
    return `h:${named.slice(0, 200)}`;
  }
  const first = body.messages?.[0];
  if (first === undefined) {
    return undefined;
  }
  const native =
    typeof body.metadata?.user_id === 'string' ? body.metadata.user_id.trim() : undefined;
  if (native !== undefined && native !== '') {
    // Keep the client identifier out of map keys, telemetry, and response
    // headers while preserving its identity semantics across rewritten
    // Anthropic histories.
    const id = createHash('sha256').update(native).digest('hex');
    return `n:${id}`;
  }
  const fp = createHash('sha256')
    .update(`${prefixText(body)}\n${stopKeyOf(stopSeqsOf(body) ?? [])}\n${turnHashInput(first)}`)
    .digest('hex');
  return `f:${fp}`;
}

/** Retired sessions must be disposed — a leaked session holds agent
 *  context (and its cost) for nothing. TTL first, then oldest-out to
 *  the cap; the overflow count is captured BEFORE the loop so a live
 *  `size` can't shrink the size-branch mid-iteration. The map is
 *  insertion-ordered and hits re-insert, so front-to-back IS
 *  least-recently-used — overflow evicts the coldest entries. */
export function sweepSessions(sessions: Map<string, ConvSession>, now: number): void {
  let overflow = Math.max(0, sessions.size - CONV_CAP);
  for (const [k, s] of sessions) {
    // a session mid-turn is off-limits — disposing a live handle would
    // kill the in-flight prompt; its own failure path evicts it
    if (s.busy) {
      continue;
    }
    if (now - s.lastSeen > (persistentKey(k) ? CONV_TTL_NAMED_MS : CONV_TTL_MS) || overflow-- > 0) {
      sessions.delete(k);
      disposeQuiet(s.live);
      releaseClaim(s);
    }
  }
}

/** Every session the transport owns dies with it — clear the whole
 *  map so no stale handle is ever reused on a respawned child. */
function dropSessions(sessions: Map<string, ConvSession>): void {
  for (const s of sessions.values()) {
    disposeQuiet(s.live);
    releaseClaim(s);
  }
  sessions.clear();
}

/** The session-cap claim of a disposed session — the slot it held goes
 *  back to the cap (spec bro-b961a). The release is idempotent, so a
 *  session that dies twice never releases twice. */
function releaseClaim(conv: ConvSession): void {
  conv.releaseCap?.();
}

/** Drop a session handle without surfacing transport noise — the
 *  dispose is bookkeeping (eviction, teardown, failure cleanup), never
 *  an error path worth reporting. Exported for the acp transport's
 *  brokered-session map (spec bro-ymbq1). */
export function disposeQuiet(live: { dispose(): void }): void {
  try {
    live.dispose();
  } catch {
    // dead transport — the drop is the point
  }
}

/** One consumer's lazy pooled link — spawn-once, respawn-on-death,
 *  close-on-process-exit. The conductor's `/v1/*` plane and the
 *  `/api/v1/acp` transport each hold one (spec bro-ymbq1 §pool): the
 *  machinery is shared, the LINK is not — a peer's initialize fixes
 *  clientCapabilities for the connection's lifetime and the two
 *  transports advertise opposite postures. */
export interface AcpLinkPool {
  /** The warm peer — spawned lazily, shared until its transport dies. */
  link(parent?: OtelCtx): Promise<AcpPeer>;
  /** The resolved peer behind `link` — undefined before the first
   *  spawn resolves and after death until the respawn. The
   *  /api/v1/terminals plane reads the peer's registry through it
   *  (bro-eua0d). */
  live(): AcpPeer | undefined;
  /** `cb` runs when the pooled transport dies — the caller drops every
   *  session the dead link carried before the next link() respawns. */
  onDeath(cb: () => void): void;
  /** A turn started on the peer — the idle release waits for it (spec
   *  bro-7ira8): a peer that is answering is not idle. */
  busy(): void;
  /** The turn settled — the peer may be released once the idle window
   *  passes (spec bro-7ira8). */
  idle(): void;
  /** Teardown — a link resolving after dispose is killed on sight
   *  instead of resurrecting the pool; the live peer leaves pooledPeers
   *  and is closed. A pending handshake is the caller's signal handle
   *  (conductorProxy's poolAbort aborts it before calling this). */
  dispose(): void;
}

/** Every live pooled peer, process-wide. The pooled child outlives any
 *  request — without a close on process exit serve shutdown orphans it
 *  on a dead transport (the zombie acp worker of the original
 *  incident). ONE registry + ONE 'exit' hook serve all pool instances:
 *  a per-pool `process.once` leaked a listener per instantiation
 *  (amazon-q #581); dead peers drop out as their abort fires. */
const pooledPeers = new Set<AcpPeer>();
const rigChildCounts = new Map<string, number>();
let poolExitArmed = false;

/** The pids of every live pooled peer this process holds — the lane
 *  census's multiplexer exclusion (spec bro-x601l): every session
 *  inside a pooled peer opens through `admitLaneCap`, so each already
 *  holds a claim on the shared ledger, and the peer's own deduped
 *  lock row on the plane's census would charge the same sessions a
 *  second time (a lane capped at 1 refused its first request on a
 *  warm peer). Dead peers drop out on their abort; the signal check
 *  filters a member whose death the pool has not swept yet. A peer
 *  without a pid (a test-seam link) excludes nothing. */
export function pooledPeerPids(): ReadonlySet<number> {
  const pids = new Set<number>();
  for (const peer of pooledPeers) {
    if (peer.signal.aborted) {
      continue;
    }
    if (peer.pid !== undefined) {
      pids.add(peer.pid);
    }
  }
  return pids;
}

/** Reserve one served child for a rig. The serve state is singleton per rig,
 * so this process-local lease is the atomic wall; release is idempotent. */
export function claimRigChild(rig: string, cap = 0): () => void {
  if (cap <= 0) return () => {};
  const held = rigChildCounts.get(rig) ?? 0;
  if (held >= cap) {
    throw new SpawnError(`rig ACP child cap reached — ${held}/${cap} live children`, 'cap');
  }
  rigChildCounts.set(rig, held + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (rigChildCounts.get(rig) ?? 1) - 1;
    if (next <= 0) rigChildCounts.delete(rig);
    else rigChildCounts.set(rig, next);
  };
}

export function acpLinkPool(
  by: string,
  entry: AcpEntry,
  wireOpts: ProviderWireOpts,
  timeoutMs: number,
  idleReleaseMs = 0,
  poolOpts: { claimSpawn?: () => Promise<() => void> } = {}
): AcpLinkPool {
  let link: Promise<AcpPeer> | undefined;
  let live: AcpPeer | undefined;
  // a link resolving after dispose must not resurrect the pool — the
  // peer is killed on sight instead of being retained unowned
  let disposed = false;
  const deathHooks: Array<() => void> = [];
  // the turns in flight on the peer — a peer that is answering is not
  // idle, so the release waits for it (spec bro-7ira8)
  let inflight = 0;
  /** The idle release timer — unref'd, so it never holds the process. */
  let idleTimer: NodeJS.Timeout | undefined;
  let spawnRelease: (() => void) | undefined;
  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  /** The peer is gone — the pool forgets it, the caller's sessions die
   *  with it, and the next link() respawns. ONE path for every death:
   *  the transport's abort, the idle release, the dispose. */
  const deadPeers = new WeakSet<AcpPeer>();
  const dropPeer = (p: AcpPeer): void => {
    if (deadPeers.has(p)) {
      return;
    }
    deadPeers.add(p);
    clearIdleTimer();
    link = undefined;
    live = undefined;
    spawnRelease?.();
    spawnRelease = undefined;
    pooledPeers.delete(p);
    for (const cb of deathHooks) {
      cb();
    }
  };
  /** Arm the idle release — the peer is released when the window passes
   *  with no turn in flight. 0 disables the release entirely. */
  const armIdleRelease = (): void => {
    clearIdleTimer();
    if (idleReleaseMs <= 0 || disposed || live === undefined) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (disposed || live === undefined) {
        return;
      }
      if (inflight > 0) {
        // a turn is running — look again when it settles
        armIdleRelease();
        return;
      }
      // the peer is idle: release it. The child dies with the link, the
      // retained sessions die with it, and the next request respawns.
      otelEvent('acp.idle_release', { backend: by });
      const p = live;
      dropPeer(p);
      p.close();
    }, idleReleaseMs);
    idleTimer.unref?.();
  };
  // close() is sync, safe in an 'exit' handler; an in-flight link
  // resolve is a ms-scale window.
  if (!poolExitArmed) {
    poolExitArmed = true;
    process.once('exit', () => {
      for (const p of pooledPeers) {
        try {
          p.close();
        } catch {
          // the drop is the point — one stubborn peer can't block the rest
        }
      }
    });
  }
  return {
    onDeath: cb => deathHooks.push(cb),
    live: () => live,
    busy: () => {
      inflight += 1;
      clearIdleTimer();
    },
    idle: () => {
      inflight = Math.max(0, inflight - 1);
      armIdleRelease();
    },
    link(parent) {
      if (link === undefined) {
        otelEvent('acp.spawn', { backend: by });
        link = (async (): Promise<AcpPeer> => {
          if (poolOpts.claimSpawn !== undefined) {
            spawnRelease = await poolOpts.claimSpawn();
          }
          try {
            return await acpOpen(by, entry, wireOpts, Date.now() + timeoutMs, parent);
          } catch (err) {
            spawnRelease?.();
            spawnRelease = undefined;
            throw err;
          }
        })();
        link.then(
          p => {
            if (disposed) {
              link = undefined;
              spawnRelease?.();
              spawnRelease = undefined;
              p.close();
              return;
            }
            live = p;
            pooledPeers.add(p);
            armIdleRelease();
            // a peer aborted BEFORE the listener attaches never fires
            // it — replay the dead state or the pool keeps serving a
            // corpse and the session cleanup never runs (amazon-q #581)
            const onDead = (): void => dropPeer(p);
            p.signal.addEventListener('abort', onDead, { once: true });
            if (p.signal.aborted) {
              onDead();
            }
          },
          () => (link = undefined)
        );
      }
      return link;
    },
    dispose() {
      disposed = true;
      clearIdleTimer();
      const p = live;
      live = undefined;
      link = undefined;
      if (p !== undefined) {
        pooledPeers.delete(p);
        spawnRelease?.();
        spawnRelease = undefined;
        p.close();
      }
    },
  };
}

/** The turns a reused session has NOT seen: everything past the
 *  consumed boundary, minus assistant messages — those are echoes of
 *  the session's own replies, already in its context. A tail that is
 *  only echoes means a retry, and the replay path answers it. */
function tailTurns(msgs: ClientMessage[], consumed: number): ClientMessage[] {
  return msgs.slice(consumed).filter(m => m.role !== 'assistant');
}

/** Serialize just the new turns — turnsToBlocks' per-turn shape minus
 *  the prefix (the session saw it on turn one). */
function tailBlocks(msgs: ClientMessage[], imageOk: boolean): AcpContentBlock[] {
  if (!imageOk) {
    return [{ type: 'text', text: msgs.map(serTurn).join('\n\n') }];
  }
  const out: AcpContentBlock[] = [];
  for (const m of msgs) {
    const { text, imgs } = turnParts(m.content);
    out.push({ type: 'text', text: `<turn role="${turnRole(m)}">${text}</turn>` }, ...imgs);
  }
  return out;
}

interface OutBlock {
  type: 'text' | 'tool_use';
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

/** One completed <tool_call>'s payload — parseable JSON carrying a
 *  string name, else undefined: the markup stays raw text, the wire
 *  never invents a call (shared by the buffered and live splits). */
function toolCall(raw: string): { name: string; input: unknown } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const p = parsed as { name?: unknown; input?: unknown };
  if (typeof p.name !== 'string') return undefined;
  let input: unknown;
  if (typeof p.input === 'object' && p.input !== null && !Array.isArray(p.input)) {
    input = p.input;
  } else if (p.input === undefined) {
    input = {};
  } else {
    input = { value: p.input };
  }
  return { name: p.name, input };
}

/** Reply → ordered anthropic blocks: text segments stay text, each
 *  parseable <tool_call> becomes tool_use (unparseable JSON stays raw
 *  text — the wire never invents a call). */
export function parseReply(text: string, parseTools = true): OutBlock[] {
  const out: OutBlock[] = [];
  let at = 0;
  for (const m of text.matchAll(TOOL_CALL)) {
    if (!parseTools) break;
    const call = toolCall(m[1] ?? '');
    if (call === undefined) continue;
    const lead = text.slice(at, m.index);
    if (lead.trim() !== '') out.push({ type: 'text', text: lead });
    out.push({
      type: 'tool_use',
      id: `toolu_${randomBytes(8).toString('hex')}`,
      name: call.name,
      input: call.input,
    });
    at = (m.index ?? 0) + m[0].length;
  }
  const tail = text.slice(at);
  if (tail.trim() !== '') out.push({ type: 'text', text: tail });
  if (out.length === 0) out.push({ type: 'text', text: '' });
  return out;
}

// --- response emission -------------------------------------------------

/** acp stop_reason → the wire's canonical reason. The mapped entries
 *  land on the anthropic enum; 'cancelled' forwards as the
 *  non-standard stop_reason 'cancelled' — a cancelled turn is not a
 *  clean 'end_turn' (bro-6fk80). */
const STOP_REASON: Record<string, string> = {
  end_turn: 'end_turn',
  max_tokens: 'max_tokens',
  max_turn_requests: 'pause_turn',
  refusal: 'refusal',
  cancelled: 'cancelled',
};

/** Own-key map read — a raw backend token matching an inherited Object
 *  member ('constructor', 'toString') must never resolve through the
 *  prototype into a fake mapping or status. */
const ownKey = (map: Record<string, string>, key: string): string | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

/** Canonicalize the acp stop_reason once for every dialect — an
 *  unmapped backend reason ('error', 'auth_required', a newer acp
 *  value) forwards raw so the client can branch on it, never a silent
 *  'end_turn', plus an otel breadcrumb so the anomaly is observable
 *  server-side (bro-6fk80). */
function canonicalStopReason(raw: string | undefined): string {
  if (raw === undefined || raw === '') return 'end_turn';
  const mapped = ownKey(STOP_REASON, raw);
  if (mapped !== undefined) return mapped;
  otelEvent('conductor.stop_reason.unmapped', { reason: raw.slice(0, 80) });
  return raw;
}

/** chars/4 underestimates CJK several-fold — count wide codepoints
 *  (~1 token each) against the ascii quarter-rate. Estimate only —
 *  never billing, never compaction. */

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** The anthropic envelope's first frame — shared by the buffered
 *  emitBlocks path and the live pump so the shape never forks. */
function messageStartEvent(model: string, inputTokens: number): object {
  return {
    type: 'message_start',
    message: {
      id: `msg_${randomBytes(12).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  };
}

/** The buffered SSE answer — the whole settled reply emitted as one
 *  anthropic event sequence. Used where no live turn ran: a replayed
 *  resend answers from conv.lastReply, never a fresh pump. */
function emitBlocks(res: ServerResponse, view: ReplyView): void {
  const { blocks, model, stopReason, inputTokens, stopSequence } = view;
  const outTokens = estimateTokens(JSON.stringify(blocks));
  sse(res, 'message_start', messageStartEvent(model, inputTokens));
  blocks.forEach((b, i) => {
    if (b.type === 'tool_use') {
      sse(res, 'content_block_start', {
        type: 'content_block_start',
        index: i,
        content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} },
      });
      sse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: i,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) },
      });
    } else {
      sse(res, 'content_block_start', {
        type: 'content_block_start',
        index: i,
        content_block: { type: 'text', text: '' },
      });
      sse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: i,
        delta: { type: 'text_delta', text: b.text },
      });
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index: i });
  });
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: stopSequence ?? null },
    usage: { output_tokens: outTokens },
  });
  sse(res, 'message_stop', { type: 'message_stop' });
}

const OPEN_TAG = '<tool_call>';
const CLOSE_TAG = '</tool_call>';

/** The markup's payload — `<` escaped, so a value that carries the tag
 *  cannot close the call early and truncate the JSON the parser reads.
 *  JSON's own escape keeps the payload valid. */
function callPayload(name: string, input: Record<string, unknown>): string {
  return JSON.stringify({ name, input }).replaceAll('<', '\\u003c');
}

/** Narration label — a tool_call title can carry a whole command
 *  string; first line only, capped. */
function shortLabel(s: string): string {
  const line = s.split('\n', 1)[0] ?? s;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/** Longest suffix of `s` that is a prefix of `tag` — the tail bytes a
 *  tag split across deltas must hold back until more of the turn
 *  arrives (or the turn ends and they flush as plain text). */
function tagSuffix(s: string, tag: string): number {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
    if (tag.startsWith(s.slice(-n))) return n;
  }
  return 0;
}

/** stop_sequences as an incremental cut — the marker can span deltas,
 *  so feed() holds back the longest suffix that still prefixes any
 *  sequence. A hit returns the pre-marker text once; everything after
 *  is swallowed (generation stops — the wire's own semantics). */
class StopFilter {
  private tail = '';
  /** The turn's text and its tool calls, in the order they arrived — the
   *  buffered leg's answer reads them like the agent's (bro-sy4q3), and a
   *  call keeps its place between the words. */
  private readonly chunks: string[] = [];
  /** the turn's text landed — the settle path does not feed it twice */
  sawText = false;
  hit: string | undefined;

  constructor(private readonly seqs: string[]) {}

  feed(s: string): string {
    // the input ARRIVED — the turn's text landed, even when the cut holds
    // it back as a stop-sequence prefix. The settle path must not feed it
    // a second time: the text is already in the filter, held or emitted.
    if (s !== '') {
      this.sawText = true;
    }
    const o = this.cut(s);
    if (o !== '') {
      this.chunks.push(o);
    }
    return o;
  }

  private cut(s: string): string {
    if (this.hit !== undefined || this.seqs.length === 0) {
      return this.hit === undefined ? s : '';
    }
    const buf = this.tail + s;
    // the first marker to COMPLETE wins — the order a delta-fed stream
    // hits them is end-index order, not start (a long marker starting
    // earlier can finish after a short one nested inside it)
    let at = -1;
    let end = -1;
    let seq: string | undefined;
    for (const q of this.seqs) {
      const i = buf.indexOf(q);
      if (i === -1) continue;
      const e = i + q.length;
      if (end === -1 || e < end) {
        at = i;
        end = e;
        seq = q;
      }
    }
    if (at !== -1) {
      this.hit = seq;
      this.tail = '';
      return buf.slice(0, at);
    }
    const hold = this.seqs.reduce((n, q) => Math.max(n, tagSuffix(buf, q)), 0);
    this.tail = buf.slice(buf.length - hold);
    return buf.slice(0, buf.length - hold);
  }

  /** Turn end without a hit — the held tail was never a marker. */
  flush(): string {
    const t = this.hit === undefined ? this.tail : '';
    this.tail = '';
    if (t !== '') {
      this.chunks.push(t);
      this.sawText = true;
    }
    return t;
  }

  /** The agent's own markup for a call the bridge made — it rides the
   *  same order the text does. The text held back as a stop-sequence
   *  prefix belongs BEFORE the call: it was the agent's, and the call
   *  interrupted it. */
  addCall(markup: string): void {
    if (this.tail !== '') {
      this.chunks.push(this.tail);
      this.tail = '';
    }
    this.chunks.push(markup);
  }

  /** Everything the filter let through — byte-identical to what the
   *  client saw, whatever the delta boundaries were. The recorded
   *  reply comes from this, never from a re-run of the raw text. */
  get emitted(): string {
    return this.chunks.join('');
  }
}

/** The incremental <tool_call> pump every dialect renderer shares:
 *  feed() appends a delta and pumps whatever is provably outside a
 *  tag (a partial-tag tail holds for the next delta); inside a tag
 *  everything holds until the close, when a valid call emits — or bad
 *  markup falls back to plain text, never an invented call. */
abstract class TagPump {
  private pending = '';
  private inCall = false;

  /** tools=false — the request withheld the tool contract; markup an
   *  agent emits anyway stays raw text, matching the recorded reply. */
  constructor(private readonly tools = true) {
    // no base state — the flag is the whole constructor
  }

  protected abstract text(s: string): void;
  protected abstract call(name: string, input: unknown): void;

  /** Replay recorded blocks through the live emitters — a stream:true
   *  resend sees the same event sequence the original turn produced
   *  (fresh ids, consistent within this replay). */
  replay(blocks: OutBlock[]): void {
    for (const b of blocks) {
      if (b.type === 'text') this.text(b.text ?? '');
      else if (b.type === 'tool_use') this.call(b.name ?? '', b.input ?? {});
    }
  }

  /** Append a delta and pump whatever is provably outside a tag. */
  feed(s: string): void {
    this.pending += s;
    this.drain(false);
  }

  /** Turn end — every held byte flushes (final drops the tail-hold). */
  drainAll(): void {
    this.drain(true);
  }

  protected drain(final: boolean): void {
    if (!this.tools) {
      this.text(this.pending);
      this.pending = '';
      return;
    }
    for (;;) {
      // each step returns true when the pending buffer stalls on a
      // boundary — the pump keeps going while a tag let it through
      if (this.inCall ? this.drainCall(final) : this.drainText(final)) return;
    }
  }

  /** Inside <tool_call>: emit the call on its close tag, else hold —
   *  a final flush turns the unclosed remnant back into plain text. */
  private drainCall(final: boolean): boolean {
    const j = this.pending.indexOf(CLOSE_TAG);
    if (j === -1) {
      if (final) {
        this.text(OPEN_TAG + this.pending);
        this.pending = '';
      }
      return true;
    }
    const raw = this.pending.slice(0, j);
    this.pending = this.pending.slice(j + CLOSE_TAG.length);
    this.inCall = false;
    const c = toolCall(raw);
    if (c === undefined) this.text(OPEN_TAG + raw + CLOSE_TAG);
    else this.call(c.name, c.input);
    return false;
  }

  /** Free text: emit down to the next open tag — or everything but a
   *  partial-tag tail that more deltas might complete. */
  private drainText(final: boolean): boolean {
    const i = this.pending.indexOf(OPEN_TAG);
    if (i === -1) {
      const hold = final ? 0 : tagSuffix(this.pending, OPEN_TAG);
      this.text(this.pending.slice(0, this.pending.length - hold));
      this.pending = this.pending.slice(this.pending.length - hold);
      return true;
    }
    this.text(this.pending.slice(0, i));
    this.pending = this.pending.slice(i + OPEN_TAG.length);
    this.inCall = true;
    return false;
  }
}

/** Live SSE emission for a streaming turn (bro-728wl) — message_start
 *  leaves at turn start, text deltas flow inside one open text block,
 *  and each completed <tool_call> swaps to a tool_use block at the
 *  next index. The tag can span deltas, so free text is emitted only
 *  once it is provably outside a tag — parseReply's contract applied
 *  incrementally (bad JSON stays raw text, never an invented call). */
class LiveTurn extends TagPump {
  private idx = 0;
  private open = false;
  private sawTool = false;
  private acc = '';
  /** The reply as the wire emitted it — text deltas accumulate into
   *  the open text block, a completed call lands with the SAME id.
   *  The recorded reply reads these, never a re-parse of the emitted
   *  text: a narration landing inside a held <tool_call> corrupts the
   *  flat markup and the replay loses the call (bro-cfwc1). */
  private readonly emittedBlocks: OutBlock[] = [];
  /** The client's tools — the bridge's vocabulary. Empty when the client
   *  offered none: then the agent's tools stay narrated edges. */
  private readonly clientTools: ClientTool[];
  stopReason = 'end_turn';

  private ping?: NodeJS.Timeout;

  constructor(
    private readonly res: ServerResponse,
    model: string,
    inputTokens: number,
    private readonly stops: StopFilter | undefined,
    pingMs?: number,
    tools = true,
    clientTools: ClientTool[] = [],
    private readonly contract: ToolContract = OPEN_CONTRACT
  ) {
    super(tools);
    this.clientTools = clientTools;
    if (pingMs !== undefined && pingMs > 0) {
      this.ping = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          if (this.ping) clearInterval(this.ping);
          return;
        }
        try {
          sse(res, 'ping', { type: 'ping' });
        } catch {
          if (this.ping) clearInterval(this.ping);
        }
      }, pingMs);
      this.ping.unref();
      res.once('close', () => {
        if (this.ping !== undefined) {
          clearInterval(this.ping);
          this.ping = undefined;
        }
      });
    }
    sse(res, 'message_start', messageStartEvent(model, inputTokens));
  }

  readonly onUpdate: NonNullable<PooledTurnOpts['onUpdate']> = u => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      // a stop_sequence hit cuts the wire here — later chunks swallow
      this.feed(this.stops?.feed(u.content.text) ?? u.content.text);
      return;
    }
    // the agent's tool call, in the CLIENT's vocabulary: the client
    // executes it, the wire stops at tool_use (bro-sy4q3)
    // a stop_sequence hit ends the turn: a call that arrives after the cut
    // is not bridged — the client must not run what the cut withheld
    const bridged =
      this.stops?.hit === undefined ? clientCall(u, this.clientTools, this.contract) : undefined;
    if (bridged !== undefined) {
      if (bridged.toolCallId !== undefined) {
        // a repeated tool_call must not reach the client twice — the
        // client would run the call again
        if (this.bridged.has(bridged.toolCallId)) {
          return;
        }
        this.bridged.add(bridged.toolCallId);
        // the call is DONE from the client's view — the agent's own
        // terminal edge must not narrate it a second time
        this.toolDone.add(bridged.toolCallId);
      }
      // the text that came before it drains first — a call never lands
      // inside a held tag
      this.drain(false);
      this.call(bridged.name, bridged.input);
      return;
    }
    const line = this.narrateTool(u);
    if (line !== undefined) {
      // pending may hold a held-back partial-tag tail — flush what
      // drain releases first so narration never lands inside buffered
      // text (drain still holds a live tag prefix; that tail completes
      // into a block later, so text order is preserved either way)
      this.drain(false);
      // structured edges ride between the drained text and the
      // narration line — wire order stays "text so far, then the
      // tool edge", and a stop-gate hit never swallows a real event
      this.flushToolEvents();
      // narration rides the same stop gate — a marker inside a tool
      // label cuts identically, and post-hit lines emit nothing
      const kept = this.stops?.feed(line) ?? line;
      if (kept !== '') this.text(kept);
    }
  };

  private readonly toolStarted = new Set<string>();
  private readonly toolDone = new Set<string>();
  /** The calls the bridge already sent to the client — a repeated
   *  tool_call must not become a second tool_use the client runs again. */
  private readonly bridged = new Set<string>();
  private readonly toolLabels = new Map<string, string>();

  /** Structured twin of the narration edges (bro-btccj): a named
   *  `tool_activity` SSE frame per lifecycle edge, payload shared with
   *  the 'agent' bus topic's normalizer (one shape, both surfaces).
   *  Queued at the edge decision — narrate* marks where an edge fires —
   *  and flushed after the text drain so wire order stays honest. */
  private readonly toolEvents: Record<string, unknown>[] = [];

  private toolActivity(u: Toolish, phase: 'open' | 'finish', synthesizedOpen = false): void {
    const p = toolPayload(u, phase);
    // a call first seen already-terminal gets a synthesized open edge —
    // carrying its terminal status on 'open' lies about the edge
    if (synthesizedOpen) delete p['status'];
    // titles can carry whole command strings — the stream bounds them
    // like the narration label does (the bus keeps full fidelity)
    if (typeof p['title'] === 'string') p['title'] = shortLabel(p['title']);
    this.toolEvents.push({ type: 'tool_activity', ...p });
  }

  private flushToolEvents(): void {
    for (const p of this.toolEvents.splice(0)) sse(this.res, 'tool_activity', p);
  }

  /** The session's own tool_call lifecycle — the client's only view of
   *  agent-side work (exec, file ops, subagent spawns): narrated as
   *  text edges, never tool_use (the tool already ran — a tool_use
   *  would make the client execute it again). One line per start, one
   *  per terminal status; content/plan/usage updates are chatter.
   *  Dedup keys on toolCallId when the agent supplies one — an id-less
   *  update can't be correlated, so it narrates every time. */
  private narrateTool(u: SessionUpdate): string | undefined {
    if (u.sessionUpdate === 'tool_call') return this.narrateStart(u);
    if (u.sessionUpdate === 'tool_call_update') return this.narrateTerminal(u);
    return undefined;
  }

  /** Id-keyed once-only gate — an id-less update can't be correlated,
   *  so it always passes (narrates every time). */
  private once(id: string | undefined, seen: Set<string>): boolean {
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  private narrateStart(u: SessionUpdate): string | undefined {
    if (u.sessionUpdate !== 'tool_call') return undefined;
    const terminal = u.status === 'completed' || u.status === 'failed';
    if (!this.once(u.toolCallId, this.toolStarted)) {
      // a repeated tool_call can carry the terminal edge (the provider
      // layer emits it as finish) — narrate it once, with the cached label
      if (!terminal || !this.once(u.toolCallId, this.toolDone)) return undefined;
      this.toolActivity(u, 'finish');
      const known = u.toolCallId !== undefined ? this.toolLabels.get(u.toolCallId) : undefined;
      const label = shortLabel(u.title ?? u.name ?? known ?? 'tool call');
      return `\n${u.status === 'failed' ? '✗' : '✓'} ${label}\n`;
    }
    const label = shortLabel(u.title ?? u.name ?? u.kind ?? 'tool call');
    if (u.toolCallId !== undefined) this.toolLabels.set(u.toolCallId, label);
    this.toolActivity(u, 'open', terminal);
    const start = `\n⏺ ${label}\n`;
    // a tool_call can itself arrive already terminal — open and close
    // the edge in one update so nothing stays mid-flight forever
    if (!terminal) return start;
    if (u.toolCallId !== undefined) this.toolDone.add(u.toolCallId);
    this.toolActivity(u, 'finish');
    return `${start}${u.status === 'failed' ? '✗' : '✓'} ${label}\n`;
  }

  private narrateTerminal(u: SessionUpdate): string | undefined {
    if (
      u.sessionUpdate !== 'tool_call_update' ||
      (u.status !== 'completed' && u.status !== 'failed')
    ) {
      return undefined;
    }
    if (!this.once(u.toolCallId, this.toolDone)) return undefined;
    this.toolActivity(u, 'finish');
    const known = u.toolCallId !== undefined ? this.toolLabels.get(u.toolCallId) : undefined;
    const label = shortLabel(u.title ?? u.name ?? known ?? 'tool call');
    return `\n${u.status === 'failed' ? '✗' : '✓'} ${label}\n`;
  }

  private blockStart(contentBlock: unknown): void {
    sse(this.res, 'content_block_start', {
      type: 'content_block_start',
      index: this.idx,
      content_block: contentBlock,
    });
  }

  private delta(d: unknown): void {
    sse(this.res, 'content_block_delta', {
      type: 'content_block_delta',
      index: this.idx,
      delta: d,
    });
  }

  private blockStop(): void {
    sse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.idx });
    this.idx++;
  }

  private closeBlock(): void {
    if (this.open) {
      this.blockStop();
      this.open = false;
    }
  }

  protected text(s: string): void {
    if (s === '') return;
    if (!this.open) {
      this.blockStart({ type: 'text', text: '' });
      this.open = true;
      this.emittedBlocks.push({ type: 'text', text: '' });
    }
    this.delta({ type: 'text_delta', text: s });
    const rec = this.emittedBlocks[this.emittedBlocks.length - 1];
    if (rec !== undefined) rec.text = `${rec.text ?? ''}${s}`;
    this.acc += s;
  }

  protected call(name: string, input: unknown): void {
    this.closeBlock();
    const id = `toolu_${randomBytes(8).toString('hex')}`;
    this.blockStart({
      type: 'tool_use',
      id,
      name,
      input: {},
    });
    const json = JSON.stringify(input);
    this.delta({ type: 'input_json_delta', partial_json: json });
    this.blockStop();
    this.sawTool = true;
    this.emittedBlocks.push({ type: 'tool_use', id, name, input });
    this.acc += json;
  }

  /** The emitted blocks verbatim — the recorded reply's source for a
   *  streamed turn (a narration injected mid-tag would break a flat
   *  re-parse; the blocks never fork from the wire's own shape). */
  get blocks(): OutBlock[] {
    return this.emittedBlocks;
  }

  finish(stopReason: string): void {
    if (this.stops !== undefined) this.feed(this.stops.flush());
    this.drainAll();
    this.closeBlock();
    if (this.ping !== undefined) clearInterval(this.ping);
    if (this.idx === 0 && !this.sawTool) {
      // parity with the buffered shape — a silent turn still answers
      // with one (empty) text block
      this.blockStart({ type: 'text', text: '' });
      this.delta({ type: 'text_delta', text: '' });
      this.blockStop();
      this.emittedBlocks.push({ type: 'text', text: '' });
    }
    let reason = stopReason;
    if (this.stops?.hit !== undefined) reason = 'stop_sequence';
    if (this.sawTool) reason = 'tool_use';
    this.stopReason = reason;
    sse(this.res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: this.stopReason, stop_sequence: this.stops?.hit ?? null },
      usage: { output_tokens: this.outputTokens() },
    });
    sse(this.res, 'message_stop', { type: 'message_stop' });
  }

  error(type: string, message: string): void {
    if (this.ping !== undefined) clearInterval(this.ping);
    this.drainAll();
    this.closeBlock();
    sse(this.res, 'error', { type: 'error', error: { type, message } });
  }

  outputTokens(): number {
    // estimateTokens floors at 1 — a genuinely silent turn reports 0, not
    // a phantom token (amazon-q #566)
    return this.acc === '' ? 0 : estimateTokens(this.acc);
  }
}

/** The model message_start names — the applied pin (a `provider/model`
 *  request id or the configured entry pin) wins; a bare foreign id
 *  (claude-sonnet-*) is a display label and echoes as one. */
function servedModel(
  requestModel: string | undefined,
  opts: ProviderWireOpts,
  cfg: ConductorConfig,
  body: MessagesRequest
): string {
  const id =
    requestModel ??
    opts.model ??
    cfg.entry.model ??
    (typeof body.model === 'string' ? body.model : undefined);
  return id?.split('/').pop() ?? 'unknown';
}

function apiError(res: ServerResponse, status: number, type: string, message: string): void {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json' });
  }
  res.end(`${JSON.stringify({ type: 'error', error: { type, message } })}\n`);
}

/** Request bodies carry base64 images, so the cap is generous — but
 *  unbounded reads are a memory-exhaustion door on any listener.
 *  32MB matches the upstream wire's own payload ceiling. */
const MAX_BODY = 32 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buf.length;
    if (bytes > MAX_BODY) {
      // leave the socket open — the caller still owes the 413 answer
      throw new Error('request body too large');
    }
    parts.push(buf);
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The 413 answer — the body stays open until the response lands, then
 *  the socket closes (we never read the rest of the request). */
function tooLarge(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('connection', 'close');
  apiError(res, 413, 'request_too_large', 'request body exceeds 32MB');
  res.once('finish', () => req.destroy());
}

/** Same ceiling on the OpenAI dialects — its own error envelope. */
function openaiTooLarge(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('connection', 'close');
  openaiError(res, 413, 'invalid_request_error', 'request body exceeds 32MB');
  res.once('finish', () => req.destroy());
}

const AVAIL = /unavailable|timeout|timed out/i;
/** Quota walls are their own wire class — the client retries on a
 *  schedule, never on a 5xx hunch. `provider_cap` is the same class:
 *  a lane cap refusal parks the caller, it is never a server fault
 *  (spec bro-x601l). */
const RATE = /rate.?limit|too many|quota|provider_cap|429/i;

/** text-char + image-wire token estimate — an image's true cost is
 *  dimension-based, not size-based; base64-length/4 is the rough wire
 *  proxy so usage reporting doesn't silently zero a large payload
 *  (amazon-q #558). */
function inputTokensOf(prompt: AcpContentBlock[]): number {
  return (
    estimateTokens(prompt.map(b => (b.type === 'text' ? b.text : '')).join('')) +
    prompt.reduce((n, b) => n + (b.type === 'image' ? Math.ceil(b.data.length / 4) : 0), 0)
  );
}

/** One settled reply → the wire, streamed or buffered. `x-bro-session`
 *  echoes ONLY an h: (client-pinned) key — echoing the internal f:
 *  fingerprint would let a client pin back into the fingerprint
 *  namespace it must never inject into. */
function respond(
  res: ServerResponse,
  body: MessagesRequest,
  view: ReplyView,
  sessionKey?: string
): void {
  const { blocks, model, stopReason, inputTokens, stopSequence } = view;
  const sessionHdr = sessionKey?.startsWith('h:') === true ? { 'x-bro-session': sessionKey } : {};
  if (body.stream === false) {
    res.writeHead(200, { 'content-type': 'application/json', ...sessionHdr });
    res.end(
      JSON.stringify({
        id: `msg_${randomBytes(12).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        content: blocks,
        model,
        stop_reason: stopReason,
        stop_sequence: stopSequence ?? null,
        usage: { input_tokens: inputTokens, output_tokens: estimateTokens(JSON.stringify(blocks)) },
      })
    );
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    ...sessionHdr,
  });
  emitBlocks(res, view);
  res.end();
}

/** Evict a conversation — failed turns, stale prefixes, dead repins
 *  all land here: out of the map, handle dropped, never reused. */
function evict(
  sessions: Map<string, ConvSession>,
  key: string | undefined,
  conv: ConvSession
): void {
  if (key !== undefined) {
    sessions.delete(key);
  }
  disposeQuiet(conv.live);
  releaseClaim(conv);
}

type PooledReply = Awaited<ReturnType<typeof acpPooledTurn>>;

interface TurnOutcome {
  reply?: PooledReply;
  conv?: ConvSession;
  reused: boolean;
  inputTokens: number;
  /** the resend carried nothing new — caller replays conv.lastReply */
  replay: boolean;
}

/** Everything one /v1/messages turn shares — built once per request so
 *  the routing helpers stay narrow. */
interface TurnEnv {
  body: MessagesRequest;
  msgs: ClientMessage[];
  prefix: string;
  peer: AcpPeer;
  cfg: ConductorConfig;
  opts: ProviderWireOpts;
  sessions: Map<string, ConvSession>;
  /** key → when its session's slot claim was taken — the cap counts
   *  an open only after that claim outlives SESSION_SLOT_TTL_MS */
  pendingOpens: Map<string, number>;
  /** Requests past the queue gate, held from `acpTurn`'s synchronous
   *  reserve to its `finally` — the maxQueue count includes the
   *  `assertSessionCap` await window a map-based tally missed. */
  inflight: Set<object>;
  /** One-shot opens in flight — they hold a provider session but no
   *  conversation slot, so the session cap tallies them separately. */
  oneShotOpens: Set<object>;
  key: string | undefined;
  /** request's stop settings — hashed into the conversation proofs so
   *  changed markers never replay a reply cut under different ones */
  stopKey: string;
  /** /v1/responses chaining: the key came from the
   *  previous_response_id ledger — msgs are the DELTA only, the
   *  session itself holds the history; skip the fingerprint proof. */
  chained?: boolean;
  /** The consumed count the predecessor response was recorded at —
   *  a session past it means the caller branched off a superseded
   *  point; linear chains match exactly. */
  chainConsumed?: number;
  parent: OtelCtx | undefined;
  requestModel: string | undefined;
  deadline: number;
  signal: AbortSignal;
  by: string;
  imageOk: boolean;
  /** The request's probe label (bro-5xm9g) — set when the client sent
   *  `x-bro-probe`; the turn rides the lane's dedicated probe session
   *  instead of the conversation proofs. */
  probe?: string;
  /** The lane's dead-loop guard (spec bro-b961a) — the churn measure
   *  behind every session this turn opens. */
  guard: AcpDeadLoopGuard;
  /** The lane's wall cooldown (spec bro-i6811) — the lane is shared by
   *  every conversation on it, so the wall that hit one conversation
   *  closes the lane for all of them. */
  cooldown: AcpLaneCooldown;
  /** The lane's pool — the turn marks it busy so the idle release
   *  (spec bro-7ira8) never fires under a running turn. */
  pool: AcpLinkPool;
  /** Called the moment a real turn is chosen (never on replay or a
   *  failed open) — it commits the wire to SSE and hands back the
   *  session-update sink the prompt pump streams deltas into
   *  (bro-728wl). Undefined for `stream:false` requests. */
  openStream?: (inputTokens: number) => PooledTurnOpts['onUpdate'];
  /** The lane's quota budget (spec bro-ezboq) — resolved once per
   *  request from `serve.limits[entry]`; undefined ⇒ ungated. */
  budget?: LaneBudget;
}

/** The lane's quota refusal (spec bro-ezboq) — the budget said no
 *  BEFORE the provider spend it prices; the client waits out
 *  `retryAfterSec` and comes back. `kind` names which axis refused:
 *  the token bucket ('rate'), the per-lane session cap ('sessions'),
 *  or the in-flight turn cap ('queue'). */
class LaneBudgetError extends Error {
  override name = 'LaneBudgetError';
  readonly kind: 'rate' | 'sessions' | 'queue';
  readonly retryAfterSec: number;

  constructor(kind: 'rate' | 'sessions' | 'queue', retryAfterSec: number, detail: string) {
    super(`bro conductor: lane budget ${kind} — ${detail}`);
    this.kind = kind;
    this.retryAfterSec = retryAfterSec;
  }
}

/** One lane's resolved budget — the configured limits plus the
 *  token-bucket gate (armed only when BOTH `requestsPerHour` and
 *  `spawnCost` are set: a bucket that cannot afford one open is not
 *  a budget — the LaneRateGate rule from providers.ts). */
interface LaneBudget {
  limits: ServeLaneLimits;
  gate?: LaneRateGate;
  /** The ledger namespace — `serve:<entry>` keeps serve's per-prompt
   *  units apart from fleet spawn-lifetime buckets on the same
   *  account (spec bro-ezboq). */
  lane: string;
}

function laneBudgetOf(cfg: ConductorConfig, entry: string): LaneBudget | undefined {
  const limits = cfg.limits?.[entry];
  if (limits === undefined) return undefined;
  const gate =
    limits.requestsPerHour !== undefined && limits.spawnCost !== undefined
      ? (() => {
          const burst = limits.burst ?? limits.requestsPerHour;
          return burst >= limits.spawnCost
            ? {
                requestsPerHour: limits.requestsPerHour,
                spawnCost: limits.spawnCost,
                burst: limits.burst,
              }
            : undefined;
        })()
      : undefined;
  return { limits, gate, lane: `serve:${entry}` };
}

/** A concurrency refusal waits for a slot, not for tokens — a short
 *  fixed retry-after, not the bucket's refill math. */
const BUDGET_CAP_RETRY_SEC = 5;

/** The token-bucket charge — refuses BEFORE the spend it prices.
 *  `cost` is in the lane's own units (turnCost/spawnCost); the ledger
 *  key carries the request's model pin so per-model budgets stay
 *  honest. Returns whether a debit landed — the refund path must
 *  only hand back what was actually taken. */
function budgetTake(env: TurnEnv, cost: number): boolean {
  const b = env.budget;
  if (b?.gate === undefined || cost <= 0) return false;
  const take = laneGateTake(b.lane, env.requestModel ?? '(default)', b.gate, { cost });
  if (take.ok) return true;
  throw new LaneBudgetError(
    'rate',
    take.retryAfterSec,
    `${b.lane} spent its ${b.gate.requestsPerHour}/h budget — retry in ${take.retryAfterSec}s`
  );
}

/** Hand a charge back — the work it priced never reached the provider
 *  (the open threw before `session/new` was accepted, spec bro-ezboq).
 *  `cost` is the amount originally taken; a gate-less lane refunds
 *  nothing because nothing was ever charged. */
function budgetRefund(env: TurnEnv, cost: number): void {
  const b = env.budget;
  if (b?.gate === undefined || cost <= 0) return;
  laneGateTake(b.lane, env.requestModel ?? '(default)', b.gate, { refund: true, cost });
}

/** The per-lane in-flight turn cap — every request past the gate holds
 *  a slot from `acpTurn`'s synchronous reserve until its `finally`, so
 *  the count includes the `assertSessionCap` await window where a
 *  second request used to slip through uncounted (review #1066). */
function assertQueue(env: TurnEnv): void {
  const max = env.budget?.limits.maxQueue;
  if (max === undefined) return;
  const inflight = env.inflight.size;
  if (inflight >= max) {
    throw new LaneBudgetError(
      'queue',
      BUDGET_CAP_RETRY_SEC,
      `${env.budget?.lane ?? 'lane'} has ${inflight} turns in flight (cap ${max})`
    );
  }
}

/** The per-lane session cap — `selfCounted` says this open is already
 *  inside the tally (the keyed path marked pendingOpens first); the
 *  one-shot path marks nothing, so its open adds one on top. Refuse
 *  when the post-open count would exceed the cap. The account-wide
 *  kind cap (assertSessionCap) still applies on top. */
function assertLaneSessions(env: TurnEnv, selfCounted = false): void {
  const max = env.budget?.limits.maxSessions;
  if (max === undefined) return;
  const held =
    env.sessions.size + env.pendingOpens.size + env.oneShotOpens.size + (selfCounted ? 0 : 1);
  if (held > max) {
    throw new LaneBudgetError(
      'sessions',
      BUDGET_CAP_RETRY_SEC,
      `${env.budget?.lane ?? 'lane'} holds ${held} sessions (cap ${max})`
    );
  }
}

/** A resend pinning a DIFFERENT model — the session re-pins and the
 *  recorded answer stays honest (it was generated under the old pin
 *  either way). */
async function repinModel(env: TurnEnv, cand: ConvSession): Promise<void> {
  if (env.requestModel === undefined || env.requestModel === cand.requestModel) return;
  try {
    await cand.live.repin(env.requestModel, env.deadline);
    cand.requestModel = env.requestModel;
  } catch (err) {
    evict(env.sessions, env.key, cand);
    throw err;
  }
}

/** The answer carries a tool call — the client would execute it a
 *  second time (bro-sy4q3). */
function toolAnswer(blocks: OutBlock[]): boolean {
  return blocks.some(b => b.type === 'tool_use');
}

/** A proven continuation — the delta turns only; an empty tail is a
 *  replay (with a repin if the resend pins a different model). */
async function continuationTurn(env: TurnEnv, cand: ConvSession): Promise<TurnOutcome> {
  // a chained request's msgs ARE the tail — the session holds the
  // head; a fingerprinted request's msgs are the resend, slice proven
  let tail = env.chained === true ? env.msgs : tailTurns(env.msgs, cand.consumed);
  // a chained request carrying a CHANGED prefix (new instructions,
  // tools, tool_choice) — the delta alone would answer under the old
  // contract; prepend the new prefix as its own turn. Unchanged
  // prefixes resend nothing.
  if (env.chained === true && env.prefix !== '' && prefixSha(env.prefix) !== cand.prefixHash) {
    tail = [{ role: 'user', content: env.prefix }, ...tail];
  }
  if (tail.length === 0) {
    // a tool answer is NEVER replayed — the client would execute the
    // call a second time; the retry asks the agent afresh (bro-sy4q3)
    if (toolAnswer(cand.lastReply.blocks)) {
      // a CHAINED retry cannot be answered afresh: evicting the
      // predecessor would break the chain the client's next request rides
      // on — it would find the predecessor gone. Fail loudly instead.
      if (env.chained === true) {
        throw new ChainBroken('previous_response_id carries a tool answer — the retry is empty');
      }
      evict(env.sessions, env.key, cand);
      return freshTurn(env, false);
    }
    // a pure retry — nothing new for the session; the caller replays
    // the recorded reply. A resend pinning a DIFFERENT model is not a
    // replay — the session re-pins and the recorded answer stays
    // honest (it was generated under the old pin either way).
    await repinModel(env, cand);
    cand.lastSeen = Date.now();
    return { reused: true, inputTokens: 0, replay: true, conv: cand };
  }
  // a trimmed reply left the session holding text the client never
  // received — continuing would generate off hidden context (bro-vfbyc)
  if (cand.divergent === true) return retireDivergent(env, cand);
  // the delta only — prior turns live in the session's own context
  const prompt = tailBlocks(tail, env.imageOk);
  const inputTokens = inputTokensOf(prompt);
  // the lane's quota budget (spec bro-ezboq) — a warm turn still spends
  // provider requests; the replay path above returned before this line
  // and pays nothing
  budgetTake(env, env.budget?.limits.turnCost ?? 1);
  cand.busy = true;
  cand.lastSeen = Date.now();
  try {
    const reply = await cand.live.prompt(prompt, env.deadline, {
      signal: env.signal,
      by: env.by,
      requestModel: env.requestModel,
      parent: env.parent,
      onUpdate: env.openStream?.(inputTokens),
    });
    return { reply, reused: true, inputTokens, replay: false, conv: cand };
  } catch (err) {
    // a failed turn poisons cacheability — evict and let the retry
    // open a fresh session rather than pile onto unknown state
    evict(env.sessions, env.key, cand);
    throw err;
  }
}

/** A divergent session retires: a fingerprinted request re-seeds fresh
 *  from the resent history (the trimmed echo included); a chained
 *  request fails loud — its delta alone cannot rebuild what the
 *  session lost (bro-vfbyc). */
function retireDivergent(env: TurnEnv, cand: ConvSession): Promise<TurnOutcome> {
  evict(env.sessions, env.key, cand);
  if (env.chained === true) {
    throw new ChainBroken(
      'previous_response_id was trimmed at the wire — the session holds more than the client received'
    );
  }
  return freshTurn(env, false);
}

/** A first (or restarted) turn — a keyed request retains a session;
 *  a keyless, busy, or already-opening key takes the one-shot path. */
/** The ACP surface's session facade — the cap before a session is
 *  opened (spec bro-bww9v).
 *
 *  Every request opens a session on the shared peer, and a retained
 *  conversation keeps one alive — so the conductor's own count is part
 *  of the host's budget. The plane counts live devin PROCESSES; the
 *  conductor's conversations share one peer, so the plane sees one
 *  where the conductor holds many: the conductor adds its own count.
 *
 *  Fails CLOSED: a cap that cannot be established is not walked past.
 *  The refusal names the cap, and the conductor's failure mapping
 *  answers it with 429 (the message carries "quota"). */
/** The lane's provider cap — `fleet.providerCaps.<backend>` armed on
 *  the lane's own entry key (spec bro-x601l). The census is the
 *  provider command's own: a plane-covered command counts the kind
 *  census; a plane-less one counts the provider-namespaced claim
 *  ledger every surface shares. */
function laneProviderCap(cfg: ConductorConfig): ProviderCapLane | undefined {
  const cap = cfg.providerCaps?.[cfg.backend];
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap <= 0) {
    return undefined;
  }
  return { provider: cfg.backend, cap };
}

interface LaneAdmissionResult {
  admissions: SessionStartAdmission[];
  refusal?: string;
  capCause?: 'provider_cap';
}

/** Admit each session-starting plane against the shared census. A command
 * can have several kind planes; the provider-only case is intentionally
 * handled by its own helper below. */
async function admitLanePlanes(args: {
  planes: SessionPlane[];
  command: string;
  agents: Record<string, Record<string, unknown>>;
  claimKey: string;
  providerCap: ProviderCapLane | undefined;
  excludePids: ReadonlySet<number>;
}): Promise<LaneAdmissionResult> {
  const admissions: SessionStartAdmission[] = [];
  try {
    for (const plane of args.planes) {
      const admission = await admitSessionStartAsync({
        plane,
        command: args.command,
        agents: args.agents,
        key: args.claimKey,
        providerCap: args.providerCap,
        excludePids: args.excludePids,
        waitMs: CAP_LOCK_WAIT_MS,
      });
      if (admission === undefined) continue;
      if (admission.refusal !== undefined) {
        return { admissions, refusal: admission.refusal, capCause: admission.capCause };
      }
      admissions.push(admission);
    }
  } catch (err) {
    releaseSessionStart(admissions.flatMap(a => a.paths));
    throw err;
  }
  return { admissions };
}

/** Admit a provider cap for a command with no kind plane. Its
 * provider-namespaced claim ledger is the complete census for that lane. */
async function admitProviderOnlyLane(
  providerCap: ProviderCapLane,
  claimKey: string
): Promise<SessionStartAdmission | undefined> {
  return admitProviderSlotAsync(providerCap, () => 0, {
    key: claimKey,
    waitMs: CAP_LOCK_WAIT_MS,
  });
}

/** Admit the provider lane when the kind planes did not refuse it. The
 * provider admission is intentionally attempted even when a kind plane
 * already admitted the command; this preserves the original nested
 * admission sequence and its shared provider-cap accounting. */
async function admitProviderOnlyLaneIfNeeded(args: {
  planes: SessionPlane[];
  providerCap: ProviderCapLane | undefined;
  claimKey: string;
  refusal: string | undefined;
}): Promise<LaneAdmissionResult> {
  if (
    args.refusal !== undefined ||
    args.providerCap === undefined
  ) {
    return { admissions: [] };
  }
  const admission = await admitProviderOnlyLane(args.providerCap, args.claimKey);
  if (admission === undefined) {
    return { admissions: [] };
  }
  if (admission.refusal !== undefined) {
    return { admissions: [], refusal: admission.refusal, capCause: admission.capCause };
  }
  return { admissions: [admission] };
}

/** The lane's full session admission — every capped plane the entry's
 *  command claims PLUS the provider lane cap (spec bro-x601l), under
 *  the same host-wide mutexes the spawn's admission takes. Shared by
 *  the conductor's request path and the brokered `/api/v1/acp`
 *  transport: a session opened on either surface draws on ONE budget.
 *
 *  Throws `SpawnError('cap')` on a refusal (the park class — the wire
 *  maps it to 429), `SpawnError` of other kinds when the count cannot
 *  be established, `LockTimeout` UNtranslated (the caller owns the
 *  degrade), and the claim's own fs error. */
export async function admitLaneCap(
  cfg: ConductorConfig,
  claimKey: string,
  /** Extra caller-owned multiplexer pids to leave out of the count
   *  (a peer the caller holds outside this process's pool registry —
   *  the test seam); the live pooled peers' pids always ride along. */
  ownPids?: ReadonlySet<number>
): Promise<() => void> {
  const command = cfg.entry.command;
  const providerCap = laneProviderCap(cfg);
  // the census never charges a shared peer for its own lock row —
  // every session inside it already holds a claim on this ledger
  const excludePids =
    ownPids === undefined ? pooledPeerPids() : new Set([...pooledPeerPids(), ...ownPids]);
  // the serialized check+claim — under the kind's OWN admission mutex,
  // the same lock the spawn's admission takes, so a request burst and
  // a fleet spawn share ONE budget. The wait is the yielding form —
  // the sync admission's Atomics.wait would park the conductor's one
  // event loop for the whole contention, stalling every request,
  // timer, and stream behind it.
  const admissions: SessionStartAdmission[] = [];
  let refusal: string | undefined;
  // the refusing lane rides WITH the refusal — the SpawnError carries
  // it as capCause so a classifier never re-parses the formatted text
  let capCause: 'provider_cap' | undefined;
  const planes = planesStartingSessions(command);
  try {
    const planeResult = await admitLanePlanes({
      planes,
      command,
      agents: cfg.agents,
      claimKey,
      providerCap,
      excludePids,
    });
    admissions.push(...planeResult.admissions);
    refusal = planeResult.refusal;
    capCause = planeResult.capCause;
    // a provider NO plane counts still gates (spec bro-x601l): the claim
    // ledger is its whole census — the lane's held claims are already
    // inside it, so the caller's own count adds nothing
    const providerResult = await admitProviderOnlyLaneIfNeeded({
      planes,
      providerCap,
      claimKey,
      refusal,
    });
    admissions.push(...providerResult.admissions);
    if (providerResult.refusal !== undefined) {
      refusal = providerResult.refusal;
      capCause = providerResult.capCause;
    }
  } catch (err) {
    // a later plane's throw (the lock outliving the wait, an
    // unverifiable count, the claim's own fs error) must not strand the
    // claims the earlier planes took — the caller never receives a
    // release for them, so they would count until the holder died
    releaseSessionStart(admissions.flatMap(a => a.paths));
    throw err;
  }
  if (refusal !== undefined) {
    releaseSessionStart(admissions.flatMap(a => a.paths));
    throw new SpawnError(refusal, 'cap', capCause);
  }
  return claimRelease(admissions.flatMap(a => a.paths));
}

async function assertSessionCap(env: TurnEnv, claimKey: string): Promise<() => void> {
  try {
    return await admitLaneCap(env.cfg, claimKey);
  } catch (err) {
    if (err instanceof LockTimeout) {
      // the mutex outlived the wait — contention is not a reason to
      // refuse a request; the un-locked check+claim still enforces
      return admitLaneCapUnlocked(env.cfg, claimKey);
    }
    if (err instanceof SpawnError) {
      if (err.kind === 'cap') {
        // the refusal itself — the wire's 429 class
        throw new Error(err.message);
      }
      // the count could not be established — fail closed, with the
      // reason the operator needs (a quota that cannot be verified is
      // not walked past)
      throw new Error(
        `bro conductor: the session cap could not be established (count unavailable) — ${err.message}`
      );
    }
    // a slot the ACP surface cannot claim refuses the request too — a
    // session whose claim the budget never saw is exactly the
    // unbudgeted session this change exists to stop
    throw new Error(
      `bro conductor: the session slot could not be claimed — ${(err as Error).message}`
    );
  }
}

/** The claim's release — the slot this request holds, given back when
 *  the session it covers is gone. A claim that outlives its session
 *  eats the cap's budget until the TTL expires it, so a retry loop
 *  would exhaust the cap on top of the quota it already burns
 *  (spec bro-b961a). Releasing twice is a no-op. */
function claimRelease(paths: string[]): () => void {
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    releaseSessionStart(paths);
  };
}

/** The conductor's lock wait on the admission mutex — a request stalled
 *  past this degrades to the un-locked check+claim rather than hang on
 *  a wedged holder. */
const CAP_LOCK_WAIT_MS = 5_000;

/** The pre-claim kind views, fail-closed — a quota whose count cannot
 *  be established is not walked past, and the reason rides the error
 *  the caller surfaces. */
function capViewsOrThrow(
  command: string,
  agents: Record<string, Record<string, unknown>> | undefined
): ReturnType<typeof sessionCapViews> {
  try {
    return sessionCapViews(command, agents);
  } catch (err) {
    // the count could not be established — fail closed, with the reason
    // the operator needs (a quota that cannot be verified is not walked
    // past)
    if (err instanceof SpawnError) {
      throw err;
    }
    throw new Error(
      `bro conductor: the session cap could not be established (count unavailable) — ${(err as Error).message}`
    );
  }
}

/** One plane's claims for this call — empty when the kind is not
 *  armed: a quota-armed kind claims its starts; an unarmed one claims
 *  only when the provider cap armed its census — the same gate the
 *  locked admission runs. The claim lands in the SAME dir the locked
 *  section's does, or locked and un-locked callers would never see
 *  each other on the census. */
function planeClaims(
  plane: SessionPlane,
  args: {
    cfg: ConductorConfig;
    command: string;
    claimKey: string;
    providerCap: ReturnType<typeof laneProviderCap>;
    armed: Set<string> | undefined;
  }
): string[] {
  const { cfg, command, claimKey, providerCap, armed } = args;
  if (armed !== undefined && !armed.has(plane.kind)) {
    return [];
  }
  return reserveSessionStart({
    kind: plane.kind,
    agents: cfg.agents,
    key: claimKey,
    count: plane.startsSessions?.(command) ?? 1,
    dir: sessionStartCensusDir(plane, cfg.agents, providerCap),
  }).paths;
}

/** The provider-namespaced claim for a command NO plane counts —
 *  that ledger is its whole census (spec bro-x601l). Empty when no
 *  provider cap arms the call. */
function providerLedgerClaims(
  providerCap: ReturnType<typeof laneProviderCap>,
  claimKey: string
): string[] {
  if (providerCap === undefined) {
    return [];
  }
  return reserveSessionStart({
    kind: providerSlotsKind(providerCap.provider),
    agents: undefined,
    key: claimKey,
    count: 1,
    dir: providerSlotsDir(providerCap.provider, providerCap.reservationsDir),
  }).paths;
}

/** The claim half of the un-locked admit — land every claim the armed
 *  kinds owe, first, so the census that follows already sees this
 *  caller. `armed` is the pre-claim selection the caller computed
 *  (undefined under a provider cap — every claiming plane arms). A
 *  repeat event's slots are already held (its key is idempotent), and
 *  a mid-loop failure hands back the claims already taken instead of
 *  stranding them against the cap. */
function collectLaneClaims(args: {
  cfg: ConductorConfig;
  command: string;
  claimKey: string;
  planes: ReturnType<typeof planesStartingSessions>;
  providerCap: ReturnType<typeof laneProviderCap>;
  armed: Set<string> | undefined;
}): string[] {
  const { claimKey, planes, providerCap } = args;
  const held: string[] = [];
  try {
    if (planes.length === 0) {
      return providerLedgerClaims(providerCap, claimKey);
    }
    for (const plane of planes) {
      held.push(...planeClaims(plane, args));
    }
    return held;
  } catch (err) {
    releaseSessionStart(held);
    throw new Error(
      `bro conductor: the session slot could not be claimed — ${(err as Error).message}`
    );
  }
}

/** The verdict half of the un-locked admit — the post-claim census:
 *  every held claim (this caller's included) already sits inside
 *  `live`, so the verdicts are the strict post-claim tests and no
 *  `starts` may be added again. Returns the refusal and its class, or
 *  `undefined` to keep the claims. A census that cannot be
 *  established throws untranslated — the caller owns the release and
 *  the error shape. */
function laneCapVerdict(args: {
  cfg: ConductorConfig;
  command: string;
  planes: ReturnType<typeof planesStartingSessions>;
  providerCap: ReturnType<typeof laneProviderCap>;
  excludePids: ReadonlySet<number>;
}): { refusal: string; provider: boolean } | undefined {
  const { cfg, command, planes, providerCap, excludePids } = args;
  const postViews = sessionCapViews(command, cfg.agents, undefined, excludePids);
  const providerRefusal =
    providerCap === undefined
      ? undefined
      : providerCapHeldRefusal(
          providerCap,
          planes.length === 0
            ? countSessionReservations(
                providerSlotsDir(providerCap.provider, providerCap.reservationsDir)
              )
            : // the combined census the locked section judges — every
              // plane the command claims on the lane, deduped on the
              // census dir the claims landed in
              providerCapCensus(planes, cfg.agents, undefined, providerCap, excludePids)
        );
  const refusal =
    providerRefusal ??
    postViews.map(sessionCapHeldRefusal).find((line): line is string => line !== undefined);
  return refusal === undefined ? undefined : { refusal, provider: providerRefusal !== undefined };
}

/** The un-locked claim+judge — the contention fallback on every caller
 *  of `admitLaneCap`, kept so a mutex that outlives the wait never
 *  stalls the request loop.
 *
 *  It claims FIRST and counts second — the mirror of the locked
 *  section's own order. A check-then-claim outside the mutex would let
 *  two contenders read the same headroom and both open past the cap;
 *  with the claim already landed, every census sees every caller, the
 *  cap's excess is REFUSED (the claim handed back), and the lane can
 *  over-refuse under a burst but never over-admit. */
export function admitLaneCapUnlocked(
  cfg: ConductorConfig,
  claimKey: string,
  /** Same multiplexer exclusion the locked path runs — caller-owned
   *  peer pids riding the live pooled registry's. */
  ownPids?: ReadonlySet<number>
): () => void {
  const command = cfg.entry.command;
  const providerCap = laneProviderCap(cfg);
  const excludePids =
    ownPids === undefined ? pooledPeerPids() : new Set([...pooledPeerPids(), ...ownPids]);
  const planes = planesStartingSessions(command);
  // the kinds whose quota gates this command — the pre-claim view only
  // decides which unarmed planes skip the claim (a provider cap arms
  // every claiming plane's census itself). Nothing armed at all means
  // the lane never gates.
  let armed: Set<string> | undefined;
  if (providerCap === undefined) {
    const views = capViewsOrThrow(command, cfg.agents);
    if (views.length === 0) {
      return claimRelease([]);
    }
    armed = new Set(views.map(v => v.kind));
  }
  const held = collectLaneClaims({ cfg, command, claimKey, planes, providerCap, armed });
  let verdict: { refusal: string; provider: boolean } | undefined;
  try {
    verdict = laneCapVerdict({ cfg, command, planes, providerCap, excludePids });
  } catch (err) {
    releaseSessionStart(held);
    if (err instanceof SpawnError) {
      throw err;
    }
    throw new Error(
      `bro conductor: the session cap could not be established (count unavailable) — ${(err as Error).message}`
    );
  }
  if (verdict !== undefined) {
    // the same refusal class the locked section throws — the wire
    // reads 'cap' as the park verdict either path takes
    releaseSessionStart(held);
    throw new SpawnError(verdict.refusal, 'cap', verdict.provider ? 'provider_cap' : undefined);
  }
  return claimRelease(held);
}

/** The one-shot path — a session on the shared peer, nothing retained. */
async function oneShotTurn(
  env: TurnEnv,
  prompt: string | AcpContentBlock[],
  inputTokens: number
): Promise<TurnOutcome> {
  // the turn half of the fused open+prompt — the spawn charge was
  // taken in freshTurn before the cap claim (spec bro-ezboq)
  budgetTake(env, env.budget?.limits.turnCost ?? 1);
  let opened = false;
  try {
    const reply = await acpPooledTurn(env.peer, env.cfg.entry, env.opts, prompt, env.deadline, {
      signal: env.signal,
      by: env.by,
      requestModel: env.requestModel,
      parent: env.parent,
      onUpdate: env.openStream?.(inputTokens),
      // the churn accounting (spec bro-b961a) — the session this turn
      // opens is charged to the conversation it belongs to
      guard: guardCtx(env),
      stallMs: env.cfg.acpStallMs ?? 300_000,
      onSessionOpened: () => {
        opened = true;
      },
    });
    return { reply, reused: false, inputTokens, replay: false };
  } catch (err) {
    if (!opened) {
      budgetRefund(env, env.budget?.limits.spawnCost ?? 1);
      budgetRefund(env, env.budget?.limits.turnCost ?? 1);
    }
    throw err;
  }
}

async function freshTurn(env: TurnEnv, candBusy: boolean): Promise<TurnOutcome> {
  // image blocks ride the wire only when the agent advertised the
  // prompt capability — serialize after link() so the negotiated
  // caps are known (bro-7izjx)
  const prompt = serializeBlocks(env.body, env.imageOk);
  const inputTokens = inputTokensOf(prompt);
  const key = env.key;
  // the lane's spawn budget (spec bro-ezboq) — EVERY freshTurn opens a
  // session (retained or one-shot), so the open charge lands before
  // the cap claim: a budget refusal takes no session-cap slot. The
  // retained path refunds it if the open itself throws.
  const spawnCost = env.budget?.limits.spawnCost ?? 1;
  const turnCost = env.budget?.limits.turnCost ?? 1;
  const spawnCharged = budgetTake(env, spawnCost);
  // the cap before a session is opened — both paths open one
  // each request opens its own session — the claim is per request, not
  // per backend (one shared claim would let every request reuse it)
  let releaseCap: () => void;
  try {
    releaseCap = await assertSessionCap(env, `conductor-${env.by}-${randomUUID()}`);
  } catch (err) {
    // the cap refused before any open — the spawn charge goes back
    if (spawnCharged) budgetRefund(env, spawnCost);
    throw err;
  }
  if (key === undefined || candBusy || env.pendingOpens.has(key)) {
    // a keyless request, or the conversation's own turn is still in
    // flight — one-shot over the same link, nothing stored. The open
    // holds a provider session no conversation key will name, so the
    // lane session cap tallies it through oneShotOpens.
    const shot = {};
    env.oneShotOpens.add(shot);
    try {
      assertLaneSessions(env, true);
      return await oneShotTurn(env, prompt, inputTokens);
    } catch (err) {
      // a budget refusal inside the one-shot happened before the pool
      // call opened anything — the spawn charge goes back (a provider
      // failure inside acpPooledTurn keeps it: the open was attempted)
      throw err;
    } finally {
      env.oneShotOpens.delete(shot);
      // the one-shot session is disposed when the turn settles — the
      // slot it held goes back to the cap (spec bro-b961a)
      releaseCap();
    }
  }
  // mark BEFORE the await — a concurrent first request on the same key
  // takes the one-shot path instead of opening a twin session whose
  // loser leaks out of the map (codeant #569). The timestamp is the
  // claim's: assertSessionCap just took the slot, so the cap check
  // knows when the reservation covering this open expires
  env.pendingOpens.set(key, Date.now());
  let live: AcpRetainedSession | undefined;
  // spend accounting (spec bro-ezboq): the turn charge lands BEFORE
  // the retain so a first turn the bucket cannot afford refuses with
  // zero provider spend; `opened` marks session/new accepted — past
  // it the open was paid even when the retain itself throws
  let opened = false;
  let turnCharged = false;
  try {
    // the per-lane session cap counts THIS open — pendingOpens was
    // marked above, so held sessions + in-flight opens is exact here
    assertLaneSessions(env, true);
    turnCharged = budgetTake(env, turnCost);
    live = await acpSessionRetain(env.peer, env.cfg.entry, env.opts, env.deadline, {
      by: env.by,
      requestModel: env.requestModel,
      parent: env.parent,
      // the churn accounting + the silence bound (spec bro-b961a)
      guard: guardCtx(env),
      stallMs: env.cfg.acpStallMs ?? 300_000,
      onSessionOpened: () => {
        opened = true;
      },
    });
    const reply = await live.prompt(prompt, env.deadline, {
      signal: env.signal,
      by: env.by,
      requestModel: env.requestModel,
      parent: env.parent,
      onUpdate: env.openStream?.(inputTokens),
    });
    const conv: ConvSession = {
      live,
      peer: env.peer,
      consumed: env.msgs.length,
      historyHash: hashTurns(env.prefix, env.msgs, env.msgs.length, env.stopKey),
      prefixHash: prefixSha(env.prefix),
      requestModel: env.requestModel,
      lastReply: { blocks: [], model: '', stopReason: '', inputTokens: 0 },
      busy: false,
      lastSeen: Date.now(),
      // a probe-keyed open lands on the lane's probe session — the
      // marker keeps later probes off the conversation proofs
      probe: env.probe === undefined ? undefined : true,
      // the session holds the cap's slot until it is disposed
      releaseCap,
    };
    return { reply, reused: false, inputTokens, replay: false, conv };
  } catch (err) {
    // the first turn died — nothing is cached yet but the acp side
    // still holds the session; drop it before surfacing
    if (live !== undefined) {
      disposeQuiet(live);
      // the prompt was attempted — both charges stand: the turn ran
    } else if (opened) {
      // session/new was accepted and the pin/setup died after — the
      // open was paid, the prompt never ran: keep the spawn charge,
      // hand the turn charge back
      if (turnCharged) budgetRefund(env, turnCost);
    } else {
      // nothing reached the provider — every charge goes back
      if (spawnCharged) budgetRefund(env, spawnCost);
      if (turnCharged) budgetRefund(env, turnCost);
    }
    // the session is gone — the slot it held goes back to the cap
    // (spec bro-b961a): a claim that outlives its session eats the
    // budget until the TTL expires it
    releaseCap();
    throw err;
  } finally {
    env.pendingOpens.delete(key);
  }
}

/** A probe turn (bro-5xm9g) — the lane's dedicated session, no
 *  conversation proofs. Probes are independent liveness checks, not
 *  continuations: each sends its FULL serialized body on the retained
 *  session, so `consumed`/`historyHash`/replay never apply. A warm
 *  probe skips `session/new` and the agent's context re-ingest — the
 *  per-probe burn drops to prompt-size on an already-open session.
 *  A cold, busy, or peer-dead probe takes `freshTurn` (which opens or
 *  one-shots and marks the new conv `probe`). */
async function probeTurn(env: TurnEnv): Promise<TurnOutcome> {
  const key = env.key;
  const cand = key !== undefined ? env.sessions.get(key) : undefined;
  const warm = cand !== undefined && cand.peer === env.peer && !cand.busy && cand.probe === true;
  if (warm) {
    const prompt = serializeBlocks(env.body, env.imageOk);
    const inputTokens = inputTokensOf(prompt);
    // a warm probe still spends a provider turn (spec bro-ezboq)
    budgetTake(env, env.budget?.limits.turnCost ?? 1);
    cand.busy = true;
    cand.lastSeen = Date.now();
    try {
      const reply = await cand.live.prompt(prompt, env.deadline, {
        signal: env.signal,
        by: env.by,
        requestModel: env.requestModel,
        parent: env.parent,
        onUpdate: env.openStream?.(inputTokens),
      });
      return { reply, reused: true, inputTokens, replay: false, conv: cand };
    } catch (err) {
      // a failed turn poisons the session — evict so the next probe
      // opens fresh rather than piling onto unknown state
      evict(env.sessions, key, cand);
      throw err;
    } finally {
      if (env.sessions.get(key ?? '') === cand) cand.busy = false;
    }
  }
  // a stale candidate (dead peer, wrong class) retires before the fresh
  // open — settleConv's overwrite would orphan its session handle
  if (cand !== undefined && !cand.busy) {
    evict(env.sessions, key, cand);
  }
  return await freshTurn(env, cand?.busy === true);
}

/** A chained request whose predecessor no longer resolves — expired,
 *  superseded, or mid-turn. The dialect maps it to a 4xx: answering
 *  from the bare delta would fabricate a history the session lost. */
class ChainBroken extends Error {}

/** Why a chained predecessor can't be honored — expired/evicted, a
 *  dead transport, an in-flight turn, or a session that moved past
 *  the recorded point (a branch attempt). */
function chainWhy(cand: ConvSession | undefined, env: TurnEnv): string | undefined {
  if (cand === undefined) return 'expired or evicted';
  if (cand.peer !== env.peer) return 'lost its transport';
  if (cand.busy) return 'has a turn in flight';
  if (env.chainConsumed !== undefined && cand.consumed !== env.chainConsumed) {
    return 'was superseded by a later response';
  }
  return undefined;
}

/** One request's acp turn — proves a stored conversation (or evicts a
 *  stale one), then routes to continuation/fresh/one-shot. */
async function acpTurn(env: TurnEnv): Promise<TurnOutcome> {
  // the peer is busy for the turn's duration — the idle release waits
  // for it (spec bro-7ira8): a peer that is answering is not idle
  env.pool.busy();
  // the queue slot reserves SYNCHRONOUSLY with the check — no await
  // sits between them, so a second request can never observe the lane
  // below cap while this one is still inside assertSessionCap
  const slot = {};
  let reserved = false;
  try {
    // the lane's in-flight turn cap (spec bro-ezboq) — refuses before
    // any session work when the lane is saturated
    assertQueue(env);
    env.inflight.add(slot);
    reserved = true;
    sweepSessions(env.sessions, Date.now());
    // probe traffic rides the lane's dedicated session — the
    // conversation proofs below are for continuing conversations,
    // and a probe is never one (bro-5xm9g)
    if (env.probe !== undefined) {
      return await probeTurn(env);
    }
    const cand = env.key !== undefined ? env.sessions.get(env.key) : undefined;
    if (env.chained === true) {
      // chained routing is strict: the named predecessor must still sit
      // at the recorded point — else fail loudly, never answer
      // history-less.
      const why = chainWhy(cand, env);
      if (why !== undefined) {
        throw new ChainBroken(`previous_response_id ${why}`);
      }
      // awaited — the pool must stay busy until the turn settles: a
      // returned promise releases the peer while the turn is still
      // running, and the idle release can drop it mid-flight
      return await continuationTurn(env, cand as ConvSession);
    }
    const usable =
      cand !== undefined &&
      cand.peer === env.peer &&
      !cand.busy &&
      cand.consumed <= env.msgs.length &&
      hashTurns(env.prefix, env.msgs, cand.consumed, env.stopKey) === cand.historyHash;
    if (usable === true) {
      return await continuationTurn(env, cand);
    }
    const candBusy = cand?.busy === true;
    if (cand !== undefined && !candBusy && env.key !== undefined) {
      // a stale key — the stored context never proved this client;
      // its session is poison for THIS conversation, retire it
      evict(env.sessions, env.key, cand);
    }
    return await freshTurn(env, candBusy);
  } finally {
    if (reserved) env.inflight.delete(slot);
    env.pool.idle();
  }
}

/** The wire surface `messages` needs — one listener's cfg, provider
 *  opts, link factory, and the provider lanes it routes across. */
interface WireCtx {
  cfg: ConductorConfig;
  opts: ProviderWireOpts;
  /** The link factory — keyed by the ENTRY, so one agent serves every
   *  route that reaches its entry. */
  link: (entry: string, parent?: OtelCtx) => Promise<AcpPeer>;
  /** Every provider lane the gateway serves — keyed by its ENTRY. The
   *  default backend plus the exposed ones, each with its own acp pool. */
  lanes: Map<string, ProviderLane>;
  /** The PUBLIC routes — route name → entry key. The router's table. */
  routes: Map<string, string>;
  /** The catalog cache — the lanes' rows, read ONCE. */
  catalog: CatalogCache;
}

/** The catalog cache — what the gateway serves, read from the providers
 *  ONCE and kept. A client asking "what models do you serve?" must not
 *  cost a provider round trip per request: the lanes are enumerated at
 *  start and on an operator's explicit refresh
 *  (POST /api/v1/models/reload), never as a side effect of a read. */
interface CatalogCache {
  /** the cached rows — undefined until a read lands. An EMPTY array is a
   *  real answer (a lane that advertises nothing). */
  rows?: RoutedModel[];
  /** the lanes that failed at the last read — the degradation rides
   *  every answer that serves the cached rows. */
  failures: string[];
  /** when the cached rows were read. */
  fetchedAtMs?: number;
  /** the read in flight — a burst of clients waits on ONE read, never
   *  one read each. */
  inflight?: Promise<void>;
  /** Monotonically advances on reload so stale reads cannot publish. */
  generation: number;
}

/** The catalog's freshness — what a refresh reports. */
export interface CatalogSnapshot {
  /** the rows the catalog now holds */
  models: number;
  /** when they were read */
  fetchedAtMs: number;
  /** the lanes that failed — a partial catalog says which */
  failures: string[];
}

/** One provider's LANE — the runtime carrier of an ENTRY: its model pin,
 *  its acp pool, and the conversations it carries. A request rides ONE
 *  lane: the one its model's route names, else the default backend.
 *  Sessions are per lane: the same conversation key under two providers
 *  is two conversations, each held in its own provider's context.
 *
 *  A lane is per ENTRY, never per route: two routes naming one entry
 *  share this lane — one agent, one pool, one set of conversations
 *  (spec bro-jxw7p). */
interface ProviderLane {
  /** The ENTRY key — the private config name. The pool, the spawn label
   *  and the session map live under it. */
  entry: string;
  /** The PUBLIC routes that reach this lane. */
  routes: string[];
  /** The route the catalog advertises this lane under — the first
   *  DECLARED route for its entry. */
  primary: string;
  cfg: ConductorConfig;
  opts: ProviderWireOpts;
  pool: AcpLinkPool;
  sessions: Map<string, ConvSession>;
  pendingOpens: Map<string, number>;
  /** Requests past the queue gate — the maxQueue count (spec
   *  bro-ezboq). */
  inflight: Set<object>;
  /** One-shot opens in flight — sessions the cap must count that no
   *  conversation key will ever name (spec bro-ezboq). */
  oneShotOpens: Set<object>;
  /** The lane's dead-loop guard (spec bro-b961a) — one per lane, so a
   *  conversation's churn is counted against its own provider. */
  guard: AcpDeadLoopGuard;
  /** The lane's wall cooldown (spec bro-i6811) — the provider's rate
   *  wall closes the spawn path until it ends. */
  cooldown: AcpLaneCooldown;
  /** The lane's last successful catalog read (bro-5xm9g) — /v1/models
   *  probes collapse to one `session/new` per window instead of one
   *  per request. Failures are never cached: a lane that recovers is
   *  re-read on the next request. */
  catalogCache?: { at: number; rows: RoutedModel[] };
  /** The lane's catalog read in flight (bro-5xm9g) — concurrent cold
   *  /v1/models requests share it (single-flight) instead of each
   *  paying a fresh child + `session/new`. A settled read leaves only
   *  catalogCache (success) or nothing (failure) behind. */
  catalogInflight?: Promise<LaneCatalog>;
}

/** A routing decision — the LANE that serves the request and the ROUTE
 *  it answers under. The route is the public identity an operator reads
 *  in the journal; the lane owns the agent and the conversation. */
interface Routing {
  lane: ProviderLane;
  route: string;
}

/** The lane a name names — a chain's lane, or the provider prefix on a
 *  requested model. Undefined when no lane carries the name. */
function laneNamed(wire: WireCtx, name: string | undefined): ProviderLane | undefined {
  if (name === undefined) return undefined;
  const entry = wire.routes.get(name);
  return entry === undefined ? undefined : wire.lanes.get(entry);
}

/** The lane a request rides — the model's `<route>/<model>` prefix when
 *  it names a route, else the default backend. A bare id (or a prefix
 *  naming no route) rides the default: a model id the default's catalog
 *  cannot serve is that lane's own verdict — the gateway must not 400 a
 *  client for a model it simply does not route. A chained /v1/responses
 *  request rides its PREDECESSOR's lane — that chain already lives in
 *  one provider's context — and answers under the route the predecessor
 *  answered under, not under the incoming model's prefix. */
function routeOf(wire: WireCtx, model: string | undefined, chain?: ChainEntry): Routing {
  const chained = chain === undefined ? undefined : wire.lanes.get(chain.lane);
  if (chained !== undefined && chain !== undefined) {
    return { lane: chained, route: chain.route };
  }
  const head = model?.includes('/') === true ? model.slice(0, model.indexOf('/')) : undefined;
  const named = laneNamed(wire, head);
  if (named !== undefined) return { lane: named, route: head as string };
  const fallback = wire.lanes.get(wire.cfg.backend);
  // the default lane is built unconditionally at proxy construction —
  // a missing one is a wiring bug, not an unroutable model
  if (fallback === undefined) {
    throw new Error(`bro conductor: no lane for default backend '${wire.cfg.backend}'`);
  }
  // nothing matched: the default lane answers under its ADVERTISED route
  return { lane: fallback, route: fallback.primary };
}

/** `provider/model` ids are a real pin — resolved against the agent's
 *  own catalog; bare foreign ids (claude-sonnet-*) are display labels.
 *  Claude pins context variants as `model[1m]` — the bracket suffix is
 *  a client-side opt-in, not a different model; strip it or the
 *  catalog lookup 500s (bro-0g2l3). */
function requestModelOf(body: MessagesRequest): string | undefined {
  const raw = typeof body.model === 'string' ? body.model.trimEnd() : undefined;
  const open = raw?.lastIndexOf('[') ?? -1;
  const inner = open >= 0 && raw?.endsWith(']') ? raw.slice(open + 1, -1) : undefined;
  const m = inner !== undefined && /^\d+[km]?$/i.test(inner) ? raw?.slice(0, open).trimEnd() : raw;
  return m?.includes('/') ? m : undefined;
}

/** A provider wall on this lane (spec bro-i6811) — arm the cooldown so
 *  the NEXT request is refused BEFORE a peer is spawned. Only the
 *  account's own "no" closes the lane: a timeout, a bad model name or a
 *  broken peer is a failure of this turn, not proof that the account is
 *  under a wall.
 *
 *  The arming POLICY lives in the provider layer (`armWallFromError`),
 *  so the conductor and the brokered transport cannot drift apart. */
function armWall(lane: ProviderLane, err: unknown): void {
  // the refusal is not a wall — re-arming on it would extend the wait
  // forever, one client request at a time
  if (err instanceof AcpCooldownError) {
    otelEvent('conductor.cooldown', {
      backend: lane.entry,
      reason: err.reason,
      retry_after: err.retryAfterSec,
      walls: lane.cooldown.wallCount(),
      refused: true,
    });
    return;
  }
  // a lane-budget refusal is bro's own pacing, not the account's "no"
  // (spec bro-ezboq) — it must never arm the provider cooldown
  if (err instanceof LaneBudgetError) {
    return;
  }
  const armed = armWallFromError(lane.cooldown, err);
  if (armed === undefined) {
    return;
  }
  otelEvent('conductor.cooldown', {
    backend: lane.entry,
    reason: armed.wall.reason,
    retry_after: armed.wall.retryAfterSec,
    walls: lane.cooldown.wallCount(),
    refused: false,
    armed: armed.armed,
  });
}

/** A failed turn — on an open SSE stream the failure travels as an
 *  in-stream error event (the wire's own dead-stream shape); pre-commit
 *  it is an anthropic-shaped HTTP status. */
function turnError(
  res: ServerResponse,
  err: unknown,
  live: LiveTurn | undefined,
  backend: string,
  t0: number
): void {
  const msg = err instanceof Error ? err.message : String(err);
  const avail = AVAIL.test(msg);
  const rate = RATE.test(msg);
  const unknownModel = err instanceof AcpUnknownModelError;
  // the dead-loop refusal (spec bro-b961a) — the churn was stopped
  // before it cost a session; the client waits and tries again
  const deadLoop = err instanceof AcpDeadLoopError ? err : undefined;
  // the cooldown refusal (spec bro-i6811) — the lane is under a
  // provider wall; no session was opened, so the client waits out the
  // retry-after and comes back
  const cooling = err instanceof AcpCooldownError ? err : undefined;
  // the lane-budget refusal (spec bro-ezboq) — bro's own pacing said
  // no before provider spend; same 429 + retry-after wire shape
  const budget = err instanceof LaneBudgetError ? err : undefined;
  let liveType = 'api_error';
  if (avail) liveType = 'overloaded_error';
  if (rate) liveType = 'rate_limit_error';
  if (deadLoop) liveType = 'rate_limit_error';
  if (cooling) liveType = 'rate_limit_error';
  if (budget) liveType = 'rate_limit_error';
  if (unknownModel) liveType = 'not_found_error';
  if (live !== undefined) {
    live.error(liveType, `bro conductor: ${msg}`);
    res.end();
    otelEvent('conductor.error', {
      backend,
      status: 200,
      duration_ms: Date.now() - t0,
      error: msg.slice(0, 200),
    });
    return;
  }
  let status = 500;
  if (avail) status = 529;
  if (rate) status = 429;
  if (rate) res.setHeader('retry-after', '30');
  if (deadLoop) {
    // the refusal is the guard's cooldown, not a quota wall
    status = 429;
    res.setHeader('retry-after', '60');
    otelEvent('conductor.deadloop', {
      backend,
      scope: deadLoop.scope,
      kind: deadLoop.kind,
      opens: deadLoop.opens,
      budget: deadLoop.budget,
    });
  }
  if (cooling) {
    // the lane is cooling down after a provider wall (spec bro-i6811):
    // the refusal cost no session, and the retry-after says when the
    // client may come back
    status = 429;
    res.setHeader('retry-after', String(cooling.retryAfterSec));
  }
  if (budget) {
    // the lane's own budget refused before provider spend (spec
    // bro-ezboq): same wire shape as the wall cooldown — 429 +
    // retry-after, and the journal names which axis said no
    status = 429;
    res.setHeader('retry-after', String(budget.retryAfterSec));
    otelEvent('conductor.lanebudget', {
      backend,
      kind: budget.kind,
      retry_after: budget.retryAfterSec,
    });
  }
  if (unknownModel) {
    status = 404;
    // A bad model pin is terminal for this request. Do not let a retry hint
    // inherited from a provider error invite clients to retry a 404.
    res.removeHeader('retry-after');
  }
  otelEvent('conductor.error', {
    backend,
    status,
    duration_ms: Date.now() - t0,
    error: msg.slice(0, 200),
  });
  apiError(res, status, liveType, `bro conductor: ${msg}`);
}

/** The turn settled — every client message (including the echoes the
 *  session just proved it holds) is consumed context now. Re-insert on
 *  every hit: insertion order is the LRU order sweepSessions' overflow
 *  eviction relies on. */
function settleConv(
  sessions: Map<string, ConvSession>,
  key: string | undefined,
  conv: ConvSession,
  body: MessagesRequest,
  view: ReplyView,
  stopKey: string,
  chained?: boolean,
  divergent?: boolean
): void {
  const all = body.messages ?? [];
  if (chained === true) {
    // the delta already landed in the session's own context — the
    // cumulative count is bookkeeping only; no client-side history
    // exists to re-hash, so the fingerprint proof can never apply
    conv.consumed += all.length;
    conv.historyHash = '';
  } else {
    conv.consumed = all.length;
    conv.historyHash = hashTurns(prefixText(body), all, all.length, stopKey);
  }
  conv.prefixHash = prefixSha(prefixText(body));
  // a trimmed wire answer diverges the session from the client's view —
  // once set it never clears: the hidden text stays in context until
  // the session is retired
  if (divergent === true) conv.divergent = true;
  // the turn's own settlement releases the session — busy spans prompt
  // AND settle so a same-key request can never slip into the window
  // where the wire verdict (divergent, historyHash, lastReply) is
  // still unwritten (coderabbit #610)
  conv.busy = false;
  conv.lastReply = view;
  if (key === undefined) return;
  sessions.delete(key);
  sessions.set(key, conv);
}

/** One content block the renderer cannot read. A `null` block throws
 *  inside `blockText`, a primitive mis-renders as its `[undefined]`
 *  marker, and a text block whose `text` is not a string collapses to
 *  silence through join — broken input the gate answers 400. The
 *  values a block's renderer TOUCHES are checked too: a tool_result's
 *  content must be a string or an array of objects — `.map(c => c.text)`
 *  on a null entry throws the same way (cubic, PR #888). */
const badBlock = (b: unknown): boolean => {
  if (b === null || typeof b !== 'object') return true;
  const blk = b as { type?: unknown; content?: unknown; text?: unknown };
  // a block with no type string is not an unknown block — it is no
  // block at all; `[undefined]` is a marker for a real type, not this
  if (typeof blk.type !== 'string') return true;
  if (blk.type === 'text') return typeof blk.text !== 'string';
  if (blk.type !== 'tool_result' || blk.content === undefined) return false;
  if (typeof blk.content === 'string') return false;
  if (!Array.isArray(blk.content)) return true;
  return blk.content.some(c => c === null || typeof c !== 'object');
};

/** One turn the wire cannot carry — a role the transcript has no voice
 *  for, or content that is neither text nor blocks. A `role:'system'`
 *  turn IS legal: it is context, and the lift moves it to the system
 *  slot instead of the conversation. */
const badTurn = (m: unknown): boolean => {
  if (m === null || typeof m !== 'object') return true;
  const msg = m as ClientMessage;
  if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'system') return true;
  if (typeof msg.content === 'string') return false;
  if (!Array.isArray(msg.content)) return true;
  return msg.content.some(badBlock);
};

/** The messages shape gate — the canonical body, or undefined when the
 *  array is missing, empty, or holds a turn the wire cannot carry.
 *  A conversation needs a USER turn to answer: a system turn is
 *  context, and an assistant-only request has nothing to reply to. */
function canonicalMessages(body: MessagesRequest): MessagesRequest | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  if (body.messages.some(badTurn)) return undefined;
  const canonical = liftSystemTurns(body);
  const turns = canonical.messages ?? [];
  if (turns.length === 0) return undefined;
  if (!turns.some(m => m.role === 'user')) return undefined;
  return canonical;
}

/** Request validation → 4xx answers. Returns the parsed body, or
 *  undefined once the error was written. */
async function parseMessagesBody(
  req: IncomingMessage,
  res: ServerResponse
): Promise<{ body: MessagesRequest; raw: string } | undefined> {
  let body: MessagesRequest;
  let raw: string;
  try {
    raw = await readBody(req);
    body = JSON.parse(raw) as MessagesRequest;
  } catch (err) {
    if (err instanceof Error && err.message === 'request body too large') {
      tooLarge(req, res);
      return undefined;
    }
    apiError(res, 400, 'invalid_request_error', 'malformed JSON body');
    return undefined;
  }
  if (body === null || typeof body !== 'object') {
    apiError(res, 400, 'invalid_request_error', 'request body must be a JSON object');
    return undefined;
  }
  const canonical = canonicalMessages(body);
  if (canonical === undefined) {
    apiError(
      res,
      400,
      'invalid_request_error',
      'messages: a non-empty array of {role: user|assistant|system, content} turns with at least one user turn is required'
    );
    return undefined;
  }
  if (stopSeqsOf(canonical) === undefined) {
    apiError(
      res,
      400,
      'invalid_request_error',
      'stop_sequences: an array of non-empty strings is required'
    );
    return undefined;
  }
  return { body: canonical, raw };
}

/** stop_reason for the settled record — a parsed tool_use or a stop
 *  hit outrank the transport's raw code. The backend reason still
 *  canonicalizes first: an unmapped one overridden by precedence keeps
 *  its otel breadcrumb (bro-6fk80). */
function settledStopReason(
  blocks: OutBlock[],
  reply: PooledReply,
  stopHit: string | undefined
): string {
  const canonical = canonicalStopReason(reply.stopReason);
  if (blocks.some(b => b.type === 'tool_use')) return 'tool_use';
  if (stopHit !== undefined) return 'stop_sequence';
  return canonical;
}

/** The shared acpTurn envelope — the lane's config, its sessions, the
 *  deadline and the provenance every dialect spells the same way. The
 *  three dialects differ only in their openStream and their chaining. */
function laneTurnEnv(
  lane: ProviderLane,
  peer: AcpPeer,
  d: {
    body: MessagesRequest;
    key: string | undefined;
    stopKey: string;
    parent: OtelCtx | undefined;
    requestModel: string | undefined;
    signal: AbortSignal;
    probe?: string;
  }
): TurnEnv {
  return {
    body: d.body,
    msgs: d.body.messages ?? [],
    prefix: prefixText(d.body),
    peer,
    cfg: lane.cfg,
    opts: lane.opts,
    sessions: lane.sessions,
    pendingOpens: lane.pendingOpens,
    inflight: lane.inflight,
    oneShotOpens: lane.oneShotOpens,
    key: d.key,
    stopKey: d.stopKey,
    parent: d.parent,
    requestModel: d.requestModel,
    deadline: Date.now() + lane.cfg.timeoutMs,
    signal: d.signal,
    // the spawn label names the ENTRY — two routes reaching one entry
    // share the agent, so they share the label too
    by: `conductor:${lane.entry}`,
    imageOk: peer.caps?.image === true,
    probe: d.probe,
    guard: lane.guard,
    cooldown: lane.cooldown,
    pool: lane.pool,
    budget: laneBudgetOf(lane.cfg, lane.entry),
  };
}

/** The guard's context for one turn (spec bro-b961a) — the conversation
 *  the session belongs to, and the peer behind it. A keyless request
 *  (no history to fingerprint) rides the peer's own scope: it has no
 *  conversation to attribute, but its churn still counts. */
function guardCtx(env: TurnEnv): AcpGuardCtx {
  return {
    guard: env.guard,
    scope: env.key ?? `peer:${env.by}`,
    peer: env.by,
    // the lane's wall cooldown rides along (spec bro-i6811) — the
    // provider layer refuses the session open while the wall holds,
    // so no client of this lane can spend a session on it
    cooldown: env.cooldown,
  };
}

/** The SSE opener for a streamed Messages turn — a streamed answer
 *  commits to SSE at turn start: headers and message_start leave before
 *  the first delta; a failed turn lands as an in-stream error event, the
 *  wire's own dead-stream shape. x-accel-buffering:no stops a proxy from
 *  re-buffering the stream back into one end-of-turn burst (amazon-q
 *  #566). `set` hands the LiveTurn back so the caller's catch/finish
 *  paths can reach it. */
function messagesStreamOpener(
  res: ServerResponse,
  lane: ProviderLane,
  body: MessagesRequest,
  requestModel: string | undefined,
  key: string | undefined,
  stops: StopFilter,
  set: (live: LiveTurn) => void
): ((inputTokens: number) => PooledTurnOpts['onUpdate']) | undefined {
  const tools = clientTools(body.tools);
  if (body.stream === false) {
    // the buffered leg writes no stream — it collects the calls the
    // bridge made, in the agent's own markup, so the answer parses
    // them like the agent's (bro-sy4q3)
    const contract = clientToolContract(body.tool_choice);
    // the bridged ids — a repeated tool_call must not reach the client
    // twice: the client would run the call again
    const bridged = new Set<string>();
    return () => u => {
      if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        // the text lands WITH the calls, in the order they arrived — a
        // call keeps its place between the words
        stops.feed(u.content.text);
        return;
      }
      // a stop_sequence hit ends the turn: a call that arrives after the
      // cut is not part of the answer
      if (stops.hit !== undefined) return;
      const call = clientCall(u, tools, contract);
      if (call === undefined) return;
      if (call.toolCallId !== undefined) {
        if (bridged.has(call.toolCallId)) return;
        bridged.add(call.toolCallId);
      }
      stops.addCall(`${OPEN_TAG}${callPayload(call.name, call.input)}${CLOSE_TAG}`);
    };
  }
  return inputTokens => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      // h: pins echo like respond()'s — the internal f:
      // fingerprint stays server-side
      ...(key?.startsWith('h:') === true ? { 'x-bro-session': key } : {}),
    });
    const live = new LiveTurn(
      res,
      servedModel(requestModel, lane.opts, lane.cfg, body),
      inputTokens,
      stops,
      lane.cfg.keepaliveMs ?? 10_000,
      body.tool_choice?.type !== 'none',
      tools,
      clientToolContract(body.tool_choice)
    );
    set(live);
    return live.onUpdate;
  };
}

/** The default classifier cap — the env pin rides resolveFastLane;
 *  this is the fallback the shape test uses when the lane is unarmed
 *  (the unrouted marker still needs a boundary). */
const FAST_MAX_TOKENS = 2048;

/** The client-internal shape (spec bro-6asnu) — both signals must
 *  hold: `tools` absent or empty (a claude-code main turn always
 *  carries the catalog, internal calls never do) AND `max_tokens`
 *  within the cap (the field is API-required so it is always present;
 *  internal calls cap ≤ ~1k where session turns ask 32k). Ambiguity
 *  always resolves to the session lane — a false fast-lane hit would
 *  answer a real turn with the wrong model, a false session hit only
 *  costs latency the client already budgets. */
function fastShaped(body: MessagesRequest, maxTokens: number): boolean {
  if (body.tools !== undefined && body.tools.length > 0) {
    return false;
  }
  const cap = body.max_tokens;
  return typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && cap <= maxTokens;
}

/** The fast-lane decision once per /v1/messages — `fast` forwards
 *  upstream, `session` conducts. `unrouted` marks a fast-shaped call
 *  the session lane still answers for lack of an upstream key — the
 *  observability for "wire a fast upstream". */
function fastLaneOf(
  body: MessagesRequest,
  cfg: ConductorConfig
): { lane: 'fast' | 'session'; unrouted?: true } {
  if (!fastShaped(body, cfg.fast?.maxTokens ?? FAST_MAX_TOKENS)) {
    return { lane: 'session' };
  }
  if (cfg.fast !== undefined) {
    return { lane: 'fast' };
  }
  // a disabled lane is the operator's intent — only a missing upstream
  // key earns the unrouted observability marker
  return cfg.fastDisabled === true ? { lane: 'session' } : { lane: 'session', unrouted: true };
}

/** The probe wall gate (bro-5xm9g) — a probe on a cooling lane is
 *  refused BEFORE `wire.link()` would spawn the pooled peer: the probe
 *  exists to measure the lane, and a lane that already said no has
 *  nothing to measure. Answers the cooldown's own 429 + `retry-after`
 *  and returns true; an open lane returns false and the turn proceeds. */
function probeWallRefusal(
  res: ServerResponse,
  lane: ProviderLane,
  route: string,
  t0: number,
  probe: string
): boolean {
  const wall = lane.cooldown.refusal();
  if (wall === undefined) return false;
  otelEvent('conductor.turn', {
    backend: route,
    probe: true,
    probe_label: probe,
    skipped: 'wall',
    session_reused: false,
    session_key_ns: 'probe',
    input_tokens: 0,
    output_tokens: 0,
    duration_ms: Date.now() - t0,
  });
  res.setHeader('retry-after', String(wall.retryAfterSec));
  apiError(
    res,
    429,
    'rate_limit_error',
    `bro conductor: probe skipped — the lane is cooling down (${wall.reason}) — retry in ${wall.retryAfterSec}s`
  );
  return true;
}

async function messages(
  req: IncomingMessage,
  res: ServerResponse,
  wire: WireCtx,
  parent: OtelCtx | undefined
): Promise<void> {
  const parsed = await parseMessagesBody(req, res);
  if (parsed === undefined) return;
  const { body, raw } = parsed;
  const t0 = Date.now();
  // the fast lane (spec bro-6asnu) — a classifier-shaped call byte-
  // forwards to the direct upstream instead of paying session/new
  const fl = fastLaneOf(body, wire.cfg);
  otelEvent('conductor.lane', {
    backend: wire.cfg.backend,
    lane: fl.lane,
    ...(fl.unrouted === true ? { unrouted: true } : {}),
    ...(typeof body.model === 'string' ? { model: body.model.slice(0, 120) } : {}),
  });
  if (fl.lane === 'fast') {
    const fast = wire.cfg.fast as FastLane; // fastLaneOf proved the lane armed
    // the upstream answers the id the client sent — the model pin
    // exists for the inherited-lane case (devin/swe-2-max names a
    // conductor-only wire no upstream serves)
    // the upstream gets the client's own bytes — the canonicalized body
    // carries lifted `systemTurns` a strict Messages upstream rejects.
    // The model pin rewrites the RAW json so no other field changes
    // shape (the pin exists for the inherited-lane case: devin/swe-2-max
    // names a conductor-only wire no upstream serves).
    const payload =
      fast.model === undefined
        ? raw
        : JSON.stringify({ ...(JSON.parse(raw) as Record<string, unknown>), model: fast.model });
    await forwardBody(req, res, fast, { payload, timeoutMs: wire.cfg.timeoutMs });
    return;
  }
  const key = conversationKey(req, body);
  const stopSeqs = stopSeqsOf(body) ?? [];
  const stopKey = stopKeyOf(stopSeqs);
  // one filter per turn — the streamed leg feeds it delta-by-delta,
  // the buffered leg cuts the settled text post-hoc. Either way the
  // recorded reply is `stops.emitted` — exactly what the client saw.
  const stops = new StopFilter(stopSeqs);
  // the lane this request rides — the model's route prefix names it —
  // and the route it answers under (the public identity the journal
  // records)
  const requestModel = requestModelOf(body);
  const { lane, route } = routeOf(wire, requestModel);
  // probe traffic (bro-5xm9g) — `x-bro-probe` marks a health/live-check
  // turn: it rides the lane's dedicated probe session (key
  // `probe:<entry>`), never the conversation proofs, and a walled lane
  // refuses it BEFORE a peer spawn — a probe exists to measure the
  // lane, and a lane that already said no has nothing to measure
  const probe = probeLabelOf(req);
  const turnKey = probe === undefined ? key : `probe:${lane.entry}`;
  if (probe !== undefined && probeWallRefusal(res, lane, route, t0, probe)) return;
  // set when a streamed turn actually opens — a replay or a failed
  // session open never commits the wire to SSE
  let live: LiveTurn | undefined;
  let out: TurnOutcome;
  try {
    const peer = await wire.link(lane.entry, parent);
    const ac = new AbortController();
    // a dropped client cancels the acp turn — no orphan devin session
    res.once('close', () => ac.abort());
    out = await acpTurn({
      ...laneTurnEnv(lane, peer, {
        body,
        key: turnKey,
        stopKey,
        parent,
        requestModel,
        signal: ac.signal,
        probe,
      }),
      // a streamed answer commits to SSE at turn start — headers and
      // message_start leave before the first delta; a failed turn lands
      // as an in-stream error event, the wire's own dead-stream shape.
      // The turn layer fires this only once a real pump is chosen — a
      // replay never opens the stream, a failed open still answers an
      // HTTP status.
      openStream: messagesStreamOpener(res, lane, body, requestModel, turnKey, stops, l => {
        live = l;
      }),
    });
  } catch (err) {
    // the account's own "no" closes the lane (spec bro-i6811) — the
    // next request is refused before it spends a session
    armWall(lane, err);
    turnError(res, err, live, route, t0);
    return;
  }
  // a resend that carried nothing new — replay the recorded reply,
  // no agent round-trip was paid
  if (out.replay === true) {
    respond(res, body, out.conv?.lastReply ?? EMPTY_VIEW, turnKey);
    return;
  }
  const reply = out.reply as PooledReply;
  const inputTokens = out.inputTokens;
  // a live stream pushed the wire deltas as they landed — finish()
  // closes the event shape; the recorded reply is whatever the filter
  // let through — byte-identical to the client's own view
  live?.finish(canonicalStopReason(reply.stopReason));
  if (live === undefined) {
    // the buffered leg's cut lands post-hoc through the same filter —
    // unless its text already landed with the calls, in order
    if (!stops.sawText) stops.feed(reply.text);
    stops.flush();
  }
  const view: ReplyView = {
    // a streamed turn records the blocks it emitted — a mid-tag
    // narration corrupts the flat markup a re-parse would read
    // (bro-cfwc1); the buffered leg carries no narration, so its
    // post-hoc parse stands
    blocks: live?.blocks ?? parseReply(stops.emitted, body.tool_choice?.type !== 'none'),
    model: reply.model,
    stopReason: live?.stopReason ?? '',
    stopSequence: stops.hit,
    inputTokens,
  };
  if (live === undefined) {
    view.stopReason = settledStopReason(view.blocks, reply, stops.hit);
  }
  if (out.conv !== undefined) {
    // a stop hit swallowed post-marker output the session still holds —
    // the conversation diverged from the client's view (bro-vfbyc)
    settleConv(
      lane.sessions,
      turnKey,
      out.conv,
      body,
      view,
      stopKey,
      undefined,
      stops.hit !== undefined
    );
  }
  otelEvent('conductor.turn', {
    // the ROUTE that answered — the public identity an operator reads
    backend: route,
    model: reply.model,
    stop_reason: view.stopReason,
    stream: body.stream !== false,
    session_reused: out.reused,
    session_key_ns: keyNs(turnKey),
    ...(probe !== undefined ? { probe: true, probe_label: probe } : {}),
    input_tokens: inputTokens,
    output_tokens: live?.outputTokens() ?? estimateTokens(reply.text),
    duration_ms: Date.now() - t0,
  });
  if (live !== undefined) {
    // the streamed answer already wrote itself — finish() closed the
    // event sequence; only the socket remains
    res.end();
    return;
  }
  respond(res, body, view, turnKey);
}

/** Replay fallback shape — a replay always carries a conv, the empty
 *  view only keeps the types honest. */
const EMPTY_VIEW: ReplyView = { blocks: [], model: '', stopReason: '', inputTokens: 0 };

// --- openai /v1/responses dialect (bro-zkpju) --------------------------
//
// Codex's wire. The dialect owns ingress translation (input items →
// the canonical MessagesRequest — sessions, retention, the tools
// contract, and stop filters all reuse the anthropic machinery) and
// egress rendering (OpenAI's item-ordered SSE or a buffered Response).

interface RespItem {
  type?: string;
  role?: string;
  content?: string | { type?: string; text?: string; image_url?: string }[];
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
}

interface ResponsesRequest {
  model?: string;
  instructions?: string;
  input?: string | RespItem[];
  tools?: { type?: string; name?: string; description?: string; parameters?: unknown }[];
  tool_choice?: string | { type?: string; name?: string };
  reasoning?: { effort?: string };
  previous_response_id?: string;
  store?: boolean;
  stream?: boolean;
  max_output_tokens?: number;
}

function openaiError(res: ServerResponse, status: number, type: string, message: string): void {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json' });
  }
  res.end(JSON.stringify({ error: { message, type, param: null, code: null } }));
}

/** reasoning.effort folds into the composite model pin — `base-effort`
 *  resolves base + thought_level leaf in one pin (devin's swe-2
 *  family). An existing effort leaf is replaced, not stacked. */
const EFFORT = /-(none|min|minimal|low|medium|high|max)$/i;
function effortModel(model: string | undefined, effort: string | undefined): string | undefined {
  if (effort === undefined || effort === '') return model;
  const base = model?.replace(EFFORT, '') ?? model;
  return base === undefined ? undefined : `${base}-${effort}`;
}

/** One input item → canonical turn rows. function_call carries the
 *  call's markup through the tool_use block type — blockText's
 *  serialization IS the <tool_call> wire form, so history replays
 *  verbatim. */
/** A function_call item replays as an assistant tool_use block. */
function functionCallToMessages(it: RespItem): ClientMessage[] {
  let input: unknown;
  try {
    input = JSON.parse(it.arguments ?? '{}');
  } catch {
    throw new Error(
      `function_call arguments are not valid JSON (call_id=${it.call_id ?? it.id ?? 'unknown'}, name=${it.name ?? 'unknown'}): ${it.arguments}`
    );
  }
  return [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: it.call_id ?? it.id ?? '',
          name: it.name ?? '',
          input,
        } as InBlock,
      ],
    },
  ];
}

/** A function_call_output item replays as a user tool_result block. */
function functionOutputToMessages(it: RespItem): ClientMessage[] {
  return [
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: it.call_id ?? '',
          content: it.output ?? '',
        } as InBlock,
      ],
    },
  ];
}

/** One input part → one block. An unsupported part is a loud error, never
 *  a silent drop — the model would answer blind to content the caller paid
 *  to send. */
function inputPartToBlock(p: { type?: string; text?: string; image_url?: string }): InBlock {
  if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
    return { type: 'text', text: p.text ?? '' } as InBlock;
  }
  if (p.type === 'input_image' && typeof p.image_url === 'string') {
    const m = /^data:([^;]+);base64,(.+)$/.exec(p.image_url);
    if (m !== null) {
      return {
        type: 'image',
        source: { type: 'base64', media_type: m[1], data: m[2] },
      } as InBlock;
    }
    // remote images aren't fetched — a silent drop would let the
    // agent "answer" about an image it never saw
    throw new Error('input_image: only data: URLs are supported');
  }
  // anything else (input_file, input_audio, computer_screenshot,
  // refusal, …) would be a silent semantic drop. Fail loudly.
  throw new Error(`unsupported input part type: ${p.type ?? 'unknown'}`);
}

/** A message item replays as its role's content parts. */
function messageToMessages(it: RespItem): ClientMessage[] {
  const raw =
    typeof it.content === 'string'
      ? [{ type: 'input_text', text: it.content }]
      : (it.content ?? []);
  const parts: InBlock[] = raw.map((p): InBlock => inputPartToBlock(p));
  return [{ role: it.role ?? 'user', content: parts }];
}

/** One Responses-API item → the chat messages the backend sees. */
function itemToMessages(it: RespItem): ClientMessage[] {
  if (it.type === 'function_call') return functionCallToMessages(it);
  if (it.type === 'function_call_output') return functionOutputToMessages(it);
  if (it.type === 'message' || it.type === undefined) return messageToMessages(it);
  // reasoning items, item_reference — opaque to the backend's own
  // reasoning; nothing to replay
  return [];
}

function respToolChoice(c: ResponsesRequest['tool_choice']): MessagesRequest['tool_choice'] {
  return wireToolChoice(
    typeof c === 'string' ? c : c?.type,
    typeof c === 'object' ? c.name : undefined
  );
}

/** A bare-string input is one user turn. */
const stringInput = (s: string): ClientMessage[] =>
  s === '' ? [] : [{ role: 'user', content: s }];

/** Text content of an input item, whatever its wire shape. */
const itemText = (it: RespItem): string =>
  typeof it.content === 'string'
    ? it.content
    : (it.content ?? [])
        .map(p => {
          if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') {
            return p.text ?? '';
          }
          // system-tier items take this path, not itemToMessages —
          // a dropped file/image here is the same blind-answer bug
          throw new Error(`unsupported input part type: ${p.type ?? 'unknown'}`);
        })
        .join('');

/** The whole request → canonical body. A translation failure (a
 *  field the dialect can't carry) throws with a client-readable
 *  message — never a silent semantic drop. */
function responsesToBody(r: ResponsesRequest): MessagesRequest {
  const items = typeof r.input === 'string' ? [] : (r.input ?? []);
  // developer- and system-tier items join `instructions` in the
  // canonical body's system slot — never a downgraded user turn
  const isDev = (i: RespItem): boolean =>
    (i.type === 'message' || i.type === undefined) &&
    (i.role === 'developer' || i.role === 'system');
  const systemText = [r.instructions, ...items.filter(isDev).map(itemText)]
    .filter((t): t is string => t !== undefined && t !== '')
    .join('\n');
  const messages: ClientMessage[] =
    typeof r.input === 'string'
      ? stringInput(r.input)
      : items.filter(i => !isDev(i)).flatMap(itemToMessages);
  // a non-function tool (web_search, file_search, …) can't reach the
  // agent — reject it loudly instead of silently dropping a paid-for
  // capability the caller thinks the agent has
  const tools = (r.tools ?? []).map(t => {
    if (t.type !== 'function' && t.type !== undefined) {
      throw new Error(
        `tools: unsupported tool type '${t.type}' — only function tools are supported`
      );
    }
    return { name: t.name, description: t.description, input_schema: t.parameters };
  });
  return {
    model: effortModel(r.model, r.reasoning?.effort),
    system: systemText === '' ? undefined : [{ text: systemText }],
    messages,
    tools: tools.length === 0 ? undefined : tools,
    tool_choice: respToolChoice(r.tool_choice),
    stream: r.stream,
  };
}

/** Output items from the canonical reply blocks — the mirror of
 *  itemToMessages. */
function blocksToOutput(blocks: OutBlock[]): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  const text = blocks
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('');
  if (text !== '' || blocks.every(b => b.type !== 'tool_use')) {
    items.push({
      id: `msg_${randomBytes(8).toString('hex')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: text === '' ? [] : [{ type: 'output_text', text, annotations: [] }],
    });
  }
  for (const b of blocks) {
    if (b.type !== 'tool_use') continue;
    items.push({
      id: b.id,
      type: 'function_call',
      call_id: b.id,
      name: b.name,
      arguments: JSON.stringify(b.input ?? {}),
      status: 'completed',
    });
  }
  return items;
}

/** Live OpenAI SSE emission — the same pending/drain pump as LiveTurn
 *  (a <tool_call> tag can still span deltas), rendered as
 *  output_item/content_part events. */
class RespLive extends TagPump {
  private idx = 0;
  private open = false;
  private acc = '';
  private itemId = `msg_${randomBytes(8).toString('hex')}`;
  private partIdx = 0;
  private curText = '';
  /** Completed output items in stream order — the SAME ids and shapes
   *  the wire saw; response.completed reports these verbatim so a
   *  client can match the final snapshot to the items it streamed. */
  private readonly items: Record<string, unknown>[] = [];

  /** The cap cut the stream — the session generated past what the
   *  client saw; settle reads it to flag the conversation divergent. */
  capped = false;

  private ping?: NodeJS.Timeout;

  constructor(
    private readonly res: ServerResponse,
    private readonly respId: string,
    private readonly model: string,
    private readonly inputTokens: number,
    private readonly store: boolean,
    tools = true,
    private readonly cap?: number,
    pingMs?: number
  ) {
    super(tools);
    if (pingMs !== undefined && pingMs > 0) {
      this.ping = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          if (this.ping) clearInterval(this.ping);
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          if (this.ping) clearInterval(this.ping);
        }
      }, pingMs);
      this.ping.unref();
      res.once('close', () => {
        if (this.ping !== undefined) {
          clearInterval(this.ping);
          this.ping = undefined;
        }
      });
    }
    sse(res, 'response.created', {
      type: 'response.created',
      response: this.respObj('in_progress'),
    });
  }

  private respObj(status: string, reason?: string): Record<string, unknown> {
    return {
      id: this.respId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status,
      model: this.model,
      output: this.items,
      store: this.store,
      usage: { input_tokens: this.inputTokens, output_tokens: 0, total_tokens: this.inputTokens },
      error: respError(status, reason),
      ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    };
  }

  readonly onUpdate: NonNullable<PooledTurnOpts['onUpdate']> = u => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      this.feed(u.content.text);
    }
  };

  private ev(type: string, data: Record<string, unknown>): void {
    sse(this.res, type, { type, ...data });
  }

  private openText(): void {
    if (this.open) return;
    this.itemId = `msg_${randomBytes(8).toString('hex')}`;
    this.partIdx = 0;
    this.curText = '';
    this.ev('response.output_item.added', {
      output_index: this.idx,
      item: {
        id: this.itemId,
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    });
    this.ev('response.content_part.added', {
      item_id: this.itemId,
      output_index: this.idx,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
    this.open = true;
  }

  protected text(s: string): void {
    if (s === '' || this.capped) return;
    let emit = s;
    if (this.cap !== undefined && this.acc.length + s.length > this.cap) {
      emit = s.slice(0, Math.max(0, this.cap - this.acc.length));
      this.capped = true;
      if (emit === '') return;
    }
    this.openText();
    this.ev('response.output_text.delta', {
      item_id: this.itemId,
      output_index: this.idx,
      content_index: this.partIdx,
      delta: emit,
    });
    this.acc += emit;
    this.curText += emit;
  }

  protected call(name: string, input: unknown): void {
    const json = JSON.stringify(input);
    // a call straddling the cap drops whole — half a function_call is
    // malformed output; the cut flips the terminal event to incomplete
    if (this.capped || (this.cap !== undefined && this.acc.length + json.length > this.cap)) {
      this.capped = true;
      return;
    }
    this.closeItem('completed');
    const callId = `call_${randomBytes(8).toString('hex')}`;
    const callItem = {
      id: callId,
      type: 'function_call',
      call_id: callId,
      name,
      arguments: json,
      status: 'completed',
    };
    this.ev('response.output_item.added', {
      output_index: this.idx,
      item: { ...callItem, arguments: '', status: 'in_progress' },
    });
    this.ev('response.function_call_arguments.delta', {
      item_id: callId,
      output_index: this.idx,
      delta: json,
    });
    this.ev('response.function_call_arguments.done', {
      item_id: callId,
      output_index: this.idx,
      arguments: json,
    });
    this.ev('response.output_item.done', { output_index: this.idx, item: callItem });
    this.items.push(callItem);
    this.idx++;
    this.acc += json;
  }

  private closeItem(status: string): void {
    if (!this.open) return;
    const text = this.curText;
    this.ev('response.output_text.done', {
      item_id: this.itemId,
      output_index: this.idx,
      content_index: this.partIdx,
      text,
    });
    const part = { type: 'output_text', text, annotations: [] };
    this.ev('response.content_part.done', {
      item_id: this.itemId,
      output_index: this.idx,
      content_index: this.partIdx,
      part,
    });
    const item = {
      id: this.itemId,
      type: 'message',
      status,
      role: 'assistant',
      content: [part],
    };
    this.ev('response.output_item.done', { output_index: this.idx, item });
    this.items.push(item);
    this.open = false;
    this.idx++;
  }

  /** The settled reply — the terminal event reports the same items
   *  the wire streamed, ids and order intact; a cut-off answer ends
   *  as response.incomplete, a cancelled/failed turn under its own
   *  response.<status> event — never a silent completed (bro-6fk80).
   *  The message item carries the same status: 'incomplete' on a
   *  cancelled turn would read as a token cap, not the cancel it was. */
  finish(status: string, usageOut: number, reason?: string): void {
    if (this.ping !== undefined) {
      clearInterval(this.ping);
      this.ping = undefined;
    }
    this.drainAll();
    const st = this.capped ? 'incomplete' : status;
    this.closeItem(st);
    this.ev(`response.${st}`, {
      response: {
        ...this.respObj(st, reason),
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: usageOut,
          total_tokens: this.inputTokens + usageOut,
        },
      },
    });
  }

  fail(type: string, message: string): void {
    if (this.ping !== undefined) {
      clearInterval(this.ping);
      this.ping = undefined;
    }
    this.drainAll();
    sse(this.res, 'error', { type: 'error', code: type, message });
  }
}

/** Parse-and-translate step shared by the openai dialects — the
 *  request either yields the canonical body or an already-written
 *  error (400 bad shape / untranslatable field, 413 oversized). */
async function parseDialect<T>(
  req: IncomingMessage,
  res: ServerResponse,
  shape: (r: T) => string | undefined,
  translate: (r: T) => MessagesRequest
): Promise<{ rreq: T; body: MessagesRequest } | undefined> {
  let rreq: T;
  try {
    rreq = JSON.parse(await readBody(req)) as T;
  } catch (err) {
    if (err instanceof Error && err.message === 'request body too large') {
      openaiTooLarge(req, res);
    } else {
      openaiError(res, 400, 'invalid_request_error', 'malformed JSON body');
    }
    return undefined;
  }
  // a valid-JSON scalar ('null', '5', '"x"') is a client error, not a
  // 500 — shape() reads properties and would throw outside any guard
  if (rreq === null || typeof rreq !== 'object') {
    openaiError(res, 400, 'invalid_request_error', 'request body must be a JSON object');
    return undefined;
  }
  const bad = shape(rreq);
  if (bad !== undefined) {
    openaiError(res, 400, 'invalid_request_error', bad);
    return undefined;
  }
  try {
    return { rreq, body: translate(rreq) };
  } catch (err) {
    // translation rejects loudly — a remote image, a shape the
    // dialect can't carry; the client fixes the request. Never reflect
    // the exception (it may quote user-controlled payloads or internals):
    // the wire sees a generic 400, the real error goes to the server log.
    console.error('bro conductor: dialect translation failed', err);
    openaiError(res, 400, 'invalid_request_error', 'request could not be translated');
    return undefined;
  }
}

/** Turn failure → openai wire shape. The in-stream variant reports
 *  'overloaded' for capacity failures while the buffered envelope
 *  keeps 503 as server_error; 429 carries Retry-After either way. */
function openaiFailKind(
  err: unknown,
  msg: string
): { status: number; stream: string; wire: string; retryAfter?: string } {
  if (err instanceof ChainBroken) {
    return { status: 400, stream: 'invalid_request_error', wire: 'invalid_request_error' };
  }
  if (err instanceof AcpUnknownModelError) {
    return { status: 404, stream: 'not_found_error', wire: 'not_found_error' };
  }
  if (err instanceof AcpDeadLoopError) {
    // the refusal is the guard's cooldown, not a quota wall (spec
    // bro-b961a): the churn was stopped before it cost a session, so the
    // client waits and tries again — the same mapping the transport
    // path uses, in both openai dialects
    return {
      status: 429,
      stream: 'rate_limit_error',
      wire: 'rate_limit_error',
      retryAfter: '60',
    };
  }
  if (err instanceof AcpCooldownError) {
    // the lane is cooling down after a provider wall (spec bro-i6811):
    // the refusal cost no session, so the client waits out the
    // retry-after — the same class the guard's refusal uses
    return {
      status: 429,
      stream: 'rate_limit_error',
      wire: 'rate_limit_error',
      retryAfter: String(err.retryAfterSec),
    };
  }
  if (err instanceof LaneBudgetError) {
    // the lane's own budget refused before provider spend (spec
    // bro-ezboq) — same wire class as the wall cooldown
    return {
      status: 429,
      stream: 'rate_limit_error',
      wire: 'rate_limit_error',
      retryAfter: String(err.retryAfterSec),
    };
  }
  if (RATE.test(msg)) {
    return {
      status: 429,
      stream: 'rate_limit_error',
      wire: 'rate_limit_error',
      retryAfter: '30',
    };
  }
  if (AVAIL.test(msg)) {
    return { status: 503, stream: 'overloaded', wire: 'server_error' };
  }
  return { status: 500, stream: 'server_error', wire: 'server_error' };
}

/** The shared turn-failure tail for both openai dialects. */
function openaiFail(
  res: ServerResponse,
  err: unknown,
  live: { fail(type: string, message: string): void } | undefined
): void {
  const msg = err instanceof Error ? err.message : String(err);
  const kind = openaiFailKind(err, msg);
  // Provider and runtime failures are server-side details. Never reflect
  // their raw message (which may contain a stack or filesystem paths) over
  // the remote protocol; request-shape errors remain actionable below.
  const publicMessage = kind.status >= 429 ? 'internal server error' : msg;
  if (live !== undefined) {
    live.fail(kind.stream, `bro conductor: ${publicMessage}`);
    res.end();
    return;
  }
  if (kind.retryAfter !== undefined) res.setHeader('retry-after', kind.retryAfter);
  openaiError(res, kind.status, kind.wire, `bro conductor: ${publicMessage}`);
}

/** The SSE response preamble — identical across dialects. */
function sseHead(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
}

/** Estimated tokens over recorded blocks — replay output accounting. */
const blocksTokens = (blocks: OutBlock[]): number =>
  estimateTokens(
    blocks.map(b => (b.type === 'text' ? b.text : JSON.stringify(b.input ?? {}))).join('')
  );

/** Chain ids a listener can afford to remember — LRU-trimmed like
 *  the sessions map; entries pointing at dead sessions prune away. */
const CHAIN_CAP = 256;

/** One /v1/responses chain entry — the conv key, the consumed count it
 *  was recorded at, and the LANE it lives in. A chain is held in one
 *  provider's context, so its continuation rides that provider, not
 *  whichever one the request's model happens to name. */
interface ChainEntry {
  key: string;
  consumed: number;
  /** The lane's ENTRY key — the chain lives in that lane's context. */
  lane: string;
  /** The route the PREDECESSOR answered under — the public identity the
   *  journal records for the chained turn, whatever the incoming
   *  model's prefix asks for. */
  route: string;
}

function pruneChains(chains: Map<string, ChainEntry>, lanes: Map<string, ProviderLane>): void {
  for (const [id, e] of chains) {
    if (lanes.get(e.lane)?.sessions.has(e.key) !== true) chains.delete(id);
  }
  let overflow = chains.size - CHAIN_CAP;
  for (const id of chains.keys()) {
    if (overflow <= 0) break;
    chains.delete(id);
    overflow--;
  }
}

/** Response envelope — the same object shape streamed or buffered. */
function respEnvelope(
  respId: string,
  model: string,
  status: string,
  output: unknown[],
  store: boolean,
  inputTokens: number,
  outTokens: number,
  reason?: string
): Record<string, unknown> {
  return {
    id: respId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    store,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outTokens,
      total_tokens: inputTokens + outTokens,
    },
    error: respError(status, reason),
    ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
  };
}

/** canonical stop_reason → Response.status — a truncated answer is
 *  incomplete, a cancelled turn cancelled, a backend-ended turn
 *  (unmapped reason) failed; never a silent success (bro-6fk80). */
const RESP_STATUS: Record<string, string> = {
  end_turn: 'completed',
  tool_use: 'completed',
  stop_sequence: 'completed',
  pause_turn: 'completed',
  refusal: 'completed',
  max_tokens: 'incomplete',
  cancelled: 'cancelled',
};
const respStatus = (canonicalReason: string): string =>
  ownKey(RESP_STATUS, canonicalReason) ?? 'failed';

/** The envelope's `error` field — a failed response names the raw acp
 *  reason that ended the turn; anything else reports null. */
const respError = (status: string, reason?: string): unknown =>
  status === 'failed'
    ? { code: 'server_error', message: `bro conductor: turn ended — ${reason ?? 'unknown'}` }
    : null;

/** A caller's output-token budget expressed in chars — the inverse of
 *  estimateTokens' ~4-chars-per-token estimate. Honored, not authoritative. */
const capCharsOf = (tokens: number | undefined): number | undefined =>
  typeof tokens === 'number' && tokens > 0 ? tokens * 4 : undefined;

/** Cut recorded blocks at the output cap. Text truncates at the cut;
 *  a tool_use block straddling it drops whole — half a function_call
 *  is malformed output. */
function capBlocks(
  blocks: OutBlock[],
  cap: number | undefined
): { blocks: OutBlock[]; capped: boolean } {
  if (cap === undefined) return { blocks, capped: false };
  let used = 0;
  const kept: OutBlock[] = [];
  for (const b of blocks) {
    const len = blockLen(b);
    if (used + len > cap) {
      if (b.type === 'text' && used < cap) {
        kept.push({ ...b, text: (b.text ?? '').slice(0, cap - used) });
      }
      return { blocks: kept, capped: true };
    }
    kept.push(b);
    used += len;
  }
  return { blocks: kept, capped: false };
}

/** A block's weight against an output cap — text by chars, a tool
 *  call by its serialized arguments. */
function blockLen(b: OutBlock): number {
  if (b.type === 'text') return (b.text ?? '').length;
  if (b.type === 'tool_use') return JSON.stringify(b.input ?? {}).length;
  return 0;
}

/** Terminal reason for a Responses turn: the post-hoc cap wins over
 *  a tool_use that survived it, else the canonical backend reason. */
function finalRespReason(capped: boolean, blocks: OutBlock[], canonical: string): string {
  if (capped) return 'max_tokens';
  if (blocks.some(b => b.type === 'tool_use')) return 'tool_use';
  return canonical;
}

/** input shape gate for /v1/responses. */
const respShape = (r: ResponsesRequest): string | undefined =>
  r.input === undefined || (typeof r.input !== 'string' && !Array.isArray(r.input))
    ? 'input: a string or an items array is required'
    : r.previous_response_id !== undefined && typeof r.previous_response_id !== 'string'
      ? 'previous_response_id: a string is required'
      : undefined;

/** The model label a recorded reply or the wire config resolves to. */
function respModel(lane: ProviderLane, body: MessagesRequest, recorded?: string): string {
  if (recorded !== undefined && recorded !== '') return recorded;
  return servedModel(undefined, lane.opts, lane.cfg, body);
}

/** Replay branch — a resend carried nothing new; answer the recorded
 *  reply in the openai envelope (or the SSE sequence when the resend
 *  asked for a stream). The replay id registers too: chaining off a
 *  replayed response lands on the same live conversation. */
interface RespReplayCtx {
  rreq: ResponsesRequest;
  out: TurnOutcome;
  respId: string;
  key: string | undefined;
  store: boolean;
  chains: Map<string, ChainEntry>;
  lane: ProviderLane;
  /** The route the turn ANSWERED under — the journal's public identity. */
  route: string;
}

function responsesReplay(res: ServerResponse, wire: WireCtx, ctx: RespReplayCtx): void {
  const { rreq, out, respId, key, store, chains, lane, route } = ctx;
  const lr = out.conv?.lastReply;
  const capped = capBlocks(lr?.blocks ?? [], capCharsOf(rreq.max_output_tokens));
  const blocks = capped.blocks;
  const model = respModel(lane, {}, lr?.model);
  const status = capped.capped ? 'incomplete' : respStatus(lr?.stopReason ?? '');
  if (store && out.conv !== undefined && key !== undefined) {
    chains.set(respId, { key, consumed: out.conv.consumed, lane: lane.entry, route });
    pruneChains(chains, wire.lanes);
  }
  if (rreq.stream === true) {
    sseHead(res);
    const rl = new RespLive(
      res,
      respId,
      model,
      lr?.inputTokens ?? 0,
      store,
      true,
      capCharsOf(rreq.max_output_tokens)
    );
    rl.replay(blocks);
    rl.finish(status, blocksTokens(blocks), lr?.stopReason);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify(
      respEnvelope(
        respId,
        model,
        status,
        blocksToOutput(blocks),
        store,
        lr?.inputTokens ?? 0,
        blocksTokens(blocks),
        lr?.stopReason
      )
    )
  );
}

/** The retained-conversation key a responses turn writes under — a
 *  chained predecessor wins; else store:true (or an explicit session
 *  pin) fingerprints this request. An unknown predecessor already
 *  400'd in responses() — a KNOWN-but-broken one fails inside acpTurn
 *  rather than answering from history-less state. */
function respConvKey(
  req: IncomingMessage,
  rreq: ResponsesRequest,
  body: MessagesRequest,
  hit: { key: string; consumed: number } | undefined,
  store: boolean
): string | undefined {
  if (hit !== undefined) return hit.key;
  // store:false — stateless on OUR side: no chain id registers, but
  // a valid previous_response_id (or an x-bro-session pin) still
  // chains the turn — predecessor lookup is independent of whether
  // this response gets stored.
  if (!store && req.headers['x-bro-session'] === undefined) return undefined;
  return conversationKey(req, body);
}

/** The SSE opener for a streamed Responses turn — OpenAI semantics:
 *  buffered unless stream === true (inverted vs the anthropic
 *  dialect's own default). `set` hands the RespLive back so the
 *  caller's catch/finish paths can reach it. */
function respStreamOpener(
  rreq: ResponsesRequest,
  res: ServerResponse,
  lane: ProviderLane,
  d: {
    respId: string;
    body: MessagesRequest;
    tools: boolean;
    store: boolean;
    set: (live: RespLive) => void;
  }
): ((inputTokens: number) => PooledTurnOpts['onUpdate']) | undefined {
  if (rreq.stream !== true) return undefined;
  return inputTokens => {
    sseHead(res);
    const live = new RespLive(
      res,
      d.respId,
      servedModel(requestModelOf(d.body), lane.opts, lane.cfg, d.body),
      inputTokens,
      d.store,
      d.tools,
      capCharsOf(rreq.max_output_tokens),
      lane.cfg.keepaliveMs ?? 10_000
    );
    d.set(live);
    return live.onUpdate;
  };
}

async function responses(
  req: IncomingMessage,
  res: ServerResponse,
  wire: WireCtx,
  chains: Map<string, ChainEntry>,
  parent: OtelCtx | undefined
): Promise<void> {
  const parsed = await parseDialect<ResponsesRequest>(req, res, respShape, responsesToBody);
  if (parsed === undefined) return;
  const { rreq, body } = parsed;
  const t0 = Date.now();
  const store = rreq.store !== false;
  const respId = `resp_${randomBytes(12).toString('hex')}`;
  const probe = probeLabelOf(req);
  const hit =
    probe === undefined && rreq.previous_response_id !== undefined
      ? chains.get(rreq.previous_response_id)
      : undefined;
  if (probe === undefined && rreq.previous_response_id !== undefined && hit === undefined) {
    openaiError(
      res,
      400,
      'invalid_request_error',
      `previous_response_id ${rreq.previous_response_id} not found (expired or evicted)`
    );
    return;
  }
  const key = respConvKey(req, rreq, body, hit, store);
  const tools = body.tool_choice?.type !== 'none';
  // the lane — a chained request rides its predecessor's provider (the
  // chain lives in that provider's context) and answers under the route
  // the predecessor answered under; a fresh one rides the provider its
  // model names.
  const { lane, route } = routeOf(wire, requestModelOf(body), hit);
  const turnKey = probe === undefined ? key : `probe:${lane.entry}`;
  if (probe !== undefined && probeWallRefusal(res, lane, route, t0, probe)) return;
  let live: RespLive | undefined;
  let out: TurnOutcome;
  try {
    const peer = await wire.link(lane.entry, parent);
    const ac = new AbortController();
    res.once('close', () => ac.abort());
    out = await acpTurn({
      ...laneTurnEnv(lane, peer, {
        body,
        key: turnKey,
        stopKey: stopKeyOf(stopSeqsOf(body) ?? []),
        parent,
        requestModel: requestModelOf(body),
        signal: ac.signal,
        probe,
      }),
      chained: hit !== undefined,
      chainConsumed: hit?.consumed,
      openStream: respStreamOpener(rreq, res, lane, {
        respId,
        body,
        tools,
        store,
        set: l => (live = l),
      }),
    });
  } catch (err) {
    // the account's own "no" closes the lane (spec bro-i6811)
    armWall(lane, err);
    openaiFail(res, err, live);
    return;
  }
  if (out.replay === true) {
    responsesReplay(res, wire, { rreq, out, respId, key: turnKey, store, chains, lane, route });
    return;
  }
  responsesDeliver(res, wire, {
    rreq,
    body,
    out,
    respId,
    key: turnKey,
    store,
    chains,
    live,
    t0,
    chained: hit !== undefined,
    probe,
    lane,
    route,
  });
}

/** Register the chain id of a stored responses turn — the chain rides
 *  the lane its conversation lives in. */
function registerChain(
  chains: Map<string, ChainEntry>,
  lanes: Map<string, ProviderLane>,
  d: { store: boolean; respId: string; key: string; consumed: number },
  lane: string,
  route: string
): void {
  if (!d.store) return;
  chains.set(d.respId, { key: d.key, consumed: d.consumed, lane, route });
  pruneChains(chains, lanes);
}

/** Post-turn settlement for /v1/responses — settle the retained
 *  conversation (always: a non-stored chained turn still consumed its
 *  delta in the predecessor's session — skipping it leaves consumed
 *  behind and later chains read hidden turns), register the chain id
 *  when storing, emit the turn event, write the terminal response. */
function responsesDeliver(
  res: ServerResponse,
  wire: WireCtx,
  d: {
    rreq: ResponsesRequest;
    body: MessagesRequest;
    out: TurnOutcome;
    respId: string;
    key: string | undefined;
    store: boolean;
    chains: Map<string, ChainEntry>;
    live: RespLive | undefined;
    t0: number;
    chained: boolean;
    probe?: string;
    lane: ProviderLane;
    /** The route the turn ANSWERED under — the predecessor's for a
     *  chained request. */
    route: string;
  }
): void {
  const reply = d.out.reply as PooledReply;
  const inputTokens = d.out.inputTokens;
  // withheld tool contracts never produce tool blocks — an agent
  // emitting markup anyway stays raw text, not an invented call
  const tools = d.body.tool_choice?.type !== 'none';
  // the cap reports the same canonical reason the acp's own ceiling
  // would — replay and status agree the answer was cut
  const capped = capBlocks(parseReply(reply.text, tools), capCharsOf(d.rreq.max_output_tokens));
  const outBlocks = capped.blocks;
  // canonicalize before precedence applies — an unmapped backend reason
  // overridden by a cap or a tool_use still earns its otel breadcrumb
  const backendReason = canonicalStopReason(reply.stopReason);
  const outTokens = capped.capped ? blocksTokens(outBlocks) : estimateTokens(reply.text);
  const wireReason = finalRespReason(capped.capped, outBlocks, backendReason);
  const status = respStatus(wireReason);
  if (d.out.conv !== undefined && d.key !== undefined) {
    settleConv(
      d.lane.sessions,
      d.key,
      d.out.conv,
      d.body,
      {
        blocks: outBlocks,
        model: reply.model,
        // the wire verdict, not the raw canonical — a replay derives
        // its status from this record and must answer what the client
        // originally saw (tool_use outranks a backend 'cancelled')
        stopReason: wireReason,
        inputTokens,
      },
      stopKeyOf(stopSeqsOf(d.body) ?? []),
      d.chained,
      // a capped answer left hidden text in the session — it diverged
      // from the client's view (bro-vfbyc)
      capped.capped || d.live?.capped === true
    );
    if (d.probe === undefined) {
      registerChain(
        d.chains,
        wire.lanes,
        { store: d.store, respId: d.respId, key: d.key, consumed: d.out.conv.consumed },
        d.lane.entry,
        d.route
      );
    }
  }
  otelEvent('conductor.turn', {
    // the ROUTE that answered — for a chained turn the predecessor's
    backend: d.route,
    dialect: 'responses',
    model: reply.model,
    stop_reason: wireReason,
    stream: d.rreq.stream === true,
    session_reused: d.out.reused,
    session_key_ns: keyNs(d.key),
    ...(d.probe === undefined
      ? {}
      : { probe: true, probe_label: d.probe, session_key_ns: 'probe' }),
    input_tokens: inputTokens,
    output_tokens: outTokens,
    duration_ms: Date.now() - d.t0,
  });
  if (d.live !== undefined) {
    d.live.finish(status, outTokens, wireReason);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify(
      respEnvelope(
        d.respId,
        servedModel(requestModelOf(d.body), d.lane.opts, d.lane.cfg, d.body),
        status,
        blocksToOutput(outBlocks),
        d.store,
        inputTokens,
        outTokens,
        wireReason
      )
    )
  );
}

// --- openai /v1/chat/completions dialect -------------------------------
//
// The legacy chat wire — stateless by contract (the client resends
// history every turn), so the fingerprint path does all retention
// work unmodified; only ingress translation and the choice/delta
// egress shape are new.

interface ChatMessage {
  role?: string;
  content?: string | { type?: string; text?: string; image_url?: string | { url?: string } }[];
  tool_calls?: {
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }[];
  tool_call_id?: string;
}

interface ChatRequest {
  model?: string;
  messages?: ChatMessage[];
  tools?: {
    type?: string;
    function?: { name?: string; description?: string; parameters?: unknown };
  }[];
  tool_choice?: string | { type?: string; function?: { name?: string } };
  stop?: string | string[] | null;
  reasoning_effort?: string;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_completion_tokens?: number;
  max_tokens?: number;
}

function chatContent(c: ChatMessage['content']): InBlock[] {
  if (typeof c === 'string') return c === '' ? [] : [{ type: 'text', text: c } as InBlock];
  return (c ?? []).map((p): InBlock => {
    if (p.type === 'text') return { type: 'text', text: p.text ?? '' } as InBlock;
    if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const m = url !== undefined ? /^data:([^;]+);base64,(.+)$/.exec(url) : null;
      if (m != null) {
        return {
          type: 'image',
          source: { type: 'base64', media_type: m[1], data: m[2] },
        } as InBlock;
      }
      // remote images aren't fetched — a silent drop would let the
      // agent "answer" about an image it never saw
      throw new Error('image_url: only data: URLs are supported');
    }
    // unknown content parts (audio, file, …) fail loudly — the model
    // must not answer blind to content the caller sent
    throw new Error(`unsupported content part type: ${p.type ?? 'unknown'}`);
  });
}

/** One chat message → canonical rows. assistant.tool_calls ride as
 *  tool_use blocks (history replays verbatim); role:'tool' is the
 *  caller's own tool result — a user-side tool_result. The
 *  system/developer gate lives HERE — chatToBody already claimed
 *  those roles for the system slot, so they never become turns. */
function chatToMessages(m: ChatMessage): ClientMessage[] {
  if (m.role === 'system' || m.role === 'developer') return [];
  if (m.role === 'tool') {
    const toolText =
      typeof m.content === 'string'
        ? m.content
        : chatContent(m.content)
            .map(b => {
              // same contract as chatContent above — a silent drop would
              // let the model answer about content it never received
              if (b.type === 'text') return (b as { text: string }).text;
              throw new Error('tool messages support text content only');
            })
            .join('');
    return [
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: m.tool_call_id ?? '',
            content: toolText,
          } as InBlock,
        ],
      },
    ];
  }
  const content = chatContent(m.content);
  for (const tc of m.tool_calls ?? []) {
    let input: unknown;
    try {
      input = JSON.parse(tc.function?.arguments ?? '{}');
    } catch {
      throw new Error(
        `tool_calls[].function.arguments are not valid JSON (id=${tc.id ?? 'unknown'}, name=${tc.function?.name ?? 'unknown'}): ${tc.function?.arguments}`
      );
    }
    content.push({
      type: 'tool_use',
      id: tc.id ?? '',
      name: tc.function?.name ?? '',
      input,
    } as InBlock);
  }
  return [{ role: m.role === 'assistant' ? 'assistant' : 'user', content }];
}

function chatToolChoice(c: ChatRequest['tool_choice']): MessagesRequest['tool_choice'] {
  return wireToolChoice(
    typeof c === 'string' ? c : c?.type,
    typeof c === 'object' ? c.function?.name : undefined
  );
}

function chatToBody(r: ChatRequest): MessagesRequest {
  const system = (r.messages ?? [])
    .filter(m => m.role === 'system' || m.role === 'developer')
    .map(m => ({
      text: chatContent(m.content)
        .map(b => {
          if (b.type === 'text') return (b as { text: string }).text;
          // a parsed image/file block folded to '' is a silent drop —
          // system-tier messages carry text or they 400
          throw new Error('system/developer messages support text content only');
        })
        .join(''),
    }));
  const messages = (r.messages ?? []).flatMap(chatToMessages);
  // same contract as responsesToBody — a non-function tool can't reach
  // the agent, so it answers 400 instead of vanishing silently
  const tools = (r.tools ?? []).map(t => {
    if (t.type !== 'function' && t.type !== undefined) {
      throw new Error(
        `tools: unsupported tool type '${t.type}' — only function tools are supported`
      );
    }
    return {
      name: t.function?.name,
      description: t.function?.description,
      input_schema: t.function?.parameters,
    };
  });
  return {
    model: effortModel(r.model, r.reasoning_effort),
    system: system.length === 0 ? undefined : system,
    messages,
    tools: tools.length === 0 ? undefined : tools,
    tool_choice: chatToolChoice(r.tool_choice),
    stop_sequences: chatStopSeqs(r.stop),
    stream: r.stream,
  };
}

/** chat `stop` → canonical stop_sequences — a bare string is one
 *  marker; a malformed value is a 400-class translation error, never
 *  a silent drop. */
function chatStopSeqs(s: ChatRequest['stop']): string[] | undefined {
  if (s === undefined || s === null) return undefined;
  const seqs = typeof s === 'string' ? [s] : s;
  if (!Array.isArray(seqs) || seqs.some(q => typeof q !== 'string' || q === '')) {
    throw new Error('stop: a string or an array of non-empty strings is required');
  }
  return seqs;
}

/** Canonical reply blocks → the assistant message row —
 *  tool_use becomes OpenAI tool_calls, text joins into content. */
function chatMessage(blocks: OutBlock[]): Record<string, unknown> {
  const text = blocks
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('');
  const calls = blocks
    .filter(b => b.type === 'tool_use')
    .map(b => ({
      id: b.id === '' ? `call_${randomBytes(8).toString('hex')}` : b.id,
      type: 'function',
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  return {
    role: 'assistant',
    content: text === '' ? null : text,
    ...(calls.length > 0 ? { tool_calls: calls } : {}),
  };
}

const CHAT_FINISH = {
  end_turn: 'stop',
  tool_use: 'tool_calls',
  stop_sequence: 'stop',
  max_tokens: 'length',
  // mapped canonicals still land on a real chat finish — 'pause_turn'
  // is a clean end on this wire, 'refusal' the safety stop; only a
  // genuinely unmapped reason forwards raw (bro-6fk80)
  pause_turn: 'stop',
  refusal: 'content_filter',
} as const;

/** Live chat-completion SSE — the same pending/drain pump rendered
 *  as choices[0].delta rows; [DONE] is the wire's own terminator. */
class ChatLive extends TagPump {
  private callIdx = 0;
  private first = true;
  private accLen = 0;
  /** The cap cut the stream — the session generated past what the
   *  client saw; settle reads it to flag the conversation divergent. */
  capped = false;

  private ping?: NodeJS.Timeout;

  constructor(
    private readonly res: ServerResponse,
    private readonly id: string,
    private readonly model: string,
    private readonly created: number,
    tools = true,
    private readonly cap?: number,
    private readonly stops?: StopFilter,
    pingMs?: number
  ) {
    super(tools);
    if (pingMs !== undefined && pingMs > 0) {
      this.ping = setInterval(() => {
        if (this.res.writableEnded || this.res.destroyed) {
          if (this.ping) clearInterval(this.ping);
          return;
        }
        try {
          this.res.write(': ping\n\n');
        } catch {
          if (this.ping) clearInterval(this.ping);
        }
      }, pingMs);
      this.ping.unref();
      this.res.once('close', () => {
        if (this.ping !== undefined) {
          clearInterval(this.ping);
          this.ping = undefined;
        }
      });
    }
  }

  private ev(delta: Record<string, unknown>, finish: string | null = null): void {
    const obj = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    };
    this.res.write(`data: ${JSON.stringify(obj)}\n\n`);
  }

  private head(): void {
    if (!this.first) return;
    this.first = false;
    this.ev({ role: 'assistant' });
  }

  readonly onUpdate: NonNullable<PooledTurnOpts['onUpdate']> = u => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
      // a stop_sequence hit cuts the wire here — later chunks swallow
      this.feed(this.stops?.feed(u.content.text) ?? u.content.text);
    }
  };

  protected text(s: string): void {
    if (s === '' || this.capped) return;
    let emit = s;
    if (this.cap !== undefined && this.accLen + s.length > this.cap) {
      emit = s.slice(0, Math.max(0, this.cap - this.accLen));
      this.capped = true;
      if (emit === '') return;
    }
    this.head();
    this.ev({ content: emit });
    this.accLen += emit.length;
  }

  protected call(name: string, input: unknown): void {
    const json = JSON.stringify(input);
    // a call straddling the cap drops whole — half a tool_call is
    // malformed output; the cut reports finish_reason 'length'
    if (this.capped || (this.cap !== undefined && this.accLen + json.length > this.cap)) {
      this.capped = true;
      return;
    }
    this.head();
    this.accLen += json.length;
    this.ev({
      tool_calls: [
        {
          index: this.callIdx,
          id: `call_${randomBytes(8).toString('hex')}`,
          type: 'function',
          function: { name, arguments: json },
        },
      ],
    });
    this.callIdx++;
  }

  /** Final delta + optional usage chunk + [DONE]. The stop filter's
   *  held tail flushes through the pump first — a non-marker tail is
   *  real content the wire still owes the client. */
  finish(stopReason: string, usage?: Record<string, unknown>): void {
    if (this.ping !== undefined) {
      clearInterval(this.ping);
      this.ping = undefined;
    }
    if (this.stops !== undefined) this.feed(this.stops.flush());
    this.drainAll();
    this.head();
    const finishReason = this.capped
      ? 'length'
      : // the enum can't carry a cancelled/backend reason — forward it
        // raw rather than a silent 'stop' (bro-6fk80)
        (ownKey(CHAT_FINISH, stopReason) ?? stopReason);
    this.ev({}, finishReason);
    if (usage !== undefined) {
      this.res.write(
        `data: ${JSON.stringify({
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model: this.model,
          choices: [],
          usage,
        })}\n\n`
      );
    }
    this.res.write('data: [DONE]\n\n');
  }

  fail(type: string, message: string): void {
    if (this.ping !== undefined) {
      clearInterval(this.ping);
      this.ping = undefined;
    }
    this.drainAll();
    this.res.write(`data: ${JSON.stringify({ error: { message, type } })}\n\n`);
    this.res.write('data: [DONE]\n\n');
  }
}

/** messages shape gate for /v1/chat/completions. */
const chatShape = (r: ChatRequest): string | undefined =>
  !Array.isArray(r.messages) || r.messages.length === 0
    ? 'messages: a non-empty array is required'
    : undefined;

/** The canonical stop reason over a turn outcome — a replay reports
 *  the recorded reason, a live turn reads the reply's own. The backend
 *  reason canonicalizes before tool_use precedence: an unmapped one
 *  keeps its otel breadcrumb (bro-6fk80). */
function chatStopReason(
  replay: boolean,
  lr: ConvSession['lastReply'] | undefined,
  blocks: OutBlock[],
  reply: PooledReply | undefined
): string {
  if (replay) return lr?.stopReason ?? 'end_turn';
  const canonical = canonicalStopReason(reply?.stopReason);
  if (blocks.some(b => b.type === 'tool_use')) return 'tool_use';
  return canonical;
}

/** Terminal reasons for a chat turn: the cap reports the same reason the
 *  acp's own ceiling would; a stop hit is its own reason — unless the cut
 *  left a tool call behind (the client dispatches on tool_calls, 'stop'
 *  would strand the call). Anything else keeps the outcome's own. */
function chatReasons(
  capped: boolean,
  stopHit: string | undefined,
  blocks: OutBlock[],
  o: { stopReason: string; finish: string }
): { stopReason: string; finish: string } {
  if (capped) return { stopReason: 'max_tokens', finish: 'length' };
  if (stopHit !== undefined && !blocks.some(b => b.type === 'tool_use')) {
    return { stopReason: 'stop_sequence', finish: 'stop' };
  }
  return { stopReason: o.stopReason, finish: o.finish };
}

/** Chat outcome materialization — a replay reads the recorded reply;
 *  a fresh turn parses live text. Either way the caller gets one
 *  normalized bundle. */
function chatOutcome(
  out: TurnOutcome,
  tools: boolean
): {
  replay: boolean;
  lr: ConvSession['lastReply'] | undefined;
  reply: PooledReply | undefined;
  inputTokens: number;
  blocks: OutBlock[];
  outTokens: number;
  stopReason: string;
  finish: string;
} {
  const replay = out.replay === true;
  const lr = out.conv?.lastReply;
  const reply = replay ? undefined : (out.reply as PooledReply);
  const inputTokens = replay ? (lr?.inputTokens ?? 0) : out.inputTokens;
  const blocks = replay ? (lr?.blocks ?? []) : parseReply(reply?.text ?? '', tools);
  const outTokens = replay ? blocksTokens(blocks) : estimateTokens(reply?.text ?? '');
  const stopReason = chatStopReason(replay, lr, blocks, reply);
  const finish =
    ownKey(CHAT_FINISH, stopReason) ??
    (blocks.some(b => b.type === 'tool_use') ? 'tool_calls' : stopReason);
  return { replay, lr, reply, inputTokens, blocks, outTokens, stopReason, finish };
}

/** POST /v1/chat/completions — the stateless chat dialect. No chain
 *  ledger: retention is the client's resend, proven by fingerprint. */
async function chatCompletions(
  req: IncomingMessage,
  res: ServerResponse,
  wire: WireCtx,
  parent: OtelCtx | undefined
): Promise<void> {
  const parsed = await parseDialect<ChatRequest>(req, res, chatShape, chatToBody);
  if (parsed === undefined) return;
  const { rreq: creq, body } = parsed;
  const t0 = Date.now();
  const probe = probeLabelOf(req);
  const chatId = `chatcmpl-${randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  // the lane this request rides — the model's route prefix names it —
  // and the route it answers under (the public identity the journal
  // records)
  const requestModel = requestModelOf(body);
  const { lane, route } = routeOf(wire, requestModel);
  const key = probe === undefined ? conversationKey(req, body) : `probe:${lane.entry}`;
  if (probe !== undefined && probeWallRefusal(res, lane, route, t0, probe)) return;
  const model = servedModel(requestModel, lane.opts, lane.cfg, body);
  const tools = body.tool_choice?.type !== 'none';
  // one filter per turn — the streamed leg feeds it delta-by-delta,
  // the buffered leg cuts the settled text post-hoc; the recorded
  // reply is stops.emitted either way, byte-identical to the wire
  const stops = new StopFilter(stopSeqsOf(body) ?? []);
  let live: ChatLive | undefined;
  let out: TurnOutcome;
  try {
    const peer = await wire.link(lane.entry, parent);
    const ac = new AbortController();
    res.once('close', () => ac.abort());
    out = await acpTurn({
      ...laneTurnEnv(lane, peer, {
        body,
        key,
        stopKey: stopKeyOf(stopSeqsOf(body) ?? []),
        parent,
        requestModel,
        signal: ac.signal,
        probe,
      }),
      openStream:
        creq.stream === true
          ? () => {
              sseHead(res);
              live = new ChatLive(
                res,
                chatId,
                model,
                created,
                tools,
                capCharsOf(creq.max_completion_tokens ?? creq.max_tokens),
                stops,
                lane.cfg.keepaliveMs ?? 10_000
              );
              return live.onUpdate;
            }
          : undefined,
    });
  } catch (err) {
    // the account's own "no" closes the lane (spec bro-i6811)
    armWall(lane, err);
    openaiFail(res, err, live);
    return;
  }
  chatDeliver(res, {
    creq,
    body,
    out,
    key,
    chatId,
    created,
    model,
    tools,
    live,
    stops,
    t0,
    lane,
    route,
    probe,
  });
}

/** Post-turn settlement for /v1/chat/completions — replay → recorded
 *  blocks; fresh → settle the conversation, emit the turn event, then
 *  answer SSE (stream:true resends never see a JSON snapshot) or the
 *  buffered completion. */
function chatDeliver(
  res: ServerResponse,
  d: {
    creq: ChatRequest;
    body: MessagesRequest;
    out: TurnOutcome;
    key: string | undefined;
    chatId: string;
    created: number;
    model: string;
    tools: boolean;
    live: ChatLive | undefined;
    stops: StopFilter;
    t0: number;
    lane: ProviderLane;
    /** The route the turn ANSWERED under — the journal's public identity. */
    route: string;
    probe?: string;
  }
): void {
  const o = chatOutcome(d.out, d.tools);
  const cap = capCharsOf(d.creq.max_completion_tokens ?? d.creq.max_tokens);
  // the buffered leg's stop cut lands post-hoc through the same filter
  // the streamed leg fed delta-by-delta. On a live-leg hit emitted is
  // already final (post-hit deltas swallow); without a hit the held
  // tail is only the prefix-check buffer — the raw text stands.
  if (!o.replay && d.live === undefined) {
    d.stops.feed((d.out.reply as PooledReply | undefined)?.text ?? '');
    d.stops.flush();
  }
  const settled =
    !o.replay && (d.live === undefined || d.stops.hit !== undefined) ? d.stops.emitted : undefined;
  const capped = capBlocks(settled === undefined ? o.blocks : parseReply(settled, d.tools), cap);
  const blocks = capped.blocks;
  const { stopReason, finish } = chatReasons(capped.capped, d.stops.hit, blocks, o);
  const outTokens = capped.capped
    ? blocksTokens(blocks)
    : settled !== undefined
      ? estimateTokens(settled)
      : o.outTokens;
  if (!o.replay && d.out.conv !== undefined) {
    settleConv(
      d.lane.sessions,
      d.key,
      d.out.conv,
      d.body,
      {
        blocks,
        model: (o.reply as PooledReply).model,
        stopReason,
        stopSequence: d.stops.hit,
        inputTokens: o.inputTokens,
      },
      stopKeyOf(stopSeqsOf(d.body) ?? []),
      undefined,
      // a cap cut or a swallowed post-stop tail left hidden text in the
      // session — it diverged from the client's view (bro-vfbyc)
      capped.capped || d.stops.hit !== undefined || d.live?.capped === true
    );
  }
  const usage = {
    prompt_tokens: o.inputTokens,
    completion_tokens: outTokens,
    total_tokens: o.inputTokens + outTokens,
  };
  otelEvent('conductor.turn', {
    // the ROUTE that answered — the public identity an operator reads
    backend: d.route,
    dialect: 'chat_completions',
    model: o.reply?.model ?? o.lr?.model ?? '',
    stop_reason: stopReason,
    stream: d.creq.stream === true,
    session_reused: d.out.reused,
    session_key_ns: keyNs(d.key),
    input_tokens: o.inputTokens,
    output_tokens: outTokens,
    duration_ms: Date.now() - d.t0,
    ...(d.probe === undefined
      ? {}
      : { probe: true, probe_label: d.probe, session_key_ns: 'probe' }),
  });
  const usageOrUndef = d.creq.stream_options?.include_usage === true ? usage : undefined;
  if (o.replay && d.creq.stream === true) {
    sseHead(res);
    const rl = new ChatLive(res, d.chatId, d.model, d.created, d.tools, cap);
    rl.replay(blocks);
    rl.finish(stopReason, usageOrUndef);
    res.end();
    return;
  }
  if (d.live !== undefined) {
    d.live.finish(stopReason, usageOrUndef);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: d.chatId,
      object: 'chat.completion',
      created: d.created,
      model: o.reply?.model ?? o.lr?.model ?? d.model,
      choices: [{ index: 0, message: chatMessage(blocks), finish_reason: finish, logprobs: null }],
      usage,
    })
  );
}

/** A catalog row plus the PREFIX its id was built with and the model id
 *  under it. The id's own first segment is not reliably the route — a
 *  catalog entry's name may carry a slash ('opencode/account') — so the
 *  lane carries what it advertised, and the label needs the model id to
 *  tell a provider-qualified name from a bare one. */
interface RoutedModel extends CatalogModel {
  /** the prefix the id carries — the catalog entry's own name */
  prefix?: string;
  /** the id under that prefix — the agent's own model id */
  modelId?: string;
}

/** One lane's catalog — its rows, or the failure that stopped it. */
interface LaneCatalog {
  rows?: RoutedModel[];
  failure?: string;
}

/** The catalog read's freshness bound (bro-5xm9g) — an acp catalog read
 *  pays a fresh child + `session/new` per call, so probe-burst reads
 *  collapse to one per window. Deliberately short: the catalog is live
 *  data (the agent's own model options), and 60 s kills the burst a
 *  client startup makes without going stale enough to matter. */
export const CATALOG_TTL_MS = 60_000;

/** One lane's catalog rows — its own entry, or the catalog override for
 *  the DEFAULT lane. A lane that cannot be read yields a failure, not a
 *  throw: one provider being down must not blind the other's models. */
async function laneCatalog(lane: ProviderLane, wire: WireCtx): Promise<LaneCatalog> {
  // a fresh cache entry answers without paying the read — the whole
  // point of the cache is that /v1/models probes stop spawning
  // sessions (bro-5xm9g)
  const cached = lane.catalogCache;
  if (cached !== undefined && Date.now() - cached.at < CATALOG_TTL_MS) {
    return { rows: cached.rows };
  }
  // single-flight: a cold read already in flight answers every
  // concurrent request — a client's startup burst pays ONE
  // catalogModels, not one per request
  if (lane.catalogInflight !== undefined) return lane.catalogInflight;
  const inflight = readLaneCatalog(lane, wire).finally(() => {
    if (lane.catalogInflight === inflight) lane.catalogInflight = undefined;
  });
  lane.catalogInflight = inflight;
  return inflight;
}

/** The lane's catalog read itself — the uncached half of laneCatalog.
 *  A lane that cannot be read yields a failure, not a throw: one
 *  provider being down must not blind the other's models. */
async function readLaneCatalog(lane: ProviderLane, wire: WireCtx): Promise<LaneCatalog> {
  // the catalog override answers for the default lane only — an
  // exposed lane advertises its own entry's models. The rows carry the
  // lane's PRIMARY route: a lane with two routes is advertised once, so
  // the catalog never lists its models twice (spec bro-jxw7p).
  const source =
    lane.entry === wire.cfg.backend && wire.cfg.catalog !== undefined
      ? wire.cfg.catalog
      : { name: lane.primary, entry: lane.cfg.entry };
  const generation = wire.catalog.generation;
  try {
    // the LANE's budget bounds its own catalog read — the operator's
    // timeout, not a constant baked into the provider layer. A cold acp
    // spawn that enumerates a multi-upstream agent's catalog can outrun
    // 30s, and a lane that fails its read must fail with its own budget,
    // not with a stranger's.
    const rows = await catalogModels(source.name, source.entry, {
      acp: lane.opts.acp,
      deadline: Date.now() + lane.cfg.timeoutMs,
    });
    const routed = rows.map(r => ({
      ...r,
      prefix: source.name,
      modelId: r.id.slice(source.name.length + 1),
    }));
    // a success is the only thing worth caching — a failure answers
    // fresh on the next read so a recovering lane re-advertises at once
    if (wire.catalog.generation === generation) {
      lane.catalogCache = { at: Date.now(), rows: routed };
    }
    return { rows: routed };
  } catch (err) {
    // the lane names itself — by its ADVERTISED route, the public name a
    // client asked for. The acp layer's messages already carry the spawn
    // label ('broken-acp: cannot exec …'), so a prefix that repeats it
    // would read twice
    const why = err instanceof Error ? err.message : String(err);
    const named = why.startsWith(`${lane.primary}: `);
    return { failure: named ? why : `${lane.primary}: ${why}` };
  }
}

/** A header value must be latin-1 clean AND bounded — a lane's failure
 *  text carries whatever the agent said. Non-printables and non-ascii
 *  become '?', and the whole value is capped, so a long diagnostic can
 *  neither break the response it rides in nor push it past a client's
 *  header limit (undici rejects a response whose headers exceed 16KB). */
const HEADER_MAX = 4096;
function headerSafe(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?').slice(0, HEADER_MAX);
}

/** The union of the lanes' rows — first id wins, so an id two lanes
 *  advertise is listed once. */
function mergeCatalogs(lanes: LaneCatalog[]): RoutedModel[] {
  const byId = new Map<string, RoutedModel>();
  for (const row of lanes.flatMap(l => l.rows ?? [])) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return [...byId.values()];
}

/** The picker label — the model's own name, qualified by WHO serves it.
 *  An agent may name its models "vercel/Claude Opus 5.5" (the upstream
 *  provider rides along in the name); one that names them bare ("Claude
 *  Opus 5.5") leaves two lanes' rows looking identical in a client
 *  picker — the reader cannot tell which provider a row came from.
 *
 *  A name qualifies ITSELF when its first segment mirrors the model id's
 *  first segment ("vercel/…" over "vercel/anthropic/…"). A name whose
 *  slash is not that ("Claude Opus 4 / 1M") does not — the model id's own
 *  provider names it when it has one, and the lane's prefix names it when
 *  it does not. The id's first segment is never parsed for the route: a
 *  catalog entry's name may carry a slash of its own. */
function displayName(m: RoutedModel): string {
  // a row with no label of its own shows its id — nothing to qualify
  if (m.name === undefined) return m.id;
  const name = m.name;
  const modelId = m.modelId;
  const prefix = m.prefix;
  if (modelId === undefined || prefix === undefined) return name;
  const own = firstSegment(modelId);
  const head = firstSegment(name);
  // the agent already named its provider
  if (head !== name && head === own) return name;
  // the model id carries its provider — it names the row better than the lane
  if (own !== modelId) return `${own}/${name}`;
  // no provider in the id — the lane's prefix says where the model comes from
  return `${prefix}/${name}`;
}

/** The id's first path segment — the whole id when it carries no slash. */
function firstSegment(id: string): string {
  const cut = id.indexOf('/');
  return cut <= 0 ? id : id.slice(0, cut);
}

/** One served row — the anthropic /v1/models shape.
 *
 *  The LANE rides the row as its own field: the reader must not have
 *  to guess it back out of the id, whose head is a formatted string and
 *  the model's own name may carry a slash of its own. */
type ServedRow = (model: RoutedModel) => Record<string, unknown>;

const anthropicServedRow: ServedRow = m => ({
  type: 'model',
  id: m.id,
  display_name: displayName(m),
  description: providerPath(m),
  ...(m.prefix === undefined ? {} : { source: m.prefix }),
  created_at: '2025-01-01T00:00:00Z',
  object: 'model',
  created: 1_735_689_600,
  owned_by: m.prefix ?? 'bro',
});

const servedRowHandlers: Record<string, ServedRow> = {
  default: anthropicServedRow,
  openai: m => ({
    id: m.id,
    object: 'model',
    created: 1_735_689_600,
    owned_by: m.prefix ?? 'bro',
    type: 'model',
    display_name: displayName(m),
    description: providerPath(m),
    ...(m.prefix === undefined ? {} : { source: m.prefix }),
    created_at: '2025-01-01T00:00:00Z',
  }),
};

function servedRow(m: RoutedModel, surface: string | undefined): Record<string, unknown> {
  const handler = Object.getOwnPropertyDescriptor(servedRowHandlers, surface ?? 'default')?.value;
  return typeof handler === 'function' ? handler(m) : anthropicServedRow(m);
}

/** The row's SECOND line — the path that serves it: the lane's prefix and
 *  the agent's own provider chain, without the model leaf. A client picker
 *  renders it as the row's origin ("devin-acp", "opencode-acp/vercel/anthropic")
 *  — the answer to "which provider serves this model?" without making the
 *  human read the id. Everything but the leaf IS the provider chain: an
 *  agent's model id is `<provider>/<model>`, so the leaf is the model. */
function providerPath(m: RoutedModel): string {
  const prefix = m.prefix;
  if (prefix === undefined) return '';
  const modelId = m.modelId;
  if (modelId === undefined) return prefix;
  const cut = modelId.lastIndexOf('/');
  const chain = cut <= 0 ? '' : modelId.slice(0, cut);
  return chain.length > 0 ? `${prefix}/${chain}` : prefix;
}

/** Read the lanes' catalogs — the ONE provider round trip the catalog
 *  costs. The rows land in the cache; a read that found NOTHING usable
 *  is not cached, so a provider that comes back heals the gateway by
 *  itself instead of waiting for a reload. */
async function refreshCatalog(wire: WireCtx): Promise<CatalogSnapshot> {
  const generation = wire.catalog.generation;
  // the LANES, not the routes: a lane reached by two routes is read once
  // and advertised once, under its primary route
  const lanes = await Promise.all([...wire.lanes.values()].map(lane => laneCatalog(lane, wire)));
  const rows = mergeCatalogs(lanes);
  const failures = lanes.flatMap(l => (l.failure === undefined ? [] : [l.failure]));
  const cache = wire.catalog;
  // every lane failed — the catalog stays EMPTY and the next request
  // retries, so a provider that comes back heals the gateway by itself
  if (cache.generation === generation) {
    cache.rows = failures.length === lanes.length ? undefined : rows;
    cache.failures = failures;
    cache.fetchedAtMs = Date.now();
  }
  return {
    models: cache.rows?.length ?? 0,
    fetchedAtMs: cache.fetchedAtMs ?? Date.now(),
    failures,
  };
}

/** Explicit operator reload bypasses each lane's read cache. */
function invalidateCatalog(wire: WireCtx): void {
  wire.catalog.generation += 1;
  for (const lane of wire.lanes.values()) {
    lane.catalogCache = undefined;
    lane.catalogInflight = undefined;
  }
  wire.catalog.rows = undefined;
  wire.catalog.inflight = undefined;
}

/** The cached rows — read them ONCE if nobody has yet. A burst of
 *  clients waits on the SAME read; none of them spends its own. */
async function ensureCatalog(wire: WireCtx): Promise<void> {
  const cache = wire.catalog;
  if (
    cache.rows !== undefined &&
    cache.fetchedAtMs !== undefined &&
    Date.now() - cache.fetchedAtMs < CATALOG_TTL_MS
  ) {
    return;
  }
  const pending = cache.inflight ?? refreshCatalog(wire).then(() => undefined);
  cache.inflight = pending;
  try {
    await pending;
  } finally {
    if (cache.inflight === pending) cache.inflight = undefined;
  }
}

/** The anthropic /v1/models rows — the UNION of every lane's catalog,
 *  through the SAME `bro providers models` surface, so ids arrive
 *  `<entry>/<model>` and re-pin on /v1/messages. The lanes answer in
 *  PARALLEL — a catalog read costs seconds, and a caller waits for the
 *  slowest lane, never for their sum. Every lane down IS a 502.
 *
 *  The rows are CACHED: the read happens at start and on an operator's
 *  explicit reload, never per request — a client asking what the gateway
 *  serves must not cost a provider round trip. */
async function models(
  res: ServerResponse,
  wire: WireCtx,
  surface: string | undefined
): Promise<void> {
  await ensureCatalog(wire);
  const rows = wire.catalog.rows ?? [];
  const failures = wire.catalog.failures;
  // the degradation rides BOTH answers — a client must read the same
  // signal whether the catalog is short (200) or the gateway is down
  // (502). A 502 without it says "down" but not "which lane, why".
  const laneError = failures.length > 0 ? headerSafe(failures.join('; ')) : undefined;
  if (wire.catalog.fetchedAtMs !== undefined) {
    res.setHeader('x-bro-catalog-fetched-at', String(wire.catalog.fetchedAtMs));
  }
  // 502 only when EVERY lane failed — a healthy lane that advertises
  // nothing is an empty catalog, not an outage
  if (failures.length > 0 && failures.length === wire.lanes.size) {
    if (laneError !== undefined) res.setHeader('x-bro-lane-error', laneError);
    apiError(res, 502, 'api_error', `bro conductor: ${failures.join('; ')}`);
    return;
  }
  const data = rows.map(row => servedRow(row, surface));
  // a lane that FAILED is not silently absent from the union: the
  // degradation rides the response, so a client reading a shorter
  // catalog can tell it apart from the whole truth. A lane that merely
  // advertises nothing is not a failure and says nothing.
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (laneError !== undefined) {
    headers['x-bro-lane-error'] = laneError;
  }
  // the catalog's age rides the answer — the rows are cached, not
  // re-read per request, and a reader can see when they were read
  if (wire.catalog.fetchedAtMs !== undefined) {
    headers['x-bro-catalog-fetched-at'] = String(wire.catalog.fetchedAtMs);
  }
  res.writeHead(200, headers);
  res.end(
    JSON.stringify({
      object: 'list',
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    })
  );
}

/** The terminal registry the /api/v1/terminals plane reads — one
 *  conductor's own registry, or EVERY lane's at once: under a
 *  multi-provider gateway a terminal lives under whichever provider
 *  served the turn that spawned it. */
export interface TerminalRegistry {
  snapshot: AcpTerminals['snapshot'];
  follow: AcpTerminals['follow'];
}

/** The conductor's `(req, res)` handler PLUS the live link's terminal
 *  registry — the /api/v1/terminals surface reads through it
 *  (bro-eua0d). `terminals()` is undefined until the first link is
 *  up and stays undefined on a dead transport until the respawn.
 *  `dispose()` tears the pooled acp transport down synchronously: call
 *  it on server shutdown — the process-'exit' backstop cannot fire
 *  while the child's handles pin the loop, so SIGTERM alone strands a
 *  live devin session. */
export interface ConductorProxy {
  (req: IncomingMessage, res: ServerResponse): Promise<void>;
  terminals(): TerminalRegistry | undefined;
  dispose(): void;
  /** Re-read the lanes' catalogs — the operator's explicit refresh
   *  (POST /api/v1/models/reload). The catalog is otherwise read once,
   *  at start. */
  reloadCatalog(): Promise<CatalogSnapshot>;
  /** Warm the catalog in the background — the serve does it at start, so
   *  the first client read finds the rows already there instead of
   *  waiting on a cold provider enumeration. */
  warmCatalog(): Promise<void>;
}

/** A terminal created by one provider must be readable whichever
 *  provider served the turn that spawned it — the id is looked up
 *  lane by lane and a registry that does not know it is simply not
 *  the owner. One live lane answers with its own registry unchanged. */
function laneTerminals(lanes: Map<string, ProviderLane>): TerminalRegistry | undefined {
  const regs = [...lanes.values()]
    .map(lane => lane.pool.live()?.terminals)
    .filter((t): t is AcpTerminals => t !== undefined);
  if (regs.length === 0) return undefined;
  if (regs.length === 1) return regs[0];
  const resolve = <T>(fn: (reg: AcpTerminals) => T): T => {
    for (const reg of regs) {
      try {
        return fn(reg);
      } catch {
        // not this lane's terminal — the next one may know it
      }
    }
    throw new Error('Unknown terminal');
  };
  return {
    snapshot: id => resolve(reg => reg.snapshot(id)),
    follow: (id, listener) => resolve(reg => reg.follow(id, listener)),
  };
}

/** The journal path THIS module last pinned — the otel journal is
 *  process-global, so a state-disabled conductor needs to know whether
 *  the live pin is still its own before clearing (a harness's manual
 *  otelJournal() call must survive). */
let conductorJournalPin: string | undefined;

/** `(req, res)` handler for `/v1/*` — the conductor's answer when
 *  `BRO_PROVIDER_BACKEND` resolves an acp provider. Same raw-stream
 *  seat as the byte proxy — Messages bodies exceed the envelope cap. */
export function conductorProxy(cfg: ConductorConfig, opts: ProviderWireOpts = {}): ConductorProxy {
  // teardown handle for a link still mid-handshake — dispose aborts it
  // (an aborted signal only reaches acpOpen; the request-level seams
  // ignore it), since a pending init holds no `live` peer to close
  const poolAbort = new AbortController();
  const wireOpts: ProviderWireOpts = {
    ...opts,
    model: opts.model ?? cfg.model,
    acp: {
      cwd: cfg.cwd,
      signal: poolAbort.signal,
      parentToken: randomUUID(),
      idleTtlMs: cfg.idleReleaseMs ?? 300_000,
      ...opts.acp,
    },
  };
  // the store-side evidence trail — every conductor.* event lands as a
  // JSONL row next to serve.json so a dogfood analyst can read routing,
  // model pin and session reuse without an OTLP collector. The pin is
  // module-global, so a conductor that can't resolve a state root must
  // not keep appending into an EARLIER conductor's file — clear it, but
  // only when the global still holds OUR pin: a harness's own
  // otelJournal() call owns the slot then (the test seam).
  const common = stateCommonDir(cfg.cwd);
  if (common !== null) {
    conductorJournalPin = join(common, 'bro', 'serve-turns.jsonl');
    otelJournal(conductorJournalPin);
  } else {
    if (conductorJournalPin !== undefined && otelJournalPath() === conductorJournalPin) {
      otelJournal(undefined);
    }
    conductorJournalPin = undefined;
  }
  // one lane per served ENTRY — the default backend plus every exposed
  // one. Each lane owns its acp pool, its model pin and its
  // conversations: a request rides exactly one lane, chosen by the route
  // on the requested model. The lane is per ENTRY, never per route — two
  // routes naming one entry share the agent, the pool and the
  // conversations (spec bro-jxw7p).
  const lanes = new Map<string, ProviderLane>();
  // the ROUTE table — the public name a client asks for, beside the
  // entry it reaches
  const bindings = routeBindings(cfg);
  const routes = new Map<string, string>();
  for (const binding of bindings) routes.set(binding.name, binding.entry);
  // the in-process seam resolves PER ENTRY — a gateway hands each entry
  // its own agent, and the spawn label names the entry.
  const lanePeer = (entry: string): AgentApp | undefined => {
    const peer = wireOpts.acp?.peer;
    if (peer === undefined) return undefined;
    return typeof peer === 'function' ? peer(`conductor:${entry}`) : peer;
  };
  // the routes that reach one entry, and the one it advertises: the
  // first DECLARED route for it — the default lane's own key when
  // nothing was declared for it, so `devin-acp/…` keeps being
  // advertised exactly as it is today.
  const routesOf = (entry: string): string[] =>
    bindings.filter(b => b.entry === entry).map(b => b.name);
  const primaryOf = (entry: string): string => {
    const declared = bindings.find(b => b.entry === entry && b.declared);
    return declared?.name ?? entry;
  };
  const addLane = (
    entry: string,
    entryCfg: AcpEntry,
    laneCfg: ConductorConfig,
    laneOpts: ProviderWireOpts,
    // the lane's wall cooldown (spec bro-i6811) — the DEFAULT lane shares
    // the conductor's instance with the brokered transport: the two
    // surfaces ride the SAME account, so a wall that closed one must
    // close the other. An exposed provider lane is its own account.
    shared?: AcpLaneCooldown
  ): void => {
    // warm pool: one acp child serves every turn of its lane — spawn +
    // initialize is paid once per provider per listener; session/new
    // per request is cheap and concurrent sessions multiplex on the
    // same connection. A dead transport drops the link so the next
    // request respawns. The pool belongs to the ENTRY, so two routes
    // over one entry share the agent.
    const pool = acpLinkPool(
      `conductor:${entry}`,
      entryCfg,
      laneOpts,
      laneCfg.timeoutMs,
      // the idle window (spec bro-7ira8) — the request-scoped plane
      // releases its peer; the /api/v1/acp transport keeps its own
      laneCfg.idleReleaseMs ?? 300_000,
      {
        claimSpawn: async () => claimRigChild(laneCfg.cwd, laneCfg.rigChildCap),
      }
    );
    // retained conversations — one acp session per client conversation
    // (x-bro-session pin or history fingerprint). Transport death kills
    // every session it carried, so the death hook drops the map.
    const sessions = new Map<string, ConvSession>();
    pool.onDeath(() => dropSessions(sessions));
    // the lane's churn accounting — one guard per lane (spec bro-b961a)
    const guard = new AcpDeadLoopGuard({
      maxOpens: laneCfg.acpMaxOpens ?? 8,
      maxAbandoned: laneCfg.acpMaxAbandoned ?? 32,
    });
    // the peer's churn died with the peer: the replacement is a fresh
    // child, and it must not be refused for its predecessor's abandoned
    // sessions (a killed peer that keeps its tally blocks the backend
    // until the window closes).
    const peerKey = `conductor:${entry}`;
    pool.onDeath(() => guard.forgetPeer({ scope: peerKey, peer: peerKey }));
    // the lane's wall cooldown (spec bro-i6811) — a rate wall closes the
    // spawn path: the next request is refused BEFORE a peer is spawned,
    // so a retry storm costs no session and no quota.
    const cooldown =
      shared ??
      new AcpLaneCooldown({
        cooldownMs: laneCfg.acpCooldownMs ?? ACP_COOLDOWN_DEFAULT_MS,
      });
    lanes.set(entry, {
      entry,
      routes: routesOf(entry),
      primary: primaryOf(entry),
      cfg: laneCfg,
      opts: laneOpts,
      pool,
      sessions,
      // keys whose first session/new is in flight — a concurrent
      // same-key request must not open a twin (the loser would leak
      // unmapped)
      pendingOpens: new Map<string, number>(),
      inflight: new Set<object>(),
      oneShotOpens: new Set<object>(),
      guard,
      cooldown,
    });
  };
  addLane(
    cfg.backend,
    cfg.entry,
    cfg,
    {
      ...wireOpts,
      acp: { ...wireOpts.acp, peer: lanePeer(cfg.backend) },
    },
    cfg.cooldown
  );
  for (const [entry, entryCfg] of Object.entries(cfg.providers ?? {})) {
    // an exposed lane serves ITS entry's own model — the default's env
    // pin (`BRO_PROVIDER_MODEL`) belongs to the default backend, not to
    // every provider sharing the listener.
    addLane(
      entry,
      entryCfg,
      {
        ...cfg,
        backend: entry,
        entry: entryCfg,
        model: entryCfg.model,
        providers: undefined,
        routes: undefined,
      },
      {
        ...wireOpts,
        model: entryCfg.model,
        acp: { ...wireOpts.acp, peer: lanePeer(entry) },
      }
    );
  }
  // /v1/responses chain ledger: response id → the conv key + the
  // consumed count it was recorded at. The count is what makes a
  // previous_response_id a real predecessor: a session that moved
  // past it means the caller branched — rejected, not resumed. The
  // lane rides along: a chain lives in one provider's context.
  const chains = new Map<string, ChainEntry>();
  const link = async (entry: string, parent?: OtelCtx): Promise<AcpPeer> => {
    const lane = lanes.get(entry);
    if (lane === undefined) throw new Error(`bro conductor: no provider lane '${entry}'`);
    // the lane is under a provider wall (spec bro-i6811) — the refusal
    // costs no session and no quota, because it is spoken BEFORE the
    // peer is spawned. The client waits out the retry-after and comes
    // back; this is the whole point of the cooldown: the account said
    // no, so bro does not spend a session to hear no again.
    const wall = lane.cooldown.refusal();
    if (wall !== undefined) {
      throw new AcpCooldownError(wall);
    }
    return lane.pool.link(parent);
  };
  const wire: WireCtx = {
    cfg,
    opts: wireOpts,
    link,
    lanes,
    routes,
    catalog: { failures: [], generation: 0 },
  };
  return Object.assign(conductorDispatch(wire, chains, cfg), {
    terminals: (): TerminalRegistry | undefined => laneTerminals(lanes),
    reloadCatalog: (): Promise<CatalogSnapshot> => {
      invalidateCatalog(wire);
      return refreshCatalog(wire);
    },
    // the warm read runs in the background: a failed enumeration leaves
    // the cache empty and the next client read retries it
    warmCatalog: (): Promise<void> => {
      return refreshCatalog(wire)
        .then(() => undefined)
        .catch(() => undefined);
    },
    dispose: (): void => {
      // a link still inside acpOpen holds no `live` peer to close
      // — aborting rejects its init and frees the deadline timer
      // that would otherwise pin the loop past server close
      poolAbort.abort();
      for (const lane of lanes.values()) lane.pool.dispose();
    },
  });
}

/** The `/v1/*` literal dispatch — a Map.get(requestInput)() call reads
 *  to CodeQL as an unvalidated dynamic method call; the fixed case list
 *  IS the allowlist guard it wants to see. */
function conductorDispatch(
  wire: WireCtx,
  chains: Map<string, ChainEntry>,
  cfg: ConductorConfig
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';
    const { surface, path } = resolveSurface(raw);
    if (surface !== undefined && !SURFACE_ENDPOINTS[surface].includes(`${method} ${path}`)) {
      apiError(
        res,
        404,
        'not_found_error',
        `bro conductor: the ${surface} surface has no ${method} ${path} — ` +
          `use ${SURFACE_ENDPOINTS[surface]
            .map(endpoint => surfaceAddress(surface, endpoint.split(' ')[1]))
            .join(', ')}`
      );
      return;
    }
    const httpSpan = httpTap(req, res, cfg, method, path);
    switch (`${method} ${path}`) {
      case 'POST /v1/messages':
        await messages(req, res, wire, httpSpan.ctx);
        return;
      case 'POST /v1/responses':
        await responses(req, res, wire, chains, httpSpan.ctx);
        return;
      case 'POST /v1/chat/completions':
        await chatCompletions(req, res, wire, httpSpan.ctx);
        return;
      case 'POST /v1/messages/count_tokens':
        await countTokens(req, res);
        return;
      case 'GET /v1/models':
        await models(res, wire, surface);
        return;
      default:
        apiError(res, 404, 'not_found_error', `bro conductor: no route ${method} ${path}`);
        return;
    }
  };
}

/** The per-request span + request-finished telemetry tap — one
 *  session = one trace: an instrumented caller's traceparent parents
 *  every span we emit; local agents that don't propagate are still
 *  attributed by process tree (peer.*). */
function httpTap(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ConductorConfig,
  method: string,
  path: string
): ReturnType<typeof otelSpan> {
  const t0 = Date.now();
  const httpSpan = otelSpan(
    `serve.http ${method} ${path}`,
    { backend: cfg.backend, 'http.method': method, 'http.route': path, ...peerAttrs(req.socket) },
    { parent: otelParent(req.headers.traceparent) }
  );
  res.once('finish', () => {
    httpSpan.end(
      { 'http.status': res.statusCode, 'http.duration_ms': Date.now() - t0 },
      res.statusCode >= 500 ? 'error' : 'ok'
    );
    otelEvent('serve.request', {
      route: `${method} ${path}`,
      status: res.statusCode,
      duration_ms: Date.now() - t0,
      backend: cfg.backend,
    });
  });
  return httpSpan;
}

/** POST /v1/messages/count_tokens — the heuristic estimate; an
 *  oversized body gets the same 413 lifecycle as the dialects. */
async function countTokens(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    apiErrorCountTokens(res, await readBody(req));
  } catch (err) {
    if (err instanceof Error && err.message === 'request body too large') {
      tooLarge(req, res);
    } else {
      apiError(res, 400, 'invalid_request_error', 'malformed request body');
    }
  }
}

function apiErrorCountTokens(res: ServerResponse, raw: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ input_tokens: estimateTokens(raw) }));
}
