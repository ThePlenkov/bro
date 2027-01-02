---
template: brotocol/spec@2
id: BRO-66
title: Trust tiers and artifact verification
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-66-trust-tiers.spec.md
beads: []
aliases: []
---

## Problem

Plugins are executable code installed from origins of wildly different
credibility — bro itself, a curated registry, a corporate registry, a
filesystem path, the wild marketplace, and bro's own distillation pipeline.
Agent-hooks are code execution inside every agent host; they are the
privilege the trust model exists to gate. Without a tier model, either
everything is gated to uselessness or nothing is gated at all. This spec
owns the tier model, the assignment of tiers from origins, the setup-time
enforcement steps 1–3 of the resolution algorithm (fetch/verify, tier
assignment, tier gate), the distilled quarantine path, and the signature
mechanics for `verified`. BRO-63 owns the rest of the resolution algorithm
(semver, policy, hook ordering, lockfile shape); BRO-64 owns config trust.
Those boundaries must not blur.

Source: vision revision 3 §7 plus architecture addendum, blocker-2
decision, steps 1–3.

## Design

### The six tiers

```ts
export type TrustTier =
| "core" | "verified" | "org" | "local" | "untrusted" | "distilled";
```

The tier is a fact about **origin**, assigned at setup time — never
self-declared by the plugin, never upgraded by the plugin, never inferred
at runtime. A plugin manifest field claiming a tier is ignored.

| tier | origin | what it may fill |
| --- | --- | --- |
| `core` | ships inside bro itself | everything |
| `verified` | reviewed in the official registry, hash-pinned and signature-verified | everything, including agent-hooks and core-hooks |
| `org` | private registry sources the operator explicitly added to config | everything |
| `local` | filesystem paths (`file:` origins) | everything, at the operator's own risk |
| `untrusted` | wild marketplace or explicit `--untrusted` install | command and query slots only — **never** event-shaped slots (agent-hooks, core-hooks), never host-adapter hooks |
| `distilled` | produced by the distillation pipeline (BRO-69) | nothing until human review; quarantined by exact artifact SHA-256 |

Origin-to-tier mapping is total: every resolvable origin maps to exactly
one tier, and an origin that maps to none aborts setup rather than
defaulting upward. `core` is not an installable origin — it is the tier of
code shipped in the bro binary itself; no marketplace or filesystem origin
ever resolves to `core`.

### Artifact hashing — the file-tree manifest

An artifact is never a single file in the general case. Every plugin
artifact carries a **file-tree manifest** (`sha256` over a canonical
serialization of `(relative-path, sha256(file-content))` pairs, sorted by
path, excluding the manifest file itself). Setup fetches the artifact,
computes the file-tree hash, and compares it against the registry-recorded
or install-time-recorded hash. This is the only hash that participates in
verification, quarantine keys, and the lockfile; entrypoint-only hashing is
forbidden because tampered sibling files would evade it (round-3 hardening
note, adopted). The canonical serialization is owned by BRO-63 (file-tree manifest:
`<sha256-hex> <mode> <path>\n` lines, sorted, hashed as one concatenation)
— this spec does not define a second format, and any divergence is a spec
bug to be fixed here, never in implementations.

### Enforcement step 1 — fetch and verify

`bro setup` performs, for every resolved plugin, in order:

1. Fetch the artifact from its resolved origin (registry git source,
   `file:` path, or distillation store).
2. Compute the file-tree SHA-256.
3. Compare against the pinned hash. For `verified` additionally verify the
   signature (below). Any mismatch or verification failure **aborts setup**
   — there is no partial-install fallback, because a half-verified plugin
   set is worse than none.

`core` artifacts are exempt from fetch/verify (they ship inside bro). All
other tiers — including `org`, `local`, and `untrusted` — are hash-pinned
in the lockfile; only `verified` additionally requires a signature.
Operators iterating on a `local` plugin re-run `bro setup` to re-pin; there
is no dev-mode bypass. *Bet:* the re-pin cost is acceptable friction; the
uniform "runtime verifies, mismatch refuses" rule is worth more than local
iteration convenience.

### Signature mechanics for `verified`

The official registry signs each reviewed artifact entry with an Ed25519
registry key. The signed payload is the canonical concatenation
`"<plugin-id>@<version>\n<artifact-file-tree-sha256>\n"` — the signature
binds identity, version, and content together. The registry public key
ships inside bootstrap-core; verification is offline and uses no network or
key-discovery at setup time. A `verified` artifact whose signature is
missing, malformed, or over the wrong payload aborts setup identically to a
hash mismatch. Key distribution and rotation are an open point (below);
the mechanism is fixed so that every other part of the system can be built
against it now.

### Enforcement step 2 — tier assignment

After verification, setup assigns `TrustTier` from the resolved origin
alone:

- shipped inside bro → `core`;
- official registry source with valid signature → `verified`;
- operator-configured private registry source → `org`;
- `file:` origin → `local`;
- wild marketplace, or any install explicitly flagged `--untrusted` →
  `untrusted`;
- distillation pipeline output → `distilled`.

An artifact installed with `--untrusted` is `untrusted` even if the same
bytes exist in the official registry — tier follows the install origin, not
the content. Conversely, bytes alone never grant `verified` without the
signature. The assigned tier is written into `bro.lock` per plugin.

### Enforcement step 3 — the tier gate

Before any semver or policy check, setup applies the tier gate:

1. `untrusted` attempting to fill a slot of `shape: "event"`, or
   registering any host-adapter hook → **fail setup** with structured error
   `trust.tier_denied` naming the plugin, the slot, and the required tier.
   This is a hard failure, not a disable-with-fallback: the operator asked
   for an impossible combination and must change either the plugin set or
   the trust posture.
2. `distilled` whose exact artifact SHA-256 is absent from
   `~/.local/state/bro/approved-distilled.json` → **quarantine** (below).
3. `core`, `verified`, `org`, `local` pass the gate unconditionally; their
   remaining constraints are semver and policy, owned by BRO-63.

The gate evaluates slot shape, not plugin intent: a plugin that declares
`implements` for both a query slot and an event slot is denied entirely if
`untrusted` — there is no partial activation that fills only its permitted
slots, because the artifact executes as a unit. *Bet:* all-or-nothing per
artifact is simpler to reason about than per-slot partial activation, and
splitting artifacts is the correct ecosystem pressure.

### Distilled quarantine path

Distilled artifacts are produced by bro's own pipeline and are therefore
neither wild nor reviewed — the tier exists because machine-generated code
must not silently acquire the privileges of its generator.

- The approval store is `~/.local/state/bro/approved-distilled.json`
  (mode `0600`, outside any repo), with shape
  `{ "schema": "bro.approved-distilled.v1", "approvals": { "<sha256>": { "approvedAt": "<rfc3339>", "approvedBy": "<identity>", "source": "<distillation-run-ref>" } } }`.
  The key is the exact artifact tree hash, so any re-distillation that
  changes one byte re-quarantines the artifact. The schema-tagged wrapper
  (not a bare mapping) is the owned shape — BRO-69 references this shape,
  and readers must tolerate unknown keys for forward compatibility.
- Setup with an unapproved distilled artifact does not fail: the artifact
  is recorded in `bro.lock` as **quarantined** — present, pinned, disabled
  — and setup emits one loud structured diagnostic
  `trust.distilled_quarantined` per artifact, naming the review command.
  Runtime must never load a quarantined artifact, even if the lockfile
  hash matches; the lockfile's quarantined flag is itself part of what
  runtime honors.
- Review is explicit and human: `bro distill review <sha256>` (or the
  artifact id, resolved to the hash) presents the diff against the prior
  approved version — or the full artifact for a first distillation — and
  `bro distill approve <sha256>` records approval after the operator
  confirms. Approval is per-machine, per-operator; there is no mechanism
  to approve distilled artifacts fleet-wide in v1. *Bet:* per-machine
  approval friction is acceptable because distillation is local-first.
- Non-interactive workers never approve, never prompt, and treat
  quarantined artifacts as absent; the diagnostic goes to stderr and the
  fallback implementation (or empty slot) engages per BRO-63/BRO-69.
- A distilled artifact may fill any slot once approved — the quarantine,
  not a permanent slot restriction, is the control. Approval plus tier
  `distilled` must never bypass the runtime integrity check.

### Runtime verification

Runtime reads `bro.lock` only. Before loading any artifact it recomputes
the file-tree SHA-256 on disk and compares it against the lockfile;
mismatch refuses the load with `lockfile.integrity_mismatch` and the
plugin is treated as absent (fallback engages; diagnostics per invariant
7 of BRO-62). Failure-code precedence is unified with BRO-63: a file not
present in the plugin manifest — including a sibling added after setup —
is `lockfile.unlisted_file` at any enforcement point that can determine
manifest membership; `lockfile.integrity_mismatch` covers hash mismatches
of manifest-listed files and whole-tree comparisons where membership
cannot be isolated. Conformance tests key on exactly one code per failure
class under this precedence. Runtime never re-derives tiers, never re-checks signatures —
the lockfile is the compiled record of setup-time enforcement. Signatures
are a setup-time gate; hashes are the runtime gate.

## Verify

- `bro spec lint` accepts this document.
- A test fixture per tier demonstrates the fill-matrix: `untrusted` +
  event slot fails setup with `trust.tier_denied`; `verified` + event slot
  passes given valid signature; `org`/`local` + event slot passes.
- A tampered sibling file (non-entrypoint) in a multi-file artifact is
  detected by the file-tree hash at both setup and runtime.
- A `verified` artifact with valid hash but missing/invalid signature
  aborts setup.
- An unapproved distilled artifact appears in `bro.lock` as quarantined,
  is never loaded at runtime, and becomes loadable only after
  `bro distill approve` records the exact hash.
- Re-distillation with a one-byte change re-quarantines.
- Runtime with a hash-mismatched artifact refuses load with
  `lockfile.integrity_mismatch` and never falls back to silent execution.

## Open points

1. **Registry key distribution and rotation.** The spec pins signature
   *mechanics* (Ed25519, payload shape, offline verification against a
   key shipped in bootstrap-core) but the vision sources are silent on how
   the official registry key is generated, rotated, and revoked, and
   whether multiple simultaneous keys or key hierarchies are supported.
   Rotation through bootstrap-core releases is the implied fallback but is
   not yet normative.
2. **Untrusted host-adapter surfaces.** Step 3 denies `untrusted` the
   host-adapter *hooks*; whether a host adapter has non-hook surfaces an
   `untrusted` plugin may fill (e.g. purely declarative capability
   declarations) is not resolved by the sources. Conservative reading —
   untrusted fills nothing host-adapter-shaped — is the working
   assumption but is not yet normative.
3. **Meaning of "within that environment" for `org`.** The vision grants
   `org` "everything within that environment" but never defines the
   environment boundary or whether the tier degrades outside it. This
   spec assigns `org` unconditionally by origin (tier is origin-fact, not
   context-fact); whether corporate operators need environment-scoped
   restriction of org-tier hooks is unexamined.
