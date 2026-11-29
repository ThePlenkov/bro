# bro-94t4a — Devin cloud sessions as a fleet backend

## Problem

`fleet delegate --detach` needs a backend which can own a bead after the
invoking process exits.  This spike asks whether the Devin Cloud REST API can
be that backend, rather than assuming that the existing local `devin` session
plane (which is not a spawner) is equivalent to a remote fleet.

The comparison target is the connector contract in
`packages/core/src/agents.ts`: `spawn`, `list`, `status`, idempotent `stop`,
capabilities, and an `AgentInfo` state/cause that survives the launcher.  The
registry's causes are deliberately small: `ok`, `crash`, `rate_limited`,
`quota`, and `auth` (see `AGENT_CAUSES`); a remote read failure must be
degraded/unknown, not reported as a dead worker.  A detached backend also
needs a durable remote handle and must not put a prompt or token in argv.

## Research evidence

The evidence below is from the public Devin API v3 documentation retrieved for
this spike.  API pages consistently document `401`, `403`, `404`, `409`,
`410`, `422`, and `429`; they do not publish a numeric request limit or a
`Retry-After` contract.  “Not documented” is therefore a gap, not evidence
that no limit exists.

| Fleet capability | Devin API evidence | Fit / gap |
| --- | --- | --- |
| Create a detached remote worker | `POST /v3/organizations/{org_id}/sessions`; [Create Session](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions.md). Returns a session response and accepts a prompt, `devin_mode`, attachment URLs, and optional attribution fields. | **Fit for dispatch.** The returned `devin-...` session ID is a durable remote handle. Startup is asynchronous; no API SLA is documented, so it is not a seconds-class interactive spawn. |
| Authenticate and scope access | Bearer `cog_...` service-user API key or user PAT in [Authentication](https://docs.devin.ai/api-reference/authentication.md). Org service users use `/v3/organizations/*`, RBAC, and `UseDevinSessions`; `create_as_user_id` additionally needs `ImpersonateOrgSessions`. | **Fit with operator setup.** A service user is the right non-human credential and survives human membership changes. PATs are account-scoped and inappropriate for a shared fleet. Store in env/credential helper, never registry or argv. |
| Poll lifecycle | `GET /v3/organizations/{org_id}/sessions/{devin_id}`; [Get Session](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session.md). The response includes session metadata, `acus_consumed`, and a session status (the schema is the source of truth for the current enum). | **Partial fit.** Polling exists and can map terminal/running states, but the API exposes an agent/session lifecycle, not a process exit code. A session may be waiting, sleeping/suspended, or require user input; these cannot all honestly become `ok`/`crash`. The connector must retain the raw state and classify only proven terminal outcomes. |
| Read messages / completion evidence | `GET .../sessions/{devin_id}/messages`, cursor-paginated and chronological; [List session messages](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-messages.md). | **Fit for evidence, not a live log stream.** A status point-check plus paginated message tail can support completion and cause classification, but there is no documented webhook/stream in this surface. Poll frequency is bounded by undocumented 429 behavior. |
| Send follow-up / steer | `POST /v3/organizations/{org_id}/sessions/{devin_id}/messages`; [Send a message](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions-messages.md). Requires `ManageOrgSessions`; a suspended session is automatically resumed. | **Fit for detached batch supervision.** It is not an interactive terminal: message delivery resumes work and can incur more usage. It must not be used as an implicit retry after an ambiguous poll. |
| Stop | `DELETE /v3/organizations/{org_id}/sessions/{devin_id}`; [Terminate Session](https://docs.devin.ai/api-reference/v3/sessions/delete-organizations-sessions.md). Termination is irreversible; `archive=true` also archives descendants. | **Fit, with a semantic distinction.** This gives a real stop, unlike a local PID kill, but it is a terminal remote operation. Archive/sleep is not stop: archived sessions can resume when messaged. |
| Cost per session | Get/list session responses expose `acus_consumed`; Teams responses also expose `on_demand_usage` in USD, excluding child sessions. See [Get Session](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session.md) and [List Sessions](https://docs.devin.ai/api-reference/v3/sessions/organizations-sessions.md). | **Partial fit / major fleet gap.** ACUs are visible per session, but they are usage units rather than a guaranteed dollar ceiling; on-demand spend is plan-dependent and excludes child sessions. The docs found no atomic “reserve budget before create”, projected cost, child-inclusive total, or published quota/rate-limit endpoint. Fan-out therefore cannot promise a predictable spend from the fleet cap alone. |
| Rate-limit/quota reporting | Every session operation documents `429 Too Many Requests`; no numeric limits or reset endpoint are specified in the public API pages. | **Gap.** A `429` can map to `rate_limited`, but without a documented reset time the registry cannot set a truthful `resetAt` beyond a conservative local backoff. Account budget exhaustion may only appear after work starts and must map to `quota` only when the response/message proves it. |
| Attach input files | Create and message requests accept `attachment_urls`; `GET .../attachments` lists attachment name, URL, source, and content type. See [List session attachments](https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session-attachments.md). | **Partial fit.** URL-based input is useful, but this surface does not upload a local file and does not define URL lifetime, size, or integrity semantics. A connector would need an operator-controlled object store/upload step. |
| Reproducible environment / blueprint | The create schema exposes session configuration such as `devin_mode`, prompt, attachment URLs, and (where enabled) playbook/knowledge references; the session API does not provide a local worktree mount, image digest, arbitrary environment-variable map, or a pinned blueprint snapshot. | **Gap for bro's worktree contract.** A prompt can tell Devin to clone a repository, but that is not reproducible checkout ownership or a proof that the exact base/credentials/environment was used. Playbooks/knowledge can standardize instructions, not substitute for a pinned image and repo snapshot. |
| Structured output | Session responses are structured JSON, and messages are structured resources, but the public v3 session create/message schemas found here accept a prompt/message rather than a typed JSON-schema response contract. | **Gap.** A connector can parse the API envelope, not require the worker's final answer to satisfy a machine-checked schema. Structured completion would need a documented response format/schema and a failure state for invalid output. |
| Timeouts | The documented session endpoints have no per-session wall-time or idle-timeout parameter and no server-side deadline endpoint. | **Gap.** bro can stop after a local deadline, but a lost supervisor cannot enforce that deadline remotely. A remote worker may continue spending until polled and terminated. |

## Design decision

**Verdict: hybrid.** Devin Cloud is a viable backend for **detached,
best-effort batch work** (research, documentation, code changes that can
produce a PR) if its admission lane is explicitly budgeted and its result is
treated as remote evidence. It is **not a fit for interactive fleet work** or
as a general replacement for `native`/`tmux`/`docker`.

This is not a claim that session control is unproven: create, poll, message,
and terminate are all real, documented operations. The boundary is the
contract around them:

* Startup and polling are remote API operations with no latency or rate-limit
  SLA. That is compatible with detached beads, not a user waiting on a
  terminal or a high-churn supervisor.
* `acus_consumed` is useful accounting, but not a spend reservation or
  child-inclusive cost ceiling. An API-backed connector cannot honestly make
  `maxConcurrent` mean “maximum predictable dollars”.
* Devin owns the VM/environment. Without a pinned blueprint, environment
  variables, checkout/base revision, and artifact contract, bro cannot prove
  reproducibility in the same way as a local worktree backend.
* Termination is strong and irreversible, but suspension/archive and
  waiting-for-input need explicit remote states. They must not be silently
  harvested as success or crash.

### Batch-only connector sketch (interfaces, not implementation)

If the hybrid lane is implemented later, it should be a remote connector in
the shape of the existing B2-style connector contract, not a new command
path:

```ts
interface DevinBatchConnector extends AgentConnector {
  readonly name: 'devin-cloud';
  spawn(spec: SpawnSpec): Promise<AgentInfo>; // claim, POST session, pin devin_id
  list(): Promise<ListResult>;                 // point-check all pinned IDs
  status(id: string): Promise<AgentInfo>;      // GET session + message tail
  stop(id: string): Promise<void>;             // DELETE; idempotent registry mark
  capabilities(): AgentCapabilities;           // attach false, workers false,
                                               // supervisor 'ondemand'
}

interface DevinRegistryHandle {
  orgId: string;
  sessionId: string; // devin-..., never a PID
  createdAt: string;
  lastObservedState: string;
  acusConsumed?: number;
  onDemandUsageUsd?: number;
  terminalEvidence?: string;
}
```

Here `workers: false` refers specifically to the connector contract's
provider-resolved `SpawnWorker`: Devin Cloud creates and owns a remote
session, but it does not honor a locally resolved worker payload. That is
distinct from the proposed connector's ability to dispatch a remote
detached batch session through its own API request.

`spawn` must use a credential provider and request body, never command-line
arguments, and must persist the session ID atomically with the existing
claim. `status` maps documented terminal success/failure and explicit
authorization/quota/rate-limit errors to the five fleet causes; unknown or
unreachable reads return a degraded list/status result rather than `lost`.
The connector should not report `pid`, `worktree`, or `attach`. It should
record provider/model and remote URL where the registry permits them, and
write a redacted message tail or attachment reference as evidence rather
than pretending it is a local log.

Admission must be a separate Devin account/organization lane with a
conservative operator-configured ACU/USD budget and maximum in-flight
sessions. `acus_consumed` should be sampled at every point-check and
reconciled after terminal state; it is telemetry, not a preflight guarantee.
The first version should deliberately support only detached batch formulas
and refuse interactive delegation with an explanatory capability error.

## Revisit criteria

Reconsider a full fleet backend, including interactive delegation, when the
Devin API documents and supports all of the following:

1. A server-side per-session deadline/idle timeout and a bounded,
   low-latency lifecycle stream or webhook with delivery/retry semantics.
2. Published per-organization/session concurrency and request limits,
   machine-readable reset timestamps on `429`, and an account quota/budget
   preflight or reservation operation.
3. A child-inclusive, per-session cost in currency (or a contractual ACU
   price), with an atomic usage/limit endpoint suitable for admission.
4. A pinned environment/blueprint identifier: image/toolchain digest,
   repository URL and revision/worktree semantics, controlled environment
   variables/secrets, and artifact upload/download with integrity metadata.
5. A typed structured-output contract (JSON Schema or equivalent) and a
   documented invalid-output terminal state.
6. A documented upload API for local attachments with size, retention, and
   authorization guarantees.

## Verify

This is a research spec; it intentionally adds no implementation or tests.
Before implementing the batch lane, a follow-up change must:

* replay create → point-check → message → point-check → terminate against a
  disposable organization and record observed startup latency and terminal
  state transitions;
* exercise `401`, `403`, `404`, `410`, and `429` fixtures and prove each
  maps to a fleet state/cause without calling an outage a crash;
* prove duplicate spawn/respawn cannot lose the pinned `devin-` handle or
  beads claim;
* reconcile `acus_consumed` and (where present) `on_demand_usage` before and
  after termination, including a session with child sessions;
* validate that the selected blueprint/playbook and repository revision are
  recorded as evidence, or refuse the work as non-reproducible;
* test the detached path under a supervisor restart: status must recover from
  the registry alone, while an unavailable API renders `unknown/degraded`.
