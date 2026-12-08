/**
 * Typed provider registry (spec: specs/bro-ribc.1.md). One `providers`
 * map in bro.config.json; consumers (judge, fleet) pick entries by name.
 * Core holds types + registry config only — SDK bindings live in
 * @broject/providers so a repo without providers never pays the import.
 */
import type { LaneRateGate } from './lane-gate.ts';

/** Env var NAME sanity — `apiKeyEnv` names a variable, never holds the
 *  key value. Names must be SCREAMING_SNAKE: a pasted key value
 *  (`ts_live_…`, `sk-…`) fails here — but an ALL-CAPS key passes too,
 *  so a validated name is still never echoed back in a missing-key
 *  message (it may be the secret itself). */
export const isEnvName = (v: string): boolean => /^[A-Z_][A-Z0-9_]*$/.test(v);

/** Closed union — kinds exist for *connection shape* differences, not
 *  vendors or wires (an api host serves many models on many wires; two
 *  OpenAI-compat hosts are two entries, one kind). A fourth kind is a
 *  spec discussion, not a PR. */
export const PROVIDER_KINDS = ['api', 'acp', 'cli'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** The wire protocol one served model speaks — the api kind's per-model
 *  knob: 'systemone' is the native typed-judgment contract
 *  (POST {baseUrl}/v1/systemone), 'openai-compat' is generic
 *  chat-completions prose (POST {baseUrl}/v1/chat/completions —
 *  each wire mounts its versioned prefix on the host root; a base
 *  the author already versioned is kept). */
export type ApiWire = 'systemone' | 'openai-compat';
export const API_WIRES = ['systemone', 'openai-compat'] as const;

/** Claude pins context-window variants as `model[1m]` — a client-side
 *  opt-in, not a different catalog model; the trailing `[<size>]`
 *  bracket strips before family tests or resolution or the match
 *  misses (bro-0g2l3). Other brackets stay — `model[custom]` is a
 *  real id. Lives in core next to the family test it feeds. */
export function modelBase(model: string): string {
  const raw = model.trimEnd();
  const open = raw.lastIndexOf('[');
  const inner = open >= 0 && raw.endsWith(']') ? raw.slice(open + 1, -1) : undefined;
  return inner !== undefined && /^\d+[km]?$/i.test(inner) ? raw.slice(0, open).trimEnd() : raw;
}

function isSystemoneVersion(value: string): boolean {
  if (value === 'latest') return true;
  const segments = value.split('.');
  return (
    segments.length > 0 &&
    segments.every(
      segment => segment.length > 0 && [...segment].every(char => char >= '0' && char <= '9')
    )
  );
}

/** A systemone-family model id — `typesafe/jev-<version|latest>`,
 *  possibly router-prefixed (`kilo/orcarouter/typesafe/jev-1.13`), or a
 *  bare `jev-*` pin. The version anchor is deliberate: `jev-router` is
 *  a router PRODUCT pointing at arbitrary upstreams, not a jev model —
 *  inferring its wire as systemone would let a config silently spend on
 *  it. `latest` must complete the segment for the same reason —
 *  `jev-latest-router` is a product, not the model pin. A `[<size>]`
 *  context suffix is the same model under an opt-in — it strips before
 *  the test. Lives in core because api-entry normalization consumes it
 *  at parse time, before any provider binding exists. */
export function isSystemoneFamily(model: string | undefined): boolean {
  if (model === undefined) return false;
  const segments = modelBase(model).split('/');
  const leaf = segments.at(-1);
  const isBareModel = segments.length === 1 && leaf?.startsWith('jev-');
  const isNamespacedModel =
    segments.length >= 2 && segments.at(-2) === 'typesafe' && leaf?.startsWith('jev-');
  const candidate =
    (isBareModel || isNamespacedModel) && leaf !== undefined ? leaf.slice(4) : undefined;
  return candidate !== undefined && isSystemoneVersion(candidate);
}

export type ProviderEntry =
  | {
      type: 'api';
      /** Declared capabilities this entry's workers carry (integrations,
       *  connectors) — the spawn capability filter matches a task's
       *  `needs` against them. Absent = undeclared: the filter pends the
       *  candidate rather than claiming it lacks anything. */
      capabilities?: string[];
      account?: string;
      /** Host root — every model is served under it on its own wire. */
      baseUrl: string;
      /** The allowlist: served model id → resolved wire. Values in
       *  config may be a wire string, {wire}, or null (wire inferred —
       *  systemone-family ids land on 'systemone', the rest on
       *  'openai-compat'); parsing always materializes the wire. */
      models: Record<string, ApiWire>;
      /** Default model — must be a key of models. */
      model?: string;
      apiKeyEnv?: string;
      /** Secret-store command (secret-tool/pass/op …) whose stdout is
       *  the key — the secure alternative to apiKeyEnv. */
      apiKeyCommand?: string;
      /** The key for THIS call — a RUNTIME field: the config never holds
       *  a key value (it names a source — an env var or a secret-store
       *  command). The key travels with the entry, so two calls in one
       *  process cannot read each other's key. */
      apiKey?: string;
    }
  | {
      type: 'acp';
      /** Declared capabilities this entry's workers carry (integrations,
       *  connectors) — the spawn capability filter matches a task's
       *  `needs` against them. Absent = undeclared: the filter pends the
       *  candidate rather than claiming it lacks anything. */
      capabilities?: string[];
      account?: string;
      command: string;
      profile?: string;
      model?: string;
      apiKeyEnv?: string;
      /** Permission policy for the spawn surface's driver (spec
       *  bro-5hx1.1 §7): answer `session/request_permission` with the
       *  allow option. Default false — a headless worker denies and
       *  logs. */
      autoApprove?: boolean;
      /** Session-cleanup template run when the worker exits —
       *  `{sessionId}` substitutes the acp session id. ACP sessions
       *  still land in the agent CLI's session history; e.g.
       *  `devin rm {sessionId} --force` keeps worker sessions out
       *  of the operator's personal history. Advisory: a failed
       *  cleanup is logged, never fails the worker. */
      sessionRm?: string;
      /** Lane rate gate (spec bro-y3jvd) — a shared token bucket each
       *  batch spawn charges `spawnCost` request-tokens against. */
      rateGate?: LaneRateGate;
      /** `false` opts this provider's workers out of the wall pause —
       *  by default a derived provider wall SIGSTOPs the lane's live
       *  workers until the reported reset. */
      wallPause?: boolean;
      /** MCP servers to pass to ACP worker sessions (opt-in). Stdio
       *  descriptors are supported; broker/relay not advertised. */
      mcpServers?: unknown[];
    }
  | {
      type: 'cli';
      /** Declared capabilities this entry's workers carry (integrations,
       *  connectors) — the spawn capability filter matches a task's
       *  `needs` against them. Absent = undeclared: the filter pends the
       *  candidate rather than claiming it lacks anything. */
      capabilities?: string[];
      account?: string;
      command: string;
      model?: string;
      /** Shell template emitting one model id per line — the catalog
       *  surface `bro providers models` renders as `<name>/<id>`.
       *  Absent = the entry has no enumerable catalog (a pinned
       *  `model` still renders). */
      models?: string;
      /** Lane rate gate (spec bro-y3jvd) — a shared token bucket each
       *  batch spawn charges `spawnCost` request-tokens against. */
      rateGate?: LaneRateGate;
      /** `false` opts this provider's workers out of the wall pause. */
      wallPause?: boolean;
    };

/** A `fleet.profiles.<name>` spawn preset (spec bro-5hx1.1) — the
 *  convoy vocabulary for "sweeps go here, features go there". Lives
 *  under `fleet` deliberately: `agents` is a per-backend knob bag, so
 *  `agents.profiles` would parse as a phantom backend. `backend`
 *  redirects connector resolution only when no explicit connector was
 *  named. */
export interface FleetProfile {
  provider: string;
  model?: string;
  backend?: string;
  autoApprove?: boolean;
}

/** Judge-surface fidelity: `typed` = native judgments (choice/score/
 *  noul + probabilities), `prose` = prompt-and-parse (llm-judge
 *  semantics — never counted as calibrated), `auto` = decided per
 *  session by the served model (acp: typed on a systemone-family
 *  model, prose otherwise). */
export type CallSurfaceGrade = 'typed' | 'prose' | 'auto';

/** Which consumer surface an entry is being asked to serve. */
export type ProviderSurface = 'call' | 'spawn';

/** Kind registry — the capability matrix plus the fields each kind's
 *  entry may carry. `call` null means the kind has no judge surface;
 *  `spawn` true means a fleet worker can live inside it. */
export interface ProviderKindSpec {
  call: CallSurfaceGrade | null;
  spawn: boolean;
  required: readonly string[];
  optional: readonly string[];
  /** Boolean knobs — a flag's value type is boolean, not the string
   *  contract `optional` enforces. */
  optionalBool?: readonly string[];
}

export const PROVIDER_REGISTRY: Record<ProviderKind, ProviderKindSpec> = {
  // call is 'auto': the resolved model's wire picks the surface —
  // systemone → typed, openai-compat → prose
  api: {
    call: 'auto',
    spawn: false,
    required: ['baseUrl'],
    optional: ['model', 'apiKeyEnv', 'apiKeyCommand', 'account'],
  },
  acp: {
    call: 'auto',
    spawn: true,
    required: ['command'],
    optional: ['profile', 'model', 'apiKeyEnv', 'sessionRm', 'account'],
    optionalBool: ['autoApprove', 'wallPause'],
  },
  cli: {
    call: 'prose',
    spawn: true,
    required: ['command'],
    optional: ['model', 'models', 'account'],
    optionalBool: ['wallPause'],
  },
};

/** A consumer named a provider no entry resolves to — startup error,
 *  never a silent fallthrough to a vendor the user didn't pick. */
export class UnknownProviderError extends Error {
  constructor(name: string) {
    super(`providers.${name} is not configured — name a configured provider entry`);
    this.name = 'UnknownProviderError';
  }
}

/** A consumer asked an entry for a surface its kind doesn't have —
 *  a config error naming kind + surface, not a runtime surprise. */
export class ProviderSurfaceError extends Error {
  constructor(
    public providerName: string,
    entry: ProviderEntry,
    surface: ProviderSurface
  ) {
    super(`providers.${providerName} (type '${entry.type}') has no ${surface} surface`);
    this.name = 'ProviderSurfaceError';
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

/** Optional string field — a present-but-blank value drops the field
 *  with a warning, never the entry (the required fields do that). */
function pickOptStr(
  name: string,
  o: Record<string, unknown>,
  f: string,
  picked: Record<string, string | boolean>
): void {
  const v = o[f];
  if (v === undefined) {
    return;
  }
  const s = str(v);
  if (s === undefined) {
    console.error(`bro.config: providers.${name}.${f} must be a non-empty string — field dropped`);
    return;
  }
  picked[f] = s;
}

function pickOptBool(
  name: string,
  o: Record<string, unknown>,
  f: string,
  picked: Record<string, string | boolean>
): void {
  const v = o[f];
  if (v === undefined) {
    return;
  }
  if (typeof v !== 'boolean') {
    console.error(`bro.config: providers.${name}.${f} must be a boolean — field dropped`);
    return;
  }
  picked[f] = v;
}

/** One model entry → its wire. A bare string wins; `{wire}` unwraps;
 *  null/absent infers: systemone-family ids get 'systemone',
 *  everything else 'openai-compat'. undefined = the declared wire was
 *  not a known wire name — or the VALUE had a shape the map doesn't
 *  speak (false/42/[...] are errors, never inferences). */
function resolveModelWire(key: string, v: unknown): ApiWire | undefined {
  const infer = (): ApiWire => (isSystemoneFamily(key) ? 'systemone' : 'openai-compat');
  if (v === undefined || v === null) {
    return infer();
  }
  const wire = typeof v === 'string' ? v : isPlainObject(v) ? v.wire : undefined;
  // false/42/[...] reach here with wire===undefined — an unknown VALUE
  // shape is a config error, not a license to infer. Same for an object
  // carrying foreign keys ({wrie:…} is a typo, not a pin): only {} and
  // {wire:null} read as the object spelling of "infer".
  if (wire === undefined || wire === null) {
    return isPlainObject(v) && Object.keys(v).every(k => k === 'wire') ? infer() : undefined;
  }
  return typeof wire === 'string' && (API_WIRES as readonly string[]).includes(wire)
    ? (wire as ApiWire)
    : undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Tagged parse result — a discriminator field, not a key-name probe:
 *  a model literally named 'err' is a valid id, so the failure shape
 *  can't live in the same namespace as the map. */
type ModelsParsed = { ok: true; models: Record<string, ApiWire> } | { ok: false; err: string };

/** One `models` entry → the resolved map key, or the fail string. */
function parseModelEntry(out: Record<string, ApiWire>, id: string, v: unknown): string | undefined {
  const key = id.trim();
  if (key === '') {
    return 'models keys must be non-empty model ids';
  }
  const resolved = resolveModelWire(key, v);
  if (resolved === undefined) {
    return `models.${key}.wire must be a wire string (${API_WIRES.join('|')}), {wire}, or null`;
  }
  // defineProperty, not assignment — a model id like '__proto__'
  // must land as an own key, never trigger the prototype setter
  Object.defineProperty(out, key, {
    value: resolved,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return undefined;
}

/** The api kind's `models` map → resolved wires, or the fail string. */
function parseApiModels(raw: unknown): ModelsParsed {
  if (!isPlainObject(raw)) {
    return { ok: false, err: 'models must be a model→wire map' };
  }
  const out: Record<string, ApiWire> = {};
  for (const [id, v] of Object.entries(raw)) {
    const err = parseModelEntry(out, id, v);
    if (err !== undefined) {
      return { ok: false, err };
    }
  }
  if (Object.keys(out).length === 0) {
    return { ok: false, err: 'models must name at least one served model' };
  }
  return { ok: true, models: out };
}

/** api-kind extras: the models map is required; the pinned default
 *  must sit in the allowlist; a systemone wire needs a key source —
 *  checked here, while the error still names the config field. */
function parseApiEntry(picked: Record<string, string | boolean>, rawModels: unknown): ModelsParsed {
  const parsed = parseApiModels(rawModels);
  if (!parsed.ok) {
    return parsed;
  }
  const models = parsed.models;
  if (typeof picked.model === 'string' && !Object.hasOwn(models, picked.model)) {
    return { ok: false, err: `model '${picked.model}' is not in the models allowlist` };
  }
  // the systemone wire always sends Bearer — an entry resolving a
  // model to it with no key source parses but fails every call
  if (
    Object.values(models).includes('systemone') &&
    picked.apiKeyEnv === undefined &&
    picked.apiKeyCommand === undefined
  ) {
    return {
      ok: false,
      err: 'serves a systemone-wire model with no key source — set apiKeyEnv or apiKeyCommand',
    };
  }
  return parsed;
}

/** The entry's `type` field → a known kind, or the fail string. The
 *  retired per-protocol spellings fold into the api kind — their error
 *  IS the migration note. Tagged, not raw-string: ProviderKind ⊆ string
 *  would collapse the union. */
function parseProviderKind(o: Record<string, unknown>): { kind: ProviderKind } | { err: string } {
  const t = o.type;
  if (t === 'systemone' || t === 'openai-compat') {
    return { err: `type '${t}' is retired — use type 'api' with models: { "<model>": "${t}" }` };
  }
  return typeof t === 'string' && (PROVIDER_KINDS as readonly string[]).includes(t)
    ? { kind: t as ProviderKind }
    : { err: `type must be one of ${PROVIDER_KINDS.join('|')} — got ${JSON.stringify(t)}` };
}

/** required + optional + optionalBool field sweeps → the picked bag,
 *  or the fail string on a missing required field. */
function pickSpecFields(
  name: string,
  spec: ProviderKindSpec,
  o: Record<string, unknown>
): { picked: Record<string, string | boolean> } | { err: string } {
  const picked: Record<string, string | boolean> = {};
  for (const f of spec.required) {
    const v = str(o[f]);
    if (v === undefined) {
      return { err: `requires "${f}"` };
    }
    picked[f] = v;
  }
  for (const f of spec.optional) {
    pickOptStr(name, o, f, picked);
  }
  for (const f of spec.optionalBool ?? []) {
    pickOptBool(name, o, f, picked);
  }
  return { picked };
}

/** `rateGate` — the lane's token bucket (spec bro-y3jvd). Required
 *  `requestsPerHour` + `spawnCost`: the unit is requests, and a spawn's
 *  cost is the operator's estimate of a worker's lifetime spend — bro
 *  cannot meter a worker mid-flight, so the honest knob is config.
 *  `burst`/`lane` optional. A present-but-wrong shape is a config
 *  error (a half-armed gate reads as "no pacing"), matching the
 *  kind/keys discipline — drop the FIELD silently and the operator
 *  believes a limit exists that doesn't. */
function parseRateGate(name: string, raw: unknown): { rateGate?: LaneRateGate } | { err: string } {
  if (raw === undefined) {
    return {};
  }
  if (!isPlainObject(raw)) {
    return { err: 'rateGate must be an object' };
  }
  return rateBucketOf(raw);
}

/** A positive finite number field — absent/invalid reads as undefined. */
function positiveNum(raw: Record<string, unknown>, f: string): number | undefined {
  const v = raw[f];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** capacity < spawnCost never admits — a config that can only refuse
 *  is a config error, not a pace. Absent burst the bucket tops out at
 *  requestsPerHour, so the check runs on the EFFECTIVE capacity. */
function capacityErr(
  burst: number | undefined,
  requestsPerHour: number,
  spawnCost: number
): string | undefined {
  const capacity = burst ?? requestsPerHour;
  if (capacity >= spawnCost) {
    return undefined;
  }
  return burst === undefined
    ? 'rateGate.spawnCost must be <= requestsPerHour (the default burst) — the bucket could never admit one spawn'
    : 'rateGate.burst must be >= spawnCost — the bucket could never admit one spawn';
}

/** The assembled bucket — absent optionals stay absent (never `null`,
 *  which the gate would read as a configured zero). */
function rateGateValue(
  requestsPerHour: number,
  spawnCost: number,
  burst?: number,
  lane?: string
): LaneRateGate {
  const gate: LaneRateGate = { requestsPerHour, spawnCost };
  if (burst !== undefined) {
    gate.burst = burst;
  }
  if (lane !== undefined) {
    gate.lane = lane;
  }
  return gate;
}

/** Field validation for the bucket — one flat pass: each wrong field
 *  is one top-level branch (CodeScene: no bumpy road, CC ≤ 9). */
function rateBucketOf(raw: Record<string, unknown>): { err: string } | { rateGate: LaneRateGate } {
  const requestsPerHour = positiveNum(raw, 'requestsPerHour');
  const spawnCost = positiveNum(raw, 'spawnCost');
  if (requestsPerHour === undefined || spawnCost === undefined) {
    return { err: 'rateGate requires positive requestsPerHour and spawnCost' };
  }
  const burst = positiveNum(raw, 'burst');
  if (raw.burst !== undefined && burst === undefined) {
    return { err: 'rateGate.burst must be a positive number' };
  }
  const lane = str(raw.lane);
  if (raw.lane !== undefined && lane === undefined) {
    return { err: 'rateGate.lane must be a non-empty string' };
  }
  const capErr = capacityErr(burst, requestsPerHour, spawnCost);
  if (capErr !== undefined) {
    return { err: capErr };
  }
  return { rateGate: rateGateValue(requestsPerHour, spawnCost, burst, lane) };
}

export function parseProviderEntry(name: string, raw: unknown): ProviderEntry | null {
  const fail = (why: string): null => {
    console.error(`bro.config: providers.${name} ${why} — entry dropped`);
    return null;
  };
  if (!isPlainObject(raw)) {
    return fail('must be an object');
  }
  // a key in the config is a leak the operator must hear about — the
  // runtime field is not a config field (the config names a SOURCE)
  if (raw.apiKey !== undefined) {
    return fail('carries apiKey — the config cannot hold a key (use apiKeyEnv or apiKeyCommand)');
  }
  const kindRes = parseProviderKind(raw);
  if ('err' in kindRes) {
    return fail(kindRes.err);
  }
  const kind = kindRes.kind;
  const spec = PROVIDER_REGISTRY[kind];
  const fields = pickSpecFields(name, spec, raw);
  if ('err' in fields) {
    return fail(fields.err);
  }
  const picked = fields.picked;
  const modelsRes = apiModelsFor(kind, name, picked, raw.models);
  if ('err' in modelsRes) {
    return fail(modelsRes.err);
  }
  const keyErr = keySourceErr(picked);
  if (keyErr !== null) {
    return fail(keyErr);
  }
  // spawn-surface extras — objects/bools the string picker can't carry
  const gateRes = laneGateFor(kind, name, raw.rateGate);
  if ('err' in gateRes) {
    return fail(gateRes.err);
  }
  const mcpRes = acpMcpServersFor(kind, name, (raw as Record<string, unknown>).mcpServers);
  if ('err' in mcpRes) {
    return fail(mcpRes.err);
  }
  const capabilities = capabilitiesOf(name, raw.capabilities);
  if (capabilities === null) {
    return fail('capabilities must be an array of non-empty strings');
  }
  return withProviderExtras(
    withCapabilities({ type: kind, ...picked } as ProviderEntry, capabilities),
    modelsRes.models,
    gateRes.rateGate,
    mcpRes.mcpServers
  );
}

/** The entry's declared capabilities (design §10) — the spawn filter's
 *  matrix, declared never inferred. Absent = undeclared; a present-but-
 *  malformed list is a config error, not a silent empty matrix (an empty
 *  matrix would reject every need instead of pending it). */
function capabilitiesOf(name: string, raw: unknown): string[] | undefined | null {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: string[] = [];
  for (const item of raw) {
    const value = str(item);
    if (value === undefined) {
      console.error(
        `bro.config: providers.${name}.capabilities entries must be non-empty strings — entry dropped`
      );
      return null;
    }
    if (!out.includes(value)) {
      out.push(value);
    }
  }
  return out;
}

/** Attach the declared capabilities when the entry carries them. */
function withCapabilities(entry: ProviderEntry, capabilities: string[] | undefined): ProviderEntry {
  if (capabilities !== undefined) {
    (entry as Record<string, unknown>).capabilities = capabilities;
  }
  return entry;
}

/** Attach the kind-scoped extras without ternary spreads — keeps the
 *  entry parse under the cyclomatic budget (CodeScene threshold 9). */
function withProviderExtras(
  entry: ProviderEntry,
  models?: Record<string, ApiWire>,
  rateGate?: LaneRateGate,
  mcpServers?: unknown[]
): ProviderEntry {
  const bag = entry as Record<string, unknown>;
  if (models !== undefined) {
    bag.models = models;
  }
  if (rateGate !== undefined) {
    bag.rateGate = rateGate;
  }
  if (mcpServers !== undefined && mcpServers.length > 0) {
    bag.mcpServers = mcpServers;
  }
  return entry;
}

/** The api kind's one extra — the wire models the string picker can't
 *  hold. Kind-scoped inside the helper so the entry parse stays flat
 *  (CodeScene: a bumpy road needs no nesting to read). */
function apiModelsFor(
  kind: ProviderKind,
  name: string,
  picked: Record<string, string | boolean>,
  rawModels: unknown
): { err: string } | { models?: Record<string, ApiWire> } {
  if (kind !== 'api') {
    return {};
  }
  const parsed = parseApiEntry(picked, rawModels);
  if (!parsed.ok) {
    return { err: parsed.err };
  }
  return { models: parsed.models };
}

/** The spawn-surface kinds' extra — the lane rate gate (spec
 *  bro-y3jvd). Same flattening contract as `apiModelsFor`. */
function laneGateFor(
  kind: ProviderKind,
  name: string,
  rawGate: unknown
): { err: string } | { rateGate?: LaneRateGate } {
  if (kind !== 'acp' && kind !== 'cli') {
    return {};
  }
  const gate = parseRateGate(name, rawGate);
  if ('err' in gate) {
    return { err: gate.err };
  }
  return { rateGate: gate.rateGate };
}

/** ACP worker MCP servers (opt-in). Start with stdio descriptors;
 *  HTTP/SSE/remote transports require negotiated capability we do not
 *  wire in the headless worker, so they are rejected with remediation.
 *  Diagnostics never echo env/header/secret values. */
function acpMcpServersFor(
  kind: ProviderKind,
  name: string,
  raw: unknown
): { err: string } | { mcpServers?: unknown[] } {
  if (kind !== 'acp' || raw === undefined) {
    return {};
  }
  if (!Array.isArray(raw)) {
    return { err: 'mcpServers must be an array of MCP server descriptors' };
  }
  const out: unknown[] = [];
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (!isPlainObject(v)) {
      return { err: `mcpServers[${i}] must be an object descriptor` };
    }
    // an absent `type` reads as stdio (ACP labels only the non-stdio
    // transports); a PRESENT non-stdio `type` — string or not — is
    // invalid input and fails loud here, not as a `type: 7` riding
    // session/new into a peer refusal (schema and parser agree)
    const t = v.type === undefined ? 'stdio' : v.type;
    if (t !== 'stdio') {
      return { err: mcpTransportErr(t, i) };
    }
    const dErr = stdioDescriptorErr(v, i);
    if (dErr !== undefined) {
      return { err: dErr };
    }
    // wire-required `env` defaults to [] — the ACP schema requires the
    // array, and a catch-wrapped agent-side parse would silently drop a
    // descriptor missing it (a restriction reading as a no-op)
    out.push(v.env === undefined ? { ...v, env: [] } : v);
  }
  return { mcpServers: out };
}

/** The non-stdio transports all fail at parse — HTTP-family ones carry
 *  the negotiated-capability remediation, unknown names the accepted
 *  shape. Helper so the descriptor loop stays flat (CodeScene: a bumpy
 *  road needs no nested conditionals to read). */
function mcpTransportErr(t: unknown, i: number): string {
  if (t === 'http' || t === 'sse' || t === 'streamable-http') {
    return `mcpServers[${i}] uses transport '${t}' — HTTP/SSE MCP is only supported when the ACP session negotiates it; use a stdio descriptor for headless workers`;
  }
  if (typeof t === 'string') {
    return `mcpServers[${i}] has unsupported MCP transport '${t}' — use a stdio descriptor`;
  }
  return `mcpServers[${i}].type must be 'stdio' when present — a non-string transport is not a valid descriptor`;
}

/** A stdio descriptor is `{name, command, args, env?}` — ACP
 *  session/new validates the same wire shape (`McpServerStdio`
 *  requires all of name/command/args/env), but a missing or mistyped
 *  field dies there as an opaque session-start failure — or a silent
 *  entry drop under a catch-wrapped parse — instead of naming the bad
 *  config key. Values are never echoed into messages. */
function stdioDescriptorErr(v: Record<string, unknown>, i: number): string | undefined {
  if (typeof v.name !== 'string' || v.name === '') {
    return `mcpServers[${i}].name must be a non-empty string`;
  }
  if (typeof v.command !== 'string' || v.command === '') {
    return `mcpServers[${i}].command must be a non-empty string`;
  }
  if (!Array.isArray(v.args) || v.args.some(a => typeof a !== 'string')) {
    return `mcpServers[${i}].args must be an array of strings`;
  }
  return stdioEnvShapeErr(v, i);
}

/** A stdio descriptor's `env`, when present, is `[{name, value}]`
 *  string pairs — anything else (a numeric value, a bare string, a
 *  non-array) fails obscurely inside session/new, so it is refused
 *  here with an index. Values are never echoed into the message. */
function stdioEnvShapeErr(v: Record<string, unknown>, i: number): string | undefined {
  if (v.env === undefined) {
    return undefined;
  }
  if (!Array.isArray(v.env)) {
    return `mcpServers[${i}].env must be an array of {name, value} pairs`;
  }
  for (let j = 0; j < v.env.length; j++) {
    const e = v.env[j];
    if (
      !isPlainObject(e) ||
      typeof e.name !== 'string' ||
      e.name === '' ||
      typeof e.value !== 'string'
    ) {
      return `mcpServers[${i}].env[${j}] must be a {name, value} string pair`;
    }
  }
  return undefined;
}

/** Key-source guards shared by every kind: apiKeyEnv names an env var
 *  (config never holds a value); apiKeyCommand must RUN a lookup — an
 *  `echo sk-…`/`printf ts_live_…` "command" smuggles the key into
 *  config, which is the whole point the field exists to prevent. */
function keySourceErr(picked: Record<string, string | boolean>): string | null {
  if (typeof picked.apiKeyEnv === 'string' && !isEnvName(picked.apiKeyEnv)) {
    return 'apiKeyEnv must NAME an env var (SCREAMING_SNAKE) — config never holds a key value';
  }
  if (
    typeof picked.apiKeyCommand === 'string' &&
    /sk-[A-Za-z0-9]|ts_(?:live|test)_|Bearer\s/i.test(picked.apiKeyCommand)
  ) {
    return 'apiKeyCommand must RUN a secret lookup — it may not contain a key value';
  }
  return null;
}

export type ApiEntry = Extract<ProviderEntry, { type: 'api' }>;

/** One served model resolved out of an api entry — baseUrl + auth live
 *  on the host, the wire is the model's. `requested` is the consumer's
 *  pin (judge.model, spawn --model); the entry's `model` is the default.
 *  A model outside the allowlist is a config error — a provider that
 *  silently reroutes to a model the user never declared is the
 *  jev-router failure, rebuilt. */
export function resolveApiModel(
  entry: ApiEntry,
  requested: string | undefined
): { model: string; wire: ApiWire } {
  const model =
    requested ??
    entry.model ??
    (Object.keys(entry.models).length === 1 ? Object.keys(entry.models)[0] : undefined);
  if (model === undefined) {
    throw new Error(
      `api provider serves ${Object.keys(entry.models).length} models — name one (e.g. judge.model)`
    );
  }
  // hasOwn pins the check to a declared key — an inherited member
  // ('constructor' & co) must not satisfy the allowlist either
  const wire = Object.hasOwn(entry.models, model)
    ? (entry.models as Record<string, ApiWire | undefined>)[model]
    : undefined;
  if (wire === undefined) {
    throw new Error(
      `model '${model}' is not served by this provider — declared: ${Object.keys(entry.models).join(', ')}`
    );
  }
  return { model, wire };
}

/** The entry's RESOLVED call grade — 'auto' kinds settle on the served
 *  model: an api entry grades typed on the systemone wire (the resolved
 *  model's wire — a throw on an undeclared/ambiguous model propagates
 *  as the config error it is), an acp entry on a jev-family pin;
 *  'prose' kinds are always prose. Consumers that can't honor
 *  prompt-and-parse evidence — the fleet router's `enforce` mode (spec
 *  bro-1x7p) — gate on this, never on the registry's raw 'auto'. */
export function providerCallGrade(entry: ProviderEntry): 'typed' | 'prose' {
  switch (entry.type) {
    case 'api':
      return resolveApiModel(entry, undefined).wire === 'systemone' ? 'typed' : 'prose';
    case 'acp':
      return isSystemoneFamily(entry.model) ? 'typed' : 'prose';
    case 'cli':
      return 'prose';
  }
}

/** `{model}` — a cli command template's only wire for a model
 *  override: expands to the resolved effective model, quoted for
 *  `sh -c` like `{promptFile}` (an id could carry shell metachars).
 *  Absent the placeholder the command is returned verbatim — call
 *  sites own the rule that an override a bare command can't consume
 *  is a loud error, never a relabel. */
export function expandModelArg(command: string, model: string): string {
  // codeql[js/shell-command-constructed-from-input] — operator-authored template, resolved value quoted
  const esc = model.replaceAll("'", String.raw`'\''`);
  // codeql[js/shell-command-constructed-from-input] — see above
  // fn replacer — a string replacement would expand $&/$' tokens in the model id
  return command.replaceAll('{model}', () => `'${esc}'`);
}

/** The cli kind's model resolution — `resolveApiModel`'s analogue for
 *  a bare command template, shared by the call and spawn surfaces:
 *  `{model}` present → the resolved model (override > entry pin) must
 *  exist to substitute, else the entry uses the placeholder with no
 *  default (a config bug); absent → an override differing from the
 *  pin can never reach the process, so recording it would be
 *  provenance the worker never ran. Returns the effective model and
 *  the command to run, or throws the caller's error — the surfaces
 *  disagree on error type (CliConfigError vs SpawnError) but not on
 *  the rule. */
export function cliCommandModel(
  command: string,
  pinned: string | undefined,
  override: string | undefined,
  unhonorable: (model: string) => Error,
  unpinned: () => Error
): { command: string; model: string | undefined } {
  const model = override ?? pinned;
  if (command.includes('{model}')) {
    if (model === undefined) {
      throw unpinned();
    }
    return { command: expandModelArg(command, model), model };
  }
  if (override !== undefined && override !== pinned) {
    throw unhonorable(override);
  }
  return { command, model };
}

/** Lookup by consumer reference — `judge.provider`, `agents.*.provider`.
 *  Throws UnknownProviderError naming the missing key. */
export function getProvider(providers: Record<string, ProviderEntry>, name: string): ProviderEntry {
  // hasOwn pins the lookup to configured keys — 'constructor' must not
  // resolve to an inherited member instead of UnknownProviderError
  const entry = Object.hasOwn(providers, name) ? providers[name] : undefined;
  if (entry === undefined) {
    throw new UnknownProviderError(name);
  }
  return entry;
}

/** Account identity is opaque to core; an omitted label keeps the
 *  provider name as the account key. */
export function providerAccount(providers: Record<string, ProviderEntry>, name: string): string {
  const entry = Object.hasOwn(providers, name) ? providers[name] : undefined;
  return entry?.account ?? name;
}

/** Lookup + surface assertion in one — `requireProviderSurface(cfg,
 *  name, 'spawn')` returns the entry or throws ProviderSurfaceError
 *  naming kind + surface (e.g. asking a `systemone` entry to spawn a
 *  fleet worker). */
export function requireProviderSurface(
  providers: Record<string, ProviderEntry>,
  name: string,
  surface: ProviderSurface
): ProviderEntry {
  const entry = getProvider(providers, name);
  const spec = PROVIDER_REGISTRY[entry.type];
  if (surface === 'call' ? spec.call === null : !spec.spawn) {
    throw new ProviderSurfaceError(name, entry, surface);
  }
  return entry;
}
