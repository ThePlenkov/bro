---
template: brotocol/spec@2
id: BRO-61
title: "BRO-61: cover empty inline --delegate= value in ship argv parsing"
status: draft
area: "cli"
owns:
  - "packages/cli/src/commands/ship-args-empty-delegate.test.ts"
beads: []
aliases: []
---

# BRO-61 — BRO-61: cover empty inline --delegate= value in ship argv parsing

## Problem

The ship command argv parser lacks a focused regression test for the empty inline delegate boundary: `--delegate=` should be rejected with a clear value error, while a non-empty inline value like `--delegate=judge` must continue to parse. Without this test, the boundary could regress unnoticed.

## Design

Add a single small test file under `packages/cli/src/commands/` that imports `parseShipArgv` and covers exactly this argv-validation boundary. One case asserts `--delegate=` is rejected with a `--delegate needs a value` error; the other asserts `--delegate=judge` parses with delegate `judge`. No production code, generated files, scanner config, existing test files, or hot paths change.

## Requirements

- R1: Add `packages/cli/src/commands/ship-args-empty-delegate.test.ts` covering exactly one argv-validation boundary: `parseShipArgv` rejects `--delegate=` with a `--delegate needs a value` error, while `--delegate=judge` still parses as delegate `judge`. Scope is limited to this new test file only. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args-empty-delegate.test.ts'`

## Verify

Run the acceptance command and confirm the new test passes, proving `--delegate=` is rejected with the expected error while `--delegate=judge` still parses, with no changes outside the scoped test file.
