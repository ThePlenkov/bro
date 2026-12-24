---
template: brotocol/spec@2
id: BRO-19
title: Spec-driven development facade
status: draft
area: sdd
owns: []
aliases:
  - bro-19g
  - bro-3kyf
  - bro-64gr
  - bro-gkbe
  - bro-xkrbk
  - bro-y1jtm
beads: []
---

# Spec-driven development facade

## BRO-1 — Brotocol: bro's native spec engine

### Problem

bro's SDD capability is wedged inside `packages/cli`: the `SpecStore`
contract lives in `@broject/core`, while the four spec connectors
(native/speckit/openspec/agent), the drift engine, the `bro spec`
verbs and the `sddConnector` hook probes all live in cli source
(~1.8k lines, ~1.4k lines of tests). The capability cannot ship
separately: another rig cannot run the engine without the whole CLI,
and a connector author cannot publish an engine without touching
`packages/cli`.

bro-y1jtm (spec `specs/sdd/bro-y1jtm.md`) elevates the model to
product specs — KEY-N identity, lifecycle, owns, conformance. That
model deserves a named, versioned home and a method around it:
today bro enforces "spec before code" but carries no decomposition
method. How an intent becomes a spec, a spec becomes work, and the
work lands back on the spec is the operator's habit, not a protocol.

The stack — methodology, format, engine, plugin, connectors — is one
product. Two names carry it:

**Write Brose. Follow the Brotocol.**

### Design

#### Identity

- **Brotocol** — the contract: the product-spec format (schema, KEY-N
  and lifecycle invariants, parent/part/requirement-anchor semantics)
  and the methodology described below. A philosophy and a schema,
  not a program.
- **Brose** — the markdown *template engine*: a template registry
  (dedicated folder), a frontmatter model, template versions, and a
  library API (`parse`/`render`/`validate`/`create`) behind a thin
  `brose` CLI (`new` + `validate`). Generic — it knows templates,
  not file trees. A `.spec.md` file is an md file that matches a
  spec template.
- **Brotocol** — the *filetree protocol*: a protocol definition
  (doc glob, index convention, id/parent fields, template refs)
  plus filetree operations over it — CRUD, search, graph build.
  Like BMAD but generic: it works on any configured filetree of
  templated docs. The **spec protocol** — `*.spec.md` docs, the
  `brotocol/spec@N` template, KEY-N ids, lifecycle — is a brotocol
  specialization; `bro spec` is its bro-facing implementation.
- **`@broject/spec`** — the bro plugin binding the engine to bro:
  `bro spec` verbs, the `sdd` config section, `sddConnector` hook
  probes, the specs facade binding.
- **Spec-engine connectors** — per-tool packages satisfying the same
  facade on foreign layouts. Brose is the default engine, never the
  only one.

`bro spec` stays the CLI noun inside bro — enforcement speaks the
resolved engine's language. Outside bro, `brose` is the tool name.

The dependency direction never inverts:

```text
@broject/spec (bro plugin: spec store, verbs, sdd config, hooks, facade)
    └── @broject/brotocol (filetree protocol: CRUD, search, graph,
                           spec specialization)
        └── @broject/brose (template engine: registry, render, parse,
                            validate, versions, `brose` bin)
```

Core's `SpecStore`/`SpecNode` (the facade interface) stay in
`@broject/core` — they are bro's plugin contract, not the spec
format's contract. What `@broject/brotocol` owns is the *protocol
and its shipped templates*; what brose owns is *template mechanics*;
what the plugin owns is *beads-aware gating*. Brose never depends
on brotocol — shipped templates reach it through registry dirs
(`templateDirs`), so the engine stays generic while the contract
supplies the template pack.

#### Methodology (the protocol)

Two decomposition axes, kept apart on purpose:

- The **spec tree** holds every durable project document, in two
  classes. *Product specs* describe what the system is; *policy
  specs* — `AGENTS.md`, `REVIEW.md`, `CONTRIBUTING.md` — describe
  how to think and work here: they explain the project, its core
  specs and its philosophy, and their first job is orientation —
  the entry points that route an agent into the spec tree. Same
  lifecycle class: persistent, owned, lintable. Policy specs keep
  their conventional paths (clients read `AGENTS.md` at the root;
  relocating them breaks the contract) and gain spec identity via
  frontmatter or a managed block — the `bro:sdd` markers y1jtm.7
  installs in REVIEW.md are the same idea. A spec is the textual
  RFC of the project; a policy doc is the constitution and the
  reader's guide, aimed at agents.
- The **bead graph** decomposes the *work*: epic → task → subtask,
  with dep edges. Transient; closes.

Cross-references are **one-directional: bead → spec**. A bead
declares its spec with `spec:` (the evidence path the gate already
reads) and may cite requirement anchors. The spec never names beads:
beads are swept and archived, specs persist — a durable document
citing ephemeral work items is rot by design. The reverse direction
(spec → open change beads) is a *derived* lookup: engines query the
task store for beads citing this spec, exactly what spec-ahead
conformance needs. Never force the two trees into a 1:1 mapping.

Phases, BMAD-mapped onto bro primitives:

1. **Intake** — an intent lands as a spec: `bro spec new` allocates a
   KEY-N id (post-y1jtm), status `draft`. No code yet.
2. **Refine** — requirements are listed inside the spec with stable
   anchors (`BRO-1#R3`); every open point is named — settle now,
   spike it, or leave it to the implementers. (BMAD refine-equivalent.)
3. **Incept** — the spec is sliced into beads: each bead cites the
   requirement anchors it covers; dep edges record order. The slice
   is reviewed before it is accepted. (BMAD incept-equivalent — the
   output is beads, not a second ticket tree.)
4. **Build** — a claimed bead needs spec evidence (the existing
   coverage gate). Spec-ahead is permissible only while a linked
   change bead is open (y1jtm conformance rule).
5. **Review** — the act gate plus lint decide conformance of the PR
   diff on two axes: code ↔ product spec AND code ↔ policy spec (a
   violated AGENTS.md rule is a defect of the same class as a
   spec-divergent behavior — REVIEW.md is already the gate's
   yardstick). `spec unchanged: <reason>` is the reviewed exception,
   not a loophole.
6. **Persist** — the bead closes; the spec stays on main, lifecycle
   moves `draft → active`. Decision history is the spec's git history
   plus optional `decisions/` parts — never another ticket-shaped
   spec series.

Enforcement axes — what is hard and what is soft:

- **Hard (facade + gate):** spec coverage (`check`), ownership lint,
  conformance verdicts, citation validity — CI-able, exit-coded.
- **Soft (prompt + guard):** methodology discipline. Refine and
  incept are nudged into context, never blocked — a guard cannot
  prove a refinement was honest.

BMAD is the methodological reference, not a component: its
initiative→epic→story vocabulary maps onto spec-tree + bead-graph,
and its pluggable ticket store has no beads backend. BMAD's
`tickets.toml` never owns status in bro — beads do. A later bridge
bead may translate BMAD output into beads; nothing else is adopted.

#### Format

The Brotocol format **is** the y1jtm native schema, adopted by
reference (not restated): KEY-N identity with max+1 allocation,
required frontmatter (`id, title, status, area, owns, aliases` —
no `beads`, see below), optional `parent` / `superseded-by`, parts
as subfiles referenced `KEY-N/part`, lifecycle
`draft|active|deprecated|removed`, and no archival on bead closure.

Layout refines y1jtm's to one marker:

- **A spec is any `*.spec.md` file.** Flat spec:
  `<KEY-N>-<slug>.spec.md`. Dir spec: `<KEY-N>-<slug>/` whose index
  is `<KEY-N>-<slug>.spec.md` (repeated-name index, BMAD-style).
- A legacy flat file named `foo.spec.md` re-reads as id `foo`
  (the marker strips as a unit), not `foo.spec`. Old scaffolds never
  wrote the suffix, but an older spec could still carry id
  `foo.spec` — such a file now resolves to id `foo`. Before
  upgrading, grep for `*.spec.md` files whose stripped id already
  exists in the tree and rename the legacy one to
  `foo.spec.spec.md`; the collision is a filename fix, not an engine
  change.
- `spec.md` / `README.md` remain accepted legacy indexes; inside a
  dir spec, other `.md` files are *parts*, not specs — the strict
  part-vs-child rule lands with the y1jtm migration (today's engine
  still counts nested `.md` as children for compatibility).
- Finding for y1jtm: its `<dir>/spec.md` index is ambiguous with
  parts; the `.spec.md` suffix is the unambiguous marker.

#### Templates

A `.spec.md` is a brose document declaring its template:

```yaml
---
template: brotocol/spec@2
id: BRO-1
title: …
status: draft
---
```

- **Template = frontmatter schema + section structure + version.**
  The `spec` template ships from `@broject/brotocol` (it IS the
  contract); `policy`/`review` templates follow for the policy class.
- **`brose validate`** checks a doc against its declared template's
  version — fields/types, required sections, anchors. `bro spec lint`
  is validate + tree invariants.
- **Versions.** Templates are `name@version`; a doc pins the version
  it implements. Bumping the template flags implementors as
  template-drifted until re-validated or migrated (`brose` re-render
  assist; y1jtm.6 migration is the spec@1→spec@2 case).
- **Registry.** Project templates live in `.brose/templates/`
  (override by `name@version`); shipped templates come from
  `@broject/brotocol`. Scaffold (`bro spec new`) renders the resolved
  template — `scaffoldBody` in today's connector is the hand-written
  `spec@0` this replaces.
- **Parse/render contract.** `parse(file)` returns `{ frontmatter,
  sectionTree }` — markdown-it's token stream gives heading tokens
  with `map` line ranges (fences and inline `#` handled correctly,
  unlike a heading regex), enough for section structure and
  splice-preserving edits: spec docs must stay byte-stable where
  untouched, a full-doc serializer churns git diffs — and
  markdown-it has none, which suits us (md→tokens only). `render`
  is string template interpolation — an SDK op, not a CLI op.
  Library surface: `parse`/`render`/`validate`/`create`; the `brose`
  bin exposes only `new` + `validate`. A *template* is a
  declarative document schema — `{ frontmatter: zodSchema,
  sections: SectionSpec[] }` — the ProseMirror-schema idea without
  the editor toolkit. Decision: **markdown-it, no ProseMirror** —
  PM's doc model serves WYSIWYG editing (selections, marks), its
  markdown adapter wraps markdown-it anyway, and serialize-the-doc
  loses frontmatter, HTML-comment managed blocks and byte fidelity.
  A spec *editor* UI could adopt PM later — editor concerns are a
  different package.

Additions this spec makes normative:

- **Schema deviations recorded for y1jtm reconciliation.** This spec
  deliberately departs from y1jtm's drafted field list in two places
  and records them so the validator/scaffold/lint contract can be
  amended in y1jtm rather than silently drifted: `beads:` is
  prohibited (below) and `template:` is added (its required-vs-latest
  semantics stay an open question until y1jtm's schema absorbs it).
- **No `beads:` in spec frontmatter.** Divergence from y1jtm's
  required-fields list: a spec must never cite ephemeral work items —
  the change-link lives only on the bead (`spec:`), and engines
  invert it. Findings for y1jtm to fold back: drop `beads` from the
  required schema; "linked change beads" is a task-store query, not
  stored metadata.
- **Requirement anchors.** `## Requirements` items carry stable
  anchors `R<n>` cited as `KEY-N#R<n>` from beads and from other
  specs — the link between the two trees.
- **Policy specs.** Durable orientation documents (`AGENTS.md`,
  `REVIEW.md`) join the tree as spec nodes at their conventional
  paths — identity via frontmatter or a managed block, `area:
  policy`, no `owns` requirement. Their normative content is
  two-fold: *explain* (the project, its core specs, its philosophy)
  and *bind* (rules the review gate can check) — a policy spec
  that names no core specs is incomplete, same class of defect as
  a product spec owning nothing it should.
- **Emulation log** as a spec part: `KEY-N-<slug>/emulation.md`
  records spec-emulation runs (skill spec-emulation), turning into
  golden cases for the real engine.

Open question, explicitly not normative: `requires:` — cross-spec
requirement edges. Defer to a post-y1jtm schema extension rather than
invent syntax here.

#### Packaging

| package | role | deps |
| ------- | ---- | ---- |
| `@broject/brotocol` | the filetree protocol: protocol config (doc glob, index convention, field names), CRUD/search/graph ops over a configured tree, and the spec specialization (spec templates `spec@N`…, KEY-N/lifecycle invariants as validators over brose docs) | `node:*`, zod, `@broject/brose` |
| `@broject/brose` | the template engine: template folder/registry, `parse`/`render`/`validate` library API over frontmatter+sections, `name@version` resolution, `brose` bin (`new\|validate`). Generic — usable standalone with no bro | `node:*`, markdown-it, zod. **No `@broject/*` deps** |
| `@broject/spec` | bro plugin + spec store: `bro spec` verbs, `sdd` section, `sddConnector`, index/tree/resolve/scope/drift on top of brose, bead-coverage `check`, specs-facade connector | `@broject/core`, `brose`, `@broject/brotocol` |
| `@broject/openspec` | specs-facade connector for `openspec/` layout (moves from cli) | core |
| `@broject/speckit` | same for `.specify/` | core |
| `@broject/spec-kitty` | future — spec-kitty holds specs + plans + work packages; evaluate whether its lane state is a spec or a task concern | core |
| — (bmad) | no package: methodology reference; optional bridge bead translates BMAD output to beads | — |

Why the template-engine split earns its package: `brose validate`
works in any repo with md docs — specs are just the first template
pack. The template seam is also how repos customize: a
`.brose/templates/` folder overrides the shipped spec template by
`name@version`, and a doc pins the template it implements via
`template:` frontmatter. A doc lagging its template is *template
drift* — a third drift axis beside code drift and spec-ahead.

Facade resolution is unchanged: `connectors.specs` pin → remote →
matchDir → registry order. The plugin registers the brose-backed
connector under `brose` (`native` and `brotocol` remain aliases).
Engine-connector packages load via config `plugins[]`; the BroPlugin
contract today requires a command (`name`+`summary`+`run`), so a
connector-only export needs the contract to admit connectors-only
plugins.

#### Extraction plan (incepted slice)

Implementation beads under `bro-bntld`; pure moves first:

1. Engine → `packages/brose` — the markdown template engine:
   frontmatter parsing (the YAML/frontmatter helpers move here),
   markdown-it token-stream section model, template registry +
   `name@version` resolution, `parse`/`render`/`validate`/`create`
   library API, `brose` bin (`new|validate`). No `@broject/*` deps.
2. Protocol → `packages/brotocol` — the filetree protocol:
   protocol config, CRUD/search/graph ops over a configured tree,
   and the spec specialization (spec templates + KEY-N/lifecycle
   invariants); grows into y1jtm's zod schema.
3. Plugin+store → `packages/spec` — index/tree/resolve/scope/drift
   over brose docs; `bro spec` verbs + `sddConnector` either move
   here or stay in cli adapting it (decide with 2; precedent favors
   cli-keeps-commands). `SpecStore` stays in core.
4. `@broject/openspec` connector package.
5. `@broject/speckit` connector package.
6. Methodology — `skills/sdd` rewritten around the protocol + docs.
   Split into child spec BRO-2 (policy-spec identity on agent docs +
   the skill rewrite); `skills/sdd/` owns moves with it.
7. `bro spec new` KEY-N allocation — blocked on bro-y1jtm landing the
   format (its .2/.5 children).
8. Connector-only plugin shape — blocks standalone connector
   publishing.

Stack order: 1 → 2 → 3 → {4, 5} → 6; 7 waits on bro-y1jtm; 8 gates
the external publishing path.

#### Relationship to bro-y1jtm

bro-y1jtm designs the model Brotocol adopts; this spec names and
packages it — a complement, not a rival. y1jtm's implementation
children land in the extracted package. If y1jtm is superseded,
Brotocol's format section falls back to today's bead-spec
conventions; the decoupling stands either way.

### Requirements

- **R1** — `bro spec` surface unchanged: verbs, `sdd` section, facade
  semantics and hook probes keep working through the move; a pure
  refactor verified by existing tests.
- **R2** — `brose` usable standalone: `npx @broject/brose validate
  <file>` works in a repo with no bro install and no beads; the
  engine imports only `node:*`, `markdown-it` and `zod`.
- **R3** — the specs facade admits third-party engines:
  openspec/speckit connectors ship as their own packages, resolve via
  config plugins or builtin registration, precedence preserved.
- **R4** — the methodology is one document: intake / refine / incept /
  build / review / persist defined against beads + spec tree,
  BMAD-mapped, with an explicit hard/soft enforcement split.
- **R5** — legacy spec material migrates: bead-spec records, sverka
  `NN-slug`, speckit and openspec readers live in their connector
  packages per y1jtm.6 — foreign layouts are connector concerns,
  never engine internals.
- **R6** — beads cite spec anchors `KEY-N` / `KEY-N#R<n>` via `spec:`:
  coverage shows in `bro spec check`; engines derive spec → bead
  lookups from the task store (format-level; post-y1jtm).

### Open questions

- Does `bro spec` stay in cli (every package today leaves commands
  there) or does `@broject/spec` own the plugin wholesale?
- Connector-only `BroPlugin`: `isPlugin` requires `run` — admit
  connectors-only exports or give each engine package a trivial
  `bro <engine> info` command?
- `requires:` cross-spec edges — post-y1jtm schema extension.
- spec-kitty spans both axes (specs AND work packages) — its connector
  may need a tasks-facade side too.
- How much of `bro spec check`/`drift` is bead-aware (plugin) vs
  pure-spec (brose): coverage over beads stays in the plugin; drift
  over git history is pure and lives in brose.
- Policy-spec mechanics: does a fixed-path doc carry frontmatter
  (not every client tolerates frontmatter in AGENTS.md) or a
  `bro:sdd`-style managed identity block; and whether `area: policy`
  vs a separate `kind:` field classifies it.
- Template registry layout: `.brose/templates/` vs `sdd.dir/
  _templates/`; and whether template drift blocks lint or reports
  advisory-only.
- Does `template:` belong in the required frontmatter (every spec
  declares its template) or is absence = `spec@latest`?

### Verify

- Emulation log: `specs/sdd/BRO-1-brotocol/emulation.md` — runs that
  become golden cases for the real engine (allocation, scaffold,
  coverage, lint, tree-with-parts).
- This PR, real tool: `bro spec check bro-bntld` → `link` (the
  `spec:` evidence path in the bead description); `bro spec tree`
  shows `BRO-1-brotocol` as a spec node under `sdd`.
- Post-extraction: `npm run build && npm run typecheck && npm test`
  unchanged; contract tests over all connectors; `bro doctor` /
  `bro spec init` detection identical.
- Epic acceptance: `npx -y @broject/bro` in a bare repo resolves
  `brotocol` as the specs engine; a repo with
  `plugins: ["@broject/openspec"]` resolves openspec;
  `bro spec check|tree|drift` output identical to pre-move.

### Changelog

- 2026-11-12 — Migrated `template:` to `brotocol/spec@2` and adopted
  the mandatory Changelog section (AGT-1's spec-format ruling);
  content unchanged.
<!-- markdownlint-disable -->


<!-- bro:migrated-content -->

<!-- Migrated source: specs/sdd/BRO-1-brotocol/BRO-2-policy-specs/emulation.md; preserved verbatim. -->

## Emulation log: BRO-2 policy specs (agent docs + sdd skill)

Spec: `specs/sdd/BRO-1-brotocol/BRO-2-policy-specs/BRO-2-policy-specs.spec.md`.
Stage: **mixed** — engine ops run real (`brose`, `brotocol`, current
`bro spec`); policy-doc tree membership is emulated until
`@broject/spec` lands. Parent: BRO-1.

### Run 1: scaffold — `brose new` (real)

- Command: `brose new --template brotocol/spec@1 --templates-dir
  packages/brotocol/templates --out specs/sdd/BRO-1-brotocol/
  BRO-2-policy-specs/BRO-2-policy-specs.spec.md --set id=BRO-2 …`
- Expected: dir spec nested under BRO-1's dir; template sections
  rendered.
- Actual: scaffold written; sections Problem/Design/Requirements/
  Verify rendered from `brotocol/spec@1`.
- **Finding (brose UX)**: `--template <ref>` does not pin the
  `template:` frontmatter field itself — `new` failed with
  `missing required field: template` until `--set
  template=brotocol/spec@1` was passed redundantly. The ref the user
  already declared should be written into the doc. → bead candidate
  for `@broject/brose`.
- Golden case: `brose new --template X` output always validates
  against X without extra `--set`.
- **Resolved (bro-bntld.4, [#1033](https://github.com/ThePlenkov/bro/pull/1033))**:
  root cause was the shipped templates declaring `template:` as a
  `required` field — engine provenance masquerading as author data.
  Dropped from `fields:` in `brotocol/spec@1` and `spec@1`; `create()`
  still pins `name@version` last. Re-verified: `brose new` without
  `--set template=` creates a doc that validates clean.

### Run 2: validate — `brose validate` (real)

- `brose validate` on `BRO-1-brotocol.spec.md` and this spec against
  `brotocol/spec@1` → both exit 0, no diagnostics.
- Golden case: a spec doc declaring `template: brotocol/spec@1`
  with all required fields + sections validates clean.

### Run 3: tree — `bro spec tree` (real, repo CLI build)

- Invocation: `node packages/cli/dist/index.js spec tree` (the
  repo's own build — the globally installed `bro` 0.3.0 predates
  `.spec.md` discovery and shows neither BRO spec; merged ≠ live).
- Actual:
  - `BRO-1-brotocol` shows as dir spec under `sdd`, with
    `emulation.md` counted as a child spec (known compat behavior —
    part-vs-child strictness lands with y1jtm).
  - `BRO-2-policy-specs` initially rendered at **root**, not under
    BRO-1: `parent: BRO-1` frontmatter named the spec's logical id,
    but today's connector derives node ids from **path names**
    (`BRO-1-brotocol` dir → id `BRO-1-brotocol`), so `BRO-1` dangled.
- **Fix applied**: `parent:` dropped — positional nesting inside
  `BRO-1-brotocol/` already supplies the edge; explicit `parent:`
  returns when the engine resolves frontmatter `id:` (post
  `@broject/spec`).
- **Finding (identity gap, known)**: today's tree id is
  path-derived (`BRO-1-brotocol`), while the spec's frontmatter
  declares `id: BRO-1`. KEY-N frontmatter identity is the BRO-1
  contract; path-derived ids are compat. → already tracked by the
  y1jtm/BRO-1 migration scope; restated here as the reason
  `parent: KEY-N` cannot be used yet.
- Golden case: post-`@broject/spec`, `bro spec tree` shows
  `BRO-2` nested under `BRO-1` via resolved frontmatter ids.

### Run 4: coverage — `bro spec check` (real)

- `bro spec check bro-bntld.2 bro-bntld.3` → both `link` — the beads'
  `spec:` declarations count even though the spec file is unmerged
  (declaration outranks discovery; resolution is drift's audit).
- Golden case: bead → spec citation works the day the bead is
  written, before the spec lands.

### Run 5: policy docs in `tree()` (emulated)

- Spec reference: BRO-2 Design — identity region after title,
  `area: policy`, `core:` non-empty.
- Input: AGENTS.md/REVIEW.md/CONTRIBUTING.md with `bro:sdd` identity
  blocks (ids BRO-3/BRO-4/BRO-5).
- Expected by spec: `tree()` returns three `area: policy` roots
  alongside product specs; `parent:` none (they are roots); each
  `core:` list resolves to real spec ids.
- Actual: **impossible today** — `specProtocol`'s doc glob is
  `*.spec.md`; fixed-path `.md` docs are invisible. Emulated by hand:
  identity blocks are inert text; nothing breaks.
- Gap → finding for `@broject/spec`: protocol needs a fixed-path
  policy-doc class (or the plugin maps conventional paths onto
  protocol docs). Not implemented here by design.
- Golden case: `bro spec show BRO-4` renders REVIEW.md's identity +
  gate regions; `core:` entries resolve.

### Run 6: explain+bind lint (emulated)

- Spec reference: BRO-2 R1 — `core:` non-empty, resolves to real ids.
- Actual: hand-check at implementation time — each block's `core:`
  must name specs that exist in the tree (BRO-1, BRO-2, and the
  legacy `specs/sdd/*.md` specs where relevant). A policy doc naming
  no core specs is incomplete.
- Golden case: lint flags a policy block with empty/dangling `core:`.

<!-- Migrated source: specs/sdd/BRO-1-brotocol/emulation.md; preserved verbatim. -->

## Emulation log: Brotocol / Brose (y1jtm product-spec model)

Spec: `specs/sdd/BRO-1-brotocol/BRO-1-brotocol.spec.md`; schema contract emulated
from `specs/sdd/bro-y1jtm.md` (KEY-N, frontmatter, parts). Stage:
**manual**. The emulated tools are the future `brose` engine surface
and the post-y1jtm `bro spec` behavior; today's real CLI stands in
wherever it already implements the contract.

### Run 1: allocation — `brose new` (emulated KEY-N allocation)

- Spec reference: y1jtm "Allocate `max + 1` over allocated numbers on
  main"; `sdd.key` derives deterministically from the repo name.
- Input: main @ `f2e9d280`, `sdd.dir=specs`, repo name `bro`.
- Expected by spec: scan allocated KEY-N on main → none → `BRO-1`;
  persist derived key to `sdd.key` on first allocation.
- Actual: no `*[A-Z]+-N*` files and no `id:` frontmatter anywhere on
  main → allocated **BRO-1**, slug `brotocol` →
  `specs/sdd/BRO-1-brotocol/BRO-1-brotocol.spec.md`.
- Gap found: today's `sdd` config section only parses `{mode, dir}` —
  `sdd.key` written by the emulated allocation would be silently
  ignored by the real parser until y1jtm lands. Proposed wording:
  "sdd.key is allocated by the engine; config parsers tolerate the
  unknown key before the section schema learns it."
- Golden case: allocation on an empty KEY-N repo yields `KEY-1`;
  next allocation yields `KEY-2`.

### Run 2: scaffold — dir spec nested under an area dir

- Spec reference: y1jtm layout `<KEY-N>-<slug>.md` or
  `<KEY-N>-<slug>/spec.md` "under `sdd.dir`"; child spec carries
  `parent: KEY-N`. BRO-1 refines: dir index is `<dirname>.spec.md`.
- Input: id `BRO-1`, intended parent = the sdd product spec
  (`specs/sdd/spec.md` — a legacy spec with no KEY-N).
- Expected by spec: file under `sdd.dir`, `parent:` naming a KEY-N.
- Actual: placed at `specs/sdd/BRO-1-brotocol/BRO-1-brotocol.spec.md`
  — nested under the sdd area dir, renamed after adopting the
  `.spec.md` marker. `parent:` omitted: the parent spec predates the
  KEY-N migration and has no id to name; position supplies the tree
  edge today.
- Gap found: y1jtm does not say whether topic dirs (`specs/sdd/`)
  survive migration as non-spec ancestors, or whether `area`
  frontmatter replaces directory grouping. Proposed wording: "topic
  dirs remain; they are transparent containers — `area` classifies,
  directories only organize."
- Gap found (resolved by the `.spec.md` marker): y1jtm's `spec.md`
  index is ambiguous with parts — a dir spec's `emulation.md` indexed
  as a *child spec* under today's engine. `*.spec.md` = spec, other
  `.md` = part is the mechanical rule.
- Golden case: `parent:` must reference a resolvable KEY-N; a
  pre-migration parent resolves by position until migrated.

### Run 3: coverage — `bro spec check` (real tool, not emulated)

- Invocation: `bro spec check bro-bntld`
- Spec reference: evidence precedence — declared `spec:` link
  outranks discovered files.
- Expected by spec: `link` verdict (bead description carries
  `spec: specs/sdd/BRO-1-brotocol/BRO-1-brotocol.spec.md`).
- Actual: `bro-bntld  link  Brotocol: extract bro's spec engine — …`
  — exit 0.
- Friction: none. The `spec:` evidence path is the bridge between the
  bead graph and the spec tree while discovery still keys on bead ids.

### Run 4: tree — `bro spec tree` (real tool, partially emulated)

- Invocation: `bro spec tree`
- Spec reference: the spec tree nests children under dir specs.
- Expected by spec: `BRO-1-brotocol` resolves as a spec node under
  `sdd`.
- Actual:

  ```text
  sdd  specs/sdd/spec.md
    BRO-1-brotocol  specs/sdd/BRO-1-brotocol/BRO-1-brotocol.spec.md
      emulation  specs/sdd/BRO-1-brotocol/emulation.md
    bro-19g  specs/sdd/bro-19g.md
    …
  ```

  (`emulation` still renders as a child — today's compat rule counts
  any nested `.md`; post-migration it's a *part* since it's not
  `.spec.md`.)
- Note: today's walker labels the node by directory name
  (`BRO-1-brotocol`), not by the frontmatter `id:` field — cosmetic;
  post-y1jtm resolution keys on the `KEY-N-` prefix.
- Engine support shipped in this PR: `<dirname>.spec.md` is a dir
  index (preferred over `spec.md`/`README.md`), `*.spec.md` strips
  its suffix into the id, scaffold writes `<id>.spec.md`.

### Run 5: lint — emulated schema check over spec.md

- Spec reference: y1jtm required frontmatter `id, title, status,
  area, owns, beads, aliases`; unknown keys fail loud; refs validated.
- Check performed by hand:
  - fields: `id, title, status, area, owns, aliases` present, no
    unknown keys — pass
  - `status: draft` ∈ `draft|active|deprecated|removed` — pass
  - `beads:` **absent** — spec files never cite ephemeral work items
    (bead → spec edge only; see spec's format section). Deviation
    from y1jtm's required list, filed as a finding below.
  - `owns:` — all five paths exist on main — pass; overlaps the
    legacy `specs/sdd/spec.md` "Owns" prose section, but that file
    has no frontmatter owner — no duplicate-owner error
  - `aliases: []` — legal (empty arrays allowed)
  - `parent:` absent — legal for a position-nested node
- Result: schema-valid under y1jtm rules modulo the `beads` finding.
- Finding for y1jtm: required `beads:` puts archived/dead references
  in a durable artifact; "linked change beads" should be a task-store
  query, not stored metadata.
- Golden cases: unknown frontmatter key → loud failure; `status`
  outside enum → failure; `beads:` key present → warn "spec must not
  cite ephemeral work items" (or hard error once y1jtm drops it).
- Recorded schema deviations vs y1jtm (its schema rejects
  unconfigured keys — the hand-check cannot pass under y1jtm rules
  with only the `beads` deviation): `beads:` prohibited, `template:`
  added (doc → template pin; not in y1jtm's field list).

### Run 6: validate — `brose validate` (emulated template check)

- Spec reference: Templates — a `.spec.md` declares
  `template: brotocol/spec@1`; validate checks the declared version's
  schema + sections.
- Input: this spec file.
- Expected by spec: pass (frontmatter fields present, required
  sections Problem/Design/Requirements/Verify present).
- Actual: pass by hand-check — `template:` now declared in
  frontmatter, all required fields/sections present.
- Friction: `emulation.md` itself is a part — under the strict rule
  it carries no `template:` and validates as part-of-spec, not as a
  spec doc. Confirms the part-vs-child split needs the `.spec.md`
  marker (a part must never be forced through the spec template).
- Golden cases: missing `template:` → error or `spec@latest`
  (open question); pinned `spec@1` validated against `spec@2` →
  template-drift report; `.md` non-spec file → skipped, never
  validated.

### Real replay — `@broject/brose` + `@broject/brotocol` (2026-…, PR stacked)

The emulated commands now exist. Replays against real binaries:

- **Run 1/6 — scaffold + validate:**
  `brose new --template brotocol/spec@1 --set template=brotocol/spec@1
  --set id=BRO-2 --set title="Demo spec" --out /tmp/brose-new-demo.spec.md
  --templates-dir packages/brotocol/templates`
  produced a frontmatter-complete spec doc; `brose validate` on it →
  clean exit 0. `brose validate` on THIS spec file
  (`BRO-1-brotocol.spec.md`, pins `brotocol/spec@1`, same
  `--templates-dir`) → clean exit 0.
  The bare `brose` bin resolves templates only from `--templates-dir`
  and `<cwd>/.brose/templates/`; the shipped `brotocol/spec@N` dir is
  wired in by `specProtocol`'s `templateDirs` on the API side, so the
  CLI replay passes it explicitly.
  Note: the spec template requires the doc to declare its own
  `template:` — `new` without `--set template=…` fails
  `missing required field: template`, as designed.
- **Run 2/4 — tree + parts:** `tree(specProtocol({dir:'specs'}))`
  renders the real tree — `BRO-1` nested under `sdd`, and
  `emulation.md` is NOT a node: the strict parts rule holds on the
  real store (this file is a part, matching the spec's intent).
  Legacy `spec.md`/`README.md` indexes still resolve as docs via
  `indexAliases`.
- **Graduated:** Runs 1, 2, 4, 5, 6 now have real implementations
  (`brose new`/`validate`, `brotocol scan/graph/tree/lint`). Run 3
  (`check`) remains the bro connector's bead-coverage role — plugin
  land, per the spec's layering.

### Graduation notes

- Stage: manual → scripted. Run 3 and 4 already run against the real
  CLI — the bridge parts are real dogfooding, not emulation.
- When `packages/brose` lands: replay Runs 1, 2, 5 as tests —
  allocation, scaffold-under-area-dir, and lint fixtures as written.
- Open question logged to spec: whether `emulation.md` (a part
  subfile) should be indexed as a child spec by today's walker —
  post-y1jtm it's a *part*, not a spec.

### Real replay — `@broject/spec` connector (2026-11-12, PR #1031)

The plugin layer landed: `specConnector` (name `brose`) registers ahead
of `native` and serves this repo's own `specs/` tree — a live hybrid
of KEY-N protocol docs and ~340 legacy bead specs.

- **tree:** `bro spec tree` (worktree cli) renders `sdd` → `BRO-1` →
  `BRO-2` from frontmatter `id:`s — the path-derived legacy ids
  (`BRO-1-brotocol`) are gone — while every `bro-*.md` bead spec still
  resolves through the merged legacy index. `emulation.md` parts show
  as legacy child specs re-parented by the orphan fixup, matching
  native's view. No dangling-parent diagnostics.
- **check:** `bro spec check bro-bntld.2|.3|.5` → `link` (unchanged —
  the `spec:` link path never touched the connector).
- **drift:** `bro spec drift` → 248 stale rows; `scope()` reads
  `owns:`/`scope:` frontmatter on protocol docs and `specScope()` on
  legacy files.
- **new:** `bro spec new bro-zztest` wrote `specs/bro-zztest.spec.md`
  rendered from `brotocol/spec@1` (`template:`/`id:`/`status:`
  frontmatter, Problem/Design/Requirements/Verify sections) — the
  first spec scaffolded by the engine, not `scaffoldBody`.
- **init:** scratch repo with a `.spec.md` doc → `spec init` detects
  `brose` and writes `connectors.specs: "brose"`; legacy-only and
  tool-layout repos detect `native`/`speckit`/`openspec` as before.
- **Finding (closed in-plugin):** `specTemplateDir` derives from
  brotocol's `import.meta.url` — inside the bundled cli that URL lands
  in cli's dist, so `create` saw `unknown template`. The connector
  resolves `@broject/brotocol` through `createRequire` and prepends
  the real `templates/` dir; `specTemplateDir` stays as fallback.
- **Finding (tooling):** nx's per-project cache does not see
  `@broject/*` source changes through the bundle — a dependency rebuild
  can leave `cli/dist` stale (`--skip-nx-cache` on `@broject/bro:build`
  is the local workaround; CI builds fresh).

### Real replay — agent hooks through opencode (2026-11-12, PR #1031)

`opencode run --model opencode-go/beam-free` against the worktree plugin
(`.opencode/plugins/bro` → checkout-local `packages/cli/dist`):

- **session-start:** the model quoted the injected line verbatim —
  `SDD (gate): spec before code — *.spec.md docs on the Brotocol spec
  protocol (KEY-N ids, template: brotocol/spec@N), policy specs carry
  bro:sdd identity regions, or a spec: link in the bead …` — the
  `brose` connector's `policy()`, not native's. Mode came from
  `bro.config.local.json` `modes.default: code` (gitignored; sdd hooks
  serve plan/code only — a bare opencode session resolves `observe`
  and stays silent by design).
- **Finding (harness):** renaming the global plugin dir to
  `plugins/bro.disabled` does NOT disable it — opencode loads every
  `plugins/*/index.*`, so the stale copy kept firing and its PATH
  `bro` (0.3.0, pre-brose) injected the old policy alongside the new
  one. Moving it outside `plugins/` entirely is the real off switch.
- **Finding (packaging, fixed):** the published cli bundles
  `@broject/spec` (tsdown `noExternal`), so `require.resolve(
  '@broject/brotocol')` finds nothing at runtime — `bro spec new`
  would fail `unknown template` outside a checkout. The bundle now
  emits `packages/brotocol/templates/` as `dist/templates/` assets
  and the connector probes `<dist>/templates` first.
- **Finding (detection order, fixed):** with `brose` registered first,
  a bare repo fell back to it — `spec init` said `native` while the
  facade served `brose`, and brose's scaffold refuses absent parents
  where native writes the frontmatter edge. `native.matchDir` now
  defers on `hasSpecDoc`, `brose` registers after the tool connectors,
  and `warnIfAmbiguous` treats a layout claim like a remote claim.
  Verified matrix: bare→native, legacy `*.md`→native, `*.spec.md`→
  brose, `.specify/`→speckit — with zero ambiguity warnings.
- **Review-hardening (same PR):** `specScope()` reads `owns:` before
  `scope:` (drift audit of protocol specs); `specDirAbs` realpaths the
  deepest existing ancestor so an in-checkout symlink cannot smuggle
  `sdd.dir` writes outside the root; `hasSpec` requires a non-empty
  doc (zero-byte `.spec.md` is a stub, matching `hasSpecFile`);
  `scope()` no longer borrows a same-id legacy file's scope; dir-doc
  containment uses the platform separator.

### Run 7: stop gate — `bro hooks stop` with armed claim (real)

- Setup: transient bead `bro-3k283` (in_progress, no spec — `spec
  check` → MISSING), `BRO_BEAD_ID` env pin, `.task` marker
  `sddgate-probe-1.task` in the common hooks dir, `sdd.mode=gate`,
  `modes.default=code`.
- `bro hooks stop` → `{"decision":"block","reason":"bro: claimed
  beads open: bro-3k283 … — close (bd close <id>) or release the
  claim before stopping"}` — the gate FIRED, but with the tasks
  connector's reason, not SDD's.
- Direct probe of `sddConnector.hooks().stopGate(ctx)` (real beads
  store + marker + brose resolution) → correct contribution:
  `{aspect:'task', block:'bro: SDD — claimed beads without a spec:
  bro-3k283 … — write a spec for "bro-3k283" (`bro spec new
  bro-3k283`), add a spec: link, or label 'trivial'}`.
- **Finding (arbitration, → bro-3bgbs):** `stopGateOutcome` returns
  on the first armed block in aspect order; the tasks connector's
  own-claims block shares aspect `task` and identical preconditions,
  so it always wins and `takeStopGateBlock` (keyed by aspect) demotes
  the SDD block to a hint on every stop — the spec-first reason is
  unreachable through the emit path. Session-start/promptSubmit
  nudges still carry the signal; the gate-mode stop block needs
  same-aspect concatenation or its own aspect.

### Run 8: prompt submit — dedup nudge (real)

- Setup: transient claimed bead with no `spec:` link, `sdd.mode=gate`,
  `modes.default=code`, fresh session (no prior nudge stamp).
- First `bro hooks prompt` (session/prompt payload) → nudge emitted
  once: `SDD: claimed beads without a spec: <bead> … — write a spec
  (bro spec new), add a spec: link, or label 'trivial'` — the
  `brose` connector's remedy text.
- Repeat submit with the same missing set → silent (dedup stamp
  holds); the nudge re-arms only when the claimed-without-spec set
  changes. Probe bead closed afterwards; marker/stamp residue
  cleaned from the common hooks dir.
- All three SDD hook surfaces now verified live: sessionStart
  (Run 6 replay), promptSubmit (this run), stopGate (Run 7 — block
  carries claims + SDD reasons concatenated after the same-aspect
  arbitration fix, bro-3bgbs / PR #1035).

<!-- Migrated source: specs/sdd/bro-19g.md; preserved verbatim. -->

## bro-19g — SDD enforcement: spec-first policy via connector hooks

### Problem — bro-19g — SDD enforcement: spec-first policy via connector hooks

Agents (and humans) jump from a claimed bead straight to code. The
reasoning that should survive — what and why before how — ends up in a
chat transcript or nowhere. bro already owns the channel that reaches
every agent session: connector hook probes inject `additionalContext`
at session start / prompt submit and gate Stop. SDD ("spec-driven
development": every claimed bead has a written spec before code) is
exactly the kind of policy that channel exists to carry — but nothing
emits it today, so the rule lives or dies by whoever wrote the prompt.

### Design — bro-19g — SDD enforcement: spec-first policy via connector hooks

Spec = an artifact that survives code review, not a bead field:

- `specs/<bead-id>.md` in the repo (non-empty), or
- a `spec:` link in the bead description (external doc).

Exempt by nature: beads typed `chore` or `molecule` (ship-beads are
convoy scaffolding, not design work) or labeled `trivial` (no design
mass) or `debt` (a harvested finding carries its own evidence) — the
gate measures design, not bookkeeping.

Policy surface — a new `sdd` capability, plugin-shaped:

- `bro.config.json` section `sdd`: `{ "mode": "off"|"remind"|"gate",
  "dir": "specs" }`. `off` is the default — opt-in per repo. The config
  is committed, so the policy applies to every agent in the repo, not
  just whoever enabled it locally.
- `sddConnector` (cli package, `workConnector` pattern — the command
  owns its connector). Probes self-gate on `loadBroConfig().sdd.mode`,
  so registration is unconditional and cost is zero where disabled.
  - `sessionStart` — the policy line, plus each of *this session's*
    claimed beads missing a spec (via `sessionTaskClaims` — foreign
    claims are never my business, same rule as `parallelWork`).
  - `promptSubmit` — the missing-spec nudge while any own claim lacks
    a spec; silent otherwise.
  - `stopGate` — mode `gate` contributes a block under aspect `task`
    (armed by `bd --claim` / `bro work enter`); mode `remind` emits the
    same state as passive context. One block, then Stop passes —
    gates, not loops.
- `bro spec check [id…]` — coverage report over `in_progress` beads
  (or the given ids): `spec|link|exempt|MISSING`. Exit 1 on any
  MISSING — CI-able.
- `bro spec new <id>` — scaffold `specs/<id>.md` from the bead title.
  Refuses to overwrite.

### Plan

- [ ] `sddSection` in core `config.ts` (`{mode, dir}`, default off/specs)
- [ ] export `sessionTaskClaims` from connectors.ts
- [ ] `commands/spec.ts`: spec detection, `check`/`new`, `sddConnector`
- [ ] register connector + `spec` plugin (`configKey: 'sdd'`)
- [ ] `skills/sdd/SKILL.md`; repo `bro.config.json` → `sdd.mode: "gate"`;
      this file is its own first spec
- [ ] tests: detection states, probe gating, check exit codes

<!-- Migrated source: specs/sdd/bro-3kyf.md; preserved verbatim. -->

## bro-3kyf — spec tree dogfood

### Problem — bro-3kyf — spec tree dogfood

The `parent:` tree mechanics shipped in bro-gkbe but bro itself had no
spec-of-specs: 18 flat bead specs, no root, no capability layer.

### Design — bro-3kyf — spec tree dogfood

`specs/project.md` is the root (capability map + filetree); seven
capability dir specs (`<cap>/spec.md`) own package paths; leaf bead
specs nest inside their capability dir — position is the edge. Capability ids are plain names —
the spec dir is not bead-id-only.

### Plan — bro-3kyf — spec tree dogfood

- [x] root + 7 capability specs with real ownership filetrees
- [x] leaf specs nested in capability dirs — position is the parent edge
- [x] `bro spec tree` renders the hierarchy (verified live)

<!-- Migrated source: specs/sdd/bro-64gr.md; preserved verbatim. -->

## bro-64gr — dir specs: the spec tree IS the filetree

### Problem — bro-64gr — dir specs: the spec tree IS the filetree

Spec trees were parent-pointer only: flat `specs/<id>.md` files with
`parent:` frontmatter. The tree existed in metadata, not on disk — a
spec could not be a folder of files (design.md, api.md, fixtures), and
the hierarchy was invisible to `ls`, grep, and reviewers browsing the
repo.

### Design — bro-64gr — dir specs: the spec tree IS the filetree

Native spec resolution is positional:

- A spec for `id` is `specs/<id>.md` **or** `specs/<id>/` — a directory
  whose index is `spec.md` (preferred) or `README.md`.
- Any spec-bearing entry nested inside a dir spec inherits its parent
  by position: `specs/sdd/bro-19g.md` → parent `sdd`;
  `specs/sdd/facade/spec.md` → id `facade`, parent `sdd`.
- `parent:` frontmatter still wins when present — a spec may keep a
  flat file and point at its parent (or override positional).
- `hasSpec(id)` resolves the id anywhere in the tree, not just at
  `<id>.md`; `spec new <id> --parent <p>` scaffolds inside `<p>/` when
  the parent is a dir spec.
- Non-index `.md` files in a dir spec are children; a subdir without an
  index does not become a node, but nested specs under it attach to the
  nearest spec-bearing ancestor.

Dogfood: bro's own specs/ reorganized — capability specs became
`<cap>/spec.md`, leaf bead specs moved into their capability folder,
`parent:` frontmatter dropped where position carries it.

### Plan — bro-64gr — dir specs: the spec tree IS the filetree

- [x] reorganize specs/ → `specs/<cap>/spec.md` + `specs/<cap>/<id>.md`
- [x] this spec lives positionally at `specs/sdd/bro-64gr.md`
- [x] native connector: recursive index, positional parents, dir hasSpec
- [x] `spec new --parent` writes inside dir specs (+ same-id collision refuse)
- [x] tests: dir spec detection, nested parents, frontmatter override
- [x] sdd SKILL.md documents the dir convention

<!-- Migrated source: specs/sdd/bro-gkbe.md; preserved verbatim. -->

## bro-gkbe — bro spec facade: spec tree + SDD tool connectors + init

### Problem — bro-gkbe — bro spec facade: spec tree + SDD tool connectors + init

`bro spec` today is a flat per-bead check (`specs/<id>.md` or a `spec:`
link) gated by `sdd.mode`. Two gaps:

1. Specs are leaf-only — there is no spec-of-specs. An epic's design
   mass should decompose into feature/capability specs, mirroring the
   bead tree it governs, and the tool should render and audit that tree.
2. The policy only knows bro's native `specs/` shape. A project running
   speckit (`.specify/`), openspec (`openspec/`), or no tool at all gets
   no enforcement in its own conventions — yet SDD should follow the
   project's setup, not impose ours.

### Design — bro-gkbe — bro spec facade: spec tree + SDD tool connectors + init

**Facade.** New `specs` facade on `FacadeMap`; the serving connector is
picked by detection (`connectors.spec` in bro.config.json overrides):

| Connector | Detection | spec shape |
| --------- | --------- | ---------- |
| `native` | `sdd.dir` exists or nothing else | `<dir>/<bead-id>.md`, `parent:` frontmatter |
| `speckit` | `.specify/` present | `specs/<NNN>-<slug>/spec.md` per feature; bead maps via `spec:` link only |
| `openspec` | `openspec/` present | `openspec/changes/<id>/proposal.md` during work, `openspec/specs/` for shipped capability |
| `agent` | explicit `connectors.spec: agent` or fallback | no files — connector's probes carry policy text only |

Every connector answers: `hasSpec(id)`, `scaffold(id, {parent})` (or a
remediation line when the tool owns file creation), `policyLine()`,
`tree()` for `bro spec tree`. Hooks keep owning arming — sddConnector's
probes delegate to the resolved spec connector, so the nudge speaks the
project's own tool language.

**Tree.** Native specs gain optional `parent: <bead-id>` frontmatter;
`spec new --parent <id>` sets it. `bro spec tree` renders the hierarchy
(spec-of-specs at the root, leaves under parents, MISSING entries for
claimed beads with no spec). The spec file stays a committed artifact —
beads are intent-to-change and die; specs are what the project now is.

**Bootstrap.** `bro spec init` detects an existing tool and writes the
matching `connectors.spec` + `sdd.mode: remind`; on a bare repo it
scaffolds `specs/` + a root spec-of-specs and sets `mode: remind` —
SDD without any prior configuration.

### Plan — bro-gkbe — bro spec facade: spec tree + SDD tool connectors + init

- [ ] `specs` facade + connectors (native, speckit, openspec, agent) with dir detection
- [ ] `bro spec tree` + `spec new --parent` (native)
- [ ] `bro spec init` bootstrap
- [ ] sddConnector probes delegate to resolved connector (policy text per tool)
- [ ] tests: detection, tree render, init scaffold, gate delegation
- [ ] e2e: `devin -p` sessions — repo with plugin+sdd:gate vs bare — evidence report

<!-- Migrated source: specs/sdd/bro-xkrbk.md; preserved verbatim. -->

## bro-xkrbk — spec check evidence precedence is declared-over-discovered

### Problem — bro-xkrbk — spec check evidence precedence is declared-over-discovered

A bead carrying both an on-disk spec (`<sdd.dir>/<id>.md`) and a `spec:`
link in its description reports verdict `link` from `bro spec check` —
which evidence wins, and whether uncommitted files count, was
undocumented (dogfood df-core-workflow-mv6ldgld-2c9d: the runner wrote
both and could not tell which satisfied the gate).

### Design — bro-xkrbk — spec check evidence precedence is declared-over-discovered

`specState` order is the contract:

1. `exempt` — chore / molecule / `trivial` / `debt` are never judged.
2. `link` — a declared `spec:` link is the bead's own statement of
   where its spec lives, so it outranks convention-based discovery.
   `bro spec drift` honors the same rule: the declared target is the
   audited file, never silently substituted by the tree pick. `check`
   counts the declaration itself — it does not resolve the target.
3. `spec` — the serving connector's `hasSpec` discovery.
4. `missing`.

Coverage reads the working tree: an uncommitted spec file counts for
`check` — the spec rides the feature branch, so an uncommitted file is
already evidence. `drift` is freshness, not coverage: it dates only
commits on the ref, so the same uncommitted spec is `unverifiable`
there.

### Plan — bro-xkrbk — spec check evidence precedence is declared-over-discovered

- [x] document the order in spec.ts (docstring, specState, usage)
- [x] document it in skills/sdd and site docs
- [x] pin it in spec.test.ts

<!-- Migrated source: specs/sdd/bro-y1jtm.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: sdd -->

## bro-y1jtm — bro spec: product specs facade — KEY-N ids, lifecycle, conformance gate

### Problem — bro-y1jtm — bro spec: product specs facade — KEY-N ids, lifecycle, conformance gate

A spec is the textual representation of the product, not a ticket or a
completed change record. Code must conform to it; divergence in either
direction is a defect. Beads track changes; a PR decides which side is
wrong and changes the spec and code together. bro must provide this SDD
workflow to any repository, not just encode bro's own conventions.

The supplied audit baseline shows the current model failing that purpose:
approximately 290 spec Markdown files are mostly per-bead change records;
none has a status field. `bro spec drift --all` reports 209/293 STALE
because any later commit in scope counts as drift, producing noise rather
than conformance evidence. `bro spec check --all` finds 198 beads without
specs, while only 16 beads have `spec_id`. These are audit observations,
not counts promised to remain constant. `specs/README.md` calls a spec a
"decision record", contradicting the SDD skill and `SpecStore` description
of specs as "what the project now is".

The existing facade in `packages/core/src/specs.ts` supplies `hasSpec`,
optional scaffold/scope, remedy, policy and tree. Native, speckit, openspec
and agent connectors live in `packages/cli/src/spec-connectors.ts`.
The native index currently treats Markdown children as specs and identifies
them by bead/file names. Those mechanics must evolve without moving tool
knowledge into core or forcing other tools to adopt the native format.

### Design — bro-y1jtm — bro spec: product specs facade — KEY-N ids, lifecycle, conformance gate

#### Product model and identity

- Specs persist through bead closure. Stored status is only product
  lifecycle: `draft | active | deprecated | removed`. Never archive a spec
  because implementation finished. It leaves the live tree only when the
  feature is removed: record `removed` in git before deleting its files;
  history retains the identity, aliases and removal. Deprecation is not
  removal; a deprecated feature still has a live spec and ownership.
- Changes are beads linked to a product spec; one spec may outlive many
  beads. Decision history is the spec's git history plus optional
  `decisions/NNN-*.md` subfiles, not another ticket-shaped spec series.
- Human IDs are Jira-shaped `KEY-N`, e.g. `BRO-12`. `sdd.key` configures
  the key; default is a deterministic uppercase repo-name-derived key,
  normalized to letters/digits starting with a letter. Empty/invalid
  derivations require explicit config. IDs use positive decimal numbers;
  compare parsed numbers, never lexical ordering. A derived key is not
  re-derived forever: on first allocation it is persisted to project
  config (`sdd.key`), so a later repository rename keeps the existing
  namespace instead of forking one product's identities across two keys.
- Allocate `max + 1` over allocated numbers on main, including removed
  identities in history, and account for new local allocations in the
  same batch. No distributed allocator: product specs are few. CI compares
  against current main and enforces uniqueness; competing branches that
  allocate the same number must renumber before landing. A green check at
  PR open is not proof at merge time: the gate re-validates uniqueness
  against the landing-time main revision (pre-merge re-run or merge
  queue), and a collision found there blocks landing until the branch
  renumbers. Never reuse a removed number or an alias for a different
  product. Allocation and removed-identity discovery require complete
  history — a shallow checkout omits earlier allocations and deletions,
  so the operation fails explicitly on `is-shallow-repository` with a
  `git fetch --unshallow` remediation rather than silently reusing a
  number whose removal it cannot see.
- Native layout is `<KEY-N>-<slug>.md` or
  `<KEY-N>-<slug>/spec.md` under `sdd.dir`. Slug is cosmetic: resolve by
  the exact `KEY-N-` prefix, with frontmatter ID agreement, not a guessed
  slug. Duplicate flat/dir IDs or ambiguous aliases are named errors.
- A child spec has its own number and `parent: KEY-N`. A part has no ID
  or lifecycle of its own: it is a subfile referenced as `BRO-12/cache`.
  Own bead/lifecycle means child spec; splitting text means part. Directory
  placement alone does not turn every Markdown subfile into a child.
- `aliases` retain old bead IDs. `spec bro-xxxx` citations keep resolving
  after consolidation, including when several old records map to one
  product spec. Cross-spec alias collisions fail validation.

#### Facade contract — bro-y1jtm.1

`SpecStore` owns tool-neutral contracts only: `resolve(id|alias)` (including
part references), lifecycle-aware `list`, `owns`, `lint`, conformance
inputs and migration-source enumeration, alongside compatible existing
methods during transition. Connectors declare capabilities and implement
what their tool can represent; an absent capability yields an explicit
unsupported/unavailable result and remediation, not a crash or fabricated
passing result. Empty supported results are distinct from unsupported.

Commands and gates consume that contract; they never branch on a concrete
tool name. Native, speckit, openspec and agent remain connectors; other
tools, including superpowers/ADR workflows, can supply connectors without
changing core. Formats, schemas, tool commands and migration readers stay
in the connector layer. Facade-level identity/lifecycle are normalized
views, not a requirement to rewrite an external tool's storage. Capability
gaps are reported in audits so a missing ownership/conformance provider
cannot silently make a strict CI gate green.

#### Native schema and template — bro-y1jtm.2

Use zod v4 as the native schema's single source; export JSON Schema through
`z.toJSONSchema` and render the scaffold/template from that schema and
section configuration, not a second handwritten field contract.

Required native frontmatter: `id`, `title`, `status`, `area`,
`owns: [pathspecs]`, `beads: [...]`, `aliases: [legacy bead ids]`.
Optional: `parent`, `superseded-by`. IDs and references are validated;
arrays may be empty where appropriate (e.g. draft with no implementation),
but cannot weaken source coverage. Default required body sections are
Problem / Design / Verify. Required sections and subfile roles (including
decision records) are configurable; project schema extensions can add
validated fields. Unknown unconfigured keys and invalid types fail loud.
Exported schema, generated template, lint and project extensions must agree.

#### Lint and CI — bro-y1jtm.3

`bro spec lint` checks frontmatter, configured sections/roles, parent and
supersession validity, live `KEY-N`/part references, aliases and unique
numbers. A historical removed target is reported as removed rather than
silently accepted as a live normative reference. Parent/supersession
cycles and dangling references fail with file/field diagnostics.

`owns` uses repo-relative pathspecs evaluated over the configured source
inventory: every source file must have exactly one owning product spec;
zero owners or overlapping ownership is an error. Tests, generated and
vendored paths are explicitly classified/configured, never silently
dropped. Parts inherit their spec's ownership; parent and child specs
must partition source ownership rather than both claim the same paths.

Against the PR's base/head diff, a behavior change in owned code requires
the owning spec (or the relevant part) to change in the same diff. An
explicit `spec unchanged: <reason>` statement permits a reviewed
refactor/no-behavior fix, not an unreviewed behavioral exception. Include
added, renamed and deleted paths and ownership changes; inspect base and
head owners so a PR cannot evade the gate by deleting/changing `owns`.
The deterministic lint flags untouched specs; semantic review decides
behavior and the validity of exceptions. Mere spec whitespace edits are
not conformance evidence. CI runs lint with explicit base/head and PR
context; report findings distinctly from unsupported capabilities or
missing inputs, and fail a strict audit when required checks are unknown.
Wire this into bro CI during implementation, not in this design-only change.

#### Conformance — bro-y1jtm.4

Replace commit-recency drift with computed, evidence-backed conformance:
`conformant | spec-ahead | code-ahead`. A spec-ahead product is permissible
while an open linked change bead explicitly covers the missing behavior;
without that bead it is a defect. Code-ahead is always a defect. If both
directions occur, show both findings; never let an open bead excuse
unspecified shipped behavior. A PR must decide which side is wrong and
fix the other, not automatically prefer code or prose.

Inputs include resolved spec/parts, ownership, diff, linked change beads,
verification results and semantic review evidence tied to revisions.
Checks cannot prove all prose semantics: unavailable/stale evidence is an
explicit unknown assessment, not a fourth product lifecycle value or
`conformant` by default. Timestamps and later commits are not divergence.
Compatibility for `drift`/`check` reports the transition and maps to the
new assessments where supported; it must not retain STALE as the verdict.

#### Status, list and show — bro-y1jtm.5

`bro spec status [KEY-N]`, `bro spec list`, and `bro spec show <KEY-N>`
resolve IDs, aliases and parts through the facade. Status/list display
separate axes: stored lifecycle; computed conformance with evidence or
unknown; readiness from linked bead states; reachability (who cites it).
Readiness does not close/remove a spec; zero citations does not archive it.
Provide stable JSON output, explain unavailable connector capabilities and
missing bead backends, and distinguish no links from inaccessible links.
Removed identities remain discoverable from git history without pretending
their deleted files or references are live; where history is incomplete
(shallow checkout) status/list report the discovery as unavailable rather
than silently omitting removed identities.

#### Migration — bro-y1jtm.6

`bro spec migrate` consolidates existing material into product specs,
including bro's bead-specs, sverka's `NN-slug/spec.md`, speckit, openspec
and other connector-provided sources. Inventory sources and references;
produce a reviewable dry-run mapping of source → product/part, IDs,
aliases, bead links and ownership. Consolidation is a semantic decision,
not filename renaming: preserve normative requirements and surface
contradictions for review. No automatic loss of unreferenced requirements.

Apply only an approved mapping against the same source revisions, refuse
dirty/conflicting paths, write targets and aliases, update citations where
needed, validate coverage/references, then delete old source files in the
same git change. Re-verify the checked revision immediately before each
delete — a source edited between review and apply aborts that delete for
a fresh review instead of silently discarding the user's newer changes.
Git keeps provenance; no new archive or duplicate live source of truth.
Stage application safely for retry/rollback on failure; never delete
originals before successful target validation. Re-running a completed
migration is a no-op. Native output is available but external tools may
retain their own format when their connector supports the model.

#### Review initialization — bro-y1jtm.7

`bro spec init` retains connector detection/config bootstrap and
installs/updates one managed `<!-- BEGIN bro:sdd -->` /
`<!-- END bro:sdd -->` block in the project's REVIEW.md. Preserve all
unmanaged policy; repeated init is idempotent. Missing REVIEW.md is created;
duplicate/unbalanced markers fail with remediation, never overwrite prose.
The write compares the file against the snapshot the managed-block plan
was computed from: REVIEW.md changed between read and write aborts the
update for a fresh pass rather than clobbering unmanaged edits made in
between.
The block enforces the gate now recorded in bro's REVIEW.md: missing spec
touch and either divergence direction are critical, unowned code and
contradictory specs major. Owns-based checks activate when metadata exists;
until then use legacy Owns/scope sections for review, reporting incomplete
coverage rather than pretending the new linter is already implemented.

#### Adoption — bro-y1jtm.8 and bro-y1jtm.9

`.8` consolidates bro specs by product area, updates README/skill policy,
preserves legacy citations and enables ownership/conformance gates. This
design is intentionally written in today's bead convention; it migrates
to its own `BRO-N` identity under `.8`, retaining `bro-y1jtm` as an alias.
`.9` adopts the feature in sverka through a later `bro request`, not edits
to that foreign repository here. The epic remains incomplete until bro
and sverka both run the facade with published evidence.

Dependency order: `.1 → .2 → .3 → .4 → .5 → .6`; `.7` needs `.1/.3`;
`.8` needs `.3/.4/.5/.6/.7`; `.9` needs `.8`. These are implementation
beads, not nine new product specs. This change ships only design/review
policy and the bead graph; no code, CI config, migration or foreign request.

### Verify — bro-y1jtm — bro spec: product specs facade — KEY-N ids, lifecycle, conformance gate

- Contract tests cover all existing connectors and capability-limited
  connectors: unsupported is graceful but cannot produce false conformance.
- Native schema/template/JSON Schema agree; fixtures cover lifecycle,
  configurable sections/roles/extensions, empty lists, malformed IDs,
  duplicate numbers across branches/main/history, aliases, cosmetic slug
  renames, parent cycles, child vs part references and removed identities.
- Lint fixtures cover full/empty source inventories, uncovered/overlapping
  paths, base/head ownership changes, code additions/renames/deletions,
  valid no-behavior exceptions, bogus exceptions and broken live citations.
- Conformance fixtures cover both divergence directions, open/closed/missing
  beads, missing evidence, harmless later commits and spec-touch-only
  changes. Lifecycle never stores conformance/readiness/reachability.
- Migration fixtures for each source format cover dry-run, consolidation,
  citations/aliases, unchanged source revisions, conflicts, interrupted
  application, safe retry, deletion only after validation and idempotence.
- Init fixtures cover absent REVIEW.md, existing unmanaged prose, one-block
  updates, repeated runs and malformed markers. Review severities match
  the installed gate in both legacy and owns-based repositories.
- Implementation runs the repository's existing `npm run build`,
  `npm run typecheck`, `npm test` plus its documented lint/contract checks;
  focused tests live beside `specs.ts`, `spec-connectors.ts` and spec commands.
- Acceptance evidence from both bro and sverka includes migration mapping,
  live KEY-N specs, preserved legacy references, source ownership lint,
  multi-axis status/list/show and an actual reviewed behavior-changing diff
  that demonstrates the conformance gate. A bro-only rollout is not done.
- This docs-only design is checked with `node scripts/check-docs.ts`,
  `git diff --check` and the repository pre-commit hook before commit.

<!-- Migrated source: specs/sdd/spec.md; preserved verbatim. -->

<!-- Migrated source metadata: parent: project -->

## sdd — spec-driven development policy + specs facade

### Scope

`sdd.mode` (off|remind|gate) policy, the `specs` facade over the
project's own SDD tool (native specs/, speckit, openspec, agent),
`bro spec check|new|tree|init`, and the sddConnector hook probes that
nudge and gate on own-claims.

### Owns

```text
packages/core/src/specs.ts            SpecStore facade contract
packages/cli/src/spec-connectors.ts   native/speckit/openspec/agent
packages/cli/src/commands/spec.ts     commands + sddConnector
skills/sdd/
```
