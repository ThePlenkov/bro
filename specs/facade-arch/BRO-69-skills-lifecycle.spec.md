---
template: brotocol/spec@2
id: BRO-69
title: Skills lifecycle, dormancy, and distillation
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-69-skills-lifecycle.spec.md
beads: []
aliases: []
---

## Problem

Skills are bro's agent-facing instruction programs: they may chain CLI calls,
scripts, judgment steps, and other skills. They are not thin command aliases,
and their vocabulary must stay finite and evidence-led. The lifecycle must
make four things mechanical: selection must never offer a skill whose required
capability slots are unfilled; agents must receive only one-line catalog
entries until invocation; new skills must come from observed work rather than
speculation; and distilled artifacts must remain quarantined until exact-hash
human review. All of this must obey setup-time resolution, config-as-law,
lockfile-only runtime behavior, artifact integrity, and fail-loud provenance.

## Design

### Skill artifact and registration

A skill is a versioned artifact with this logical descriptor:

```ts
interface SkillDescriptor {
  id: string;                    // namespaced, e.g. "@broject/review-act"
  version: string;               // semver
  summary: string;               // one line, at most 120 characters
  instructions: string;          // artifact-relative markdown path
  requires: { slot: string; range: string }[];
  commands?: { name: string; usage: string; executable: string; args?: string[] }[];
  lifecycle: {
    status: "curated" | "distilled" | "grandfathered";
    evidenceRefs?: string[];      // required for curated and distilled
    decisionRef?: string;         // required for grandfathered
  };
}
```

The descriptor is complete selection metadata. Catalog construction must not
read instruction bodies. Skills enter bro as static catalog contributions from
plugin artifacts implementing `skills.catalog@^1`; a distilled skill is
packaged as a minimal local catalog contribution. `requires` is activation
metadata evaluated against the locked slot table, not an implementation
dependency edge, and must not create a dependency DAG. Skills must never
register hooks or hook-like behavior. Only commands declared in `commands` are
invocable contract surface.

`curated` means maintained by a plugin author with distillation-equivalent
evidence; it is not a speculative-authorship escape hatch. Duplicate skill ids
fail setup with `skills.duplicate`, except that byte-identical contributions
of the same artifact deduplicate. An invalid descriptor disables that catalog
contribution with a tagged
`skills.invalid_descriptor` diagnostic identifying plugin, artifact hash,
skill id when present, and field error. If this makes a config-required skill
unavailable, setup fails as below.

Bet: catalog contributions are static descriptors through `skills.catalog`;
the exact data-only provider representation is an open point because BRO-63
owns slot mechanics.

### Dormancy and `bro skills`

`bro setup` classifies every cataloged skill as `active` or `dormant` after
slot resolution, trust filtering, mode validation, and implementation version
checks. A requirement is satisfied only when the slot is declared by an
installed facade, its contract version matches the skill range, and at least
one assigned implementation is active in `bro.lock` rather than disabled by
trust, semver, integrity, or policy validation. Facade presence alone is never
sufficient. An empty `active` list, disabled fallback, incompatible
implementation, or quarantined implementation is an unfilled slot for
selection.

A skill is dormant when any requirement is unsatisfied or its own artifact is
quarantined. Reasons are machine-readable:

```ts
type DormantReason =
| { code: "slot_unknown"; slot: string } |
| { code: "slot_unfilled"; slot: string } |
| { code: "slot_version_incompatible"; slot: string; range: string; actual: string } |
| { code: "implementation_inactive"; slot: string; detail: string } |
| { code: "artifact_quarantined"; artifactSha256: string }; |
```

The lockfile skill projection must contain `id`, `version`, `summary`,
`state`, `requires`, `dormantReasons`, contributing plugin identity, artifact
locator, and artifact tree hash for every cataloged skill. It must not contain
instruction bodies. Runtime and host adapters consume this projection as-is;
they must never rescan plugins, re-read config, or recompute satisfaction.
Dormancy is not a runtime health probe: failure of a filled implementation is
reported through that facade's provenance channel and does not alter dormancy
until the next setup.

Required status is operator law, never a plugin fact:

```ts
export default defineConfig({ skills: { required: ["@broject/review-act"] } });
```

Ordinary dormancy is information-level. If a required skill is absent or
dormant, setup must fail before writing a lockfile with
`skills.required_unsatisfied`, naming the skill and all reasons. Safe mode and
recovery commands must boot without evaluating this policy.

`bro skills` reads only a valid current lockfile, performs no network I/O,
and does no plugin resolution. Default output lists active skills only, sorted
by byte-wise id, as `<id>@<version> — <summary>`. `bro skills --dormant`
lists dormant skills only; every line must show id, version, all reason codes,
and enough slot or artifact detail to act without `--json`. `--json` emits
`schema: "bro.skills.v1"` plus the same lockfile projection in a `skills`
array. Text is for humans; automation must use JSON. Missing, stale, or
integrity-invalid lockfiles fail nonzero; there is no fallback scan. An empty
dormant list exits zero. Selection surfaces and host-adapter injection must
omit dormant skills. Explicit invocation of one refuses before reading
instructions, prints the reasons, and exits nonzero.

### Lazy one-line index

The agent-visible index is the active subset of the lockfile projection: one
line per skill containing only id, version, and summary. It must not contain
instruction bodies, examples, implementation details, evidence payloads, or
concatenated frontmatter. Order is deterministic for an unchanged lockfile.
Setup rejects a multiline or over-120-character summary as a descriptor error;
it must not truncate silently.

`bro skills show <id>` is the full-instruction invocation seam. It resolves
only against the active locked table, verifies the complete artifact tree hash
before exposing content, writes exactly the instruction body to stdout and
diagnostics to stderr, and refuses dormant, unknown, quarantined, or
integrity-mismatched ids. Host adapters may cache only by exact artifact hash
and must invalidate when setup rewrites the lockfile. There is no hot reload:
changed artifacts become visible only through a new setup.

Bet: 120 characters is the v1 summary budget; adjust only with host-adapter
measurements.

### Local-first telemetry

Observation is local-first. The append-only JSONL writer is
`~/.local/state/bro/skills/telemetry.jsonl`, mode `0600`. Events use:

```ts
interface SkillTelemetryEvent {
  schema: "bro.skill-telemetry.v1";
  seq: number;                    // per-file monotonic sequence
  ts: string;                     // RFC 3339
  event: "skill_invoked" | "skill_finished" | "command_observed"
| "candidate_created" | "artifact_wrapped" | "artifact_approved"; |
  sessionId?: string;
  repoKey?: string;               // keyed local hash, never a raw path
  skillId?: string; skillVersion?: string; artifactSha256?: string;
  command?: string;               // command spelling only, never argv
  outcome?: "success" | "failure" | "abandoned" | "unknown";
  durationMs?: number; evidenceRef?: string;
}
```

`repoKey` is HMAC-SHA256 keyed by the salt over the UTF-8 canonical absolute
repository path. The salt is a random 32-byte value generated once at
`~/.local/state/bro/telemetry-salt`, mode `0600`, and never exported.
Telemetry must never write raw command arguments, environment
values, prompts, file contents, model output, tokens, repository paths, or
free-form user text. Host adapters may emit `skill_finished` only for an
explicit host outcome; absence of a finish event is unknown, never failure.

`bro skills show` emits `skill_invoked` after validation succeeds; distill
stage commands emit their matching lifecycle events; every completed bro
command execution emits `command_observed` with spelling and duration; exit 0
maps to `success`, other exits to `failure`, abort/timeout to `abandoned`, and
anything else to `unknown`. Telemetry writes must not block or fail user
operations. A write failure emits one structured stderr warning
(`skills.telemetry_write_failed`) per process. Telemetry is never sent over
the network by default; export is a separate explicit operator action, and no
lifecycle operation may require connectivity.

Bet: v1 telemetry is a minimal event log rather than a metrics database;
schema depth remains an open point below.

### Distillation pipeline

Distillation is the only normative path for new skills. Legacy skills may
remain only as evidence-backed `curated` artifacts or explicitly documented
`grandfathered` artifacts; grandfathering is a migration decision, not
evidence. The four stages are inspectable local operations:
`bro skills distill observe`, `document <candidateId>`, `wrap <candidateId>`,
and `converge <artifactSha256>`. Their state lives under
`~/.local/state/bro/skills/distill/`, mode `0700`; no stage uploads evidence.

1. **observe** scans local telemetry and writes
   `candidates/<candidateId>.json`. A v1 candidate requires the same
   contiguous command sequence of length two or more in at least three
   distinct sessions within thirty days. The record contains sequence,
   sessions, window, evidence refs, outcome counts, and a deterministic id
   derived from those facts. It never writes instructions.
2. **document** writes `drafts/<candidateId>/` containing draft instructions
   and descriptor. Every operational step cites evidence or is marked
   human-added. `requires` is derived from observed facade/capability use. If
   a facade-using step's requirement cannot be determined, the draft is
   rejected; a genuinely facade-free skill may have an empty `requires` list.
   Documentation must not require a model call; model-assisted drafting is an
   optional offline operator action outside the hot path.
3. **wrap** validates one draft and writes an installable local catalog
   contribution under `quarantine/<artifactSha256>/`. It includes descriptor,
   instructions, declared command metadata, and provenance naming candidate,
   evidence refs, generation inputs, generator version, and creation time.
   Wrap computes the tree hash and assigns trust tier `distilled`; neither
   author nor pipeline can override that tier. It must not mutate config or
   activate the artifact. Before the operator configures the local artifact
   as a plugin, it is inert; if configured before approval, setup catalogs it
   as dormant/quarantined.
4. **converge** compares the wrapped artifact with active, dormant, and prior
   distilled skills and writes `reviews/<artifactSha256>/`. It must choose
   exactly one outcome — `create`, `update`, `merge`, or `reject` — preferring
   update/merge over vocabulary growth. The bundle contains outcome, target,
   unified diff, evidence refs, and vocabulary-collision result. It never
   approves or activates anything.

Bet: three sessions in thirty days is the initial evidence threshold; it is a
noise filter, not quality proof, and human review remains mandatory.

### Distilled quarantine and approval

Quarantine and approval use the exact artifact tree hash. Compute it by
rejecting symlinks and non-regular files, sorting UTF-8 relative paths
lexicographically, and hashing the concatenation of
the canonical serialization owned by BRO-63 (`<sha256-hex> <mode> <path>\n`
lines, sorted, hashed as one concatenation). The same hash is used for
approval, lockfile pinning, and runtime verification — one format, owned by
BRO-63, referenced everywhere else.

`bro setup` treats a distilled artifact whose exact tree hash is absent from
`~/.local/state/bro/approved-distilled.json` as quarantined. Such an artifact
may be indexed only as dormant with `artifact_quarantined`; its instructions,
command definitions, scripts, and assets must never be exposed to an agent or
host adapter; it must never count as an active implementation of any slot
because it is local or manually installed — setup may parse its static
descriptor solely to make the quarantine visible — and any bit-level
modification returns it to quarantine because the new hash is unapproved.

The approval file is mode `0600` and has shape
`{ "schema": "bro.approved-distilled.v1", "approvals": { "<sha256>": { "approvedAt": "<rfc3339>", "approvedBy": "<identity>", "source": "<distillation-run-ref>" } } }`
— the value shape is owned by BRO-66 (`{ approvedAt, approvedBy, source }`);
the key is the exact artifact tree hash, so re-distillation re-quarantines.
`bro skills approve <artifactSha256>` must display the converge bundle and
the diff against the prior approved version, or the empty baseline for a new
skill, then require an affirmative human prompt before writing the exact-hash
approval. Non-interactive approval is forbidden in v1. Approval does not
install, configure, or activate; the next `bro setup` still applies config,
trust, integrity, and slot satisfiability.

Runtime verifies the complete tree hash before loading content. Mismatch
refuses loading with `lockfile.integrity_mismatch`; prior approval never
bypasses verification.

Bet: `bro skills approve` is the v1 approval surface; final trust-tier UX
ownership is open because BRO-66 owns the tier model.

## Open points

1. **Catalog registration shape.** Vision §11 says skills declare dependencies
   on facades, while BRO-62 says implementations never depend on facades.
   This spec treats `requires` as activation metadata, but assumes BRO-63 will
   ratify static data-only `skills.catalog` contributions. If BRO-63 requires
   executable query providers instead, registration here must be revised.
2. **Approval UX ownership.** BRO-66 owns trust tiers and distilled
   quarantine, while this spec needs a concrete approval surface.
   `bro skills approve` is a working bet, not a cross-spec ratified command.
3. **Telemetry schema depth.** Vision §13 leaves telemetry schema details
   open. This spec fixes a minimal local-first envelope, but retention,
   export redaction conformance, richer chain identity, and host outcome
   taxonomy still need a versioned telemetry contract before broader analytics.
4. **Trust semantics for skill instructions.** BRO-66/vision §7 gate
   executable hooks explicitly, but do not state whether `untrusted` catalog
   contributions may expose instruction text to agents. Because instructions
   are prompt-injection-bearing input even when they cannot register hooks,
   the tier model must ratify whether they are allowed, annotated, or denied.
   This spec does not silently grant that privilege beyond the existing
   command/query-slot reading.

## Verify

- A declared facade with no active implementation makes dependent skills
  dormant, excludes them from default `bro skills`, and explains the unfilled
  slot in `bro skills --dormant`.
- A required dormant or missing skill fails setup with
  `skills.required_unsatisfied` before a new lockfile is written.
- The active index contains one line per skill and no instruction-body
  content; `bro skills show` verifies the artifact tree before emitting it.
- Runtime never recomputes dormancy or scans plugin/config state after setup.
- Telemetry remains local, writes no raw arguments or prompt/file content,
  and performs no network I/O by default.
- A wrapped distilled artifact is inert unless configured; when configured
  before approval it is dormant with `artifact_quarantined`, and it becomes
  eligible only after exact-hash human approval plus a subsequent setup.
- Modifying one byte anywhere in a distilled artifact changes its tree hash,
  returns it to quarantine, and makes tampered active copies fail with
  `lockfile.integrity_mismatch`.
- `converge` emits exactly one of `create`, `update`, `merge`, or `reject` and
  never approves or activates an artifact.
