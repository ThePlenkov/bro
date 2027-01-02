# Connector capability facades — `bro ask`, `bro search`, memory

Status: draft contract, pre-implementation.
Depends on: askers plane (#1886) — `askFanout` core, `cli`/`mcp` transports,
the askers registry. This spec generalizes that plane; it does not replace it.

## 1. Intent

Two user-facing facades over the same dispatch substrate, each in a single
and a bulk flavor:

| Facade       | Single        | Bulk                         | Result contract         |
| ------------ | ------------- | ---------------------------- | ----------------------- |
| `bro ask`    | one target    | fan-out + merged answers     | synthesized answer(s)   |
| `bro search` | one connector | fan-out + ranked merged hits | hit list with citations |

A **connector** is an external or native service that declares which
capabilities it serves. One connector may serve several facades:

- a wiki-QA service (e.g. DeepWiki) → `search` + `ask`
- a code/doc search service (e.g. DeepSearch, Glean) → `search`
- a memory service (e.g. Hindsight) → `memory` + `ask`

The askers spec (2026-12-28) introduced roles (`search`, `ask`) on fleet
members. This spec promotes the role to a **capability set** — a connector
answers for whichever subset of `{ask, search, memory}` it implements — and
adds the `search` facade and the `memory` capability.

## 2. Capability model

A connector entry in the registry carries:

```jsonc
{
  "deepwiki": {
    "capabilities": ["search", "ask"],
    "transport": "mcp",
    "command": ["npx", "-y", "deepwiki-mcp"],
    "tool": "ask_wiki_question"
  },
  "deepsearch": {
    "capabilities": ["search"],
    "transport": "cli",
    "command": ["deepsearch", "search", "--query"]
  },
  "hindsight": {
    "capabilities": ["memory", "ask"],
    "transport": "mcp",
    "url": "https://hindsight.internal/mcp"
  },
  "lesson-store": {
    "capabilities": ["memory"],
    "transport": "native"
  }
}
```

Rules:

- `capabilities` is a non-empty array; unknown capability names are a config
  error (fail loudly, per repo policy).
- A facade operation addresses targets by capability: `--cap search` picks
  every connector serving `search`; an explicit list pins single targets.
- The askers-role fields stay as a thin alias: `role: "search"` maps to
  `capabilities: ["search"]` so existing askers configs keep working.
- `transport: "native"` marks in-process bro stores (the lesson store is the
  first); everything else rides the existing `cli` / `mcp` transports.

## 3. Facade contracts

### 3.1 `bro ask` (exists; gains connector + memory targets)

- Single: `bro ask "<question>" --as <target>` → one answer.
- Bulk: `bro ask "<question>" --cap ask` (or `--agents`, `--role`) →
  fan-out, merged answers keyed by target, per-target status.
- Answer shape (unchanged from #1886): `{ target, answer, status, latency }`
  plus optional citations when the connector returns sources.

### 3.2 `bro search` (new facade)

- Single: `bro search "<query>" --as deepsearch` → hits from one connector.
- Bulk: `bro search "<query>" --cap search` → parallel fan-out, ranked merge.
- Hit shape: `{ connector, title, url, snippet, score }`. Merge strategy:
  interleave by score, dedupe by normalized URL, keep a per-connector
  attribution line. No synthesis — raw evidence, unlike `ask`.
- `search` over an `ask`-only connector is a config-level no-match: the
  facade filters targets by capability before dispatch (fail-empty with a
  note, not an error).

### 3.3 Memory capability (new)

Two verbs behind one contract, two swappable backends:

- `memory.query` — ask-over-memory: `bro ask "<question>" --cap memory`
  routes to memory connectors; answers come back in the `ask` result shape
  with memory-specific provenance (`store`, `recordId`).
- `memory.reflect` — write-back: a lesson/retro/review finding is stored via
  the connector's reflect verb. The native backend bridges to the existing
  `bro self learn` lesson store; the external backend (e.g. Hindsight) maps
  reflect to its write API.

Backends are interchangeable: a session pins one via config
(`memory.backend`), or reads/writes through both when both are configured
(query merges, reflect writes to the pinned primary).

## 4. Bulk semantics

- Reuse `askFanout`: concurrency, timeouts, SIGKILL escalation, and the
  merged-result core are already proven (#1886).
- Per-capability merge: `ask` keeps per-target answers; `search` merges
  into one ranked list (§3.2); `memory.query` merges like `ask`.
- Partial failure is never fatal: failed targets report `status: "failed"`
  and the bulk result returns whatever answered. An all-failed bulk exits
  non-zero.

## 5. Relationship to the askers plane

- Kept: registry discipline, transport bindings, `askFanout`, the
  `bro ask` CLI surface, the askers plane verbs.
- Changed: `role` becomes an alias for a one-element `capabilities` array;
  the plane read surface gains capability-aware listings.
- New: `bro search` command + plane verb; memory verbs; native transport.
- Sequencing: this contract lands after the in-flight askers substrate work
  (MCP streaming, session hygiene) merges — the facades consume that
  substrate and do not fork it.

## 6. Non-goals

- No result caching or dedup beyond the URL-level merge in §3.2.
- No cross-connector re-ranking services; merge stays mechanical.
- No agent-side tool exposure yet — this spec is the CLI/plane surface;
  exposing the same registry to spawned agents is a follow-on.
