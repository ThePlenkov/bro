---
template: brotocol/spec@2
id: BRO-65
title: Marketplace registries and namespaces
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-65-marketplace-namespaces.spec.md
beads: []
aliases: []
---

## Problem

bro's plugin architecture (BRO-62) is only extendable by people other than
its author if there is a distribution mechanism that does not require
bro's maintainer to approve, host, or even know about a plugin. The
corporate persona is a day-one requirement: one operator runs public-bro
from GitHub plus a corporate-bro with private plugins over private
resources, extending the same public core. At the same time, bro must not
squat the unqualified namespace — the wild ecosystem must not inherit a
land-grab — and operators must not type `@broject/` for every interaction.

This spec owns: the registry-as-git-repo format, multi-source config,
namespace ownership rules, and the alias mechanism. It does not own the
trust tiers themselves (BRO-66), the resolution algorithm or lockfile
shape (BRO-63), or the marketplace *client* inside bootstrap-core — only
the contracts those consume.

## Design

### A registry is a git repository with an index manifest

A registry is any git repository — public or private, hosted or local —
containing an index manifest `marketplace.json` at its root. Zero new
standards: this is the same shape bro already generates for host adapters.
The manifest is strict JSON, schema version `1`:

```json
{
  "version": 1,
  "namespace": "broject",
  "plugins": [
    {
      "name": "search-sourcegraph",
      "description": "Sourcegraph search.provider implementation",
      "versions": [
        {
          "version": "1.2.0",
          "artifact": {
            "type": "tarball",
            "url": "https://example.com/artifacts/search-sourcegraph-1.2.0.tgz",
            "sha256": "<64-hex>",
            "signature": "<optional, verified-tier only>"
          },
          "implements": [{ "slot": "@broject/search.provider", "semver": "^1" }],
          "minCore": "0.5.0"
        }
      ]
    }
  ]
}
```

Normative rules:

- The manifest must declare exactly one `namespace`: lowercase
  `[a-z0-9][a-z0-9-]*`. A registry without a namespace, or with a
  namespace claiming the empty string, is invalid and fails setup.
- Every plugin in a registry is published under that registry's namespace.
  A plugin entry must never carry its own namespace or override the
  registry's.
- Every version entry must carry `artifact.sha256`. The hash covers the
  bundled artifact (or file-tree manifest for multi-file plugins — the
  exact construction is BRO-63's), never just an entrypoint. Setup aborts
  on hash mismatch; there is no warn-and-continue.
- `artifact.type` is `tarball` (content at `url`) or `git` (`url` plus
  `ref` pinned to a full commit SHA). Floating refs — branch names, tags
  that are not pinned in the lockfile, `latest` — are invalid at setup.
- The registry repository itself is fetched through bootstrap-core's
  hash-verified fetch and cached under
  `~/.cache/bro/registries/<url-sha256>/`. When the pinned registry ref is
  already in cache and the network is unreachable, setup may proceed from
  cache with one structured stderr warning (`registry.offline_cache`);
  otherwise setup fails loud. *Bet: offline-cache reuse is acceptable
  because the lockfile, not the registry, is the runtime truth.*

### Namespaces: ownership without squatting

- The unqualified namespace is **not claimed**. Every plugin reference, in
  config, CLI, or another plugin's declarations, is `@<namespace>/<name>`.
  An unqualified plugin reference is a setup error
  (`registry.unqualified_reference`), never silently resolved against a
  default source. The only short names that exist are aliases (below).
- `@broject` is the namespace of bro's official registry and of everything
  that ships in bro itself. Nothing in the machinery prevents a private
  registry from *writing* `namespace: "broject"` in its own manifest —
  the protection is trust-tier-based, not cryptographic: `verified` tier
  is only ever assigned to the official registry source, so a squatting
  registry can never smuggle its content in as verified. *Bet: tier-based
  protection is sufficient in v1; cryptographic namespace ownership is a
  non-goal.*
- Facade slot ids are namespaced by registry origin the same way:
  `@broject/search.provider`. Two registries may both declare a
  `search.provider` slot; both are visible as distinct namespaced ids.
  Collisions are never silently merged — the operator resolves them in
  config (active lists and aliases), and an ambiguous unqualified
  reference fails setup.
- Two enabled sources declaring the *same* namespace fail setup loudly
  (`registry.namespace_collision`). There is no operator override that
  makes one namespace mean two registries; the operator must disable one
  source or fix the manifest.

### Multi-source config

Config declares sources in `bro.config.ts`:

```ts
export default defineConfig({
  sources: [
    { name: "official", url: "https://github.com/broject/bro-registry", ref: "v1" },
    { name: "corp", url: "git@git.corp.example.com:platform/bro-registry.git", ref: "main" },
    { name: "scratch", path: "~/dev/my-bro-registry" },
  ],
});
```

- `sources` is an ordered list. Order is diagnostic only (error messages,
  `bro plugins list` output); it never affects resolution, because all
  references are namespaced. Any order-dependence would be hidden
  resolution and is forbidden.
- Across BRO-64 config layers, `sources` is one whole ordered replacement
  unit: the highest-precedence layer that declares the key defines every
  entry. Layers never concatenate or merge source arrays by name; an empty
  array is how a higher layer removes lower-precedence sources. Inside one
  layer, order remains diagnostic only.
- Each source `name` is a non-empty diagnostic label and must be unique
  within the configured source list. Each source is exactly one of: `url`
  (git remote), or `path` (local filesystem registry, the `local` tier
  origin). A `url` is a remote transport or scp-like SSH spelling; local
  filesystem spellings (relative, absolute, or `file:`) are invalid there
  and must be declared as `path` instead. A `path` must be absolute or
  home-relative (`~` or `~/...`); cwd-relative spellings are invalid in v1
  because one layered config must not mean different registries by
  invocation directory. `ref` pins the
  registry revision; absent `ref` means the default branch, which setup
  resolves to a commit SHA recorded in the lockfile — the lockfile never
  carries a floating reference.
- Trust tier is assigned by origin, per BRO-66: the official registry
  source (exact URL pinned in bootstrap-core) yields `verified`; any other
  operator-added git source yields `org`; `path` sources yield `local`.
  A source entry must never declare its own tier — trust is derived, not
  negotiated. `untrusted` is assigned only by explicit `--untrusted`
  install, not by source configuration.
- The corporate persona requires no special machinery: it is one config
  with two sources. Authentication to private registries is git's own
  (SSH keys, credential helpers); bro never invents registry credentials
  and never stores tokens in config or lockfile. Password userinfo is
  invalid in every URL scheme because the immutable origin projection
  records the source URL; username-only SSH spelling such as
  `ssh://git@host/repo.git` remains valid transport configuration.
- Adding or removing a source, or changing any `ref`, is a config change:
  it takes effect only by re-running `bro setup`, which rewrites
  `bro.lock`. Nothing re-resolves at runtime.

### Registry lock projection

Setup records the resolved source table under the BRO-63 projection key
`bro-65.registries`. The value schema is versioned and closed:

```ts
interface Bro65RegistriesProjection {
  version: 1;
  sources: {
    name: string;
    namespace: string;
    tier: "verified" | "org" | "local";
    revision: string; // full commit SHA, never the floating ref spelling
    origin:
      | { type: "git"; url: string }
      | { type: "path"; path: string };
  }[];
}
```

`sources` preserves config order because that order is diagnostic. The
projection must not carry `ref`, cache paths, offline-cache state, or
credentials: revision is the immutable registry truth, transport state is
not registry state, and credentials never enter config or lockfile. An
empty configured source list records `sources: []`, so removing the last
source cannot leave a stale preserved projection behind.

### Aliases: resolution into the lockfile

`aliases` in `bro.config.ts` map short names to qualified references:

```ts
export default defineConfig({
  aliases: {
    "search": "@broject/search",                      // plugin reference
    "search.provider": "@broject/search.provider",    // slot id
  },
});
```

- Aliases are pure ergonomics. They never create trust, never fetch
  anything, never bypass resolution: the target must resolve through the
  normal source machinery or setup fails (`registry.alias_dangling`).
- Alias expansion happens entirely at setup time. `bro.lock` records the
  expanded alias table; runtime reads only the lockfile and never
  re-expands. Changing an alias = re-running setup.
- Layering follows the config doctrine: per-key replacement across layers
  (`local > project > global`), no merge magic. An operator alias that
  rebinds a preset-populated key wins within the layering rules; this is
  rebinding by design, not a conflict.
- An alias key must never collide with an existing qualified reference in
  a way that changes its meaning silently: if the alias target string is
  itself unqualified, setup fails. Alias chains (alias → alias) are
  forbidden; targets must be fully qualified.
- **Default presets must populate aliases.** The preset shipping bro's own
  plugin set includes the alias entries that make canonical CLI ergonomics
  work — `bro search`, not `bro @broject/search` — without any operator
  typing. A preset that introduces a plugin or facade without its alias
  entries is incomplete; this is a round-3 hardening requirement, not a
  convenience.
- Alias absence must never break correctness: every surface that accepts
  an alias also accepts the fully qualified form, and documentation must
  show the qualified form at least once before using the short one.

### What setup records

For everything in this spec, `bro setup` writes into `bro.lock` (shape
owned by BRO-63): each source with its resolved commit SHA, each plugin as
`@<namespace>/<name>@<exact-version>` with artifact SHA-256 and assigned
trust tier, the expanded alias table, and the namespaced slot table.
Anything not in the lockfile does not exist at runtime.

## Verify

- `bro spec lint` accepts this document and the facade-arch index remains
  valid.
- A registry missing `namespace`, carrying a floating artifact reference,
  or failing hash verification aborts setup with a named diagnostic.
- An unqualified plugin reference fails setup; the same reference through
  a preset-populated alias resolves to the identical lockfile entry as the
  qualified form.
- Two sources declaring one namespace fail setup; two registries
  declaring one slot id both appear, namespaced, in the slot table.
- A config with the official source plus one private git source resolves
  both namespaces in one `bro setup` run, assigning `verified` and `org`
  tiers respectively, with no credentials in `bro.lock`.
- An operator alias rebinding a preset key produces exactly the operator's
  target in the lockfile, per layer precedence.
- Safe mode boots with zero plugins and zero registries green; the
  marketplace machinery is never required for recovery.

## Open points

1. **Slot-id qualification in config keys.** Vision §4's config example
   keys slots unqualified (`"search.provider"`) while §6 namespaces slot
   ids by registry origin. This spec decides: unqualified config keys are
   alias lookups, expanded at setup like any other alias, and preset
   aliases are what make the §4 example valid. The sources never say this
   explicitly; if BRO-63/BRO-64 decide config keys are canonically
   qualified instead, the alias mechanism for slot ids must be re-cut.
2. **Signature scheme for `verified`.** §7 requires signatures for
   verified artifacts but no key-distribution or verification mechanism is
   specified anywhere in the sources; the boundary with BRO-66 (does it
   own signing?) is undecided. Until resolved, `artifact.signature` is
   opaque to this spec.
3. **Offline-cache reuse window.** Whether cached-registry reuse under
   network failure needs a staleness bound (or operator opt-in) is
   undecided; the bet above assumes lockfile-truth makes it safe.
4. **Registry ref pinning.** Whether `ref` absence (default branch)
   should be allowed at all, versus requiring an explicit ref — the
   lockfile pins the SHA either way, but silent drift of what a re-setup
   resolves may violate the pinned-never-floating doctrine.
