# bro-kur — one plugin-row implementation for doctor and the plugins list

Bead: bro-kur · Issue: [ThePlenkov/bro#1604](https://github.com/ThePlenkov/bro/issues/1604)
Status: implemented

## Changelog

- 2026-12-10: initial spec; decision + contract written before code.
- 2026-12-11: review round — kilo legacy sweep (install + uninstall), the
  manifest lookup as an own-property check, the cache-version filter as
  full SemVer (prerelease tags count; a combined-quantifier pattern was
  rejected by detect-unsafe-regex, so the check is core + bounded
  suffix). The sweep's plugins.ts findings are adjudicated in-file via
  scoped eslint-disables (a .codacy.yml whole-file exclusion was
  proposed and withdrawn after review: the file deletes user files, so
  the security rules keep running on it).

## Problem

Reproduced 2026-12-03, bro 0.3.0 (f6579628), opencode plugin freshly installed
(byte-identical to the generated catalog copy `plugins/opencode/bro/`):

- `bro doctor` prints `opencode: global(bro):stale · kilo: global:stale · pi: global:stale`
- `bro plugins list` prints opencode global installed, kilo/pi absent

Root cause shape: `commands/clients.ts opencodeArtifact()` prefers
`packages/agent-plugins/opencode/src/<file>` (raw source) over the generated
catalog copy `plugins/opencode/bro/<file>`, and the installed bundle IS the
catalog copy — so the comparison can never match in a repo-backed install.
kilo/pi rows additionally disagree with `plugins.ts`'s `pluginRows` on absent
vs stale: two plugin-row implementations in `clients.ts` vs `plugins.ts`.

## History that produced the bug

- #1105 moved the install machinery out of `bro plugins` into
  `commands/clients.ts` (`bro clients`), leaving `bro plugins` registry-only.
- #1382 restored an improved copy of the machinery into
  `commands/plugins.ts` (catalog-copy-first artifact order, kilo
  `<config>/plugin/` target without the kilo.json registration, singleScope
  convergence, embedded skills bundle members) — but `clients.ts` kept the
  pre-#1382 copy, and `doctor`'s plugins row reads `pluginRows` from
  `clients.ts`. The two copies have drifted ever since (#1720 later fixed
  convergence only in `plugins.ts`).

## Decision

`commands/plugins.ts` is the single source of truth for adapter surfaces
(the opencode/kilo/pi/omp CLIENTS table, artifact resolution, install state,
install/uninstall mechanics). `commands/clients.ts` keeps only what is
genuinely its own — the manifest clients (claude, codex, cursor) with their
read-only probes — and delegates everything adapter-shaped to `plugins.ts`:

- `pluginRows` = `plugins.ts`'s `pluginRows()` rows + the manifest-client
  probes appended (same order as before: adapters global/local, then
  manifest clients). `doctor` reads this one implementation.
- `installClient` / `uninstallClient` delegate after the manifest-client
  refusal gate (the marketplace install hint is clients.ts's own surface).
- `clientNames`, `scopesOf`, `isBroAdapter` re-export from `plugins.ts`.
- The manifest probes' version bar reuses githooks' `cliVersion` — one
  copy of the version arithmetic; the package-root walk stays private
  to `plugins.ts`.

## Contract

1. One artifact-resolution order: the catalog copy for bundle surfaces, then
   the tarball copy, then the built adapter, raw source last — whatever
   `bro plugins install` writes is what the rows compare against.
2. One row implementation: `bro doctor`, `bro clients list` and
   `bro plugins list` cannot disagree on an adapter row's path or state.
3. Manifest-client rows (claude/codex/cursor) keep their read-only probes
   and their install/uninstall refusal with the marketplace hint.
4. Behavior visible to users after the fix:
   - `bro doctor` agrees with `bro plugins list` for opencode/kilo/pi/omp.
   - `bro clients install kilo` lands `<XDG_CONFIG_HOME>/kilo/plugin/bro.ts`
     globally (the dir kilo actually scans, verified against kilo 7.8.x in
     #1382) and `.kilo/plugin/bro.ts` locally, and no longer writes a
     kilo.json `plugin` entry kilo ignores for file paths.
   - `bro clients install opencode` ships the bundled catalog bytes (plus
     the embedded skills tree), not the raw adapter sources, and collapses
     to one scope like every singleScope host.
   - a kilo mutation (install or uninstall) sweeps the pre-#1382 global
     layout — the sentinel-checked legacy file `<XDG>/kilo/bro/bro.ts`
     and the exact `file://` entry the old implementation registered in
     kilo.json. The install-side sweep runs after single-scope
     convergence (a `--local` install prunes the global legacy file
     there) and any refusal leaves the host untouched end-to-end
     (PR #1038); `--dry-run` previews the manifest rewrite without
     writing; unrelated entries and unparsable manifests are left alone.

## Gates

- `node scripts/run-tests.ts 'src/commands/clients*.test.ts'` and the
  plugins/doctor unit files, then the full `@broject/bro` test target.
- `npm run typecheck`, `npm run lint`, format check, `@broject/bro` build.
- Scope guard: diff vs base stays inside `packages/cli/` +
  `specs/bro-kur.spec.md`.
- The rig-local OSS guard (a script outside this repo, run before push)
  exits 0; no push until every local gate is green.
