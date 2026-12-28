# bro-649 — extract the consumable debt-collection core

## Problem

`@broject/debt` carries the canonical review-debt model and the pure
thread-to-ledger collection logic, but both are inseparable from bro's
local config and ledger plumbing. Tools such as `gh-debt` therefore
re-implement adjacent GitHub debt collection by shelling out to
`gh api graphql` privately, duplicating the item model, search document
fragments, parsing, and classification rules.

The extraction target is not bro's ledger: beads sync, label state,
author-policy file loading, harvest archives, and command wiring are
bro-specific and stay in `@broject/debt`.

## Decision

Add a publishable workspace package `@broject/debt-core` under
`packages/debt-core`. It is dependency-free at runtime and exposes four
small surfaces:

1. **Debt model** — the ledger-compatible `DebtRecord`, status,
   priority, overlay, summary, and author-policy types plus the stable
   fingerprint/body-preview/area helpers. The JSONL schema does not
   change.
2. **Review-thread collection** — host-neutral review-thread types and
   a pure `collectThreads` pipeline. The caller supplies an
   `AuthorPolicy`; reading that policy from bro config remains in
   `@broject/debt`.
3. **Collector contracts** — transport-neutral collector context,
   collector function/dedupe types, `baseDebtRecord`, review-thread
   dedupe, and upstream-resolution helpers shared by debt feeds.
4. **GitHub debt queries** — reusable GraphQL search documents,
   qualifier builders, response normalizers, and a small `gh api
   graphql` transport for the attention-debt use case (PRs requesting
   review and assigned open issues). Query construction is data-driven;
   callers may inject another transport when embedding the package.

`@broject/debt` consumes the package for the model, text helpers, and
review-thread classification/collection pipeline while preserving every
existing export and behavior. Existing ledger files, fingerprints,
classification outcomes, note rows, and skip counters remain unchanged.

## Non-goals

- No change to the `gh-debt` repository in this PR.
- No move of beads synchronization, PR labels, harvest storage, plan
  handling, or scanner-specific collectors.
- No rewrite of bro's GitHub connector. The connector can adopt the
  shared review-thread fragments later without blocking this extraction.

## Tests

- `@broject/debt` tests pass before and after the refactor.
- New `@broject/debt-core` tests cover classification compatibility,
  note-row semantics, collector helpers, GitHub qualifiers/response
  normalization, and GraphQL transport argument construction.
- Typecheck the new package and `@broject/debt`; run the monorepo build
  plus the pre-push SAST and CodeScene gates.
