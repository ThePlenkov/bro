---
template: brotocol/spec@2
id: BRO-58
title: "Regression test: ship run-id path traversal boundary"
status: draft
area: "cli/ship"
owns:
  - "packages/cli/src/commands/ship-store-run-id.test.ts"
beads: []
aliases: []
---

# BRO-58 — Regression test: ship run-id path traversal boundary

## Problem

The ship run store validates run ids with `assertRunId` to prevent path traversal, but there is no focused regression test locking the boundary that rejects traversal-shaped ids while accepting the documented token alphabet.

## Design

Add a single node:test regression file that imports `assertRunId` from `./ship-store.ts` and covers one boundary behavior: a traversal-shaped id like `../outside` is rejected, while a token-alphabet id is accepted. No production code, generated files, scanner config, or hot paths change.

## Requirements

- R1: Add `packages/cli/src/commands/ship-store-run-id.test.ts` covering exactly one ship run-id boundary behavior: `assertRunId` rejects path-traversal run ids such as `../outside` while accepting the documented token alphabet (`[A-Za-z0-9._-]+`). Scope only that new test file; no production code, generated files, scanner config, or hot paths. Acceptance: test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-store-run-id.test.ts'`.

## Open points

- op-1 (implementer): Whether to include additional invalid-id cases beyond the single traversal boundary in this slice.

## Verify

Run the scoped acceptance command as written to confirm the new regression test passes: sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-store-run-id.test.ts'. Confirm only the named test file is added and no production, generated, scanner-config, or hot-path files change.
