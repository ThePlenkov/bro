---
id: bro-rtmwu
title: 'AHP session storage — configurable backend, facade-decoupled from core'
status: active
template: brotocol/spec@2
area: sessions
owns:
  - packages/session-store/
  - packages/ahp-session-store/
beads:
  - bro-rtmwu
---

# bro-rtmwu — AHP session storage: configurable backend, facade-decoupled from core

## Problem

bro's durable session transcript is an append-only `.events.jsonl` journal.
That journal is the truthful producer record, but it is bro-local: every
reader must understand row kinds, ACP update variants, permission rows, and
usage side rows before it can reconstruct the conversation. The Agent Host
Protocol (AHP) already defines a versioned chat state model for exactly this
shape — turns, user input, markdown, reasoning, tool calls, usage, origin,
and working directories.

The storage backend must be opt-in and replaceable. Core and CLI consumers
must depend on a facade contract, never on the AHP implementation, so the
canonical journal can move without leaking storage mechanics through bro.

## Design

### Packages

- `@broject/session-store` (`packages/session-store`) is the facade. It
  owns the `SessionStore` interface, the journal input/row types, the
  versioned `AhpChatDocument` envelope type, the canonical stored-session
  projection, and the `sessionStore` config section schema. It uses
  `@microsoft/agent-host-protocol` types type-only; no runtime import is
  emitted by the facade.
- `@broject/ahp-session-store` (`packages/ahp-session-store`) is the AHP
  implementation. It loads the archive pair (`<agent>.events.jsonl` plus the
  sibling `<agent>.prompt.md` seed when the journal predates prompt rows),
  serializes one bro journal into one versioned `ahp-chat:/<session-id>`
  JSON document, writes it atomically, and reads or lists stored documents
  back through the facade contract.

Core/CLI consumers import only `@broject/session-store`. The composition
root is the only place allowed to name `@broject/ahp-session-store`.

### Config

```json
{
  "sessionStore": {
    "backend": "jsonl",
    "dir": "optional/store/dir"
  }
}
```

- `backend` is `"jsonl"` or `"ahp"`; the default is exactly today's JSONL
  behavior.
- `dir` is optional. When absent, the writer uses the archive layout owned
  by `packages/acp/session/src/archive/paths.ts`.
- Missing input (`undefined`) normalizes to the default section. Invalid
  input — a non-object section, unknown backend, blank/non-string `dir`, or
  unknown keys — is rejected loudly; it is never coerced into a silent
  subset.

### Journal → AHP mapping

One bro session produces one document:

```json
{
  "ahpVersion": "1.1",
  "chatState": { "resource": "ahp-chat:/<session>", "turns": [] }
}
```

The mapping is loss-aware and explicit:

| journal row / payload | AHP projection |
| --- | --- |
| `prompt` | the initiating `Turn.message` (`origin.kind: user`) |
| `update/agent_message_chunk` | consecutive chunks coalesced into markdown response parts |
| `update/agent_thought_chunk` | consecutive chunks coalesced into reasoning response parts; `startedAt` is copied from the producer row/update and `duration` is copied only when the producer supplied it — never recomputed |
| `update/tool_call` + `tool_call_update` | one `toolCall` response part per tool call, upserted in first-seen stream position |
| `permission` with `toolCallId` | confirmation state/options/selected option on the referenced tool call; the full permission history rides `x-bro-permissions` |
| `permission` without `toolCallId` | system-notification evidence carrying the row verbatim under `x-bro-row` (older headless rows predate correlation) |
| `usage` and `update/usage_update` | `Turn.usage` (`inputTokens`, `outputTokens`, `model`); total tokens, USD cost, provider, and the raw producer payload ride `x-bro-*` metadata |
| `turn start/stop` | turn boundaries, `startedAt`, duration, and terminal `Turn.state` |
| `session_info_update` title | chat title |
| known non-content session updates | system-notification response parts with the raw update preserved under `x-bro-update` |

bro metadata lives only behind spec-legal extension keys in `_meta`:
`x-bro-agent-id`, `x-bro-worktree`, `x-bro-beads`, `x-bro-cost-usd`,
`x-bro-tokens`, and related x-prefixed keys. No bare bro-invented fields are
added to AHP objects.

Unknown row kinds and unknown `sessionUpdate` variants are errors. Partial
or malformed data must fail loudly rather than silently drop transcript
content.

### Storage mechanics

Documents are named `<encoded-session-id>.ahp.json` under the configured
store dir. Writes use a same-directory temporary file plus rename, so a
reader never observes a torn JSON document. Reads validate the versioned
envelope and required chat-state shape; malformed JSON or an unsupported
version is an error, never an empty success.

### Writer integration v1

The backend selection is owned by the CLI composition root. With
`backend: "jsonl"` the legacy journal path is byte-for-byte the current
behavior. When the deferred archive/export command surface exists, selecting
`backend: "ahp"` makes that writer emit the AHP document and keeps the
existing git sidecar contract unchanged.

The current repository has no `packages/cli/src/commands/archive.ts`: the
earlier acpx bead closed with the facade and retention verdict but deferred
the command surface. v1 therefore wires the config section and composition
seam without inventing the missing retention command; integrating the seam
into `bro archive run` remains the follow-up once that command exists.

## Verify

- compile-time conformance: emitted documents are typed as
  `AhpChatDocument` and `ChatState` from `@microsoft/agent-host-protocol`;
- round-trip conformance: a journal fixture serializes to AHP, persists,
  reads back, and equality holds on the meaningful projection (input,
  markdown/reasoning content and producer timing, tool lifecycle/result,
  usage, metadata, origin, working directories);
- unknown row kinds and unknown update variants throw;
- config defaults and invalid-input rejection are tested;
- whole-repo build and typecheck pass.

## Out of scope

- no wire-protocol server or MCP plane changes;
- no migration of existing archives;
- no OTLP export changes;
- no implementation of the deferred `bro archive status|run|prune`
  retention command surface.
