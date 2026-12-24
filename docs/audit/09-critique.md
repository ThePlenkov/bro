# 09 — Independent adversarial critique of the bro architecture audit

Audit target: `ThePlenkov/bro` at `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`  
Critique date: 2026-12-13  
Reviewer posture: independent critic; this document challenges rather than polishes documents 00-08.

## 0. Executive verdict

The audit is substantially better than a marketing or inventory document: its strongest factual finding — the broken `bro fleet daemon up --rig` migration advice — is real, reproducible from source, and decision-bearing. Its caution against unmeasured reliability/cost claims is also correct. Most spot-checked citations were accurate, and the audit generally avoids inventing behavior.

It is not epistemically clean enough for the standards it sets:

1. It sometimes treats file-header contracts as executable proof. That method already produced one concrete error: `ship.ts` says only `proven` exits 0 in its header, while the implementation also exits 0 for `--dry-run`.
2. It inferred too much from the source package manifest. The 36 internal `@broject/*` dependencies are real monorepo complexity, but they are not evidence that end users install 36 npm packages; the publish path bundles and strips them.
3. It uses a long conjunction of features as a differentiation claim. Technically true is not strategically strong: gstack already covers more of the open-PR/check/unresolved-thread/measured-evidence space than the audit's bottom line implies.
4. The proposal to collapse convoy/loop/workflow semantics onto upstream Beads is mis-scoped. Beads explicitly disclaims ownership of orchestration policy; bro can reuse state primitives, but upstreaming scheduling/routing/retry semantics would contradict Beads' charter.
5. The Harbor pilot as specified does not yet measure bro's actual wedge. A containerized coding task without a review-host/PR/unresolved-thread lifecycle mostly measures generic agent execution plus hook overhead, not `act + debt` lifecycle closure.

I corrected clear factual errors in the audit markdown where correction was unambiguous. Judgment disagreements are argued here only.

---

## 1. Verification method and scope

I spot-checked **44 distinct source citation/claim clusters**, weighted toward `04-conceptual-model.md`, `05-simplification.md`, and `08-roadmap.md`, plus additional executable/external corroboration that I did not count in the 44:

- reran the narrow product-story validation under Node `v26.4.0`: `packages/cli/src/commands/contract-cli.test.ts` and `packages/cli/src/commands/onboarding.e2e.test.ts`, 254/254 tests passing;
- queried the GitHub check-run API for the audit commit: 16 completed checks were visible, 15 successful and DeepSource skipped; the audit did not use this available evidence;
- queried npm on 2026-12-13: `@broject/bro` latest/0.3.4 was published on 2026-12-08, had five external runtime dependencies, 122 files, about 8.5 MB unpacked, and published engines `>=22.18` (the audit commit is later, 2026-12-12, and its source manifest says `>=26.4`);
- cloned/read upstream Beads at `3a6b78c257c07bc19d38c363625e4e68083810e5` and gstack at `c55a9d37caa003cf673721d7f859be63b7484a20`;
- read current Harbor docs for tasks, verifier execution, artifacts, results, and ATIF.

The 44 count means a claim cluster such as “the daemon parser accepts only `--loop` and branches to drive/loop” or “the arena emits null metrics.” It is not a count of every individual line range in the audit.

No bro source file was modified. Only `docs/audit/*.md` files were edited.

---

## 2. Wrong — corrected in place

### 2.1 High: `ship` exit semantics were wrong

**Original claim (02/04):** only `proven` exits 0.

**Source reality:** `runShipCommand` exits 0 for both `proven` and `dry-run`:

- `packages/cli/src/commands/ship.ts:417-423` returns `'dry-run'` for `--dry-run` after printing the resolved stage plan and writing nothing;
- `packages/cli/src/commands/ship.ts:715-728` treats both `proven` and `dry-run` as `EXIT.ok`.

The source header at `ship.ts:1-9` says only `proven` exits 0, so this is also a case where the audit trusted a stale or incomplete source comment over implementation.

**Correction made:** `02-architecture.md` and `04-conceptual-model.md` now distinguish proof success from process success: only `proven` is evidence success; explicit `--dry-run` also exits 0 without evidence.

**Impact:** high because the audit repeatedly uses ship as an example of “unknown is never green.” The invariant survives, but the exit-code statement did not.

### 2.2 Medium: the loop lifecycle citation pointed at the wrong lines

**Original citations:** `04-conceptual-model.md` and `05-simplification.md` cited `packages/cli/src/commands/loop.ts:285-328` for the claim bead → worktree → agent → act/merge/fix → close lifecycle.

**Source reality:** the lifecycle statement is in the file header at `loop.ts:1-7`; incumbent serialization is described at `:11-13`. Lines 285-328 are interfaces/helper comments, not the cited lifecycle.

**Correction made:** both audit documents now cite `loop.ts:1-13`.

**Impact:** medium. The claim itself is plausible, but the citation was wrong and is exactly the kind of surface error an evidence-based audit cannot afford.

### 2.3 Medium: “exact duplicate” overstated the `plugins`/`clients` overlap

**Original claim:** client adapter management was an “exact duplicate” in `bro plugins` and `bro clients`.

**Source reality:** both surfaces expose overlapping list/install/uninstall adapter mutations, but `clients` is not a byte-for-byte duplicate: it composes adapter rows with manifest-client rows and refuses mutation for clients that are not adapter-managed (`packages/cli/src/commands/clients.ts:278-330`). The adapter mutation itself is shared/delegated rather than two independent identical implementations.

**Correction made:** `05-simplification.md`, `08-roadmap.md`, and `00-executive-summary.md` now call this an overlapping duplicate user affordance/surface and explicitly preserve the manifest-row distinction.

**Impact:** medium. The consolidation recommendation remains valid, but migration risk is slightly higher than “delete one exact copy.”

### 2.4 High: the packaging/dependency inference was materially incomplete

**Original implication across 00/03/07/08:** the CLI depending on 36 internal packages showed the end-user installation shape and “dependency iceberg.”

**Source/registry reality:** the 36 internal dependencies are real in the source manifest (`packages/cli/package.json:93-134`), but `scripts/pack-cli.ts:1-10` says tsdown bundles workspace `@broject/*` imports into `dist` and the publish flow strips those runtime dependency entries. `.github/workflows/publish.yml:162-174` explains why the manifest is stripped before publish. Independent npm inspection of 0.3.4 showed five external runtime dependencies, not 36 internal runtime dependencies.

The audit's underlying concern remains valid — the product is a broad monolithic feature/code/concept surface, and the published package is large — but the measure was wrong. The problem is bundle breadth, bytes, eager/optional feature exposure, conceptual cost, and maintenance surface, not a proven 36-package npm install.

**Correction made:** `00-executive-summary.md`, `03-ecosystem.md`, `07-product-story.md`, and `08-roadmap.md` now separate monorepo complexity from end-user dependency count. The roadmap success measure now targets install/runtime surface rather than source-manifest dependency entries.

**Impact:** high because A1/D5/R4 and the packaging success measure depend on the correct problem statement.

### 2.5 Low: npm version uncertainty was resolvable and is now resolved

`07-product-story.md` originally said the audit had not queried npm and therefore could not resolve whether 0.3.4 was unreleased or docs were stale. Critic verification found npm `latest`/0.3.4 was published on 2026-12-08, before the 2026-12-12 audit commit. The correct reading is: README/site text saying latest is 0.3.0 is stale, and the audit commit also contains unreleased later changes.

**Correction made:** `07-product-story.md` now states that resolution.

### 2.6 Medium: “working baseline” sometimes slipped from owner doctrine into factual voice

“Formulas are the working baseline” is owner-stated doctrine. The audit verifies that pipeline formulas and the write-ahead runner are implemented, but it did not execute them end-to-end. I corrected the strongest unqualified uses in `02-architecture.md`, `05-simplification.md`, `07-product-story.md`, and `08-roadmap.md` to say implemented/source-verified substrate or owner-designated baseline.

Uses explicitly inside “Owner-stated intent” sections were left unchanged because those are correctly labelled.

---

## 3. Unsupported or epistemically weak — flagged, not silently rewritten

### 3.1 High systemic issue: comments are often treated as behavior proof

The audit knows comments are weaker evidence — `02-architecture.md` even warns that source comments/spec references may be stale — but many “Verified As-Is” rows still cite primarily file headers:

- `loop.ts:1-44` for lifecycle behavior;
- `archive.ts:1-13` for fail-closed retention;
- `serve.ts:1-24` for loopback security;
- `ship.ts:1-9` for exit semantics;
- `hooks/run.sh` comments for fail-open behavior.

Sometimes implementation does support the comment. Sometimes it does not, as the ship dry-run correction shows. A citation to a contract comment should be labelled **declared contract**, not executable behavior, unless the implementation path or tests are also traced.

Recommended rule for any revision:

- **verified implementation:** cite the branch/write/read/exit statement;
- **verified test:** cite a test name/assertion or reproduce it;
- **declared contract:** cite the header/spec but do not call it behavior;
- **owner intent:** cite README/spec and label as intent.

### 3.2 Medium: “Verified working baseline” was stronger than the evidence

The audit did not run an end-to-end workflow. Static implementation reading is valuable, but “working” implies runtime validation. I corrected the table heading in `02-architecture.md` to “source-verified baseline machinery,” but the reader should apply the same caveat throughout 02/04.

The omission is more striking because public CI evidence existed. At review time, GitHub reported 16 completed check runs on the audit commit, with 15 successful and DeepSource skipped. That does not prove product behavior, but it was available corroboration the audit did not use.

### 3.3 Medium: owner intent occasionally becomes architectural fact

The largest remaining example is the repeated framing of formulas as the baseline. The owner doctrine is clear, and pipeline formulas exist, but the audit does not show comparative operational evidence that they are a dependable baseline in production-like use. This is not a reason to promote model routing; it is a reason to keep both claims separate:

- implemented: pipeline formulas and journals exist;
- owner doctrine: formulas are the baseline;
- unmeasured: whether they outperform or cost less than alternatives.

### 3.4 Medium: external ecosystem claims are mostly fair but not reproducibly pinned

`03-ecosystem.md` uses a snapshot date and official links, which is good. But many rows compress large/fast-moving systems into one capability judgment without version pins, exact documentation sections, or search/verification procedure. The audit is directionally careful, yet not independently reproducible enough for a document that makes removal/convergence recommendations.

The two most important external checks do support the audit's broad direction:

- Harbor is real and suitable as an isolated-task substrate;
- Beads really has formulas/molecules/gates and is evolving quickly.

However, the Beads boundary and gstack evidence substantially change the interpretation; see section 4.

---

## 4. Major disagreements

### 4.1 High: “collapse onto upstream Beads” is infeasible as written if it means orchestration semantics

The audit correctly notes that Beads owns task state, dependencies, atomic claims, memory/sync primitives, formulas, molecules, and gates. But upstream Beads' project charter explicitly says:

- “Beads should not know about orchestration layers built on top of it” (`engdocs/PROJECT_CHARTER.md:29-34` in `gastownhall/beads` at commit `3a6b78c257c07bc19d38c363625e4e68083810e5`, <https://github.com/gastownhall/beads/blob/3a6b78c257c07bc19d38c363625e4e68083810e5/engdocs/PROJECT_CHARTER.md>, verified 2026-12-12);
- “The orchestration layer owns orchestration policy: agent routing, task assignment strategy, model choice, retry plans, scheduling, workflow semantics, and cross-system coordination” (`engdocs/PROJECT_CHARTER.md:36-39`, same upstream URL).

Therefore A3/T2 need a hard split:

1. **Good reuse:** task rows, dependency DAG state, claim operations, formula/molecule storage, memory, sync, metadata, perhaps gate records.
2. **Not upstreamable without changing Beads' charter:** bro's agent spawning policy, retry plans, scheduling policy, cross-agent coordination, routing, review/act integration, and operational recovery policy.

The roadmap language “avoid maintaining parallel formulas/molecules/gates/memory semantics” is fine only if it means bro stops duplicating storage/state mechanics. It is wrong if it means Beads should absorb convoy/loop orchestration. The audit should say: **reuse Beads primitives; keep bro-specific orchestration policy small, explicit, and optional; do not expect upstream Beads to own it.**

### 4.2 High: the proposed Harbor pilot does not measure the wedge it is meant to justify

The wedge is not “an agent edits code in a container.” The wedge is lifecycle closure: task → agent → PR/review state → deterministic gate → merge → post-merge review debt. Harbor supplies isolated execution, hidden verifier upload after the agent phase, artifact collection, and optional ATIF metrics. It does not by itself provide a GitHub/GitLab-like review host, unresolved-thread lifecycle, merge events, or post-merge debt harvesting.

ATIF also does not guarantee measurement completeness: Harbor docs mark `final_metrics` optional, and agents may or may not write truthful token/cost metrics. ATIF is a schema/transport, not a measurement guarantee.

A Harbor pilot can answer useful narrow questions:

- Does hook/context injection increase latency or token use?
- Does bro context change generic coding-task success?
- Can artifacts/trajectories be collected honestly?

It cannot answer the central product question unless the harness adds at least a fixture or real review-host loop:

- open PR / merge-request state;
- checks and reviewer threads;
- unresolved versus resolved thread transitions;
- act-gated merge/refusal;
- merge completion;
- post-merge debt scan/collect/follow-up.

Without that, a positive pilot would mostly show “agents can solve benchmark tasks with bro-shaped context,” not that deterministic lifecycle closure improves reliability or cost.

### 4.3 Medium-high: gstack is underweighted in the differentiation argument

The audit does not entirely strawman gstack: it explicitly credits gstack's measured planted-bug evaluation discipline. But it still underrepresents how close gstack is to parts of bro's claimed gate/evidence space.

At the checked upstream commit, gstack's README publishes quantitative planted-bug and destructive-command results with cost multipliers and caveats (`README.md:13-19`). Its changelog describes `gstack-pr-wait` gating on checks, review-bot state, unresolved threads, merge state, and base movement (`CHANGELOG.md:5986-5994`), plus review-bot triage/history (`CHANGELOG.md:2973-2979`).

That does not erase bro's `act + debt` distinction. Bro's post-merge debt ledger and cross-host facade architecture remain different. But the strategic claim should be narrowed:

- not “portable open-PR gate + unresolved threads” broadly;
- more like “persistent post-merge review-debt ledger and deterministic cross-backend lifecycle contract.”

Otherwise bro risks benchmarking itself against a caricature rather than gstack's actual evidence discipline.

### 4.4 Medium-high: P0 daemon work conflates two very different fixes

The audit correctly identifies the `--rig` bug, but the P0 row combines:

1. stop lying to the user / reject unknown flags — a low-effort documentation/parser correction; and
2. implement a daemon rig leg with correct process ownership — part of a high-effort supervision migration.

These should not share one effort/risk ranking. If treated as one item, either the quick correctness fix is delayed by architecture, or a rushed `--rig` implementation is used to satisfy P0. Split them:

- **P0a:** change/retract warnings and make migration-critical commands reject unknown flags. Effort low, risk low.
- **C1:** design and implement daemon-owned rig semantics. Effort high, risk medium-high, after ownership design.

### 4.5 Medium: fleet delegation is directionally reasonable but not as simple as connector presence implies

A4 points to existing Herdr/Gas City connectors as evidence that delegation is feasible. Their existence proves integration seams, not semantic equivalence. The connectors still participate in bro's registry/admission/lease/cap model, and they encode nontrivial recovery/compensation behavior. External planes differ in liveness, process ownership, worktree policy, session identity, retry, and stop semantics.

The correct next step is not “delegate fleet process control” in the abstract. It is a conformance matrix:

- claim/lease behavior;
- spawn atomicity and rollback;
- liveness truth source;
- stop/idempotency;
- worktree ownership;
- session identity mapping;
- crash recovery;
- operator visibility.

Until a backend passes that matrix, bro cannot drop native runtime behavior without risking the dogfooding workflows the audit elsewhere says not to break.

### 4.6 Medium: A2 portable act/debt schema effort is probably underestimated

“Medium” is plausible for serializing today's GitHub-shaped model. It is optimistic for a stable cross-transport/cross-host contract. GitHub and GitLab differ in thread resolution semantics, check rollup, reviewer identity, bot classification, pagination/rate limits, mergeability states, and race windows. The existence of implemented GitLab facade methods helps, but schema freeze is precisely where hidden assumptions surface.

This should be Medium-High or split:

- P1a: version current GitHub-shaped read model honestly;
- P1b: conformance-test GitLab/other hosts and identify semantic loss;
- P1c: only then freeze a portable contract.

### 4.7 Medium: recursive-delegation containment effort is understated

R1 is ranked Medium. Current provenance records only immediate `delegatedBy` lineage, not a full ancestor chain. A real cycle detector needs a durable chain or transitive provenance model, migration behavior for existing registry rows, semantics for missing/spoofed environment provenance, and operator override policy. Global fleet/provider caps bound blast radius but do not detect cycles.

The right ranking is still not Very High, but Medium understates schema/design migration. Split depth budget (low-medium, easy) from ancestor-cycle detection (medium-high).

---

## 5. Missing topics the audit should have asked

### 5.1 Privacy, secrets, and retention in hook journals

`traceEntry` persists raw tool command strings and file paths into per-session hook traces (`packages/cli/src/commands/hooks.ts:1498-1542`). Commands often accidentally contain tokens, URLs with credentials, customer names, or private paths even when policy says not to put secrets in argv. The audit did not ask:

- what is redacted;
- who can read these files;
- how long they persist;
- whether users understand traces are written;
- how retention differs across shared machines/worktrees;
- whether prompt or review content can enter other journals.

This is especially important because hooks are automatic and cross-host.

**Partial evidence added in the remediation round (verified at the audit commit):** there is no redaction. `traceEntry` copies the raw `command` string, `file_path`/`path`/`files` arrays, and the tool name verbatim into the entry (`packages/cli/src/commands/hooks.ts:1498-1520`); no `redact`/`scrub`/`mask` logic exists anywhere on the hooks write path (grep across `hooks.ts` finds only the unrelated git-env scrub comment at `:609`). A credential-bearing URL or token embedded in a shell command therefore persists in the journal exactly as typed. The open questions narrow to: who can read the file (see §5.8 evidence), how long it persists, and whether users understand traces are written.

### 5.2 Prompt-injection and untrusted-content boundaries

Review threads, mailbox messages, bead text, lessons, and retrospective notes are inserted back into agent context. The audit treats deterministic context injection as a benefit but does not model it as untrusted input. Missing tests/questions:

- Can a reviewer comment instruct the agent to ignore the gate?
- Are trust boundaries delimited in emitted context?
- Are bot comments and human comments differentiated?
- Can mailbox/task-store content trigger recursive delegation or destructive actions?
- Does bro preserve host/system-prompt hierarchy or merely concatenate text?

This is central to a companion that mediates external review content.

**Partial evidence added in the remediation round:** no trust-boundary delimiter vocabulary exists on the injection path. Grepping the act/thread surfaces (`packages/cli/src/commands/act.ts`, `packages/cli/src/guard-probes.ts`) for `untrusted`, `trust boundary`, or delimiter markers finds nothing — review-thread bodies flow into agent context as plain concatenated text, and bot-authored comments are not structurally differentiated from human ones at the seam. The questions above therefore stand as verified gaps, not hypotheticals.

### 5.3 Hook latency and token overhead as a first-order cost

The audit notes perf/trace/otel surfaces but does not evaluate the cost of context hydration and guard sweeps on every prompt/tool/stop. The owner hypothesis is cost reduction; a necessary counterweight is how many tokens and milliseconds bro adds even when it does nothing. gstack publicly measures latency and cost; bro currently appears to store performance rows but lacks a product-level overhead budget in the audit.

### 5.4 Beads feature-level compatibility, not just connectivity

`packages/core/src/bd.ts` probes version/schema and read paths (`list`, `ready`) around `:425-502`. It does not appear to probe feature-level support for `mol`, `formula`, or `gate` operations that convoy reuse proposals depend on. The audit says Beads is evolving quickly but does not demand a feature compatibility matrix or degraded-mode behavior per feature. This is a significant gap in the reuse roadmap.

### 5.5 Install artifact and supply-chain shape

The audit discusses internal package count but did not inspect the actual published artifact. Critic verification found npm 0.3.4 at about 8.5 MB unpacked and 122 files, with five external runtime dependencies. Missing questions:

- install time and cache behavior under `npx`;
- whether all generated adapters/skills/formulas are required in the base tarball;
- native/transpiled artifact compatibility across Node versions;
- provenance/signing/attestation;
- dependency vulnerability/update policy;
- why published 0.3.4 metadata says Node `>=22.18` while current source says `>=26.4` (probably an unreleased floor change, but it needs explicit release management).

### 5.6 Host-version compatibility policy

The audit says host behavior is unverified, but does not propose versioned compatibility. Hosts change hook schemas quickly. There should be a matrix of supported host versions, payload fixtures, known degraded modes, and a detection/fail-open policy for unknown schema versions.

### 5.7 State corruption, migration, and concurrent-writer recovery

The write-ahead pipeline design is strong, but the audit did not test malformed/truncated journals, partial registry writes, stale locks, corrupted sqlite state, downgrade behavior, or schema migrations across versions. For a tool whose value is durable state correctness, negative-state tests matter as much as happy-path invariants.

### 5.8 Multi-user/shared-machine filesystem threat model

The audit credits loopback serve security, but does not examine the broader filesystem trust model: git-common hook state, agent registries, session sqlite, sockets, temporary files, worktrees, and archive directories on shared machines. Who can overwrite markers, inject claims, or read sensitive traces? Are permissions consistently enforced?

**Partial evidence added in the remediation round:** enforcement is split. The XDG state root is owner-only (`$XDG_STATE_HOME/bro` is `drwx------` on the audit machine), but the git-common journal directory is not: `.git/bro/` files such as `act-checks.jsonl` and `act-resolves.jsonl` are `-rw-r--r--` — world-readable on a shared machine — and the journal writes do not use the permission discipline bro already has. Correction of the first-round claim: `packages/core` DOES carry a private-file seam — `private-files.ts:90,217` pins `0o600` repair-before-write, and `leases.ts`, `spend-ledger.ts`, `wall-ledger.ts`, `dataref.ts`, `bus.ts` plus the hook cache (`hook-cache.ts`) enforce through it. But nothing on the `.git/bro/` journal write path in `packages/cli/src/commands/hooks.ts` goes through that seam, so `act-checks.jsonl`-class files stay `-rw-r--r--`. The gap is therefore narrower and cheaper than first stated: apply the existing private-file discipline to the git-common journal writes rather than invent enforcement. Review-gate state and session metadata are therefore exposed to any local user, and nothing prevents a local user from overwriting them either (group/other write depends on umask, not on bro).

### 5.9 External connector failure semantics

The facade abstraction is real, but the audit did not deeply compare connector behavior under rate limiting, pagination, partial GraphQL/REST failures, authentication expiry, or inconsistent host states. A portable contract is only as strong as its degraded-mode semantics.

### 5.10 License and provenance compatibility for reuse

The roadmap mentions license review only for the shared guard corpus. Reuse/integration proposals involving Harbor, gstack-derived ideas, Gas Town, Herdr, Detent, and other systems need license/provenance review before copying schemas, corpora, or implementation concepts.

### 5.11 Downgrade/upgrade compatibility

No audit question covers whether a newer bro can read older state and whether an older bro can safely run after a newer one writes state. This matters for `.agents/review-debt/`, fleet registry rows, session ledgers, pipeline journals, sqlite schemas, and hook markers.

---

## 6. Roadmap calibration review

| Item                        | Audit ranking          | Critic assessment                                                                                                                                                                    |
| --------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P0 daemon `--rig`           | Medium effort/risk     | Misaggregated. Warning/parser correction is low/low; implementing the rig leg is high/medium-high and belongs in C1.                                                                 |
| P0 duplicate/hidden cleanup | Low effort/risk        | Mostly right for warnings/hidden flags. Slightly understated for `clients` because manifest rows/policy must be preserved; still low.                                                |
| D5 backend matrix           | Low-Medium             | Right direction, but must include actual published artifact shape, Node-version release policy, host versions, and degraded feature matrix.                                          |
| A1 narrow kernel            | High effort/risk       | Appropriately high. However success measurement should target bytes/loaded modules/required services/latency, not the misleading internal dependency count.                          |
| A2 act/debt schema          | Medium                 | Optimistic for a truly portable cross-host contract; split GitHub-first serialization from semantic portability.                                                                     |
| A3 Beads collapse           | High effort/high risk  | Directionally right only for state primitives. Mis-scoped for orchestration policy because Beads' charter rejects that ownership.                                                    |
| A4 delegate fleet           | High effort/high risk  | Ranking is honest, but evidence basis is weaker than presented; connector presence is not conformance.                                                                               |
| R1 recursion containment    | Medium                 | Depth budget is medium-low; ancestor-cycle detection is medium-high because current provenance is immediate-parent only.                                                             |
| R3 host-hook conformance    | Medium-High            | Correct, perhaps the highest-value reliability item after deprecation correctness.                                                                                                   |
| R4 narrow install smoke     | Medium                 | Correct, but should include the real npm tarball and clean-room runtime matrix, not just workspace packaging.                                                                        |
| P1 Harbor pilot             | Medium/about five days | Five days is plausible for a harness skeleton, not for a pilot that measures act/debt lifecycle value. Add review-host fixture requirements before treating it as decision evidence. |

---

## 7. What the audit got right

These conclusions survived adversarial checking and should not be weakened:

1. **The `daemon --rig` finding is correct and important.** The warnings really point to an unimplemented spelling, and unknown flags are not strictly rejected.
2. **The grouped/flat command analysis is correct.** Group metadata exists, groups dispatch beside flat aliases, and the spec really says flat spellings are permanent/per-command rather than bulk-deprecated.
3. **The plugin/formula/rig/session collisions are real.** They are not invented nomenclature complaints.
4. **The arena is not yet evidence.** Exit-code outcome plus null token/cost/tool/act metrics is honestly reported, and paired execution refuses to fabricate results.
5. **The corpus leakage hazards are real.** Full git clones can contain future objects even when the working tree is pinned, and corpus success criteria sometimes reference the oracle PR/diff.
6. **The companion-versus-supervisor tension is real.** Bro contains both companion seams and autonomous/control-plane runtimes. Calling it purely a companion would be false.
7. **The refusal to claim measured cost/reliability benefit is correct.** The audit properly treats the owner hypothesis as unmeasured.
8. **The product-story critique is directionally correct.** The merge scene shows evidence that a merge exists, not proof that `bro act merge` caused it; the site gives broad experimental machinery too much equal weight.

---

## 8. Citation spot-check ledger — 44 clusters

Status meanings: **accurate** = citation supported the claim; **corrected** = material citation/claim error fixed; **partial** = evidence supports a narrower claim than the prose implies.

|   # | Claim/citation cluster                                                                        | Result                                                                                                         |
| --: | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
|   1 | `plugins.ts:1440-1466` group metadata and derived membership                                  | accurate                                                                                                       |
|   2 | `index.ts:36-58` grouped commands mounted beside root plugins                                 | accurate                                                                                                       |
|   3 | `specs/BRO-4-cli.spec.md:95-107` flat spellings as aliases/no bulk retirement                 | accurate                                                                                                       |
|   4 | `commands/plugins.ts:1-20` dual registry/client-adapter surface                               | accurate                                                                                                       |
|   5 | `commands/plugins.ts:1512-1565` adapter list/install/uninstall dispatch                       | accurate                                                                                                       |
|   6 | `commands/clients.ts:278-330` adapter rows plus manifest rows/refusal                         | accurate; exposed “exact duplicate” overstatement                                                              |
|   7 | `commands/clients.ts:354-424` overlapping mutation surface                                    | accurate as overlap, corrected as “exact duplicate”                                                            |
|   8 | `rig.ts:512-514` `rig watch` deprecation warning                                              | accurate                                                                                                       |
|   9 | `rig.ts:572-576` `rig install` deprecation warning                                            | accurate                                                                                                       |
|  10 | `daemon.ts:91-99` usage omits `--rig`                                                         | accurate                                                                                                       |
|  11 | `daemon.ts:960-979` parser branches on `--loop`, not strict unknown flags                     | accurate                                                                                                       |
|  12 | `daemon.ts:1043-1047` daemon run dispatches loop or drive                                     | accurate                                                                                                       |
|  13 | `drive.ts:1150-1155` drive warning                                                            | accurate                                                                                                       |
|  14 | `loop.ts:1011-1016` loop warning                                                              | accurate                                                                                                       |
|  15 | `test.ts:1-8` internal/dev test convenience                                                   | accurate                                                                                                       |
|  16 | `buildstamp.ts:1-27` stamp as advisory build machinery                                        | accurate                                                                                                       |
|  17 | `watchdog.ts:1-27` watchdog runbook/launch facts                                              | accurate                                                                                                       |
|  18 | `plugins.ts:1113-1127` telemetry alias to `hooks perf`                                        | accurate                                                                                                       |
|  19 | `plugins.ts:876-882`, `1214-1220` provider/providers distinct surfaces                        | accurate                                                                                                       |
|  20 | `notify.ts:1-28` targeted/broadcast mailbox behavior                                          | accurate                                                                                                       |
|  21 | `msg.ts:1-19` targeted session delivery/fallback                                              | accurate                                                                                                       |
|  22 | `plugins.ts:1302-1319`, `1393-1398` query convenience vs generic run                          | accurate                                                                                                       |
|  23 | `plugins.ts:1368-1375` top-level wait/mesh wait collision                                     | accurate                                                                                                       |
|  24 | `pipeline/src/formula.ts:1-8`, `134-145` pipeline formula meaning                             | accurate                                                                                                       |
|  25 | `convoy/src/types.ts:1-5` Beads formula/molecule ownership framing                            | accurate                                                                                                       |
|  26 | `router-routes/src/formula.ts:1-24`, `73-96` routing formula meaning                          | accurate                                                                                                       |
|  27 | `loop.ts:285-328` as lifecycle citation                                                       | **corrected** — wrong range; correct contract evidence is `loop.ts:1-13`                                       |
|  28 | `convoy-run.ts:8-15`, `323-399` sequential queue behavior                                     | accurate                                                                                                       |
|  29 | `delegate.ts:7-11`, `216`, `276` delegatedBy provenance                                       | accurate                                                                                                       |
|  30 | `core/src/tasks.ts:394-459` explicit claim strength                                           | accurate                                                                                                       |
|  31 | `core/src/connectors.ts:1-22`, `86-117` facade/connector capability contract                  | accurate                                                                                                       |
|  32 | `core/src/judge.ts:1-10` judge v1 shadow-only                                                 | accurate                                                                                                       |
|  33 | `brouter/src/route-decide.ts:1-24`, `115-134` route not lane/static fallback                  | accurate                                                                                                       |
|  34 | `brouter/src/decision-model.ts:1-17`, `68-100` typed judgment under enforce                   | accurate                                                                                                       |
|  35 | `ship.ts:1-9`, `715-728` “only proven exits 0”                                                | **corrected** — implementation also exits 0 for explicit dry-run                                               |
|  36 | `pipeline/src/runner.ts:1376-1395`, `1456-1461` write-ahead/no blind refire                   | accurate                                                                                                       |
|  37 | `debt/src/collect.ts:91-121` unresolved debt vs host-resolved notes                           | accurate                                                                                                       |
|  38 | `debt/src/store.ts:28-33` machine-local/git-excluded debt ledger                              | accurate                                                                                                       |
|  39 | `archive.ts:1-13`, `60-75` fail-closed archive contract                                       | partial — plausible and implemented around verdict surfaces, but audit relies heavily on declared header/usage |
|  40 | `serve.ts:1-24` loopback/token/origin protections                                             | partial — declared design plus code inspection, not an adversarial runtime test                                |
|  41 | `hooks/run.sh:1-7`, `1185-1249`, `1272` no network fallback/fail-open                         | accurate                                                                                                       |
|  42 | `hooks.ts:3176-3243` hook-event dispatch coverage                                             | accurate                                                                                                       |
|  43 | `benchmark/arena.ts:94-123` exit-status outcome and null metrics                              | accurate                                                                                                       |
|  44 | `commands/dogfood.ts:1076-1178` `--record` validation and refusal to fabricate paired results | accurate                                                                                                       |

Additional non-counted checks: package/registry counts, corpus size/oracle references, README requirements, npm metadata, GitHub check runs, Harbor docs, Beads charter, and gstack README/changelog.

---

## 9. Bottom-line advice to the audit owner

Do not discard the audit. Its core factual spine is good. But before using it as a decision document:

1. treat section 2's corrections as mandatory;
2. downgrade “verified” language wherever evidence is a comment rather than implementation/test execution;
3. rewrite A3/T2 around Beads' actual boundary;
4. redesign the measurement pilot around a review-host lifecycle, not generic coding tasks alone;
5. split quick truth-in-signposting fixes from architectural migration;
6. add privacy, prompt-injection, overhead, compatibility, and state-corruption audits before broad rollout claims.

The most important strategic correction is this: bro's moat is not “hooks + gates + unresolved threads” in general, and it cannot be “upstream Beads will own orchestration.” The defensible narrow claim is **a portable, deterministic, evidence-preserving post-review lifecycle ledger/gate over existing systems** — if, and only if, bro measures the overhead and proves the lifecycle outcomes.
