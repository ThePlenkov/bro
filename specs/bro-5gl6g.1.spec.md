---
id: bro-5gl6g.1
title: handoff transcoder — journal events to seed package for cross-agent session continuation
status: draft
template: brotocol/spec@2
parent: bro-5gl6g
scope:
- packages/acp/handoff/src/transcode.ts
- packages/acp/handoff/src/render.ts
- packages/acp/handoff/src/extract.ts
- packages/acp/handoff/package.json
---


# bro-5gl6g.1 — handoff transcoder: journal events → seed package

## Problem

A session started in one agent cannot natively continue in another.
ACP's `session/load` reads history **from** the agent's own storage —
a client can never inject foreign history, so opencode's `ses_xxx` is
unreadable to claude/pi/kilo forever. When a lane hits a wall mid-task
(free tier exhausted, rate limit, provider outage), the work's only
surviving truth is:

1. **the worktree** — files don't care who wrote them, and
2. **the journal** — `<agentId>.events.jsonl`, the agent-neutral record
   of every prompt, thought, tool call and verdict.

The missing primitive is the **transcoder**: a deterministic function
that reads the journal and produces a **seed package** — the briefing
a fresh agent session needs to continue the work. No LLM in the truth
path: the digest is facts (files, commands, outcomes), not a summary
that can hallucinate. An optional LLM briefing layer is a follow-up
that consumes this package, never a substitute for it.

Measured facts this design rests on (journal `native-eea527d1`,
286KB, killed by `Free usage limit reached` mid-turn):

- row kinds: `turn` (start/end phases), `prompt` (verbatim task text),
  `update` (session updates), `usage` (provider accounting)
- update types: `agent_thought_chunk` (the bulk — 203 of 363),
  `tool_call` (38), `tool_call_update` (114), `agent_message_chunk` (4),
  `config_option_update`, `usage_update`
- `tool_call` rows carry `toolCallId`, `title`/`name`, `kind`
  (execute/edit/…), `status`, `locations[].path`, `rawInput`
- `tool_call_update` rows carry `toolCallId`, `status`
  (completed/failed), `content`, `rawOutput`
- **a walled session has no turn-end row** — the last `turn` is a bare
  `start`. Halt-state detection must not assume clean endings; the
  interruption IS the normal case for this transcoder.

## Design

### Package — `packages/acp/handoff` (`@broject/acp-handoff`)

A new leaf package beside `acp/{model,session,client,tui}`. Pure
functions, Node-testable, zero runtime IO in the core (one file-reading
convenience wrapper at the edge). Types-only dependency on
`@broject/acp-session` for `ArchiveRow` — the row shape has one home.

### API

```ts
transcode(rows: unknown[], opts?: TranscodeOpts): SeedPackage
renderSeed(pkg: SeedPackage): string
transcodeJournalFile(path: string, opts?: TranscodeOpts): SeedPackage
```

`transcode` takes **unknowns** and narrows: malformed rows are skipped,
never fatal — the journals of crashed sessions are exactly the input
this package exists for, and they are not always clean.

### The seed package

```ts
interface SeedPackage {
  provenance: {
    agentKey: string | null;   // row.key / row.by
    sessionId: string | null;  // the provider session id — useless to
                               // the receiving agent, vital for debugging
    cwd: string | null;
    bead: string | null;
    startedAt: string | null;
    lastEventAt: string | null;
  };
  /** the first prompt row's text, verbatim — the task contract.
   *  Never summarised, never truncated: this is the one thing the
   *  continuation must not drift from. */
  task: string | null;
  digest: {
    filesTouched: { path: string; writes: number }[];  // bounded, most-written first
    commands: { command: string; outcome: 'ok' | 'failed' | 'unknown' }[];  // bounded, order preserved
    permissions: { title: string; verdict: string }[];
    turnsCompleted: number;
    usage: { inputTokens?: number; outputTokens?: number; costUsd?: number } | null;
  };
  halt: {
    state: 'completed' | 'interrupted' | 'failed';
    detail: string | null;       // the error/stopReason text when present
    inFlight: string[];          // titles of tool calls opened but never closed
  };
  /** verbatim recent agent output (messages then thoughts) within the
   *  char budget — the agent's own latest reasoning, uncut mid-line */
  tail: string;
  /** where the full journal lives — the seed TELLS the continuation
   *  it can grep the archive for anything the digest compressed away */
  archivePath: string | null;
}
```

### Extraction rules (tool-agnostic, additive)

The wire never standardises tool input shapes, so extraction is
heuristic and honest about it:

- **file-ish input keys**: `path`, `file`, `filePath`, `file_path`,
  `target_file`, `absolute_path` — plus `locations[].path` on the row
  itself. A file is "touched" only by write-ish tool kinds
  (`edit`, `write`, or a name matching /write|edit|patch|create/i) —
  reads are navigation, not mutations.
- **command-ish input keys** for execute-kind tools: `command`, `cmd`,
  `input`, `code`, `script`, `cmdline`.
- **outcome**: the closing `tool_call_update`'s status —
  `completed` → ok, `failed`/`error` → failed, never closed → unknown.
- **unknown tools contribute nothing** — a heuristic that guesses
  everything teaches the continuation nothing. Absence is honest.

### Halt detection

- a `turn` row with `phase:'start'` and no matching end before EOF →
  `interrupted`; detail from the last error-bearing row if any
- the FINAL turn end carrying `error` or a failure `stopReason` →
  `failed`. Halt describes how the session ENDED, not everything that
  ever went wrong in it: a turn that failed mid-session and was
  followed by cleanly completed turns means the work recovered — the
  consumer (the migration brain, bro-5gl6g.2) decides on the END state,
  and a recovered session is not a migration candidate. (Semantics
  pinned after review evidence both ways — the spec owns the ruling.)
- otherwise → `completed`
- **in-flight tool calls**: `tool_call` rows whose `toolCallId` never
  reaches completed/failed in any later `tool_call_update`. Their
  titles land in `halt.inFlight` — the continuation MUST know the
  worktree may be half-edited, and which edits were in flight.

### Budgets (deterministic, chars not tokens)

- `tail` — default 4000 chars, newest-first collection then reversed;
  never cut mid-line
- `commands` — last 50
- `filesTouched` — top 100 by write count
- budget overruns are drops, never truncations of individual entries
  (a half-command teaches wrong facts)

### The rendered seed

`renderSeed` emits markdown designed to precede the continuation
prompt — sections in order: provenance header, halt banner (first —
it decides everything), the task verbatim, the digest, the tail, the
archive pointer with an explicit instruction: *"the full journal is
at `<path>` — grep it when you need detail this briefing compressed"*.
Total render is deterministic: same rows in, same bytes out.

## Requirements

- pure core: `transcode`/`renderSeed` do zero IO, zero clock reads —
  everything derives from the rows
- malformed rows skip silently; a journal of only garbage yields a
  valid near-empty package, never a throw
- determinism: identical input → identical output bytes
- no agent names in the extraction logic — the heuristics are
  wire-shape rules, not a provider switch
- no LLM calls anywhere in the package

## Verify

- `npx tsx --test packages/acp/handoff/test/*.test.ts` — unit tests over
  synthetic rows: extraction rules, halt detection (clean/interrupted/
  failed), in-flight detection, budget behaviour, determinism
- **golden test over a real journal**: a fixture copied from
  `native-eea527d1.events.jsonl` (the walled session) — the package
  reports `interrupted`, the task verbatim, non-empty files/commands
- `npm run typecheck` and workspace build green

## Non-goals

- **no LLM briefing** — the optional narrative layer is a follow-up
  consuming SeedPackage, never part of the truth path
- **no acpx-archive input** — v1 reads bro's `.events.jsonl`; the acpx
  portable-archive shape is an additive follow-up
- **no respawn/migration mechanics** — this package produces the seed;
  deciding when and where to continue is bro-5gl6g.2's brain
- **no session-plane registry** — bro-5gl6g.3

## Changelog

- drafted — the epic bro-5gl6g decomposition, layer 1
