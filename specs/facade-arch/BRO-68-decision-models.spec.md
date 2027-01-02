---
template: brotocol/spec@2
id: BRO-68
title: Decision models — roles, static priority v1, shadow log, promotion gate
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-68-decision-models.spec.md
beads: []
aliases: []
---

## Problem

bro's intelligence must come from cheap decision models behind facades, not
from a model call welded into every hot path. Unchecked, decision models
become a second hidden control plane: unbounded token spend, suppression of
messages the agent needed, and unverifiable "smarter" claims. This spec owns
the role taxonomy, the v1 shipped mechanism (deterministic static priority
table plus shadow logger), the mechanical meta-budget, and the promotion
gate an LLM arbiter must pass before it is allowed to exist.

Source: vision revision 3 §10 plus architecture-addendum blocker 3. This
spec honors BRO-62 invariants 2 (setup-time resolution), 3 (config
legislates), 7 (fail loud), and 8 (cost honesty); it adds no exception to
them.

## Design

### Role taxonomy

Exactly four decision-model roles exist. No fifth role may be introduced
without a spec revision. Each role is a slot (`shape` per BRO-63) filled
through the same machinery as everything else; the mechanical defaults live
in bootstrap-core so the system boots with zero decision-model plugins.

| role | slot id | job | context budget | invocation | cardinality / fallback |
| --- | --- | --- | --- | --- | --- |
| arbiter | `decide.arbiter` | attention allocation: what the agent sees in hooks | hundreds of tokens per decision | frequent, async/precomputed only — never synchronous in a hook | single; v1 unfilled by design, static priority table is the fallback |
| advisor | `decide.advisor` | expert audit on request | tens of thousands of tokens | rare, manual operator/agent invocation only | single; unfilled = advisor commands loudly unavailable |
| scorer | `decide.scorer` | arena evaluation per rubric | medium | per arena run, inside the arena harness only | single; unfilled = verification-grounded (deterministic) scoring only |
| router | `decide.router` | model/agent/skill/plugin selection | small | per selection event | single, with a hardcoded mechanical default in bootstrap-core (addendum answer 8) |

Router evidence composition follows BRO-71's facade-level arm: the `decide`
facade or facade runtime may compose provider catalog, health, and ledger
queries through locked slots and pass an immutable plain-data evidence
snapshot in the router invocation input. The `decide.router` implementation
consumes only that input; it never invokes the provider facade or another
implementation itself.

Standing constraints for all four roles, regardless of version:

1. **Hot path forbidden, structurally.** No code path from a hook into a
   model call. Enforcement is architectural, not conventional: the hook bus
   module must not import the model-invocation seam, and an arbiter v2 must
   precompute decisions outside hook execution. CI must include a dependency
   check proving the hook bus has no import edge to any provider client.
2. **Blocking bypass.** Blocking-class messages bypass every attention
   mechanism unconditionally — the arbiter (or the table) may order or
   demote advisory messages, never suppress, delay, or reorder blocking
   ones. The blocking/advisory class is a property of the event type in the
   hook event catalog (owned by BRO-67, declared per catalog event), never
   a fact an emitting plugin can self-declare; a plugin cannot elevate its
   own output to blocking. Candidates arrive through the attention channel
   BRO-67 defines on hook results (`AttentionCandidate` with stable
   `messageId` and closed severity set), keyed to repository reality by the
   `repoStateHash` BRO-67 places in `HookContext` — shadow-log cache keys
   are `(eventType, repoStateHash, candidateIds)`, never wall-clock time.
3. **Judge ≠ verdicts on goals.** Decision models allocate attention and
   select. Goal achievement belongs to the working agent; no decision model
   may declare a task complete, mergeable, or correct. The scorer produces
   arena measurements, not verdicts on live work.
4. **No silent fallback.** Every engagement of a mechanical fallback is a
   structured, provenance-tagged event in the shadow log or session journal.

### Static priority table — the v1 shipped mechanism

v1 ships no LLM arbiter. Attention allocation in the hook bus is a
deterministic **static priority table**, resolved at setup time into
`bro.lock` like every other ordering law. Runtime reads the locked table
only; changing it means re-running setup.

The table is a list of rows. Each row is keyed by the triple
`(eventType, pluginId, severity)` where any position may be the wildcard
`*`, and carries:

- `rank` — integer, lower is shown first;
- `maxAdvisory` — optional integer cap on advisory messages for rows keyed
  to a concrete `eventType` (wildcard `*` eventType rows may set the global
  default cap).

Severity within the advisory class is an emitter-declared fact with exactly
three values: `info`, `warn`, `urgent` (bet: the vision names severities
but never enumerates them; three levels match the hook catalog's needs
without inventing a priority soup — ordering law still lives in config).

Resolution of one hook event is deterministic:

1. Blocking-class candidates pass in emission order. They are never counted
   against any cap and never appear in `suppressed`.
2. Advisory candidates are ordered by the most specific matching row:
   exact triple beats two-position matches, which beat one-position matches,
   which beat `(*, *, *)`. Specificity ties are broken by lower `rank`,
   then lexicographic `(pluginId, severity, messageId)`. Two rows with equal
   specificity and equal key overlap are a setup-time error
   (`decide.priority_conflict`), never a runtime coin flip.
3. The ordered advisory list is truncated at the applicable `maxAdvisory`
   cap (most specific row that defines one). The overflow is suppressed.

Default table content ships in presets (per BRO-62 layering); operators
override by config; plugins never ship rows that mention other plugins.
Bet: the vision does not fix the matching algebra; most-specific-wins is
the smallest deterministic algebra that covers the stated key.

### Shadow logger

Every hook event that passes through the attention mechanism appends one
JSONL record to `<git-common>/bro/decide/shadow-log.jsonl`. The logger is
part of the hook bus in v1 — it is always on, has no opt-out, and writes
locally only (local-first telemetry; nothing leaves the machine). Rotation
is operator-config-governed through `decide.shadowLogMaxBytes` with a shipped
default of 10 MiB, oldest-first truncation; a truncated log announces itself
with a `shadowlog.rotated` journal event rather than failing hooks. Rotation
drops whole JSONL records, never partial lines. Truncation targets roughly
80% of the configured hard cap so a full log does not rewrite the whole file
on every subsequent similarly sized hook; `maxBytes` remains the hard upper
bound and the value reported in provenance. If the newest record alone
exceeds the retention target it remains whole as the single oversize record
— tearing or dropping the current decision would destroy the evidence plane.
The rotation event carries `ts`, `bytesBefore`, `bytesAfter`,
`droppedRecords`, and `maxBytes`.

Record schema:

```json
{
  "seq": 1024,
  "ts": "RFC 3339",
  "eventType": "hook.preCommand",
  "eventSignature": "<sha256 hex>",
  "repoStateHash": "<sha256 hex>",
  "tableHash": "<sha256 of the locked table>",
  "candidates": [
    { "messageId": "...", "pluginId": "...", "severity": "warn",
      "class": "advisory", "tokenEstimate": 120 }
  ],
  "shown": ["messageId", "..."],
  "suppressed": ["messageId", "..."],
  "fallback": null
}
```

Rules:

- `eventSignature` is the SHA-256 of the canonical JSON of
  `(eventType, repoStateHash, sorted candidate messageIds)` — deliberately
  the v2 arbiter cache key (addendum answer 4), so v1 shadow logs are
  directly replayable against a v2 arbiter without re-instrumentation.
  Bet: the vision defines the v2 cache key but not the v1 signature;
  unifying them is the only choice that makes the promotion gate cheap.
- `repoStateHash` is carried in the hook event envelope; its construction
  is owned by the BRO-67 hook catalog, not this spec.
- `shown` preserves display order; `suppressed` preserves the order in
  which candidates lost. `fallback` is null in v1 and records the fallback
  reason (`"meta_budget_exhausted"`, `"arbiter_cache_miss"`, …) whenever a
  future arbiter arm did not decide.
- `class: "blocking"` candidates are logged with the rest but always appear
  in `shown`; a blocking message in `suppressed` is a correctness bug, not
  a configuration outcome.

### Meta-budget — the mechanical cap

Decision-model spend has its own cap, mechanically enforced: **5% of the
session's cumulative routed working-model tokens**, where token accounting
follows BRO-20 (`input + output + cacheRead + cacheWrite`, provider-reported
only — never character estimates). The cap is a wall the router itself
cannot raise:

- Bootstrap-core owns a per-session metering counter — the **meta-meter** —
  behind a single metering seam. Every decision-model invocation in any of
  the four roles must pass through this seam; there is no other path to a
  provider client for decision-model plugins.
- The seam refuses invocations once arbiter + advisor + router spend within
  the session reaches the cap. Refusal is loud and structured
  (`decide.meta_budget_exhausted`), never silent degradation.
- Exhausted means mechanical fallback: arbiter decisions fall back to the
  static priority table, router decisions fall back to the hardcoded
  mechanical default, advisor invocation is refused with a directed fix.
- `decide` is the facade-owned top-level config key admitted by BRO-64. Its
  value carries `priorityTable`, `metaBudgetRatio`, and `shadowLogMaxBytes`;
  the key's second-level entries are independent coarse replacement units
  across layers: `priorityTable` is always replaced as one whole table, while
  `metaBudgetRatio` and `shadowLogMaxBytes` replace independently. There is
  no merge inside any one entry.
- The cap ratio is operator-config legislation through
  `decide.metaBudgetRatio` with default `0.05`; no plugin, preset, or
  decision model output can raise it. Bet: the vision fixes "~5%" and the
  router-cannot-raise property but is silent on operator override — config
  legislates everything else in this architecture, and the cap is no
  exception. Inside `composeConfig`, inputs before the final override are
  the preset-provenance boundary; exporting a preset unmodified is operator
  adoption of that value, while a composed preset input above `0.05` fails
  setup.
- Setup resolves both decision-policy scalars into the
  `bro-68.decisionPolicy` projection so runtime reads `bro.lock` only:

  ```json
  {
    "schema": "bro-68.decisionPolicy.v1",
    "metaBudgetRatio": 0.05,
    "shadowLogMaxBytes": 10485760
  }
  ```

- The scorer is exempt from the session meta-budget, not from the metering
  seam: it still mints, verifies, and settles a role-bound capability when
  it invokes the provider facade, but its meter scope is the arena run and
  its measured spend is arena cost attributed to the measurement. Session
  budget exhaustion therefore never refuses a scorer capability, and scorer
  spend never counts toward any working session cap. Bet: the vision caps
  "decision-model spend" without scoping; counting arena instrumentation
  against a session budget would corrupt both numbers.

### Meter capability mint/verify/settle contract

The metering seam's capability contract is internal bootstrap-core
machinery — neither a slot nor a plugin-callable provider API:

```ts
type DecisionRole = "arbiter" | "advisor" | "scorer" | "router";
type MeterBudgetScope =
  | { kind: "session"; sessionId: string }
  | { kind: "arena"; runId: string };
type MeterBinding = {
  idempotencyKey: string;
  target: { providerId: string; modelId: string };
  requestSha256: string;       // RFC 8785 request canonical-form hash
} & (
  | { role: "arbiter" | "advisor" | "router"; scope: { kind: "session"; sessionId: string } }
  | { role: "scorer"; scope: { kind: "arena"; runId: string } }
);
type MeterCapability = string; // opaque, unguessable, single-use for dispatch
type MeterTokenUsage = {
  inputTokens?: number; outputTokens?: number;
  cacheReadTokens?: number; cacheWriteTokens?: number;
};

type MeterSettlement =
  | { meterCapability: MeterCapability; outcome: "ok" | "error" | "timeout"; usage?: MeterTokenUsage }
  | { meterCapability: MeterCapability; outcome: "cancelled"; dispatchStarted: boolean; usage?: MeterTokenUsage }
  | { meterCapability: MeterCapability; outcome: "replayed" };

interface DecisionMeteringSeam {
  mint(binding: MeterBinding):
    | { status: "ok"; meterCapability: MeterCapability }
    | { status: "error"; code: "decide.meta_budget_exhausted" };
  verify(input: MeterBinding & { meterCapability: MeterCapability }):
    | { status: "ok" }
    | { status: "error"; reason: "foreign" | "reused" | "binding-mismatch" };
  settle(input: MeterSettlement):
    | { status: "ok" }
    | { status: "error"; reason: "foreign" | "reused" | "invalid-transition" };
}
```

`mint` is the only capability source. Scope law is role-specific: arbiter,
advisor, and router bindings use the working `session` scope and are
admitted under that session's meta-budget; scorer bindings use the `arena`
scope and bypass the working-session cap while still being metered as arena
cost. A session-scoped capability is valid only when the provider invocation
actor carries the same `actor.session`; an arena-scoped capability is valid
only when the invocation presents the bound arena scope in `decision.scope`.
The scope is part of the verified binding, so a capability cannot be
transplanted into another session or arena run.

Before `mint`, the internal decision-role host asks the provider facade's
replay journal whether the idempotency key plus canonical input already has
a stored outcome. An exact hit is returned without minting, metering, or a
new provider invocation. This preflight does not replace the provider-side
replay check: a race can still produce a replay after minting, and that case
settles as `replayed` below.

For session-scoped roles, `mint` is one atomic per-scope admission
transaction. In v1 it conservatively reserves all currently unspent budget
in the scope while the capability is unsettled. Concurrent mint attempts
serialize in FIFO order, and a later attempt evaluates budget only after the
earlier capability settles; two invocations cannot both spend against the
same unaccounted remainder. **Bet:** serialized decision-model admission is acceptable in v1;
correct budget accounting beats parallel decision throughput. Scorer minting
does not use this session reservation because arena measurement has no
working-session budget to reserve.

`verify` is an atomic check-and-mark-dispatched operation available
in-process to the provider facade. The binding must match exactly, and
successful verification makes the capability single-use for dispatch before
ledgering or dispatch. The seam retains the sealed binding for settlement; a
second `verify` is `reused`. `target`
is the effective locked target after BRO-79 default-model resolution. The
minted capability is handed to exactly one provider invocation envelope and
is never configuration, an actor claim, or input accepted from CLI/API wire
callers. A missing capability never reaches this
seam as a valid invocation; foreign, reused, or binding-mismatched
capabilities are rejected by the provider facade as
`provider.decision_unmetered` per BRO-79.

`settle` is the mandatory capability-closing handoff and closes accounting
exactly once. A minted but never-dispatched capability may settle only as
`replayed` or `cancelled`; after successful verification any external outcome
may settle. The provider facade calls it after the external invocation
reaches `ok`, `error`, `timeout`, or `cancelled`, including incomplete
outcomes; it must run before the facade returns the invocation outcome.
Cancellation before the capability is handed to the provider facade is
settled by the decision-role host; cancellation after handoff but before
external dispatch is settled by the provider facade. Both use
`dispatchStarted:false`; neither may leave the reservation open merely
because no external outcome exists.

A `replayed` settlement charges zero and releases the whole reservation. A
`cancelled` settlement with `dispatchStarted:false` also charges zero and
releases the whole reservation because no provider invocation occurred;
`dispatchStarted` becomes true only when the external provider attempt has
begun. Every reported token dimension must be a finite non-negative
integer. For any non-cancelled session-scoped outcome, and for cancellation
after dispatch has started, when all four token dimensions are
provider-reported and valid, their sum replaces the reservation and the
unspent remainder is released. When the valid sum exceeds the reservation,
the full sum is charged — real provider spend cannot be unspent — and the
excess draws down the scope's remaining budget; if that charge breaches the
scope's budget cap, the scope transitions to fail-closed with provenance
recording the over-reservation spend, and the over-reservation event itself
is recorded as metering evidence. When any token dimension is absent or
invalid, usage is unknown rather than zero or negative: the full
reservation remains charged as a conservative failure, and the incomplete
usage is recorded with provenance. Failed, timed-out, and post-dispatch
cancelled attempts follow the same rule because a provider may have
consumed tokens before failing. Arena-scoped scorer settlement instead
records reported usage as measurement cost; it has no session reservation
to release, and incomplete usage remains incomplete measurement evidence
rather than a working-session charge. Admission is per session scope:
another session-scoped call within the same scope may be admitted only
after that scope's prior capability has settled and enough unspent budget
remains in that scope under the then-current cumulative working-token
denominator. An unsettled capability in one session scope never blocks
admission in an unrelated session scope with its own unspent budget. If a
process failure prevents settlement, the reservation is never silently
released; recovery must treat the unsettled attempt as fully charged unless
durable provider evidence later supplies a complete settlement. Token wire
format and storage remain deliberately open here; the contract is the
opaque single-use binding, atomic dispatch consume, and exactly-once
settlement semantics.

### Arbiter promotion gate

The LLM arbiter earns its own existence — or doesn't. An arbiter v2 may
ship only after passing this gate:

1. **Corpus.** A pinned corpus of shadow-log-derived task scenarios, frozen
   before the first gate trial, published with the results. Selection rules
   follow BRO-20: no replacing a difficult scenario with a convenient one
   after seeing results.
2. **Three arms, repeated runs.** `show-all` (every advisory shown),
   `static-priority` (the v1 table), and `arbiter-prototype`. Repetitions,
   variance reporting, paired within-block deltas, and statistical honesty
   follow BRO-20/BRO-70 exactly — this gate inherits their protocol rather
   than inventing a weaker one.
3. **Arbiter cost accounting.** The arbiter-prototype arm's measured tokens
   include the arbiter's own spend — cache precomputation, misses, and all.
   A cache keyed on `(eventType, repoStateHash, candidateIdsHash)` with
   synchronous fallback to the static table on miss is the permitted v2
   shape (addendum answer 4); a synchronous model call inside hook execution
   is never permitted, in the gate or after it.
4. **Thresholds.** The arbiter arm must beat the static-priority arm by
   **either** ≥10 percentage points absolute task success **or** ≥15% net
   token reduction after arbiter spend. Bet: the vision says "≥10% task
   success" without absolute/relative; absolute percentage points is the
   reading that cannot be gamed by a low baseline.
5. **Outcome.** Pass: the arbiter may ship as a normal plugin filling
   `decide.arbiter`. Fail: the static table remains the shipped mechanism,
   the prototype is dropped, and the shadow-log corpus plus negative result
   are published. There is no third outcome where the arbiter ships anyway.

### Cost honesty

No "cheaper", "smarter", or "less noisy" claim about any decision model
appears in docs, output, or marketing until the corresponding 3-arm
repeated-run arena produces numbers (BRO-62 invariant 8). Until then, docs
say "designed to". The planning estimate — roughly 100k tokens per session
for an uncached arbiter, net-negative on small tasks without caching by
event signature — may be published only labeled as an unmeasured estimate
alongside the gate that will test it. Arbiter quality measurement is the
shadow log itself plus the gate arena; there is no other evidence plane.

## Verify

- `bro spec lint` accepts this document.
- A hook-bus inspection shows no import edge from the hook bus to any
  provider/model client; the check runs in CI.
- `bro.lock` carries the resolved static priority table; equal-specificity
  conflicting rows fail `bro setup` with `decide.priority_conflict`.
- The shadow log schema rejects a record missing `eventSignature`,
  `candidates`, `shown`, or `suppressed`, and a blocking-class message can
  never appear in `suppressed`.
- Meta-meter exhaustion produces `decide.meta_budget_exhausted` plus static
  table fallback, with the fallback recorded in the shadow log — never a
  synchronous model call.
- Meter conformance covers cross-session/cross-arena capability rejection,
  exact replay before mint and replay-after-mint zero-charge settlement,
  serialized concurrent session admission, complete/incomplete/failed
  settlement accounting, and scorer admission after working-session budget
  exhaustion without scorer spend entering that session's meter.
- The promotion gate corpus and thresholds are frozen and published before
  the first gate trial; no arbiter plugin exists in any shipped preset
  before a published passing result.

## Open points

1. **Replay semantics of the promotion gate.** The vision and addendum say
   the arena runs "`arbiter-prototype` on replayed shadow logs", but task
   success cannot be measured on replayed logs — replay yields
   show/suppress decisions, not task outcomes. This spec reads the gate as
   live repeated-run trials in which each arm wires a different attention
   mechanism into the hook bus, with the shadow-log corpus used to pin the
   scenario set and prewarm the arbiter cache. If the architect meant pure
   offline replay, the ≥10% task-success threshold is incoherent and must
   be re-specified.
2. **Denominator timing of the meta-budget.** The cap is 5% of *cumulative*
   routed session tokens, so the absolute budget grows as the session
   spends — early in a session the cap is near zero and the first arbiter
   call could exhaust it instantly. Sources are silent on whether a minimum
   floor (e.g. a fixed token grant per session) exists. As written, the
   strict reading applies; a floor requires a spec revision.
