# bro-7yv — /bro becomes a profile-driven semantic router

Status: draft for approval
Bead: bro-7yv

## Intent and why

`/bro` today is a static dispatch table: exact family name → CLI call. It
cannot express intent (`/bro why is CI red`, `/bro explain the act gate`),
and the agent that receives it carries no bro identity — the discipline
(ambient state is context, probe lessons first, gates before done) lives
scattered across `AGENTS.md` and individual skills.

The rework makes `/bro <prompt>` a *prompt*: the agent adopts the **bro
profile**, scans the bro skills attached to the session, routes to the
best match, and proceeds under that skill's policy. The profile itself
must be **injectable**: plugins and config layers can change bro's
personality and behavior without forking the skill.

## Goals

1. `/bro <anything>` works: exact family names keep deterministic
   fast-path dispatch; everything else routes by intent against the
   attached bro skills; unmatched prompts are answered directly
   in-character using bro state (status, lessons, beads).
2. A composable profile: new `bro profile` CLI command emits the merged
   profile text — core default ⊕ global config ⊕ project config ⊕
   gitignored local config (later layers append; an identical restatement
   moves to the latest position — exact-match is the only conflict signal
   in v1, a reworded rule appends).
3. Personality and behavior are injectable **separately**:
   - *personality* — tone/voice (how bro speaks)
   - *behavior* — operating discipline (gates, drills, lessons,
     ambient-state stance)
4. The plugin contribution contract is the same shape as the config
   fragment contract, so a future `plugins` surface can contribute
   fragments without a second mechanism (v1 ships the seam, not the
   marketplace).
5. `/bro` and `/bro help` keep printing plugin help.

## Non-goals

- No profile marketplace, UI, or per-client profile variants in v1 —
  every client resolves the same composed profile.
- No spawning a separate agent: the *current* agent adopts the profile.
- No changes to the other ~60 skills; `/bro` only routes to them.
- No structured override DSL (per-line replace, section deletion) —
  append semantics only in v1.

## Anti-goals (failure modes)

- `/bro` becoming a mirror of the full CLI help.
- Profile text duplicating skill mechanics — profile says *who bro is
  and how it operates*; skills say *how to do a specific job*. A rule
  that belongs in `skills/act/SKILL.md` stays there.
- Hand-editing generated adapters — `skills/bro/SKILL.md` is canonical;
  `commands/bro.md` and plugin copies come from `scripts/gen-plugins.ts`
  (`check:plugins` gates drift).

## Approaches considered

- **A. Inline profile in the skill** — simplest, but nothing can inject;
  rejected once injectability became a requirement.
- **B. Full plugin contribution contract now** — manifest schema, merge
  order, install plumbing for fragments; heavy with no second consumer
  yet; deferred.
- **C. Composable `bro profile` command + config layers (picked)** — the
  CLI owns composition; config layers own injection; the fragment shape
  doubles as the future plugin contract. Smallest seam that satisfies
  the constraint.

## The design

### `bro profile` command (`packages/cli/src/commands/profile.ts`)

```text
bro profile            # print the composed profile (agent-readable text)
bro profile --json     # { personality: [...], behavior: [...], sources: [...] }
```

Composition, in order (each layer appends; an identical restatement
moves to the latest position — reworded rules append, exact-match is
the only conflict signal in v1):

1. **Core default** — shipped in the CLI. Two sections:
   *Personality* (concise, direct, cites evidence, links PRs as links,
   never performatively agreeable) and *Behavior* (ambient state is
   context not a block; probe lessons before re-investigating; run the
   gate before claiming done; drill invariants on descent; fail loudly
   on project errors; never hand-edit generated code).
2. **Global config** — `~/.config/bro/config.json` `profile` section.
3. **Project config** — `bro.config.json` (JSONC, parsed with its
   parser) `profile` section.
4. **Local config** — gitignored local layer, same shape.

Config shape (all layers):

```jsonc
{
  "profile": {
    "personality": "concise, evidence-first",  // string or string[]
    "behavior":    ["close drill frames with --result"]
  }
}
```

Schema goes into `packages/cli/schemas/bro.config.schema.json`.

### `/bro` skill rewrite (`skills/bro/SKILL.md`, canonical)

The skill body becomes the routing prompt:

1. **Adopt the profile** — run `bro profile` (or
   `npx -y @broject/bro@0.3 profile`) and operate under it. If the CLI
   is unavailable, fall back to the embedded short profile at the bottom
   of the skill (core default, abridged).
2. **Fast path** — exact family name from the compact dispatch table →
   read that family's `skills/<name>/SKILL.md`, proceed under its
   policy (existing behavior, unchanged).
3. **Route by intent** — otherwise scan the bro skills attached to this
   session, match the prompt against skill descriptions, pick the single
   best match, read its SKILL.md fully, proceed. Two close candidates →
   one clarifying question.
4. **No match** — answer directly under the profile, using bro state
   (`bro status`, `bro self learn`, open beads) when it helps.
5. Bare `/bro` and `/bro help` — plugin help only, as today.

Kept rules: read the skill before driving a family; never re-derive
mechanics in the prompt (a gap is a skill change); render PR references
as links.

## What's left to the builder

- Exact CLI verb placement (`bro profile` vs `bro self profile`) and
  output wording.
- The final wording of the core default personality/behavior text.
- Test placement (composition order, layer precedence, JSONC parsing,
  `--json` shape) following existing command test patterns.
- `gen-plugins` / `check:plugins` freshness after the skill edit.

## Constraints

- Consumer conventions: keep changes small; cognitive complexity ≤15;
  verify with the exact CI commands (`npm run check:sast`, then
  `check:codescene` on the commit range) before pushing.
- The embedded fallback profile must stay short — the skill is inlined
  into every client's context on invocation.
