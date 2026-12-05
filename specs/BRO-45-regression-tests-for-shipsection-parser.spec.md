---
template: brotocol/spec@2
id: BRO-45
title: "Regression tests for shipSection parser"
status: draft
area: "cli/ship"
owns:
  - "packages/cli/src/commands/ship-config.test.ts"
beads: []
aliases: []
---

# BRO-45 — Regression tests for shipSection parser

## Problem

The existing `shipSection` parser in `packages/cli/src/commands/ship-config.ts` encodes defaulting, validation, and warning/fallback behavior but has no focused regression test. Changes to ship config parsing could silently break defaults, accept unsafe guard commands, or mishandle invalid delegate pins.

## Design

Add a new node:test file `packages/cli/src/commands/ship-config.test.ts` that imports `shipSection` and asserts current behavior with small, focused cases. Cover the absent-section default, a valid parse, invalid timeout rejection, `--no-verify` prePush rejection, and the delegate-model-without-provider warning fallback while preserving valid prePush. Keep scope to this single test file; no production code, generated files, scanner config, or hot paths.

## Requirements

- R1: Add `packages/cli/src/commands/ship-config.test.ts` with node:test assertions that `shipSection(undefined)` returns default `evidence.timeoutMin` (30), empty `prePush`, and empty `delegate`, and that a valid config parses `evidence.timeoutMin`, a trimmed `prePush` command, and `delegate.provider`/`delegate.model`; test: `sh -c 'cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R2: Add node:test assertions that `shipSection` fails loudly for invalid `evidence.timeoutMin` values and rejects a `prePush` command containing `--no-verify`; test: `sh -c 'cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`
- R3: Add a node:test assertion that `shipSection` handles `delegate.model` without `delegate.provider` by falling back to the default delegate and emitting a warning, while keeping a valid `prePush` command configured; test: `sh -c 'cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'`

## Verify

Run `sh -c 'cd packages/cli && node --import tsx --test src/commands/ship-config.test.ts'` and confirm the new test file passes, covering absent-section defaults, valid parsing, invalid timeout rejection, --no-verify rejection, and delegate-model-without-provider warning fallback with preserved prePush.
