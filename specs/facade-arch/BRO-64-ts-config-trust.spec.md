---
template: brotocol/spec@2
id: BRO-64
title: TypeScript-native config, layering, and TOFU trust lifecycle
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-64-ts-config-trust.spec.md
beads: []
aliases: []
---

## Problem

bro's config is executable TypeScript. That is a deliberate power decision —
types are the checker, presets compose instead of copy-paste — and a deliberate
risk decision: a git-tracked `bro.config.ts` is code that every contributor's
agent would otherwise execute on first checkout. Config must therefore be
treated as part of the trust boundary, not as data. This spec owns the config
surface end to end: `defineConfig`, coarse layered replacement, composition,
the trust-on-first-use lifecycle, non-interactive behavior, safe-mode
isolation, and import restriction. It must honor BRO-62 invariants 2, 3, 5,
and 6: resolution at setup time only, law lives in config, safe mode boots
with zero plugins, and project config is untrusted by default.

Source: vision revision 3 §4, architecture addendum blocker 1 and open
question 7.

## Design

### Config files and layers

Three layers, fixed order, no others:

| layer | path | tracked | trust |
| --- | --- | --- | --- |
| global | `~/.config/bro/bro.config.ts` | n/a | implicitly trusted |
| project | `<repo>/bro.config.ts` | git-tracked | untrusted by default (TOFU) |
| local | `<repo>/.bro/bro.local.config.ts` | must be gitignored | implicitly trusted |

Global and local are implicitly trusted because they are operator-controlled
files outside version control (or excluded from it); project is untrusted
because its content arrives via `git pull` from anyone with push access.
`bro setup` must verify two things before treating local config as trusted:
that `<repo>/.bro/` is covered by `.gitignore`, AND that the file is not
tracked in git (`git ls-files` empty for the path) — a repository can commit
`.bro/bro.local.config.ts` while also ignoring `.bro/`, and ignore-coverage
alone would then grant repository-supplied code implicit trust. If either
check fails, local config is treated as project config for trust purposes
(full TOFU rules). *(Bet: reusing the project
trust path for an unignored local file is acceptable friction; the
alternative — a second TOFU store — doubles the surface.)*

### `defineConfig` and the config type

`defineConfig` is an identity function exported by bootstrap-core that exists
to carry the type. Its input type references the slot contract types owned by
BRO-63; this spec owns only the top-level shape:

```ts
export default defineConfig({
  slots: {
    "<slot-id>": {
      mode: "single" | "multi",          // within facade supportedModes
      active: string | string[],         // ordered; order is fan-out order
      exclusiveWith?: Record<string, string[]>,
    },
  },
  aliases?: Record<string, string>,      // operator rebinding, resolved into bro.lock
  // plus `sources` (typed by BRO-65) and facade-owned keys such as
  // `decide`, `skills`, `session`, and `provider` (typed by their owning specs)
});
```

Validation is the typecheck plus setup-time semantic checks: every `mode`
within the facade's `supportedModes`, every `active` entry resolvable in the
plugin set, every `exclusiveWith` violation a loud setup failure before any
runtime. Unknown slot ids fail setup with `config.unknown_slot` — a typo must
never silently legislate nothing. The core top-level vocabulary is `slots`,
`aliases`, and marketplace `sources` owned by BRO-65. A facade spec may
additionally legislate one facade-named top-level key; in v1 those keys are
`decide` (BRO-68), `skills` (BRO-69), `session` (BRO-75), and `provider`
(BRO-79). The owning facade spec types and validates its key. Any other
unknown top-level key
fails setup with `config.unknown_key` — forward invention is a spec revision,
never silent pass-through. Across layers, each facade-owned key is a coarse
replacement unit; when the owning spec declares independent second-level
replacement units, each such unit is defined wholly by the highest-precedence
layer that defines it. There is no implicit deep merge or array concatenation
inside facade-owned keys.

### Layering semantics: coarse replacement

Across layers, replacement is per slot key, coarse and total: for each
`slots[<id>]`, the highest-precedence layer that defines the key defines all
of it (`local > project > global`). There is no field-level merge and no
array concatenation across layers — ever. `aliases` follows the same rule at
whole-key granularity per alias name. Rationale (BRO-62 bet, restated as law
here): predictable replacement beats clever array-merge magic; an operator
reading one file must be able to know exactly what a layer decided.

Composition *within* a single file is explicit and operator-written:

```ts
export default composeConfig(brojectPreset, {
  slots: { "search.provider": { mode: "multi", active: ["glean"] } },
});
```

`composeConfig(...configs)` is a bootstrap-core helper with one rule: later
arguments replace earlier ones per `slots[<id>]` key, per alias name, per
whole `sources` key, and per facade-owned replacement unit declared by the
owning spec, exactly the layering rule applied inside one file. It performs
no deep merge.

A preset is an ordinary exported config object or a zero-argument function
returning one; functions are evaluated once at setup.

### Evaluation: setup-time only, transpile-and-execute

Config is evaluated exactly once per `bro setup`; runtime reads only
`bro.lock` and never imports, transpiles, or evaluates any config file.
Evaluation mechanism:

1. bootstrap-core carries a pinned, vendored TypeScript transpiler
   (esbuild-class; the transpiler is part of the seed, never a plugin).
2. Each layer's config is transpiled and executed in the setup process. This
   is full code execution; the trust lifecycle below is the control, not a
   sandbox.
3. The result is validated, layered per the rules above, and compiled into
   the JSON slot table recorded in `bro.lock`, with `configHashes` and
   `projectConfigTrusted` as specified by BRO-63.

Evaluation must not execute twice per setup run and must not cache compiled
output across runs; config is re-read and re-hashed on every `bro setup`.

### Import restriction hardening

Project config may import only:

1. **relative files within the same repository** (resolved and hashed, see
   below); and
2. **bro-verified presets** — packages carrying a trust tier of `verified` or
   `core` per BRO-66, imported by exact pinned package name.

Project config must not import any other `node_modules` package, any absolute
path, any path escaping the repository root, or anything reachable only
through `package.json` manipulation. The setup-time module resolver enforces
this list mechanically — it is a resolver restriction, not a lint. Violations
fail setup with `config.forbidden_import`. This closes the round-3 hardening
note: instead of binding the repo package-lockfile hash, the attack surface
of `node_modules`/`package.json` tampering is removed by forbidding the
import class entirely. *(Bet: operators needing arbitrary npm imports in
project config will accept moving that logic into a local config or a
verified preset; revisit if the friction report count is high.)*

Global and local config are implicitly trusted and are not import-restricted;
they are the operator's own machine and the operator's own risk.

### Config hashing

The content hash of a config file covers the transitive closure of its
relative imports within the repository:

```text
configHash(path) = sha256(canonical)
canonical = concatenation, sorted by normalized repo-relative path, of
            "<relpath>\0<sha256(file bytes)>\0" for every file in the closure
```

The closure is computed by statically scanning import statements in each
transpiled source file; only relative specifiers contribute files (verified
presets are pinned by name and version in `bro.lock` and need no hashing —
their integrity is the plugin artifact integrity of BRO-63). Dynamic
`import()` with a non-literal specifier, `require`, and `eval` are forbidden
in project config and fail setup with `config.dynamic_import`; the static
scan must be complete or the config is rejected — an unscannable config is
never trusted. Symlinks escaping the repository root are forbidden in the
closure. Hash mismatches on any single file in the closure invalidate trust
for the whole config.

### TOFU trust lifecycle

Trust store: `~/.local/state/bro/trusted-configs.json`, mode `0600`, never
inside any repository. Schema:

```json
{ "version": 1, "entries": { "<canonical-repo-path>": { "sha256": "...", "approvedAt": "<RFC3339>" } } }
```

Keyed by canonical (symlink-resolved, absolute) repository path. One entry
per repo; re-approval overwrites.

Lifecycle:

1. **Interactive `bro setup`**: computes the project config hash. Missing or
   changed vs. the store entry → prompt
   `Trust <repo>/bro.config.ts (sha256: <8-hex>)? [y/N]`.
   `y` records `{ sha256, approvedAt }` and proceeds. `N`, EOF, or any
   non-`y` answer exits with code 2 and changes nothing. Absent project
   config: no prompt, nothing recorded.
2. **`bro trust <path>`**: non-interactive, explicit. Hashes the project
   config at `<path>` (default: cwd repo), records the entry, prints the
   full hash to stderr. `bro trust --ci <path>` is the same operation named
   for pipeline use; it never prompts. `bro trust` is bootstrap-core and
   never evaluates the config it hashes — hashing is byte-level only.
3. **`bro trust --revoke <path>`**: deletes the entry. *(Bet: revoke on the
   same command keeps the vocabulary frugal; a separate `bro untrust` adds a
   word for no power.)*
4. **Non-interactive workers/CI in an untrusted repo**: never prompt, never
   execute project config. bro evaluates `global + local` only, emits exactly
   one structured stderr warning
   `{"code":"config.project_untrusted","path":"...","fix":"bro trust <repo>"}`,
   and proceeds. This is a degradation of legislation, not a failure: the
   machine must keep working for an agent that cannot answer prompts.
5. **CI opt-in**: `BRO_TRUST_PROJECT_CONFIG=1` executes project config
   without consulting or writing the trust store, for that invocation only.
   It is the operator's explicit statement that the pipeline environment is
   the trust decision. It must never be set implicitly by bro, must appear
   in the lockfile-adjacent setup log when active, and must not silence the
   import restrictions — restricted imports fail even under the opt-in.
6. **Trusted and unchanged**: hash matches the store entry → project config
   evaluates silently. Trusted and changed → re-prompt (interactive) or
   skip-with-warning (non-interactive); there is no sticky trust across edits.

### Runtime drift

Runtime never evaluates config. If the on-disk config hashes differ from
`configHashes` recorded in `bro.lock`, runtime uses the last locked `bro.lock`
and emits one structured stderr warning `config.drift` with fix `bro setup`.
It never fails mid-skill and never auto-runs setup.

### Safe-mode isolation

`bro --no-plugins`, `bro doctor`, `bro trust`, and `bro plugins disable --all`
live in bootstrap-core and never import, transpile, or evaluate any
`bro.config.ts` in any layer, trusted or not — including global and local.
Safe mode is how an operator recovers from a malicious or broken config; a
safe mode that reads config is not safe. These commands must not even stat
config files beyond what `bro trust` needs for byte-level hashing. CI must
exercise this: safe-mode boot with a syntactically invalid and with a
hostile (exfiltrating-on-import) `bro.config.ts` present must both pass.

## Verify

- Setup with a config violating `supportedModes`, an unknown slot id, an
  unscannable dynamic import, or a forbidden import fails loudly before any
  runtime, with the named error codes.
- A three-layer fixture demonstrates coarse replacement: a `slots[<id>]` key
  or facade-owned second-level unit present in two layers yields exactly the
  higher layer's value, with no field bleed.
- Hash test: modifying any transitively imported relative file changes
  `configHash` and invalidates trust.
- Import restriction test: project config may import only (a) relative files
  within the same repository — covered by `configHash` — and (b) preset
  packages resolved as verified plugin artifacts through `bro setup`, so
  their integrity IS covered by BRO-63 artifact verification (pinned in
  `bro.lock` with treeHash). Bare `node_modules` imports outside the
  artifact-resolution path are forbidden in project config; a tampered
  preset package must invalidate either config trust or artifact
  verification, never neither.
- TOFU test: fresh clone → interactive setup prompts; `N` exits 2;
  non-interactive setup in the same clone emits `config.project_untrusted`
  and runs on global+local only.
- CI opt-in test: `BRO_TRUST_PROJECT_CONFIG=1` executes project config for
  that invocation and writes nothing to the trust store.
- Safe-mode test: all four safe-mode commands succeed with a hostile
  `bro.config.ts` present in every layer.
- `bro spec lint` accepts this document.

## Open points

1. **"bro-verified preset" identity is cross-spec debt.** The import
   restriction references trust tiers (`verified`/`core`) owned by BRO-66 and
   registry naming owned by BRO-65, neither of which is specified yet. Until
   they land, the allowlist mechanism cannot be implemented as written; an
   implementation must not substitute a hardcoded package list without
   recording the deviation.
2. **Static import scanning completeness.** The spec forbids dynamic imports
   rather than defining scanner coverage for every TypeScript module syntax
   edge case (re-export chains, `export * as`, type-only imports in the
   closure). Type-only imports erase at transpile and arguably need no
   hashing, but hashing them anyway is safer and cheaper to reason about;
   the exact scanner rule set needs one implementation decision before
   coding, and this spec deliberately does not pick it.
