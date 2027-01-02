---
template: brotocol/spec@2
id: BRO-63
title: Slot contracts, setup-time resolution, and the lockfile
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-63-slot-contract-resolution.spec.md
beads: []
aliases: []
---

## Problem

BRO-62 fixes the invariants: everything registers through slots, resolution
happens at setup time never at runtime, and runtime verifies artifacts against
the lockfile before loading. This spec owns the mechanisms behind those
invariants: the exact shape of the three slot contracts, the exact resolution
algorithm `bro setup` runs, the exact contents of `bro.lock`, and the exact
runtime integrity verification — including the round-3 hardening requirement
that integrity covers whole plugin file trees, not just entrypoints.

A reader must be able to implement the resolver, the lockfile writer, and the
runtime verifier from this document alone. Where the vision sources are
silent, this spec decides and marks the decision as a bet.

## Design

### Slot contract shapes

Every facade declares its slots as TypeScript contracts. Three shapes exist
and no fourth may be added without bumping this spec:

```ts
export type TrustTier = "core" | "verified" | "org" | "local" | "untrusted" | "distilled";
export type MergeStrategy = "tagged-union" | "first-non-empty" | "concat-dedupe";
export type CommandMultiDispatch = "fan-out" | "owner-targeted";
export type QueryMultiDispatch = "fan-out" | "owner-partitioned";

interface BaseSlotContract {
  id: string;                             // dotted, lowercase, e.g. "search.provider"
  semver: string;                         // contract version, e.g. "2.1.0"
  supportedModes: ("single" | "multi")[];
  shimMajors?: number[];                  // older contract majors this facade still honors
}

interface CommandMcpDeclaration {          // BRO-73 projection declaration, never activation policy
  agentSafe?: boolean;                    // explicit agent-exposure safety mark
  description?: string;                   // facade-owned tool prose
}

interface QueryMcpDeclaration {            // BRO-73 projection declaration, never activation policy
  projection?: "projected" | "projected-readonly" | "operator-only"; // absent means projected
  description?: string;                   // facade-owned tool prose
}

export interface CommandSlotContract extends BaseSlotContract {
  shape: "command";
  mcp?: CommandMcpDeclaration;
  multiDispatch?: CommandMultiDispatch;    // absent means fan-out
  timeoutMs: number;
}

export interface QuerySlotContract extends BaseSlotContract {
  shape: "query";
  mcp?: QueryMcpDeclaration;
  merge: MergeStrategy;
  multiDispatch?: QueryMultiDispatch;      // absent means fan-out
  timeoutMs: number;
  onError: "fail-open-with-provenance" | "fail-closed";
}

export interface EventSlotContract extends BaseSlotContract {
  shape: "event";
  phases: ("validate" | "transform" | "observe")[];
  maxReentrancyDepth: 0 | 1;
  timeoutMs: number;
}

export type SlotContract = CommandSlotContract | QuerySlotContract | EventSlotContract;
```

Normative field semantics:

- `id` in unqualified form must match `^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$`.
  The qualified form prefixes a registry namespace: `@<ns>/<unqualified-id>`
  (e.g. `@broject/arena.agent`), where `<ns>` follows the registry namespace
  grammar owned by BRO-65. Contracts may declare either form; validation applies to the form
  as written, and uniqueness is judged after namespace expansion
  (cross-registry collision handling is owned by BRO-65). One facade declares a given slot id; no two
  facades in one lockfile may declare the same resolved id.
- `supportedModes` is exhaustive. `"single"` means exactly one active
  implementation and **is** the exclusivity mechanism — the token
  `"exclusive"` must never appear as a mode in a contract or in config.
  (The vision's §4 config example writing `mode: "exclusive"` is read as
  `mode: "single"`; see Open points.)
- Payload typing (input/output item shapes) is part of the facade's
  TypeScript contract and is enforced by the config/compile typecheck, not
  re-validated at runtime. The lockfile carries no payload type information.
- `timeoutMs` is a hard bound per implementation invocation. Runtime must
  abort the invocation at the deadline and record `timeout` as the outcome;
  a timeout is never retried implicitly.
- `shimMajors` is this spec's concretization of "the facade shims N-1 within
  reason" — the facade lists the exact older majors it honors instead of an
  open-ended promise. **Bet:** an explicit list beats a mandate that every
  facade shim forever.
- `mcp` is declarative facade metadata consumed by BRO-73 at setup time. It
  is not a fourth slot shape, not plugin prose, and not activation policy:
  it never changes which implementations fill a slot. Query slots are
  read/resource-like MCP tools by shape. A command slot is MCP-eligible only
  when its facade explicitly sets `mcp.agentSafe: true`; absent or false
  keeps the command write surface closed. Query slots carry `mcp.projection`:
  `projected` and `projected-readonly` both permit agent-facing projection,
  with `projected-readonly` certifying that every operation in the query union
  is passive/read-only; `operator-only` suppresses agent-facing MCP projection
  while leaving CLI and operator server transport available. Absent
  `projection` means `projected`, preserving the shape-based default. Event
  slots never project directly, so `mcp` is invalid there even as inert
  metadata. `description` should be facade-owned prose, but omission has one
  deterministic setup-time fallback so independent implementations cannot
  diverge: `Invoke <slot> (<shape>).`

Command slots in `multi` mode default to fan-out: all active implementations
execute in `active` order and per-implementation outcomes (ok / error /
timeout) are aggregated with provenance; the command fails only if every
implementation failed. A command contract may instead declare
`multiDispatch:"owner-targeted"`. That is exceptional facade-owned routing,
never a plugin fact or config choice: the owning facade spec must define a
deterministic owner selection using only invocation input and lockfile
projections. Before serialization the facade selects exactly one active owner
and delivers the payload only to that implementation. This is dispatch inside
the locked active set, not runtime resolution or rebinding. The owner's
outcome is the command outcome with provenance; there is no fan-out
aggregation and no non-owner outcome row. Failure to select the owner fails
loudly under the facade's contract, and any non-owner receipt of the payload
is dispatcher breakage even when the implementation defensively skips it.

Query slots in `multi` mode default to fan-out of the same input envelope. A
query contract may instead declare `multiDispatch:"owner-partitioned"`. The
owning facade spec must define item ownership deterministically from input
plus lockfile projections; the facade partitions before serialization and
invokes only implementations whose partition is non-empty. Each invoked
implementation receives only the items it owns; no unowned payload crosses a
plugin boundary, and an uninvoked empty partition is not reported as empty
success. Merge strategies then apply to the invoked owners in `active`
order. This too is routing within the locked active set, never runtime
discovery.

Query merge strategies are exactly:

- `tagged-union` — the result is a list of
  `{ source: pluginRef, status: "ok" | "empty" | "timeout" | "error", value? }`,
  one entry per active implementation in fan-out dispatch, or per invoked
  non-empty owner in owner-partitioned dispatch, always in `active` order.
  This is the default a query facade must choose unless it can justify another.
- `first-non-empty` — implementations are queried sequentially in `active`
  order; under owner-partitioned dispatch the sequence skips empty partitions
  before invocation. The first non-empty result wins and later
  implementations are not invoked. The result records which implementations
  were consulted.
- `concat-dedupe` — all fan-out implementations, or all non-empty owners
  under owner-partitioned dispatch, are queried; item lists are concatenated
  in `active` order and deduplicated, keeping the first occurrence. The
  facade's item shape must define the dedupe key; if it does not, the key is
  the canonical JSON serialization of the item.

`onError` governs implementation failure in both single and multi query
dispatch. In single mode there is no partial merge:
`fail-open-with-provenance` returns the BRO-71 query envelope with the sole
source carrying status `error` or `timeout`, no fabricated items, and
envelope-level `incomplete: true`. In multi mode,
`fail-open-with-provenance` degrades to a tagged partial result (never
silently). In either mode, `fail-closed` returns no partial `QueryResult`:
the query invocation itself fails with the first failing implementation's
`Failure` in locked `active` order. Event slot phase semantics, ordering
hints, and reentrancy enforcement are owned by BRO-67; this spec owns only
the contract fields and the setup-time ordering output they feed.

Implementations declare facts only: plugin id, version, artifact origin, and
`implements: <slot-id>@^N` entries. An implementation must never declare a
mode, an ordering position, an exclusivity claim, or another plugin's
removal — a plugin fact that legislates is a contract violation and fails
setup (`plugin.legislative_fact`).

### Setup-time resolution algorithm

`bro setup` runs these seven steps in order, after config layers are loaded
and trusted per BRO-64. Resolution must be deterministic: the same plugin
set, config, and registry state must produce a byte-identical `bro.lock`,
with exactly one exemption: `generatedAt` is volatile metadata. Byte-identity
is defined over the canonical serialization with `generatedAt` excluded;
implementations must offer `bro setup --check` comparing content excluding
`generatedAt`.
The algorithm is all-or-nothing — the new lockfile is written to a temporary
file and atomically renamed into place; a setup that fails at any step must
leave the previous lockfile untouched.

1. **Fetch and verify artifacts.** Each plugin is a directory tree. The
   registry index (or local path install record) pins the plugin version and
   its `treeHash` (defined below). Setup fetches the tree, recomputes
   `treeHash`, and on mismatch aborts setup (`fetch.hash_mismatch`).
   `verified`-tier plugins additionally require signature verification;
   failure aborts setup (`fetch.signature_invalid`). Signature mechanics are
   owned by BRO-66.
2. **Assign trust tiers** from resolved origin per the tier table in BRO-66.
   The tier is recorded per plugin in the lockfile; runtime never recomputes
   it.
3. **Tier gate.** An `untrusted` plugin filling a `shape: "event"` slot or a
   host-adapter hook fails setup (`trust.tier_denied`). A `distilled` plugin
   whose exact artifact SHA-256 is absent from
   `~/.local/state/bro/approved-distilled.json` is quarantined: it is excluded
   from every slot, setup continues with a structured warning
   (`trust.distilled_quarantined`), and the exclusion is recorded in the
   lockfile's `disabled` list. Quarantine is never silent and never fatal by
   itself.
4. **Semver check.** For each `implements: <slot>@^N` against a facade at
   contract major `M`: compatible iff `N == M` or `N ∈ shimMajors`.
   Incompatible implementations are disabled — not fatal — with diagnostic
   `resolve.semver_disabled`; the facade's fallback implementation engages if
   the slot ends up unfilled.
5. **Policy check.** For each configured slot: `mode` must be within
   `supportedModes` (`config.mode_unsupported` fails setup); `mode: "single"`
   with more than one active implementation fails setup
   (`config.single_violation`); `exclusiveWith` fails setup
   (`config.exclusivity_violation`) only when the mutually exclusive entries
   are simultaneously active — entries naming inactive or absent plugins are
   inert. Shape law is validated here too, because artifacts may bypass the
   TypeScript compiler: `multiDispatch` on an event slot,
   `owner-targeted` on a query slot, or `owner-partitioned` on a command
   slot fails setup with `resolve.multiDispatch_shape_mismatch`; `mcp` on an
   event slot or shape-inappropriate `agentSafe`/`projection` metadata fails
   setup with `resolve.mcp_shape_mismatch`. An empty `active` list is legal:
   the slot is unfilled, fallback or skill dormancy semantics apply downstream.
6. **Hook ordering.** For every event slot, the `transform` phase is
   topologically sorted from the config `active` list plus `before`/`after`
   hints; cycles fail setup (`hook.order_cycle`). The output ordering must be
   total and deterministic: ties are broken by position in the `active` list.
   Hint semantics are owned by BRO-67; the algorithm's obligation is only
   that the emitted table is a total order honoring every hint.
7. **Emit `bro.lock`.** Contents as specified below. Setup prints a
   structured summary: plugins resolved, slots filled, slots unfilled,
   implementations disabled with reasons.

### `bro.lock` contents

The lockfile is UTF-8 JSON at `<repo>/.bro/bro.lock` (or
`~/.local/state/bro/bro.lock` outside any repository). It is not hand-edited;
any modification is re-resolution. **Bet:** it lives under `.bro/` and is not
git-tracked, because it embeds local-layer config hashes that are themselves
gitignored; the sources do not fix a location.

```ts
interface BroLockSlotRowBase {
  active: string[];                       // plugin refs, resolved dispatch order
  disabled: { plugin: string; code: string; reason: string }[];
}

type BroLockSlotRow =
  | (BroLockSlotRowBase & { shape: "command"; mode: "single"; multiDispatch?: never })
  | (BroLockSlotRowBase & { shape: "command"; mode: "multi"; multiDispatch: CommandMultiDispatch })
  | (BroLockSlotRowBase & { shape: "query"; mode: "single"; multiDispatch?: never })
  | (BroLockSlotRowBase & { shape: "query"; mode: "multi"; multiDispatch: QueryMultiDispatch })
  | (BroLockSlotRowBase & { shape: "event"; mode: "single" | "multi"; multiDispatch?: never });

interface BroLock {
  lockVersion: 1;
  generatedAt: string;                    // RFC 3339
  coreVersion: string;                    // bootstrap-core version that ran setup
  plugins: Record<string, {               // key: fully-namespaced plugin ref
    version: string;
    origin: string;                       // registry source id or filesystem path
    trustTier: TrustTier;
    treeHash: string;                     // sha256 hex of the file-tree manifest
    manifest: { path: string; sha256: string; mode: "644" | "755" }[];
  }>;
  slots: Record<string, BroLockSlotRow>;    // key: fully-namespaced slot id
  hooks: Record<string, {                 // key: event slot id
    validate: string[];
    transform: string[];                  // total order from step 6
    observe: string[];
  }>;
  aliases: Record<string, string>;        // operator rebinding, per BRO-65
  configHashes: { global?: string; project?: string; local?: string };
  projectConfigTrusted: boolean;
  projections: Record<string, unknown>;   // namespaced child-spec outputs
}
```

For every multi command/query slot, setup copies the effective
`multiDispatch` into the slot row, including explicit `fan-out`; omission in
a multi row is therefore stale or corrupt input, never the default. Single
and event rows omit the field. `owner-targeted` is valid only on command
slots and `owner-partitioned` only on query slots; any `multiDispatch` on an
event contract or a shape-inappropriate value fails setup with
`resolve.multiDispatch_shape_mismatch`. Runtime dispatch reads this
locked value and never rederives routing law from config or plugin facts.

`projections` is the extension point by which child specs store their
setup-time outputs without breaking lockfile-only runtime: keys are
namespaced by owning spec (`"bro-68.priorityTable"`, `"bro-69.skillIndex"`,
`"bro-72.mirror"`, registry resolution metadata as `"bro-65.registries"`).
A child spec that needs runtime-visible setup output must declare its
projection key and value schema in its own spec; inventing ad-hoc top-level
lockfile fields is forbidden. Unknown projection keys are preserved verbatim
across setups.

The per-plugin `manifest` is embedded in full: the lockfile is self-contained
and runtime never needs the registry to verify integrity. **Bet:** embedding
the manifest (rather than referencing external manifest files) at some size
cost — self-containment beats compactness.

### File-tree manifest hashing

The round-3 hardening requirement — hashing only an entrypoint misses
tampered sibling files — is closed by hashing the whole tree:

- The manifest covers every regular file under the plugin root, recursively.
  Symlinks are forbidden in plugin trees; setup refuses a tree containing one
  (`plugin.symlink`). Empty directories are not represented. **Bet:** banning
  symlinks outright is simpler than hashing link targets and closes the
  escape-out-of-tree vector.
- Paths are relative POSIX-style (`/` separators, no leading `./`), must be
  valid UTF-8, and entries are sorted by byte order of the path. Paths must
  not contain `\n`, `\r`, or NUL: such a path is valid UTF-8 but breaks the
  line-based serialization's injectivity (one file could serialize as two
  lines and collide with a two-file tree). Setup refuses a tree containing
  one (`plugin.path_invalid`) — line-format canonicalization is only sound
  over a path alphabet that excludes its delimiters.
- Each entry is one line: `<sha256-hex> <mode> <path>\n`, where `mode` is
  `755` if any execute bit is set, else `644`, and the file hash is over raw
  file bytes.
- `treeHash` is the SHA-256 hex digest of the concatenation of all lines in
  sorted order. This serialization is canonical — no JSON, no whitespace
  freedom, no key ordering.

### Runtime integrity verification

Runtime reads `bro.lock` only. Before any plugin code executes, and whenever
a file is first read from a plugin tree during a session, runtime verifies:

1. The file is present in the plugin's embedded manifest. Loading a file not
   in the manifest — including a dynamically-imported sibling added after
   setup — refuses the load with `lockfile.unlisted_file`, tagged with plugin
   ref and path.
2. The file's SHA-256 matches the manifest entry. Any mismatch refuses the
   load with `lockfile.integrity_mismatch`, tagged with plugin ref and path.
   There is no fallback, no retry, and no partial load of that plugin.
3. The lockfile exists. A missing lockfile means zero plugins load
   (`lockfile.missing`, fix: `bro setup`); bootstrap-core commands including
   safe mode remain fully operational.
4. Every slot row satisfies the locked shape/mode discriminant: multi
   command/query rows carry an effective `multiDispatch` valid for their
   shape, and single/event rows carry none. A row missing the effective
   routing policy — including a pre-revision lockfile — or carrying a
   shape-inappropriate value rejects the lockfile with
   `lockfile.contract_mismatch` (fix: `bro setup`) before any plugin dispatch.
5. Config file hashes are recomputed (hashing only — never evaluating) and
   compared to `configHashes`. A mismatch means the resolution is stale:
   runtime keeps using the last locked `bro.lock` and emits one structured
   stderr warning `config.drift` (fix: `bro setup`) per invocation — it never
   fails mid-skill and never auto-runs setup. This asymmetry is deliberate:
   artifact divergence (item 2) is potential tampering and refuses load,
   while config drift is the operator's own edit on their own machine, where
   availability with a loud warning wins. The policies must not converge:
   integrity refuses, drift warns.

Verification is hash-on-read with no caching of trust across invocations:
correctness first, and no mtime/size shortcut is permitted in v1. **Bet:**
per-file hashing cost is negligible for realistic plugin trees; if
measurement disproves this, a cache is a spec amendment, not an
implementation shortcut.

Integrity verification detects tree-versus-lockfile divergence only. An
attacker who can rewrite both `bro.lock` and the plugin tree is outside this
mechanism's protection; see Open points.

## Explicit bets (working assumptions, triggers to revisit)

- `shimMajors` as an explicit contract field concretizes "shims N-1 within reason".
- `bro.lock` lives at `<repo>/.bro/bro.lock`, untracked, because it embeds local-layer hashes.
- Plugin manifests embed in the lockfile in full; self-containment beats size.
- Symlinks are banned in plugin trees rather than hash-followed.
- Hash-on-read with no trust cache is fast enough; measurement can reopen this.

## Open points

1. **Vision self-contradiction on exclusivity.** Vision §3 states normatively
   that `"exclusive"` is not a mode and `"single"` is exclusive, yet the §4
   config example writes `mode: "exclusive"` for `merge.driver`. This spec
   resolves toward the normative statement (`"single"` only) and rejects
   `"exclusive"` in config, but the vision document itself should be
   corrected or this resolution confirmed by BRO-62's author.
2. **Lockfile tamper-resistance boundary.** Both sources are silent on the
   threat model for the lockfile itself: it is unsigned local JSON, so an
   attacker with write access to `.bro/` can substitute a lockfile that blesses
   a tampered tree, and integrity verification passes. Whether v1 needs
   lockfile signing, a trust-store-pinned lockfile hash, or an explicit
   documented acceptance of the local-write-attacker boundary is undecided.
3. **Non-repository resolution context.** The sources describe config
   layering per repo but never define what resolution means outside any
   repository (global-only plugins). This spec bets on
   `~/.local/state/bro/bro.lock`; whether global-scope facades (e.g. memory,
   marketplace UX) are even meaningful without a project is undecided at
   vision level.

## Verify

- A resolver implemented from this spec alone produces byte-identical (`generatedAt` excluded)
  `bro.lock` for identical inputs, and atomically replaces the lockfile.
- Each of the seven steps has a named failure code and the spec says for each
  whether it is fatal to setup or degrades with a recorded diagnostic.
- The runtime verifier refuses entrypoint mismatch, tampered sibling file,
  dynamically loaded unlisted file, missing lockfile, a pre-revision slot row
  missing effective routing policy, and a shape-inappropriate routing policy.
  Both routing-policy defects use the specified `lockfile.contract_mismatch`
  code; hash mismatches (entrypoint or tampered sibling) use the specified
  `lockfile.integrity_mismatch` code, an unlisted file uses
  `lockfile.unlisted_file`, and a missing lockfile uses `lockfile.missing`.
  Stale config hash produces the specified `config.drift` warning
  rather than refusal.
- CI boots bootstrap-core with zero plugins green, per BRO-62 invariant 5.
- The file-tree manifest round-trips: two independent implementations hashing
  the same tree produce the same `treeHash`.
