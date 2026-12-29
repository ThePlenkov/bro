# bro askers — fleet advisors with roles (design, 2026-12-28)

## Intent

External ask-able services — search and ask "advisors" such as Glean,
DeepSearch, DeepWiki, Atlassian Rovo — become first-class fleet members
with **roles** (`search`, `ask`). A new `bro ask` surface fans one prompt
out to a selected set of askers **in parallel** and merges one attributed,
machine-usable JSON answer. First job: **orchestration research before
spawning workers** — the orchestrator formula currently spends worker
turns on research that a parallel ask-fan-out answers cheaper and faster,
and today those asks are implicit inside agent skills, invisible to the
lifecycle bookkeeping.

Spirit: advisors answer; workers do. Askers are **not** workers.

## Goals

- G1 — askers registry in rig config (`bro.config.json`) with per-asker role.
- G2 — plan kind `ask`: pooled fan-out, keyed merge, per-step error
  attribution, declaration-order output (the `query` plan's verdicts).
- G3 — transports `cli` (spawn binary, prompt via stdin/argv token) and
  `mcp` (tools/list + tools/call) in v1; `api` in v1.1.
- G4 — `bro ask` CLI verb and an MCP tool verb on bro's serve/MCP surface
  (the orchestration-first pair), so agents and humans ask the same plane.
- G5 — every ask run recorded as events (who asked, which askers, what
  came back) — deterministic bookkeeping, per the product story.
- G6 — selection by role (`--role search`) and/or explicit list
  (`--agents a,b`); combinable.

## Non-goals

- Not workers: no worktrees, no beads claims, no session registry, no
  fleet-table rows, no occupancy.
- No multi-turn conversation in v1 — single-turn ask only. Conversational
  agents already have the ACP peer seam (`delegate --wait`).
- No act-capable askers in v1 (Rovo-class services that can perform
  actions are vetoed until a consent gate exists).
- v1 ends at the ask surface. Wiring the orchestrator formula and skill
  briefs to _use_ it (pre-spawn research fan-out) is a named follow-on
  work unit — PR layer 5, docs + skill briefs only, no runtime code.

## Anti-goals (failure even if it technically works)

- Prompt text reachable from config-owned command strings (injection).
- Merged answers presented without attribution (which asker said what).
- Silent fallback: a failing asker must name itself in the merged error —
  never be skipped quietly.

## Constraints

- Mirror the providers registry binding discipline: a transport kind with
  no adapter throws naming asker + kind; a kind without the requested
  surface leaves the member absent — never a silent fall-through.
- `cli` transport: `command` is an argv array owned by config; the prompt
  is substituted at the array-element level (`{prompt}` token) or passed
  on stdin — never interpolated into a shell string, never `sh -c`.
- `mcp` transport: minimal client — one `tools/list` per run, `tools/call`
  per ask; no server-side state held between asks.
- Plan gate mirrors the query gate: a committed plan may not set env and
  may not name commands outside the configured askers.

## Approaches

- **A (picked) — askers registry + `ask` plan + `bro ask` verb/MCP tool.**
  Cheap where it matters: the fan-out/merge machinery is proven in
  `packages/query` (pooled iterator, keyed null-proto merge, declaration
  order, per-step `{ provider, error }`). Advisors stay out of worker
  semantics entirely.
- **B — adapt them as agent backends** (`collectAgentBackends`) so
  `delegate --wait` serves them. One plane, but worktree/occupancy/fleet
  semantics become false claims about stateless services, and the pooled
  ACP turn assumes a conversational provider.
- **C — force them into the queries facade as connectors.** Zero new
  planes, but connectors are typed GraphQL data-in/data-out planes; a
  prompt-in/answer-out contract muddies both.

Mesh is the wrong seam either way — it federates rig↔rig, not
service↔rig.

## v1 design

Config (rig layer of `bro.config.json`):

```jsonc
{
  "ask": {
    "concurrency": 4,
    "events": { "fullAnswers": false },
    "askers": {
      "glean": {
        "role": "search",
        "transport": "cli",
        "command": ["glean", "tools", "run", "--json", "{prompt}"],
        "promptIn": "argv",
        "timeoutSec": 60
      },
      "search-cli": {
        "role": "search",
        "transport": "cli",
        "command": ["deepsearch", "ask"],
        "promptIn": "stdin",
        "timeoutSec": 90
      },
      // v1 sends { prompt }. Use a wrapper that supplies repoName and maps prompt
      // to question; DeepWiki's ask_wiki_question cannot be bound directly.
      "deepwiki": {
        "role": "search",
        "transport": "mcp",
        "url": "<wrapper-url>",
        "tool": "ask_repo",
        "timeoutSec": 120,
        "maxAnswerChars": 65536
      }
      // …or a local stdio server instead of url: { "transport": "mcp", "command": ["npx", "-y", "some-mcp-server"], "tool": "…" }
    }
  }
}
```

> Config note: one config section per plugin (repo convention), so the
> registry lives at `ask.askers.*` — the approved top-level `askers`
> example was re-nested for that reason only.

Plan kind `ask` (TOML, version 1) — same envelope discipline as `query`:

```toml
version = 1
kind = "ask"
concurrency = 4

[[steps]]
id    = "internal-search"
asker = "glean"
prompt = "does bro already support X?"

[[steps]]
id    = "wiki"
asker = "deepwiki"
prompt = "how does <repo> implement Y?"
```

- Merge result: `{ ok, asks: { <key>: { id, asker, answer?, error?, errorInfo? } } }`;
  `ok: false` on any step failure; partial results still print
  (machine-usable) — the same verdict `query` gives.
- `answer` is a string [my call]: `cli` = verbatim stdout (trimmed);
  `mcp` = text content blocks joined with `\n`. No service-specific
  envelope parsing in v1 — callers parse. Capped at `maxAnswerChars`
  (default 65536): truncate with a `…[truncated N chars]` marker, never
  an attributed error — unbounded answers defeat the cost story by
  blowing context instead.
- Output order is declaration order, never completion order.
- Step ids are unique. The null-prototype map keeps ordinary ids as keys.
  Array-index ids and ids starting with `~` get one extra `~` prefix to
  preserve order without collisions. Each row retains the original `id`.

CLI (human twin): `bro ask [--agents a,b] [--role search] "prompt"` —
one prompt to every selected asker in v1; `bro ask --plan file` takes
per-step prompts instead of selectors. A prompt without a selector is
an error naming the configured askers and roles — an all-askers default
is a cost/latency foot-gun [my call].

MCP verb (orchestrator twin): a small `askers` plane — read `list`
(askers + roles, so discovery is a plane read, not config-reading) and
one wired verb `ask`. The served naming invariant (`bro_<plane>_<op>`)
then yields `bro_askers_ask` + `bro_askers_list` with no special case
[my call, per `packages/mcp/src/tools.ts`]. Read-plane discipline:
bounded, `timeoutSec` capped, same arg schema as the CLI minus `--plan`
(plans stay file-side for v1).

Role routing: `--role search` selects every asker whose `role` matches;
`--agents` pins an explicit list; both given = intersection. Empty
selection is a loud input error naming the config keys it looked at.
Role values are open non-empty tokens; well-known set documented as
`search` (read-only research) and `ask` (conversational) — `--role ask`
with zero servable members in v1 is simply the loud empty-selection
error [my call].

Events: one `ask.fanout` event per run (selection, plan source, caller
identity via `BRO_AGENT_ID` when delegated — the same provenance rule
`delegate` enforces: provenance is stamped from caller identity, never a
self-declared field) + one `ask.step` event per asker result. Emitted
through bro's existing hook-first event/OTel path. Payload policy [my
call]: `ask.step` carries metadata + an answer digest (`length` and
`sha256` only) by default; full answer text only with
`ask.events.fullAnswers: true` — internal search results must not leak
into event sinks by default.

## Testing

- Plan parse/gate: unknown keys, duplicate ids, env prohibition, prompt
  required (mirror `packages/query/src/plan.test.ts` shape).
- Transport dispatch: unknown transport throws naming asker + transport;
  adapter without required surface throws the same way.
- Merge: declaration order, per-step error attribution, `ok` verdict.
- `cli` transport: prompt reaches stdin verbatim; argv substitution is
  element-level; no shell involved.
- Role routing: intersection semantics, empty-selection error text.

## Left to the builder

- Mint the spec id (`specs/bro-XXXX.md`) per repo convention.
- Choose the MCP client: a library or a hand-rolled JSON-RPC-over-stdio
  client (v1 needs only `tools/list` + `tools/call`).
- Per-asker auth stays in the user layer (env/tokens); rig config never
  carries secrets.
- PR layering (independently green): (1) config + plan kind + gate +
  merge; (2) `cli` transport + `bro ask` CLI; (3) `mcp` transport + MCP
  verb; (4) events recording. Follow-on layer 5: orchestrator-formula
  adoption (docs + skill briefs only).

## Calls made without asking (builder check, 2026-12-28)

The reviewer's seven questions all settled from project conventions —
none needed you. The `[my call]` markers above mark them inline; summary:

1. `mcp` transport: the asker entry carries its own connection spec —
   `url` for remote servers or `command`+`args` for local stdio spawn
   (spawn per run, initialize handshake); auth env passes through from
   the user layer.
2. `answer` is a plain string, transport-generic, size-capped with a
   truncation marker (never an error).
3. Events ride the existing OTel/hook path; digests by default, full
   text opt-in per config. **Amended 2026-12-28 (final review, C5):** the
   default digest is `{ length, sha256 }` only — the 256-char prefix was
   dropped because it published short answers verbatim, contradicting
   the no-leak anti-goal. Any textual preview is opt-in together with
   full text (`ask.events.fullAnswers`). Transport/step error payloads
   carry bounded structured metadata (error class, exit signal, asker
   name), never verbatim subprocess stderr or HTTP bodies.
4. v1 scope ends at the surface; formula adoption is follow-on layer 5.
5. No-selector CLI invocation errors loudly (no all-askers default).
6. New `askers` plane keeps the `bro_<plane>_<op>` MCP naming invariant
   (`bro_askers_ask`, `bro_askers_list`); no special-case tool name.
7. Roles are open tokens; `search`/`ask` documented as the well-known set.
