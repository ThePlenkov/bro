---
template: brotocol/spec@2
id: BRO-46
title: "Regression tests for shipSection config parser"
status: draft
area: "cli"
owns:
  - "packages/cli/src/commands/ship-config.test.ts"
beads: []
aliases: []
---

# BRO-46 — Regression tests for shipSection config parser

## Problem

The `shipSection` parser in `packages/cli/src/commands/ship-config.ts` has no dedicated regression test, leaving defaulting, validation, and warning/fallback behavior unpinned for the BRO-21 ship config surface.

## Design

Add a single node:test regression file `packages/cli/src/commands/ship-config.test.ts` that imports `shipSection` (and `DEFAULT_EVIDENCE_TIMEOUT_MIN` where useful) from `./ship-config.ts` and asserts parser behavior directly. Cases cover defaults for absent/empty input; valid `evidence.timeoutMin`, `prePush`, and `delegate` provider/model parsing; loud failure for invalid `evidence.timeoutMin`; rejection of a `prePush` command containing `--no-verify`; and `delegate.model` without `delegate.provider` falling back to the default delegate with a console warning while valid `prePush` remains configured (capture/restore `console.error`). Scope is limited to this new test file only; no production code, generated files, scanner config, or hot paths change.

## Requirements

- R1: Given no ship config input, `shipSection(undefined)` and `shipSection({})` return defaults (`evidence.timeoutMin` is the default budget, `prePush` is empty, `delegate` is empty). test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R2: Given valid config, `shipSection` parses `evidence.timeoutMin`, trims/parses `prePush` command strings, and parses `delegate.provider`/`delegate.model` when provider is present. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R3: Given invalid `evidence.timeoutMin` (non-integer or out of range), `shipSection` throws a loud error naming the key and bounds. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R4: Given a `prePush` entry containing `--no-verify`, `shipSection` rejects it with a loud error. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R5: Given `delegate.model` without `delegate.provider` alongside valid `prePush`, `shipSection` warns on console.error and falls back to the default delegate while preserving the parsed `prePush` commands. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`

## Open points

- delegate-warning-shape (implementer): The warning assertion should match the existing shipSection behavior (console.error message containing ship.delegate and fallback) without overfitting incidental wording beyond the stable key/message parts.

## Verify

Run the scoped acceptance command as written to execute the new regression test file: sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'. Confirm it passes and only packages/cli/src/commands/ship-config.test.ts was added with no production or generated changes.
