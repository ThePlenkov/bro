---
template: brotocol/spec@2
id: BRO-79
title: bro provider facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-79-provider.spec.md
beads: []
aliases: []
---

## Problem

bro mixes model-plane facts (which service serves which model, over which connection, with which credential source) with data-plane connector facts (which plugin can pass raw GraphQL to GitHub, GitLab, Atlassian, Linear, or another system). Consumers rediscover both. `bro self providers` reads config and probes live catalogs; brouter carries route policy, health facts, and an outcome ledger as internal state; query plans fan out through connector-specific plumbing. The result hides cost, makes catalog reads nondeterministic, and lets vendor access leak into judge, fleet, session, decision, and hook code.

The provider facade is the boundary for that infrastructure. It owns the resolved provider catalog, explicit model invocation, passive route-health reads, the invocation ledger, and raw connector query fan-out. It does not own routing policy: brouter is one implementation of `decide.router`, not the provider registry or a privileged second facade. It does not own work semantics: raw connector output is infrastructure evidence, never task, project, memory, or review data by implication.

## Design

### Scope boundaries and migration contract

Provider entries are operator-config legislation resolved at setup time. Runtime never scans config, discovers provider plugins, refreshes route law, or rebinds a connector. A provider entry, credential source, active connector, or binding change takes effect only through `bro setup` and a new `bro.lock`. The canonical machine surface is `bro provider <op> --json`; `bro self providers` and `bro plan query` are permanent group-member compatibility shim paths per BRO-4, not flat-plugin spellings. They map to canonical operations without `flatDeprecated`; any later retirement is a per-path BRO-4 compatibility decision, never a bulk retirement.

Package migration follows the taxonomy: `@broject/providers` becomes the first replaceable registry/invocation implementation, `@broject/query` is only the temporary TOML/plan migration adapter whose retirement remains an explicit per-adapter decision, raw connector implementations live in their connector plugins, and brouter's route table/outcome store remain internal to whichever plugin fills `decide.router` rather than becoming provider facade law.

| current surface | target |
| --- | --- |
| `bro self providers models` | `provider catalog.models` |
| `bro self providers route` | `provider route.resolve` for catalog facts; policy-bearing selection is `decide.router` |
| `bro self providers test` | `provider smoke` |
| `bro self providers add` | core config-authoring flow plus `bro setup`; never a runtime catalog mutation |
| `bro plan query <plan.toml>` | `provider raw.graphql`; TOML is migration glue whose retirement is an explicit per-adapter decision after the typed facade ships, never a bulk alias retirement |
| brouter catalog/health reads | provider queries composed by the `decide` facade into plain-data evidence input for the active `decide.router` implementation |

`add` is deliberately outside the facade. A runtime write that changed the provider set without changing the lockfile would be runtime resolution under another name. A compatibility command may edit trusted operator config and invoke setup machinery, but that is bootstrap/config composition, not a provider slot operation.

### Slots

Payload typing is TypeScript contract law per BRO-63; common `Actor`, `ImplResult`, `CommandResult`, `QueryResult`, and failure-envelope semantics follow BRO-71.

| slot | contract |
| --- | --- |
| `provider.catalog.query` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; mcp.projection `projected-readonly`; timeout 30,000 ms; onError `fail-open-with-provenance` |
| `provider.invoke` | `command` 1.0.0; modes `["single"]`; timeout 120,000 ms |
| `provider.health.query` | `query` 1.0.0; modes `["single"]`; merge `tagged-union`; mcp.projection `projected-readonly`; timeout 10,000 ms; onError `fail-open-with-provenance` |
| `provider.raw.query` | `query` 1.0.0; modes `["multi"]`; merge `tagged-union`; multiDispatch `owner-partitioned`; mcp.projection `operator-only`; timeout 30,000 ms; onError `fail-open-with-provenance` |

`provider.invoke` is single because one logical paid invocation must have exactly one executor. The active implementation is a replaceable provider-registry backend (`@broject/providers` is the first); it must support every provider kind used by the locked entries. Config cannot activate two invocation backends and split entries between them at runtime — that would be input-dependent rebinding. Catalog and health are single for the same reason: the facade needs one exact locked-view reduction, not competing registries. Raw connector query is multi because independent connectors genuinely partition one logical fan-out by owned steps. Because connector confidentiality depends on that routing, a lock row for `provider.raw.query` missing effective `owner-partitioned` is stale or corrupt under BRO-63 and must reject before dispatch rather than degrade to fan-out. Event slots are absent by design: no provider capability is a hook observer, transformer, or validator.

The agent-facing contract sketch is:

```ts
interface ProviderFacade {
  catalog(input:ProviderCatalogQueryInput): Promise<QueryResult<ProviderCatalogItem|ServedModel|RouteResolution>>;
  invoke(input:ProviderInvokeInput): Promise<CommandResult<ProviderInvocationOutcome>>;
  health(input:ProviderHealthQueryInput): Promise<QueryResult<RouteHealth|ProviderNativeHealth|ProviderLedgerEvent>>;
  raw(input:ProviderRawQueryRequest): Promise<QueryResult<RawGraphqlStepResult>>;
}
```

Implementations consume the per-slot operation envelopes behind this interface; they never see the whole facade or other implementations' results.

### Implementation facts and config legislation

A provider implementation declares facts only in its plugin manifest:

```ts
type ProviderPluginFacts = {
  providerKinds?: ("api"|"acp"|"cli")[];
  rawConnectors?: { connectorId:ConnectorId; protocol:"graphql"; additionalEnvDeny?:string[] }[];
  passiveHealth?: boolean;
};
```

Those facts never activate, order, or default the implementation. Absent `providerKinds` means the implementation supports no model-invocation kind; absent `rawConnectors` means it serves no raw connector. Config legislates active implementations and, when facts are ambiguous, bindings:

```ts
type ProviderEntryConfig =
| { kind:"api"; baseUrl:string; secret?:SecretSource; account?:string; capabilities?:string[];
    defaultModel?:ModelId; models:Record<ModelId,"systemone"|"openai-compat"> }
| { kind:"acp"; command:string; profile?:string; secret?:SecretSource; account?:string;
    capabilities?:string[]; defaultModel?:ModelId; autoApprove?:boolean; sessionRm?:string }
| { kind:"cli"; command:string; account?:string; capabilities?:string[]; defaultModel?:ModelId; catalogCommand?:string };

type ProviderConfigLaw = {
  entries: Record<string, ProviderEntryConfig>;
  bindings?: { rawConnectors?: Record<string, string> }; // connector id -> plugin ref
  connectorPolicy?: Record<string, { env?: Record<string, string[]> }>; // exact allowed values per variable
  ledger?: { maxBytes?: number }; // operator cap, default 52,428,800 (50 MiB)
};
```

`ProviderConfigLaw` is the value of the top-level `provider` key in `bro.config.ts` — the same key the `provider.ledger.maxBytes` ledger cap is addressed under. Layering follows BRO-64's coarse whole-key replacement at one level below `provider`: `entries`, `bindings`, `connectorPolicy`, and `ledger` are independent replacement units, each defined wholly by the highest-precedence layer (`local > project > global`) that defines it. There is no field-level merge inside any one of them across layers — in particular `entries` is replaced as one whole record, not merged per provider id. BRO-64 admits these facade-owned top-level keys (`provider` here, `session` in BRO-75, `decide` in BRO-68); each facade spec owns the shape of its own key. Because project config is untrusted, entries arriving from the project layer remain subject to the `provider.config_untrusted` execution gate below regardless of which layer defined them.

The provider kind union is closed at `api`, `acp`, and `cli`; a fourth kind is a spec revision, not a plugin fact. Setup verifies that the single invocation implementation supports every kind used by `entries`, failing with `config.provider_kind_unsupported` when it does not. Raw connector ids must be unique across active implementations. When two active implementations declare the same connector id, setup requires an explicit `rawConnectors` binding; otherwise it fails with `config.provider_binding_ambiguous`. A binding naming an inactive implementation or one that does not declare the connector fails with `config.provider_binding_invalid`. A connector policy naming a universally denied secret or endpoint-redirection variable fails setup with `config.provider_env_policy`. Implementations must not declare exclusivity, preference, priority, or another plugin's removal; such a fact fails setup as `plugin.legislative_fact` under BRO-63.

### Locked catalog projection

Setup writes projection key `"bro-79.providerCatalog"` with schema `"bro-79.providerCatalog.v1"`:

```ts
type ProviderId = string;  // [A-Za-z0-9][A-Za-z0-9._-]*, no slash, never __proto__/constructor/prototype; 1-128 UTF-8 bytes
type ModelId = string;     // opaque; may contain slashes; 1-256 UTF-8 bytes
type ConnectorId = string; // [a-z][a-z0-9]*(?:[.-][a-z0-9]+)*; 1-128 UTF-8 bytes
type PluginRef = string;   // canonical BRO-65 plugin reference
type SecretSource = { kind:"env"; name:string } | { kind:"command"; command:string };
type LockedModel = { modelId:ModelId; wire:"systemone"|"openai-compat" };

type LockedModelProvider =
| { providerId:ProviderId; kind:"api"; implementation:PluginRef; baseUrl:string; secret?:SecretSource;
    account?:string; capabilities:string[]; defaultModel?:ModelId; models:LockedModel[] }
| { providerId:ProviderId; kind:"acp"; implementation:PluginRef; command:string; profile?:string;
    secret?:SecretSource; account?:string; capabilities:string[]; defaultModel:ModelId; autoApprove:boolean; sessionRm?:string }
| { providerId:ProviderId; kind:"cli"; implementation:PluginRef; command:string; account?:string;
    capabilities:string[]; defaultModel:ModelId; catalogCommand?:string };

type RawEnvPolicy = { name:string; values:string[] }; // values are exact, non-empty, UTF-8 sorted
type LockedRawConnector = {
  connectorId:ConnectorId; protocol:"graphql"; implementation:PluginRef;
  envDeny:string[]; envPolicy:RawEnvPolicy[];
};
interface ProviderCatalogProjection {
  schema:"bro-79.providerCatalog.v1"; modelProviders:LockedModelProvider[]; rawConnectors:LockedRawConnector[];
}
```

Setup forms each locked entry from its `entries` record key (`providerId`), injects the single invocation implementation, defaults absent `capabilities` to empty and `autoApprove` to false, and normalizes an `api` model record to the locked array. `modelProviders` are unique by `providerId` and UTF-8 byte sorted; `models` are unique and UTF-8 sorted by `modelId`; capabilities are unique and UTF-8 sorted. `rawConnectors` are unique by `connectorId` and sorted the same way; inside each connector `envDeny` and `envPolicy` are UTF-8 sorted by name, with policy values unique and UTF-8 sorted. The same rule applies to every projection array here; plugin order is never a semantic fallback.

Setup validates model facts before writing the projection. An `api` entry's `defaultModel`, when present, must appear in its declared `models` record; setup fails with `config.provider_model` otherwise, because an invocation that falls through to the default would have no valid target. Every `acp` and `cli` entry must declare a `defaultModel` in v1 — the facade defines no model discovery for process-spawned providers, so an entry without one could never serve a model-omitted invocation — and setup fails with `config.provider_model` when it is absent. A `cli` entry's `catalogCommand` is probe input for the explicit refresh operation only; it never expands the locked model facts at runtime.

The projection contains connection and credential-source metadata needed to execute, but never a resolved secret. `secret.kind:"env"` names a SCREAMING_SNAKE_CASE variable; the variable value is never copied. A secret value must not appear in `bro.lock`, provider output, audit rows, errors, logs, argv, or echoed command lines. `secret.kind:"command"` is a lookup command and must not inline the secret as an argument. Implementations pass secrets through environment or stdin, never argv. When a projected entry came from untrusted project config and requires executing `command` or a secret lookup, setup fails with `provider.config_untrusted`; BRO-64 trust law is not re-litigated at runtime.

Only `core`, `verified`, `org`, and `local` implementations may fill provider slots that can reach credentials or operator-configured processes. `untrusted` and `distilled` fail setup with `trust.tier_denied` for `provider.invoke`, live catalog probing, and `provider.raw.query`.

### Catalog and route reads

```ts
type ProviderCatalogQueryInput =
| { op:"catalog.list"; actor:Actor }
| { op:"catalog.models"; actor:Actor; providerId?:ProviderId }
| { op:"route.resolve"; actor:Actor; asked:string };

type ServedModel = {
  providerId:ProviderId; modelId:ModelId; displayId:string; wire?:"systemone"|"openai-compat";
  source:"declared"|"observed"; observedAt?:string; implementation:PluginRef;
};
type ProviderCatalogItem =
| { kind:"modelProvider"; providerId:ProviderId; providerKind:"api"|"acp"|"cli";
    implementation:PluginRef; account?:string; capabilities:string[]; defaultModel?:ModelId }
| { kind:"rawConnector"; connectorId:ConnectorId; protocol:"graphql"; implementation:PluginRef };
type ModelRouteCandidate = { providerId:ProviderId; modelId:ModelId };
type RouteResolution = { asked:string; candidates:ModelRouteCandidate[] };
```

`catalog.list` yields `ProviderCatalogItem` rows, reads the locked projection, and performs no network or process I/O; it is a public view that omits connection strings, commands, credential sources, profiles, and cleanup hooks. `catalog.models` yields `ServedModel` rows — declared rows plus the latest observed evidence already on record — and performs no network or process I/O: a probe is external work with possible cost and a ledger row, so it cannot live inside a query. Probing is the explicit `catalog.refresh` operation on the `provider.invoke` command surface, where the BRO-71 `idempotencyKey` rule makes a retried refresh exactly-once instead of duplicating paid or session-opening probe work. Refresh probes owning implementations, marks rows `observed`, bounds each probe by the slot timeout and any lower caller deadline, and ledgerizes every probe. Refresh failure is tagged per provider; a static row is never silently substituted as if live. `route.resolve` yields one `RouteResolution` item. Machine inputs treat `(providerId,modelId)` as structured fields. Slash-joined `displayId` is display sugar only because model ids may themselves contain slashes.

`route.resolve` is deterministic catalog resolution and performs no network:

1. If `asked` is `<providerId>/<tail>` with a locked provider head and non-empty tail, the sole candidate is that provider and tail — but only when the provider may serve the tail: for an `api` entry the tail must appear in its locked declared model list, otherwise there is no candidate. `acp` and `cli` entries declare no closed model list, so any non-empty tail is a candidate for them.
2. Otherwise candidates are locked providers whose declared model list contains `asked` exactly.
3. Candidates are sorted by UTF-8 byte order of `providerId`, then `modelId`.

No alias expansion, failover ordering, health ranking, or policy decision occurs here. Those belong to `decide.router`; brouter is one implementation of that role. The `decide` facade or facade runtime may compose catalog, health, and ledger reads through this facade and pass the resulting typed plain-data evidence as router invocation input. A router implementation consumes only that input; it must not invoke another facade, import provider SDKs, or read provider config directly.

### Model invocation

```ts
type ModelRequest =
| { kind:"text"; prompt:string; system?:string }
| { kind:"chat"; messages:{ role:"system"|"user"|"assistant"; content:string }[] }
| { kind:"systemone"; state:unknown; questions:unknown[] };

type DecisionInvocationBinding =
| { role:"arbiter"|"advisor"|"router";
    scope:{ kind:"session"; sessionId:string };
    meterCapability:string }
| { role:"scorer";
    scope:{ kind:"arena"; runId:string };
    meterCapability:string };

type ProviderInvokeInput =
| { op:"invoke"; target:{ providerId:ProviderId; modelId?:ModelId }; request:ModelRequest; actor:Actor;
    idempotencyKey:string; deadlineMs?:number; purpose?:string;
    decision?:DecisionInvocationBinding }
| { op:"smoke"; providerId:ProviderId; actor:Actor; idempotencyKey:string; deadlineMs?:number }
| { op:"catalog.refresh"; actor:Actor; providerId?:ProviderId; idempotencyKey:string; deadlineMs?:number };

type ProviderUsage = {
  inputTokens?:number; outputTokens?:number; cacheReadTokens?:number; cacheWriteTokens?:number;
  costUsd?:number; complete:boolean;
};
type ProviderInvocationOutcome = {
  invocationId:string; target:{ providerId:ProviderId; modelId:ModelId };
  fidelity:"typed"|"prose"|"unknown"; response?:unknown; usage:ProviderUsage; latencyMs:number;
};
```

The default model is the entry's locked `defaultModel` — present on every locked entry by the setup rule above, so an invocation omitting `modelId` always resolves deterministically; a locked entry that nevertheless cannot resolve one fails `invalid.model` before ledgering or dispatch. A requested model outside an `api` entry's declared allowlist fails `invalid.model`. There is no implicit fallback to another provider or model. A router may explicitly choose another target in a separate invocation; each choice is visible as its own ledgered invocation. Implementations must not silently retry inside one slot invocation. Reusing an idempotency key with identical canonical input returns the original outcome and original `invocationId` without a second external call or a new ledger invocation; reusing it with different input fails `conflict.idempotency`. A deliberate retry uses a new key and is visible as a new ledger invocation.

Invocation input is bounded: canonical RFC 8785 serialization of `request` is at most 1 MiB, `chat` carries at most 256 messages, `purpose` at most 256 bytes, and `deadlineMs` may only lower the slot timeout. v1 invocation is non-streaming. `fidelity` is honest evidence grading: native typed judgments are `typed`, prompt-and-parsed prose is `prose`, and anything unclassifiable is `unknown`. Prose must never be rendered as calibrated typed evidence. `provider smoke` is an explicit minimal capability check; if it invokes a model or opens a paid/session connection, it is ledgered like any other invocation.

A role-bearing decision invocation is never caller-asserted. `decision.meterCapability` is an opaque, unguessable token minted per invocation by BRO-68's metering seam; `decision.scope` is the scope bound into that token. Both are internal capability material handed to exactly one invocation envelope — never configuration, actor claims, or input accepted from the wire or CLI. Before minting, the internal decision-role host resolves the idempotency key plus canonical input against the provider replay journal; an exact hit returns the stored outcome and original `invocationId` without minting, metering, or a new invocation.

One ordering rule remains mandatory inside the facade: the idempotency replay check runs before capability validation. This closes the race after the pre-mint check. When replay wins that race and the input nevertheless carries a minted capability, the facade settles that capability as `replayed` with zero usage before returning the stored outcome; there is no second external call or budget charge. Otherwise the facade verifies the token against the seam before ledgering or dispatch, rejecting a missing, foreign, reused, scope-mismatched, or role-mismatched token with `provider.decision_unmetered`. The binding covers role, scope, idempotency key, effective target, and request hash. For a session-scoped token, `actor.session` must equal the bound `sessionId`; for an arena-scoped token, `decision.scope` must present the bound arena run identity exactly. The capability is authentication evidence, not caller semantics: it is excluded from the canonical input used for idempotency comparison, so consuming or reminting a token never manufactures a distinct invocation while the replay check still runs before verification.

After a non-replayed external attempt reaches `ok`, `error`, `timeout`, or `cancelled`, the facade calls BRO-68 `settle` exactly once before returning the invocation outcome, passing the provider-reported token dimensions even when they are incomplete; for `cancelled` it also passes `dispatchStarted` according to whether the external provider dispatch began. This post-invocation handoff is part of the enforcement half of BRO-68's "no other path to a provider client for decision-model plugins": decision-model plugins reach a model only through the seam, and the facade refuses role-bearing traffic from anywhere else. Ledger rows record `decisionRole` only for invocations admitted under this rule.

The command slot is not `mcp.agentSafe`; v1 MCP does not expose arbitrary paid model invocation as an agent tool. CLI invocation remains available for explicit agent/operator use. Catalog and health reads may project under BRO-73 subject to normal trust rules — but only in their passive form. Because BRO-73 projects filled query slots by default, this facade legislates two carve-outs that the projection must honor:

- `catalog.models` is projected as a pure read; the probe operation lives on the command surface as `catalog.refresh` and command slots are not agent-projected in v1, so no refresh capability reaches the agent tool surface. An explicit refresh stays an operator or `decide.router`-internal act.
- `provider.raw.query` is not projected to agent-facing MCP at all in v1.

These carve-outs are legislated as explicit slot projection metadata — each query slot here carries a projection policy of `projected`, `projected-readonly`, or `operator-only` (`provider.catalog.query` and `provider.health.query` are `projected-readonly`; `provider.raw.query` is `operator-only`) — which BRO-63 carries as contract metadata and BRO-73 honors as a first-class projection input rather than an ad-hoc exception. Caller-supplied GraphQL executes under a configured connector credential whose data scope — private repositories, projects, and organizations the operator can see — is typically wider than any individual agent's authorization, and this contract defines no per-actor connector or data scope. Rather than projecting a confused-deputy read path, v1 restricts raw fan-out to operator CLI/server transport and trusted in-process consumers; the escape hatch survives, but an operator or a trusted facade — not an autonomous agent — aims it. Per-actor connector scoping is future work and, when specified, belongs to a contract revision of this slot.

The Claude-facing Messages-API listener currently named `bro fleet provider` is outside this facade: it is a host adapter or BRO-73 projection boundary, never a second registration or catalog-management plane.

### Ledger — cost honesty mechanism

Setup writes projection key `"bro-79.providerLedger"` with schema `"bro-79.providerLedger.v1"`:

```ts
interface ProviderLedgerProjection {
  schema:"bro-79.providerLedger.v1"; path:string; maxBytes:number;
  // default path <git-common>/bro/provider/invocations.jsonl; default maxBytes 52,428,800 (50 MiB)
}
```

`maxBytes` is operator config legislation under `provider.ledger.maxBytes`, resolved at setup; `path` is derived by setup and is not a per-project override in v1. Setup validates the cap: because every variable-length row field is bounded (below), a canonical ledger row never exceeds 8 KiB, and setup fails with `config.provider_ledger_cap` when `maxBytes` is below 1 MiB — a floor guaranteeing room for at least 128 rows, so a misconfigured small cap cannot silently disable all provider invocations behind `provider.ledger_unavailable`. Rotation never drops the newest accepted row: if a single remaining row alone exceeds the rotation target it is retained as the sole survivor rather than torn or dropped. Every provider network/process invocation — model invocation, smoke test, explicit catalog refresh, and each raw-query step — has one logical `invocationId` and at least an accepted row. After input validation and locked-target resolution, the facade writes the accepted row immediately before dispatching slot work. Because implementations are forbidden to retry or fan out to additional targets inside one invocation, one logical invocation has at most one external attempt. A process crash can leave an accepted row open; that is explicit evidence, not a gap to hide.

Rows are JSONL, one canonical RFC 8785 JSON object per line:

```ts
type ProviderLedgerEvent = {
  schema:"bro-79.providerInvocation.v1"; invocationId:string; phase:"accepted"|"settled";
  at:string; actor:Actor; operation:"invoke"|"smoke"|"catalog.refresh"|"raw.graphql";
  target:{ providerId?:ProviderId; modelId?:ModelId; connectorId?:string; stepId?:string };
  requestSha256:string; requestBytes:number; decisionRole?:"arbiter"|"advisor"|"scorer"|"router";
  implementation?:PluginRef; status?:"ok"|"error"|"timeout"|"cancelled"; latencyMs?:number;
  responseSha256?:string; responseBytes?:number; usage?:ProviderUsage;
  error?:{ code:string; message:string; retryable:boolean };
};
```

Accepted rows omit settlement fields. Settled rows repeat identity fields and fill outcome fields. Every variable-length row field carries an explicit UTF-8 byte bound so the 8 KiB row guarantee is derivable, not aspirational: `invocationId` 1-128 bytes; `stepId` 1-128 bytes; `providerId`, `modelId`, and `connectorId` inherit the locked catalog bounds above (128/256/128); `implementation` at most 256 bytes; `at` fixed-width ISO-8601 UTC; the canonical RFC 8785 form of `actor` at most 512 bytes; `error.code` at most 128 bytes; `error.message` at most 1,024 bytes truncated with an ellipsis marker. Inputs whose identifiers exceed these bounds fail validation with `invalid` before ledgering — overlong identifiers are rejected, never silently truncated; only `error.message` truncates, because it is diagnostic text rather than an identity field. Remaining fields are fixed-width enums, hashes, or numbers. These bounds include JSON escaping overhead: the bound applies to the canonical serialized form, so the worst-case escaped row still fits 8 KiB. The ledger stores hashes and byte counts, never prompt, response, GraphQL document text, variable values, secret values, or bearer material. Usage is provider-reported only; implementations must not estimate tokens or cost. `complete` may be true only when all four token dimensions and `costUsd` are present; otherwise it is false, and downstream accounting must show incompleteness rather than treating missing dimensions as zero.

A ledger write failure fails the invoking operation before dispatch with `provider.ledger_unavailable`; provider spend without an audit row is worse than refusing the call. That refusal rule applies only to the accepted-row write, which by construction precedes dispatch. The settled-row write is different in kind because the external spend has already happened: when it fails, the facade must not pretend the invocation failed or retry the external call. Instead the caller receives the real invocation outcome, the facade retries the settled-row write once inline, and if that retry also fails the accepted row is left open as durable evidence — the spend is auditable through `ledger.open`, never invisible. The facade emits a structured `provider.ledger_settlement_failed` diagnostic carrying the `invocationId`, and subsequent invocations keep attempting their own ledger writes rather than treating the ledger as permanently dead. Because the outcome was returned, an idempotency-key replay with identical input still returns the original outcome and `invocationId` without a second external call; whether or not its settled row landed, replay never manufactures a second invocation. That guarantee must survive restarts: before returning any invocation outcome the facade durably persists a replay record — the idempotency key, the canonical input hash, the `invocationId`, and the full outcome payload — in a replay journal sibling to the ledger (`invocations.replay.jsonl` under the same directory, same append/rotation discipline, hashes plus the outcome payload the ledger itself never stores). Replay resolution consults this journal, never process memory. The facade exposes that lookup in-process to bootstrap-core's decision-role host for the pre-mint replay check; it is not a slot, wire, CLI, or MCP operation. On restart the facade rehydrates replay state from the journal; a key whose outcome was never persisted — neither a replay record nor a settled row survives — fails closed with `conflict.idempotency` rather than re-dispatching, because a second paid external call is worse than a lost replay.

Appends and rotation are process-safe: all ledger and replay-journal writes serialize under one advisory lock file (`<path>.lock`, exclusive-create or OS file locking) held for the duration of each write, so concurrent bro processes cannot interleave partial rows, and each row append is a single canonical line written atomically under the lock. Rotation rewrites the journal by writing the surviving whole rows to a temporary file and atomically renaming it over the target while holding the same lock; it never truncates in place. Rotation is whole-record oldest-first truncation at `maxBytes`, targets no more than 80% of the cap, and emits a structured local diagnostic with bytes before/after and rows dropped. Rotation candidates are settled rows only: an accepted row with no matching settled row is in-flight spend evidence and is never dropped by rotation, and when open rows alone exceed the rotation target rotation retains them, drops nothing further, and records the shortfall in its diagnostic rather than tearing evidence. A row is never torn. Rotation is retention management, not rewriting: surviving rows are immutable. No provider or router documentation/output may claim cheaper, faster, or smarter routing until the BRO-20/BRO-70 three-arm repeated arena produces the numbers; until then the wording is "designed to".

### Route health

```ts
type ProviderHealthQueryInput =
| { op:"health"; actor:Actor; providerId?:ProviderId; modelId?:ModelId; windowHours?:number }
| { op:"ledger.tail"; actor:Actor; since?:string; providerId?:ProviderId; operation?:ProviderLedgerEvent["operation"]; limit:number }
| { op:"ledger.open"; actor:Actor; olderThanMs?:number; limit:number };

type RouteHealth = {
  providerId:ProviderId; modelId:ModelId; windowHours:number; attempts:number; ok:number; errors:number;
  timeouts:number; consecutiveFailures:number; successRate?:number; state:"healthy"|"degraded"|"failing"|"unknown";
  usage:{ inputTokens:number; outputTokens:number; cacheReadTokens:number; cacheWriteTokens:number; costUsd?:number; complete:boolean };
  implementation:PluginRef;
};
type ProviderNativeHealth = {
  kind:"native"; providerId:ProviderId; modelId?:ModelId; state:"healthy"|"degraded"|"failing"|"unknown";
  reason:string; observedAt:string; retryAfter?:string; details?:Record<string,unknown>; implementation:PluginRef;
};
// reason is at most 256 UTF-8 bytes; details, when present, are at most 4 KiB as RFC 8785 JSON.
// In both health item types, implementation is the locked provider/connector owner; query-source provenance identifies the reducer.
```

`windowHours` defaults to 24 and must be in `[1,2160]`; ledger `limit` is required and must be in `[1,1000]`. `health` derives only from ledger rows and implementation-passive facts already available locally; it performs no network or process I/O, ever. A query operation must not carry a side effect: an explicit probe is a mutation of the external world with a ledger row and possible cost, so it lives on the command surface as `smoke` on `provider.invoke` — where the BRO-71 `idempotencyKey` rule makes a retry exactly-once — and never inside this query slot. The health answer reflects ledgered probes on the next read; callers wanting fresh evidence invoke `smoke` first, then read `health`. This is the only health evidence form the `decide` facade may pass to `decide.router` during selection.

The reduction algorithm is facade-owned and deterministic; every health implementation must reproduce it exactly rather than inventing a vendor-specific score. It considers only `invoke` and `smoke` rows for the target route; catalog probes and raw connector traffic never contaminate model-route health. Within the requested window, `errors` includes cancelled invocations, `attempts` is `ok + errors + timeouts`, and `successRate` is `ok / attempts`. Zero attempts means `unknown`; otherwise `failing` means three or more consecutive latest failures/timeouts or success rate below 0.5, `degraded` means success rate below 0.9 or timeout share above 0.1, and anything else is `healthy`. Token totals sum only provider-reported values; `complete` is false when any included row is incomplete. Implementation-native health facts use exactly the `ProviderNativeHealth` envelope and may be additional tagged query items, but they must not alter the facade-defined baseline state. Health never decides a route by itself; it is evidence input to `decide.router`.

`ledger.tail` returns rows in backend journal order within the single local source; `ledger.open` returns accepted rows with no matching settled row. Both are provider-facade reads, not storage administration. There is no operation to rewrite, compact, delete, export, or synchronize the ledger.

### Raw connector queries

```ts
type RawGraphqlStep = {
  stepId:string; connectorId:string; document:string; // exactly one GraphQL query operation
  variables?:unknown; env?:Record<string,string>;
};
type ProviderRawQueryRequest = { op:"raw.graphql"; actor:Actor; steps:RawGraphqlStep[]; concurrency?:number };
type ProviderRawQueryInput = { op:"raw.graphql"; actor:Actor; steps:RawGraphqlStep[]; concurrency?:number;
  implementation:PluginRef;                 // the implementation currently being invoked, injected per implementation
  stepOwners:Record<string,PluginRef>;      // stepId -> locked owner for the steps in this envelope, injected by the facade
}; // note: steps carries only this implementation's own steps — see the partitioning law below
type RawGraphqlStepResult = {
  stepId:string; invocationId:string; connectorId:string; implementation:PluginRef;
  status:"ok"|"error"|"timeout";
  data?:unknown; errors?:unknown[]; error?:{ code:string; message:string; retryable:boolean };
};
```

Raw fan-out is provider infrastructure. It answers exactly the documents it was given and returns opaque per-step results. It does not normalize issues, tasks, pull requests, projects, or reviews; it does not write work facades; and a connector that also implements a work facade must keep those semantics separate. A consumer that wants tasks or review data must call the typed work or review facade. This keeps raw transport from becoming an unprovenanced tracker backdoor while preserving an escape hatch for questions no typed facade can yet answer.

Validation and execution rules:

- At most 64 steps. Each document is at most 64 KiB; RFC 8785 canonical JSON of each `variables` value is at most 64 KiB. `concurrency` when provided must be an integer in `[1,8]` — zero, negative, fractional, and non-integer values fail validation with `invalid` — and defaults to 4.
- Step ids are unique and each is 1-128 UTF-8 bytes. Every `connectorId` must exist in the locked connector projection; unknown connectors fail validation before ledgering or dispatch with `not_found.connector`. Execution is independent and concurrent. Within each tagged source, result items are sorted by UTF-8 byte order of `stepId`; compatibility adapters that render one object likewise sort keys in UTF-8 byte order. Completion order never leaks into output.
- v1 accepts exactly one executable operation and it must be a GraphQL `query`. Mutation and subscription fail closed with `invalid.mutation`. The facade validates before ledgering or dispatch; operation detection must be lexer/parser-correct for comments and strings, not a whole-document regular-expression guess. Implementations revalidate as defense in depth and must reject when their connector cannot apply the same gate.
- Variables pass through as JSON when the transport supports them. A connector that cannot represent a value returns `unsupported` rather than silently coercing it.
- `env` values are literal per-invocation overlays, but v1 is exact-allowlist only: every `(name,value)` pair must appear in that connector's locked `envPolicy`; absent policy means no overlay is accepted. Because locked policy values are persisted in `bro.lock` — a file that must never carry secret material — v1 narrows overlay names to non-secret host-pin shape: a policy or overlay name is valid only when it ends in `_HOST` or `_HOSTNAME` (matching the `GH_HOST`/`GITLAB_HOST` intent), and setup fails with `config.provider_env_policy` for a policy naming anything else. A policy value is operator-legislated non-secret configuration by construction; legislating credential material into a policy value is a config-law violation of the same order as inlining a secret, not something an overlay can launder into the lockfile. Names matching secret material (`/(^|_)(TOKEN|KEY|SECRET|PASSWORD|COOKIE|CREDENTIAL)(_|$)/i`) are always rejected, as are endpoint-redirection names ending in `_URL`, `_ENDPOINT`, or `_PROXY` case-insensitively, plus connector-declared `envDeny` entries, even if policy names them. Operator-approved host pins such as a specific `GH_HOST` or `GITLAB_HOST` value are the intended use. Credentials arrive through the operator's ambient environment or connector login, never in the payload.
- Output performs no normalization or cross-step merge. A top-level GraphQL `errors` array means step status `error` even when `data` is present; transport failure is distinct. Tagged provenance identifies which implementation answered, timed out, or returned empty.

The machine payload is `ProviderRawQueryRequest`. Before dispatch the facade joins the lockfile, resolves the locked owner of every step, and partitions the request by owner: only implementations owning at least one step are invoked, and each receives an envelope carrying only the steps it owns — never the documents, variables, or environment overlays of another implementation's steps. One connector's query data must not cross a plugin boundary into unowned hands, even in transit. At the implementation boundary the facade also injects that implementation's own `implementation` ref plus a `stepOwners` record covering exactly the steps in that envelope; caller-supplied copies of either field are rejected before dispatch. The injection is defense in depth behind partitioning, not the primary guard: an implementation that nevertheless receives a step whose owner differs from its own ref must refuse it without connector I/O and surface the mismatch as step status `error` rather than executing it. The join is lockfile lookup, not runtime resolution; it cannot rediscover or rebind ownership. The `concurrency` budget is facade-wide, not per-envelope: the facade holds one semaphore for the original request and allocates at most `concurrency` in-flight steps across all owner envelopes combined, so partitioning can never multiply the caller's cap by the number of implementations. Every step is dispatched under the facade-issued `invocationId` that its ledger rows carry, and the same `invocationId` is returned in the step's `RawGraphqlStepResult`, passed through the implementation boundary unchanged, so ledger evidence is traceable from every raw result.

### Hook hot-path exclusion proof

Provider invocation can never become a hook hot path by accidental composition:

1. This facade declares no event slot, so no provider implementation can be mounted into a hook phase as a provider capability.
2. The hook context type owns no provider client, invocation function, or raw connector handle. Precomputed decision output crosses as plain data in the hook event/catalog mechanism owned by BRO-67.
3. The hook bus package must not import `provider.invoke`, `@broject/providers`, a provider implementation entrypoint, or a provider SDK. CI includes an import-graph check over that boundary.
4. Catalog refresh, smoke, model invocation, and raw query are explicit operations with actor and ledger identity; none is invoked as a side effect of rendering hook output.
5. `decide.router` receives passive catalog/health evidence as plain data from the composing `decide` facade. When fresh probes are needed, that composing facade performs them outside hook execution and stores plain data before the hook runs, consistent with BRO-68.

A violation is architectural breakage, not a tuning bug: the dependency check must fail before runtime.

### Explicit bets

- A single replaceable registry backend is sufficient for model invocation because the connection-shape union is intentionally closed; per-kind compositional invocation would need a slot-family amendment to BRO-63.
- Provider entry administration belongs to core config machinery, not this facade.
- Route aliases and policy remain decision inputs rather than provider catalog facts.
- A local append-only JSONL ledger with rotation is sufficient for v1; cross-machine export belongs to audit or mirror machinery.
- Non-streaming invocation covers v1; streaming is a contract revision because usage settlement and cancellation semantics differ.

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every provider slot carries shape, semver, modes, timeout, and query merge/error policy.
- `bro.lock` contains `bro-79.providerCatalog` and `bro-79.providerLedger`; both schema validators reject missing or unsorted rows.
- Resolver tests prove unsupported configured kinds, duplicate connector facts without explicit binding, and legislative plugin facts fail setup.
- Runtime inspection proves no provider config read, plugin discovery, binding negotiation, or catalog-law refresh occurs outside `bro setup`.
- The lockfile and provider output are scanned for secret values; only env names or secret-lookup command text are present.
- Hook CI proves no import edge from the hook bus to provider invocation, provider implementations, or provider SDK clients.
- `route.resolve` and passive `health` perform no network or process I/O; tests use failing fake transports to prove neither is touched.
- Every fake invocation, smoke, catalog refresh, and raw-query step writes accepted plus settled rows, with timeout distinct from error and incomplete usage never reported as zero.
- A forced ledger-write failure prevents dispatch and returns `provider.ledger_unavailable`. A forced settled-row write failure after a completed fake invocation still returns the real outcome to the caller, leaves the accepted row visible through `ledger.open`, emits `provider.ledger_settlement_failed`, and a same-key replay returns the original outcome without a second external call — including after a process restart, rehydrated from the replay journal. Rotation tests prove open accepted rows are never dropped and concurrent processes never interleave partial rows or rotate underneath one another.
- Setup rejects `provider.ledger.maxBytes` below 1 MiB with `config.provider_ledger_cap`, and rotation never tears or drops the sole surviving row.
- Role-bearing invocation tests prove a missing, foreign, reused, role-mismatched, or scope-mismatched `meterCapability` fails with `provider.decision_unmetered` before ledgering or dispatch. An exact pre-mint replay neither mints nor settles nor charges; a replay race lost after minting settles exactly once as zero-charge `replayed`. Non-replayed complete, incomplete, failed, and cancelled decision invocations reach BRO-68 settlement exactly once. Only seam-minted invocations carry `decisionRole` into ledger rows.
- MCP projection tests prove the raw-query slot has no agent-facing tool row, and the projected catalog tool is a pure read: refresh exists only as the `catalog.refresh` command operation, whose idempotency replay returns the original probe outcome without a second probe.
- Single-mode tests prove a second active catalog, health, or invoke implementation fails setup; raw-query tests prove each implementation's envelope contains only its own steps, non-owned steps are refused without connector I/O, and exactly the locked owner executes each step.
- Raw-query conformance covers UTF-8 output ordering, concurrency cap, per-step failure provenance, GraphQL error versus transport error, mutation rejection after comment/string handling, exact env-policy enforcement, universal secret/endpoint denial, and no task/project/memory writes.
- A non-`@broject/providers` implementation passes the provider contract tests without importing brouter, gh, glab, bd, or provider SDK internals.

## Open points

1. **Spawn-surface handoff.** The legacy registry lets `acp` and `cli` providers supply the process inside a session worker. This spec owns model invocation and catalog facts but deliberately does not define persistent worker spawn. The session facade must decide whether spawn consumes provider connection facts as plain locked data or whether a separate provider-spawn slot is required.
2. **Streaming and cancellation.** v1 is non-streaming. Streaming responses need partial-token accounting, cancellation evidence, and settled-row rules for output already emitted before failure.
3. **Observed catalog reuse.** Explicit refresh produces observed rows, but the durability and staleness policy for reusing those rows in later `decide.router` runs is unresolved. A cache would be useful; it must not become hidden runtime route resolution.
4. **GraphQL validation dependency.** The contract demands lexer/parser-correct read-only validation, but whether bootstrap ships a small GraphQL parser or each connector embeds one is unresolved. Rejecting without a validator is safe but may disable otherwise useful connectors.
5. **Provider administration UX.** `providers add` needs a trusted config-edit plus setup flow. Whether that UX is `bro setup` wizardry, a core config command, or a temporary compatibility verb is outside this facade and needs a bootstrap/config owner.
6. **Decision-meter token format.** The capability rule is specified above: role-bearing invocations require a per-invocation `meterCapability` minted and verified by BRO-68's metering seam. What remains open is the token's wire format and storage — opaque random bytes pinned in memory, a keyed MAC over `(role, scope, idempotencyKey, target, requestSha256)`, or a typed envelope — which BRO-68 owns since the seam lives there.
