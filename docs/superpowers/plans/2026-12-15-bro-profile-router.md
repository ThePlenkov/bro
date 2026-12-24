# bro-7yv — /bro profile-driven semantic router Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/bro <prompt>` becomes a routing prompt — the agent adopts a composable bro profile (new `bro profile` command, injectable per config layer) and routes by intent to the attached bro skills.

**Architecture:** A `profile` config section (personality + behavior string fragments) parsed by a `ConfigSection` in the CLI package; a `bro profile` command composes core default ⊕ global ⊕ project ⊕ local layers and prints text or `--json`; `skills/bro/SKILL.md` is rewritten as the canonical routing prompt (profile adoption → exact-name fast path → intent routing → in-character fallback).

**Tech Stack:** TypeScript (node:test via `tsx --test`), bro's plugin registry (`definePlugin`), generated schema/docs/plugins pipelines.

**Spec:** `specs/bro-7yv.spec.md`

## Global Constraints

- Work in a linked worktree: `bro work enter bro-7yv` first; finish with `bro work leave` and `bd close bro-7yv`.
- Never hand-edit generated files: `packages/cli/schemas/bro.config.schema.json`, `commands/bro.md`, `plugins/*/bro/skills/**` come from generators.
- Biome formatting; cognitive complexity ≤15; fail loudly on config errors.
- The top-level `personality` enum (`PERSONALITIES = terse|mentor|sarcastic` in `packages/core/src/config.ts:63`) is a _different_, existing mechanism for spawn behavior — do not wire it to `profile.personality` and do not change it.
- The embedded fallback profile in the skill stays short (skill is inlined into client context on every `/bro`).

## Review Focus

1. **Restated rule across layers** — the same rule in project and local: local's wording must win, project's must not survive beside it. Test in Task 2.
2. **No `profile` section anywhere** — output is exactly the core default, exit 0. Test in Task 2.
3. **Malformed fragment** (number/object instead of string) — loud error naming the layer and file, not a silent skip. Test in Task 2.
4. **Outside a repo** (no project/local layers) — `bro profile` still prints core + global. Test in Task 2.
5. **Empty/whitespace-only fragment strings** — dropped after trim, never rendered as blank rules. Test in Task 1.

---

### Task 1: `profileSection` config section + core default profile

**Files:**

- Create: `packages/cli/src/commands/profile-config.ts`
- Test: `packages/cli/src/commands/profile-config.test.ts`

**Interfaces:**

- Consumes: `ConfigSection` type and `js` schema helpers from `@broject/core` (pattern: `packages/learn/src/config.ts:25` — parser function + `.jsonSchema` assignment).
- Produces:
  - `CORE_PROFILE: { personality: string[]; behavior: string[] }` — the core default wording (spec §The design, item 1; final wording is the builder's, must cover: concise, evidence-first, PR references as links, never performatively agreeable / ambient state is context not block / probe lessons before re-investigating / gate before claiming done / drill invariants on descent / fail loudly on project errors / never hand-edit generated code).
  - `profileSection: ConfigSection<{ personality: string[]; behavior: string[] }>` — `undefined` → `{ personality: [], behavior: [] }`; `string` → single-element array; `string[]` → as-is; empty/whitespace-only entries dropped after trim; non-string entries throw `Error` naming the field.
  - `ProfileFragments` type — `{ personality: string[]; behavior: string[] }` (exported from `profile-config.ts`, reused by Task 2).
  - `profileSection.jsonSchema` — object with optional `personality` and `behavior`, each `oneOf: [{type: 'string'}, {type: 'array', items: {type: 'string'}}]`.

- [ ] **Step 1: Write the failing test** — cases: undefined → empty; `'x'` → `['x']`; `['a', ' b ']` → `['a', 'b']` (trimmed); `['', '  ']` → `[]` (Review Focus 5); `42` and `{a: 1}` and `['a', 5]` → throws naming `personality`/`behavior`; `jsonSchema` accepts `{'profile': {'personality': 'x'}}` shape.
- [ ] **Step 2: Run to verify fail** — `npx tsx --test packages/cli/src/commands/profile-config.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** `profile-config.ts` following the `learnSection` pattern.
- [ ] **Step 4: Run to verify pass** — same command → PASS.
- [ ] **Step 5: Commit** — `git add packages/cli/src/commands/profile-config*.ts && git commit -m "feat(profile): profile config section + core default fragments"`

### Task 2: composition + `bro profile` command

**Files:**

- Create: `packages/cli/src/commands/profile.ts`
- Test: `packages/cli/src/commands/profile.test.ts`

**Interfaces:**

- Consumes: `CORE_PROFILE`, `profileSection` (Task 1); `loadConfigLayers` from `@broject/core` (returns `{ layers, broken }`, layer hits carry `layer`, `file`/path, `raw` — see adapter mirror `packages/omp/bro/bro.ts:6423-6600`).
- Produces:
  - `mergeProfiles(base: ProfileFragments, layerFragments: { personality: string[]; behavior: string[] }[]): ProfileFragments` — pure: concat in order, then dedupe: a later exact-match (trimmed) fragment _replaces_ the earlier occurrence's position (last-wins per Review Focus 1), genuinely new fragments append.
  - `composeProfile(dir: string): { personality: string[]; behavior: string[]; sources: { layer: string; file: string }[] }` — loads layers via `loadConfigLayers`, extracts `raw.profile` through `profileSection` per layer (a throw from the section is rethrown prefixed with the layer + file — Review Focus 3), merges over `CORE_PROFILE`.
  - `renderProfileText(p): string` — `# bro profile` header, `## Personality` and `## Behavior` sections, one bullet rule per fragment, `sources` rendered as a trailing comment line per contributing layer.
  - `export function runProfileCommand(argv: string[]): void` — strict flags: `--json` only (pattern: `packages/cli/src/commands/pulse.ts` `pulseArgs`/`rejectUnknownFlags`); `--json` prints `{ personality, behavior, sources }`; default prints `renderProfileText`.

- [ ] **Step 1: Write the failing test** — `mergeProfiles`: core-only passthrough; later layer appends; restated rule last-wins (Review Focus 1); order core < global < project < local preserved. `composeProfile` against a tmp fixture dir with `bro.config.json` + `bro.config.local.json` (write config files with `profile` sections; global layer contributes nothing there — covered by mergeProfiles unit); malformed fragment → error message contains layer name and file (Review Focus 3); fixture dir without any config → core default only (Review Focus 2, 4). `runProfileCommand` `['--json']` → JSON on stdout with the three keys; `['--bogus']` → throws.
- [ ] **Step 2: Run to verify fail** — `npx tsx --test packages/cli/src/commands/profile.test.ts` → FAIL.
- [ ] **Step 3: Implement** `profile.ts`.
- [ ] **Step 4: Run to verify pass** — same command → PASS; also `npx tsx --test packages/cli/src/commands/profile-config.test.ts` still PASS.
- [ ] **Step 5: Commit** — `git commit -m "feat(profile): bro profile command — composable personality + behavior layers"`

### Task 3: registry registration + generated schema/docs + smoke

**Files:**

- Modify: `packages/cli/src/plugins.ts` — add after the `learn` entry (`packages/cli/src/plugins.ts:966-973`): `definePlugin({ name: 'profile', group: 'self', summary: 'Composable bro profile — core ⊕ config layers: personality + behavior [--json]', run: runProfileCommand, configKey: 'profile', configSchema: profileSection })`; add the import.
- Generated: `packages/cli/schemas/bro.config.schema.json` (build + `gen:config-schema`), command docs (`gen:command-docs`), plus whatever `check:contract` flags.

**Interfaces:**

- Consumes: `runProfileCommand`, `profileSection` (Tasks 1–2).
- Produces: `bro profile` reachable through the standard registry dispatch; `profile` validated as a config section by `configDiagnostics`.

- [ ] **Step 1: Register** the plugin entry + import.
- [ ] **Step 2: Regenerate** — `npm run build && npm run gen:config-schema && npm run gen:command-docs`.
- [ ] **Step 3: Verify gates** — `npm run check:config-schema && npm run check:command-docs && npm run check:contract` → all exit 0. Fix flagged fixtures/contract snapshots if the registry change requires it (regenerate, never hand-edit).
- [ ] **Step 4: Smoke** — capture the absolute CLI path first (`CLI="$(pwd)/packages/cli/dist/index.js"`), then in a tmp dir with a `bro.config.local.json` carrying `profile.personality: 'dry-witted'`: `node "$CLI" profile | grep dry-witted` → matches; `node "$CLI" profile --json` → parses as JSON with `sources` naming the local layer (the relative path would resolve inside the tmp dir and find nothing — coderabbit on #1824). Also confirm the emitted schema still contains the top-level `personality` enum untouched.
- [ ] **Step 5: Commit** — `git commit -m "feat(profile): register bro profile in the plugin registry"`

### Task 4: `/bro` skill rewrite + plugin materialization

**Files:**

- Modify: `skills/bro/SKILL.md` — full rewrite (canonical; every client resolves this one file).
- Generated: `commands/bro.md`, `plugins/{cursor,devin,omp}/bro/skills/bro/SKILL.md`, integration skill links — via `npm run gen:plugins`.

**Interfaces:**

- Consumes: `bro profile` command (Task 3) as the profile source named in the skill text.
- Produces: the `/bro` behavior contract for all clients.

Skill body structure (order fixed, target ≤120 lines):

1. Frontmatter: `name: bro`; `description` rewritten to say: use when the user invokes `/bro` with anything — a family name, a question, or a freeform prompt; routes under the bro profile. `argument-hint: "[<prompt>|help|status|act|debt|work|loop|fleet|next|watch|drive|…]"`. Keep `allowed-tools` unchanged (`exec`).
2. **Adopt the profile** — run `bro profile` (or `npx -y @broject/bro@0.3 profile`) and operate under what it prints for the rest of the session. If the CLI is unavailable, adopt the embedded abridged profile printed at the bottom of the skill (core default, abridged — no more than ~15 lines).
3. **Fast path** — the existing compact dispatch table verbatim (act/debt/work/loop/next/fleet/watch/drive/status/ship rows, family → CLI family → skill). Exact match → read that family's `skills/<name>/SKILL.md`, proceed under its policy.
4. **Route by intent** — anything else: scan the bro skills attached to this session, match the prompt against skill descriptions, pick the single best match, read its SKILL.md fully, proceed under its policy. Two close candidates → one clarifying question before proceeding.
5. **No match** — answer directly, in-character under the profile, using bro state (`bro status`, `bro self learn`, open beads) when it helps the answer.
6. Bare `/bro` and `/bro help` — print this help only; never `bro --help`.
7. Kept rules: read the skill before driving a family; never re-derive mechanics (a gap is a skill change, not a longer prompt); render PR references as links.
8. Footer: requires `bro` on PATH or `npx -y @broject/bro@0.3`.

- [ ] **Step 1: Rewrite** `skills/bro/SKILL.md` per the structure above.
- [ ] **Step 2: Materialize** — `npm run gen:plugins`.
- [ ] **Step 3: Verify** — `npm run check:plugins` → exit 0.
- [ ] **Step 4: Commit** — `git commit -m "feat(bro): /bro becomes a profile-driven semantic router"`

### Task 5: full gates + close

- [ ] **Step 1: Targeted tests** — `npx tsx --test packages/cli/src/commands/profile.test.ts packages/cli/src/commands/profile-config.test.ts` → PASS; `npx nx run cli:test` if the package target exists → PASS.
- [ ] **Step 2: SAST gate** — `npm run check:sast` on the working tree → exit 0; fix every finding structurally (no metric gaming).
- [ ] **Step 3: Commit any fixes**, then `npm run check:codescene` against the commit range → exit 0; fix every finding.
- [ ] **Step 4: Close out** — `bd close bro-7yv` with a result note; `bro work leave`.
