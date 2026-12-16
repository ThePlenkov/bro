---
template: brotocol/spec@2
id: BRO-7
title: Distribution and release
status: active
area: distro
owns: []
beads: []
aliases:
  - bro-0opqd
  - bro-155e
  - bro-2vt
  - bro-7ix
  - bro-uq6ou
  - bro-vf5
  - bro-y89
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- Migrated source: specs/distro/bro-0opqd.md; preserved verbatim. -->

# bro-0opqd — homebrew formula installs the npm tarball, not a source build

## Context

`Formula/bro.rb` in ThePlenkov/homebrew-brew builds from the GitHub tag
tarball (`npm ci` + `npm run build` + pruned `npm install`). `@broject/bro`
publishes `files: ["dist"]` — a self-contained tarball whose dist is
bundled (workspace libs inlined) and whose deps (`@broject/bro-pack`,
`@sverka/cli`, `smol-toml`) all resolve from npm. OIDC trusted publishing
is now the release path, so the registry tarball can be the install
artifact — the deferred item from bro-uq6ou.

## Scope

- `Formula/bro.rb` (ThePlenkov/homebrew-brew, separate PR): `url`/`sha256`
  point at `https://registry.npmjs.org/@broject/bro/-/bro-<v>.tgz`;
  `install` becomes the standard node-formula `npm install *std_npm_args`
  + the existing `write_env_script` node-pinning wrapper. No source build.
- `.github/workflows/homebrew.yml`: the bump source becomes the npm
  registry. Ordering after publish.yml is the registry itself — the
  resolve step polls `npm view @broject/bro@<v> dist.tarball` (~30 min)
  before computing sha256, so the human-pushed-tag path (publish +
  homebrew run in parallel) and the release-tag dispatch both converge.
  `url`/`sha256` seds replace the whole assignment line and the version
  parse accepts both tarball shapes, so a mid-migration formula still
  bumps.

## Non-goals

- No `workflow_run` chaining on publish.yml — polling is the ordering
  primitive; it also covers retry/manual dispatch and human tag pushes.
- Formula stays gated on `HOMEBREW_TAP_TOKEN`; absent → warn + skip.

## Verify

- `npm run check:docs`, `check:plugins`, `check:embedded`, build,
  typecheck, `npm test` — workflow/docs only, all must stay green.
- Tarball mechanics smoke: `npm install --prefix <tmp> <tarball>` then
  `<tmp>/bin/bro --version` (same install shape the formula drives).


<!-- Migrated source: specs/distro/bro-155e.md; preserved verbatim. -->

# bro-155e — npm docs: per-package READMEs + metadata + site package map

## Context

bro-y89 (sibling session) publishes all `@broject/*` packages. Today only
`@broject/bro` has metadata/docs worth rendering; the eight library
packages have no `README.md`, no `description`, no `keywords`. Once
published, every npm page would show "no readme".

## Scope

- `packages/{act,convoy,core,debt,drill,github,loop,retro}/README.md`
  — compact: one-line pitch, "you probably want @broject/bro" pointer,
  install line, public-surface sketch, link to broject.dev docs.
- `package.json` for the same eight: `description`, `keywords`,
  `homepage: https://broject.dev/docs` (repository.directory exists).
- `site/content/docs/packages.md` — the package map (what to install vs
  internal libs), wired into `meta.json` nav.

## Non-goals

- Publishing, version bumps, OIDC trust — that is bro-y89.
- No docs for `bro packs` — the feature doesn't exist yet (bro-y89 phase 2);
  documenting vaporware is worse than a gap.

## Verify

- `npm run typecheck` unaffected (docs only).
- `meta.json` nav renders; site build not run here (site.yml builds on PR).
- Each README renders on npm: `npm pack --dry-run` includes README.md
  implicitly (npm always ships it).


<!-- Migrated source: specs/distro/bro-2vt.md; preserved verbatim. -->

# bro-2vt — bro doctor: environment diagnostics command

## Problem

bro orchestrates `gh` + `bd` + `git` + worktrees + spawned agents — four
external tools with independent failure modes — and there is no diagnostic
entrypoint. When a user's setup breaks (gh auth lapsed, bd too old for the
Dolt store, hooks silently no-op because nothing resolves), the failure
shows up as a missing gate or a mid-command crash, not as a diagnosis.

## Design

`bro doctor` runs a fixed set of probes and reports one line each —
`✓` ok, `!` warn, `✗` fail — plus a trailing hint for anything not ok.
Exit 1 when any check fails; warnings pass. `--json` emits
`{ ok, checks: [{ name, status, detail, hint }] }` for machines.

Checks:

- **node** — `process.version` ≥22.18 (native type stripping is what
  makes `bro.config.ts` loadable). Below → warn, json config still works.
- **git** — `git --version` resolves; missing → fail (everything shells
  out to it).
- **gh** — `gh --version` then `gh auth status`. Missing → fail (hard
  runtime dep); present but unauthenticated → fail with `gh auth login`.
- **bd** — `bd --version` parses a semver. Missing → fail when `beads`
  is an active store, warn otherwise (jsonl-only is a supported shape).
  Compat probe: `bd dolt remote list` succeeding proves the Dolt-era
  backend bro relies on; failing → warn "bd predates Dolt — upgrade".
  When `.beads/` exists, `bd list --json -n 1` proves the store is
  readable; failing → fail (initialized but broken).
- **hooks** — replay the `run.sh` resolution order: local
  `packages/cli/dist/index.js` walking up from the plugin root → `bro`
  on PATH passing the `bro hooks` probe → `npx` fallback. Report which
  leg resolves; none → warn (hooks fail open by design, so this is a
  warn, not a fail).
- **config** — `bro.config.ts` present → ok (note precedence);
  `bro.config.json` must parse to an object → fail on invalid JSON;
  unknown top-level keys → warn (typo'd section names silently no-op).
  No config at all → ok, "defaults".
- **remote** — `git remote get-url <sync.remote>` → ok with the URL /
  warn when absent (`bro sync` and dolt replication need it). When
  `.beads/` exists: `bd dolt remote list` non-empty → ok; empty → warn
  "beads state is local-only".

Probes shell out through the existing `bdTry`/`gitTry`/`spawnSync`
contracts — PATH lookup, generous timeouts, fail-open internals. A probe
that errors reports `fail`/`warn` with the stderr detail; doctor itself
never throws.

`doctor` is a diagnostics command, not a policy surface — no skill, no
config section, no plan schema (same shape as `setup`/`cleanup`).

## Plan

- [ ] `packages/cli/src/commands/doctor.ts` — probes + report + `--json`
- [ ] register `doctor` in `plugins.ts` (visible in `bro --help`)
- [ ] `doctor.test.ts` — fake-bin PATH shims (spec.test.ts pattern):
      missing bd fails under beads stores, warns under jsonl; bad config
      JSON fails; unknown config keys warn; exit code reflects failures
- [ ] README commands table row
- [ ] `npm test` (the CI gate) green


<!-- Migrated source: specs/distro/bro-7ix.md; preserved verbatim. -->

# bro-7ix — 0.x contract stability: changelog + deprecation policy

## Problem

The verb-first→noun-first dispatch flip shipped within days (#96→#99) —
correct for pre-1.0, but early adopters got zero signal: no changelog,
no release notes beyond auto-generated GitHub notes, and no warning on
the old grammar. The next breaking surface change (removed command,
renamed flag, retired doc verb) currently has no mechanism to warn
before removal — a user finds out when their command dies.

## Design

Minimum viable policy, two seams plus the written rule.

### Changelog per release

Releases already run on conventional commits (`release.version.
conventionalCommits`) — `nx release changelog` renders the same commits
into `CHANGELOG.md`, so notes cost nothing extra per release.

- `nx.json`: `release.changelog.workspaceChangelog` — `file` defaults
  to `CHANGELOG.md`; `createRelease: false` because release-tag.yml
  already owns the GitHub release (nx must not race it).
- `release.yml`: after `nx release version` bumps the manifests, run
  `nx release changelog "$v" --git-commit=false --git-tag=false` — the
  version is resolved explicitly since the tag doesn't exist yet, and
  git mutations stay with the workflow's single commit. `CHANGELOG.md`
  joins the staged file list so the release PR carries its notes.
- Seed the file for v0.1.0–v0.2.3 by replaying `nx release changelog`
  per tag range — same renderer, same format as future entries.

### Deprecation warnings

Contract: one stderr line, the deprecated thing still works. Two seams:

- **Command level** — `BroPlugin.deprecated?: string` carries the
  advice ("use `bro drill up`"). Dispatch prints
  `warning: 'bro <name>' is deprecated — <advice>` before running, so
  deprecating a command is a registry field, not a code change. The
  field joins `PLUGIN_FIELD_CHECKS` — external plugins get the seam too.
  Authors pair it with `hidden: true` to drop the command from
  `--help` while it still works.
- **Flag/verb level** — `warnDeprecated(what, advice?)` in
  `@broject/core` owns the line format; commands deprecating flags call
  `deprecatedFlag(argv, '--old', advice)` (args.ts), deprecated doc
  verbs call `warnDeprecated` inside the adapter method — no schema
  grows for a one-release shim.

### The policy

CONTRIBUTING.md gains a **Stability & deprecations** section: pre-1.0
may break, but removal is two releases — first ships the deprecation
warning (command keeps working), the next may remove. Deprecations and
removals land in CHANGELOG.md via the conventional-commit subject
(`deprecate:`/`feat!:`).

Non-goals: no sunset scheduling automation, no removal enforcement, no
projected-changelogs (lockstep versioning makes them noise).

## Plan

- [ ] `nx.json` workspace changelog config + `release.yml` changelog step
- [ ] seed `CHANGELOG.md` for v0.1.0–v0.2.3 via `nx release changelog`
- [ ] `core`: `deprecation.ts` (`warnDeprecated`) + export;
      `plugin.ts` `deprecated?: string` field
- [ ] `cli`: dispatch warning in index.ts; `deprecated` field check in
      plugins.ts; `deprecatedFlag` in commands/args.ts
- [ ] CONTRIBUTING.md stability/deprecation policy section
- [ ] tests: field validation, `deprecatedFlag` warnings, e2e dispatch
      warning via an external deprecated plugin
- [ ] `npm test` (the CI gate) green


<!-- Migrated source: specs/distro/bro-uq6ou.md; preserved verbatim. -->

# bro-uq6ou — auto-bump homebrew tap formula on release tag

## Problem

`Formula/bro.rb` in ThePlenkov/homebrew-brew is bumped by hand after every
release — url + sha256 of the tag tarball, version derived from the url.
Missed bumps ship stale `brew install bro`.

## Design

`.github/workflows/homebrew.yml`, mirroring publish.yml's dispatch shape:

- Triggers: `push: tags: ['v*']` (human-pushed tags only — a GITHUB_TOKEN
  tag push fires no events) + `workflow_dispatch(tag=)` for backfill.
  release-tag.yml dispatches it on main right after the publish dispatch —
  same reasoning as publish.yml: latest workflow file, tag selects the
  payload.
- Bump: fetch the codeload tarball for the tag (retry — archives are
  rendered on first request), sed `url`/`sha256` in Formula/bro.rb on a
  ThePlenkov/homebrew-brew checkout, commit `bro <v>`, push to main.
  Idempotent: no diff → no push.
- Auth: the tap is a separate repo — GITHUB_TOKEN can't write it. Every
  step is gated on `secrets.HOMEBREW_TAP_TOKEN` (fine-grained PAT,
  contents:write on ThePlenkov/homebrew-brew). Absent → `::warning::` on
  the run and the release stays green: the formula is bumped by hand
  until the secret exists. The setup line lives in the workflow header.

## Deferred

- npm-tarball install — **done in bro-0opqd**: the formula now installs
  the published `@broject/bro` tarball (`npm install *std_npm_args`), and
  homebrew.yml orders itself after publish.yml by polling the registry
  for the version before computing sha256.


<!-- Migrated source: specs/distro/bro-vf5.md; preserved verbatim. -->

# bro-vf5 — rebrand: @bro/* + @theplenkov/bro → @broject/* npm scope

## Problem

The `@bro` npm org scope is taken by someone else. The user owns
`@broject` ("BROject — every agent needs a bro"). Today only the CLI
publishes (`@theplenkov/bro`); every internal package is `private:
true`, so nothing technically breaks — but:

- the plugin SDK story (`BroPlugin`, `Connector`, `defineConfig`) needs
  a publishable types package eventually — impossible under `@bro`
- the v0.1 cut (bro-8wk) hasn't shipped; publishing under
  `@theplenkov/bro` first would strand early installs on a dead name
- `bro-scx` already flags the published 0.2.0 dist as stale — a clean
  name break beats shipping a rename shim later

## Design

Scope rename only — identity stays:

- `@bro/<pkg>` → `@broject/<pkg>` for all `packages/*` (incl.
  `@bro/site`)
- `@theplenkov/bro` → `@broject/bro` (published CLI, bin stays `bro`)
- imports `'@bro/x'` → `'@broject/x'`; same for `@theplenkov/bro`
  references in hooks.json, workflows, skills, docs, manifests
- nx project names follow package names (nx reads package.json)
- NOT renamed: binary `bro`, commands, `bro.config.json`, `BRO_*` env
  vars, `.beads` prefix `bro-`, GitHub repo `bro`, types (`BroPlugin`)

Version: keep the current version line; the first publish as
`@broject/bro` is a fresh package, no deprecation shim needed for
`@theplenkov/bro` (0.x, pre-v0.1-cut — documented in release notes).

## Plan

- [x] `packages/*/package.json` + root `site` name + cross-deps
- [x] `import '@bro/*'` / `'@theplenkov/bro'` across `*.ts` (mechanical)
- [x] `nx.json`, `package-lock.json` (npm install regenerates),
      `.github/workflows/{publish,release}.yml`, `hooks.json`
- [x] skills/*.md + README/CONTRIBUTING `npx @theplenkov/bro` refs
- [x] regen `plugins/*` + `skills-data.ts` via `npm run build`
- [x] typecheck + `npm test`; publish stays human-gated (bro-8wk)

Implemented extras: `tsdown.config.ts` `noExternal` regex, `hooks.ts`
`isSelfToolCommand`/self-tool npx patterns, `gen-plugins.ts` `PIN_RE`,
`hooks/run.sh` + plugin copies, `site/` (.mts/.mdx/lock). Hook fallback
pins stay version-pinned (`@broject/bro@0.2.0` — gen-plugins rewrites
the pin to the package version by design); until the first `@broject`
publish the `npx` fallback 404s → `|| true` keeps hooks fail-open.


<!-- Migrated source: specs/distro/bro-y89.md; preserved verbatim. -->

# bro-y89 — publish all @broject/* packages + bro-pack for `bro setup`

## Problem

`@broject/*` workspace libs are `private: true` — historically drift, not
design: the published cli manifest referenced them (npm dependencies tab
404s), and the plugin SDK can't ship typed surface to external authors.
User decision: publish all packages, and move capability distribution to
gascity-style **packs** — `bro setup` installs a default pack.

## Design

### Phase 1 — publish every lib (this bead's PR scope)

- Drop `private: true` from `packages/{act,convoy,core,debt,drill,github,
  loop,retro}` (`site` stays private).
- Intra-workspace refs become real `dependencies` (not devDeps, not `*`) —
  nx release stamps lockstep versions; publish order handled by nx.
- cli keeps tsdown `noExternal` bundling: `npm i @broject/bro` stays one
  self-contained file (fast npx). Libs are published for SDK/standalone
  consumers (`@broject/core` Connector/TaskStore types, `@broject/github`
  review host, etc.).
- `nx.json release.projects` → all publishable packages (lockstep).
- `publish.yml`: iterate non-private `packages/*` with the same
  E404-guarded `npm publish` (or `nx release publish` if it covers OIDC).
- `prepare-for-release`: `0.0.0` placeholders + `npm trust github` per
  package (human approves each web-auth URL once).
- CONTRIBUTING/AGENTS: publish model — bundled cli + published libs.

### Phase 2 — `@broject/bro-pack` + `bro setup --pack` (follow-up bead)

- Extract today's embedded plugin payload (`skills/`, `hooks.json`,
  `plugin.json`, formulas — what `gen-plugins` materializes into
  `skills-data.ts` + `plugins/*/bro/`) into a publishable pack package.
- `bro setup` prefers installing the default pack (npm) with the embedded
  payload as offline fallback.
- Packs become independently versioned capabilities; community packs get
  a registry-shaped install path.

## Plan (phase 1)

- [ ] un-private 8 manifests + real intra-deps
- [ ] `release.projects` all packages; verify `nx release version` stamps
      lockstep + rewrites intra-dep specs
- [ ] `publish.yml` multi-package publish (E404 guard, dependency order)
- [ ] `prepare-for-release` placeholders + `npm trust` per package (human OTP)
- [ ] docs: CONTRIBUTING publish model, README install notes
- [ ] release `0.3.0` (minor — new published surface) ships all packages

## Phase 2 checklist (not this PR)

- [ ] pack package skeleton + version-sync with gen-plugins
- [ ] `bro setup --pack [name]` → npm-install pack, fallback embedded
- [ ] deprecate embedded-only path once packs are proven


<!-- Migrated source: specs/distro/spec.md; preserved verbatim. -->

---
parent: project
---

# distro — distribution: npm, packs, releases, site

## Scope

The `@broject/*` scope on npm, `bro-pack` for `bro setup --pack`,
generated plugin adapters (devin/claude/codex/cursor), Nx release + publish
preflight, curated GitHub release notes, badges, broject.dev.

## Owns

```text
packages/pack/                       @broject/bro-pack
nx.json, scripts/gen-plugins.ts, scripts/gen-embedded.ts
.github/workflows/{release,release-tag,publish,homebrew}.yml
site/, plugin.json, .claude-plugin/, .agents/plugins/, .cursor-plugin/
plugins/*/bro/                         generated client adapters
```
