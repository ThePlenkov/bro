---
template: brotocol/spec@2
id: BRO-57
title: "BRO-57: ship-store parseShipRun rejects wrong schema version"
status: draft
area: "cli"
owns:
  - "packages/cli/src/commands/ship-store.test.ts"
beads: []
aliases: []
---

# BRO-57 — BRO-57: ship-store parseShipRun rejects wrong schema version

## Problem

The ship run store boundary parser parseShipRun is trusted to reject records this version cannot read, but there is no regression test pinning the wrong-schema-version case; a future change could silently accept an incompatible run record.

## Design

Add a single regression test in packages/cli/src/commands/ship-store.test.ts that constructs a run-shaped record with a wrong schema version and asserts parseShipRun returns null. The test covers only this store boundary behavior, uses the existing node:test style, and touches no production code, generated files, scanner config, or hot paths.

## Requirements

- R1: Add packages/cli/src/commands/ship-store.test.ts with exactly one regression case proving parseShipRun returns null for a run record with the wrong schema version instead of trusting it, scoped to that new test file only with no production code, generated files, scanner config, or hot-path changes, test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-store.test.ts'`.

## Verify

Run the scoped acceptance command and confirm the new ship-store regression test passes, demonstrating that parseShipRun rejects a run record carrying the wrong schema version.
