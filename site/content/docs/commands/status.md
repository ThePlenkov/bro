---

title: bro status + bro fleet serve
description: The compact live board in one read, and the loopback HTTP facade for thin clients.
---

## `bro fleet` / `bro status`

`bro fleet` is the live fleet board; `bro status` is the compact repo board.
Each returns the state a thin client (pi extension, TUI, dashboard) needs
per refresh tick. All state is read, never mutated; bead-less or
registry-less checkouts still answer, with absent sections empty or null.

| Command                                     | What it does                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `bro fleet [--live] [--every SEC] [--json]` | Fleet board; `--live` refreshes at the requested interval                                     |
| `bro status`                                | Compact human board — beads, fleet, drill, git                                                |
| `bro status --json`                         | The same board, machine-readable                                                              |
| `bro status --deep`                         | Plus the act exit gate for the current branch's PR (network — the fast path stays local-only) |

Sources: `bd` (in-progress + ready, capped), the shared agent registry
(`<git-common>/bro/agents.json` — shared across linked worktrees), the
drill stack, git porcelain, and the last-state file
(`<git-common>/bro/heartbeat.json` — rewritten by every `bro review watch`
tick; the `watch:` row is the rig's last-state read).

## `bro fleet serve`

`bro fleet serve [--port N]` is the write-capable counterpart: a foreground,
loopback-only HTTP/JSON facade so thin clients never shell out to
`bd`/`gh` themselves. The 127.0.0.1 bind is the trust boundary — no
`--host` flag. The bound URL and session token are printed and written
to `<git-common-dir>/bro/serve.json` (mode 0600); every mutation
requires `Authorization: Bearer <token>`.

| Route                                           | Purpose                                                                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                         | Service index                                                                                                                   |
| `GET /fleet`                                    | Fleet web UI                                                                                                                    |
| `GET /ui`                                       | Plane-catalog dashboard — one panel per plane, generated from the index                                                         |
| `GET /api/v1/health`                            | Liveness                                                                                                                        |
| `GET /api/v1/snapshot`                          | Watch snapshot                                                                                                                  |
| `GET /api/v1/agents`                            | Agent plane                                                                                                                     |
| `GET /api/v1/agents/<ref>`                      | One agent by ID or molecule step                                                                                                |
| `GET /api/v1/agents/<ref>/log?lines=N[&follow]` | Agent log tail — `follow` upgrades to SSE                                                                                       |
| `POST /api/v1/agents`                           | Spawn an agent                                                                                                                  |
| `DELETE /api/v1/agents/<ref>`                   | Stop an agent                                                                                                                   |
| `GET /api/v1/planes`                            | Plane-catalog index — reads, verbs, live capabilities                                                                           |
| `GET /api/v1/planes/<plane>`                    | The plane's `list()` — `status`, `limit`, filters                                                                               |
| `GET /api/v1/planes/<plane>/<read\|ref>`        | A declared read, or `get(ref)`                                                                                                  |
| `POST /api/v1/planes/<plane>/<verb>`            | Execute a declared verb — body is the args object                                                                               |
| `GET /api/v1/events/stream`                     | SSE over the local bus — `Last-Event-ID` resume                                                                                 |
| `GET /api/v1/events/asyncapi.json`              | Generated AsyncAPI schema for the stream                                                                                        |
| `POST /api/v1/webhooks/github`                  | GitHub webhook ingest → `github:*` bus topics (HMAC auth, not the session token)                                                |
| `ALL /v1/*`                                     | The provider plane — byte proxy by default; the conductor answers Messages + OpenAI dialects when `BRO_PROVIDER_BACKEND` is set |

### Provider plane — proxy and conductor

`/v1/*` is the provider plane — opt-in model transport whose
credential/retention/approval boundary contract lives under
[provider](/docs/commands/provider). This section is the mechanics:
Anthropic Messages plus the OpenAI
dialects below — and authenticates on the
session token (`Authorization: Bearer` / `x-api-key`), GETs included —
an unauthenticated call would spend the upstream credential anyway.
Which engine answers is fixed by the server's own env, never the
client request:

| Mode      | Armed by                                                                                                                                           | What answers                                                                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| proxy     | `BRO_PROVIDER_API_KEY` (falls back to `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`); `BRO_PROVIDER_UPSTREAM` overrides `https://api.anthropic.com` | A byte proxy — SSE frames, `tool_use` blocks, and beta surface pass through untouched while the session token is swapped for the real upstream key               |
| conductor | `BRO_PROVIDER_BACKEND=<name>` naming a `type: "acp"` [provider](/docs/commands/providers) entry                                                    | A conducted ACP session — the model is an agent (`provider-a acp` carries claude-class models through the operator's existing provider-a auth, no Anthropic key) |

Conductor knobs: `BRO_PROVIDER_MODEL` pins over the entry's `model`
(the client's requested id is never trusted), `BRO_PROVIDER_CATALOG`
names a second providers entry whose catalog answers `GET /v1/models`
for a tool-less backend that advertises nothing, and
`BRO_PROVIDER_TIMEOUT_MS` sets the per-call deadline (default 120000).
An unset backend falls back to the proxy; a misnamed or non-`acp`
entry is a loud startup error, never a silent proxy.

**Dialects — the conductor is not Anthropic-only.** The same ACP turn
machinery answers three request wires on the flat `/v1/*` plane:

- `POST /v1/messages` — the Anthropic Messages dialect (claude-class
  clients), plus `POST /v1/messages/count_tokens`;
- `POST /v1/responses` — OpenAI's Responses wire (codex): item-based
  SSE, `function_call`/`function_call_output` items, and
  `previous_response_id` chaining for retained conversations;
- `POST /v1/chat/completions` — the stateless chat dialect, streamed
  or buffered, for generic OpenAI-compatible clients — litellm,
  cursor, hand-rolled SDKs.

All three share the session plumbing, the `<tool_call>` bridge, the
model pin, and `GET /v1/models` discovery; a client's `base_url` picks
the dialect by the path it calls. The byte-proxy mode above is
dialect-agnostic — it forwards whatever the client sends.

**The conductor path is session-grade — unless the fast lane is
armed.** Every `POST /v1/messages` that conducts opens a real agent
session — `session/new` plus the client's own session-start hooks.
When the server also carries upstream credentials
(`BRO_PROVIDER_API_KEY`, falling back to `ANTHROPIC_API_KEY` /
`ANTHROPIC_AUTH_TOKEN`; `BRO_PROVIDER_UPSTREAM` overrides the
default `https://api.anthropic.com`), a _classifier-shaped_ call —
`max_tokens` at or under the cap with an empty `tools` field —
byte-forwards to the direct upstream instead and skips
the session entirely. `BRO_PROVIDER_FAST_LANE=off` disables the lane;
`BRO_PROVIDER_FAST_MAX_TOKENS` re-pins the cap (default 2048);
`BRO_PROVIDER_FAST_MODEL` rewrites the model id the upstream sees
when the conductor-only `<backend>/<id>` id should not reach
Anthropic. Config-file pins: `serve.fastLane`, `serve.fastModel`.
Tool-bearing and session-scale calls always conduct. Telemetry
carries `conductor.lane=session|fast`; `bro doctor` reports the
classifier-warn as ok once the lane is armed.

Unarmed, the warning stands: an interactive client must point its
internal models — the auto-mode permission/safety classifier and the
small/fast background model (claude-code's`ANTHROPIC_SMALL_FAST_MODEL`) — at a direct `api`-kind endpoint: the
byte-proxy mode above, or the real upstream. Routing them at the
conductor pays a session spin-up inside a seconds-scale permission
deadline, so every check fail-closes as "temporarily unavailable" and
each approval times out.

**Two permission layers, independent of each other:**

- _Conductor layer_ — the hosted agent's `session/request_permission`
  (its native tools) is answered `deny`. The path has no interactive
  policy surface; the deny renders to the agent as a refusal — it is
  bro's policy, not a human's rejection.
- _Client layer_ — the `tool_use` blocks that come back execute on the
  client's own tool surface, gated by the client's own permission
  machinery — the classifier that must live on a direct `api` provider
  per above.

**Tools bounce through the client.** The hosted agent carries no
native tools on this path: the client sends its tool definitions, the
conductor serializes them into the prompt, and the agent answers
`<tool_call>{json}</tool_call>`. Each call maps to an anthropic
`tool_use` block (`stop_reason: "tool_use"`); the client executes it
with its own tools and returns `tool_result` on the next request —
proved end to end by a live Bash echo round-trip (`ACP_BRIDGE_OK`).
