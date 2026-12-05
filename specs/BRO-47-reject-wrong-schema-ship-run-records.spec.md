---
template: brotocol/spec@2
id: BRO-47
title: "Reject wrong-schema ship run records"
status: draft
area: "cli/ship"
owns:
  - "packages/cli/src/commands/ship-store.test.ts"
beads: []
aliases: []
---

# BRO-47 — Reject wrong-schema ship run records

## Problem

parseShipRun lacks a regression test proving it rejects persisted ship run records whose schema version does not match the expected version, so a regression could silently trust incompatible stored data.

## Design

Add a focused regression test in packages/cli/src/commands/ship-store.test.ts that feeds parseShipRun a run record with an incorrect schema version and asserts it returns null. Limit the change to this single new test file and this one store boundary behavior; do not touch production code, generated files, scanner config, or hot paths.

## Requirements

- R1: Add packages/cli/src/commands/ship-store.test.ts covering exactly one store boundary behavior: parseShipRun returns null for a run record with the wrong schema version instead of trusting it. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-store.test.ts'`

## Verify

Run the scoped ship store test command and confirm the new wrong-schema-version case passes, demonstrating parseShipRun rejects incompatible persisted run records without any production code changes.
