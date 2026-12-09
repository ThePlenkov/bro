---
template: brotocol/spec@2
id: BRO-59
title: "Regression test for classifyTarget bead-id boundary"
status: draft
area: "cli"
owns: []
beads: []
aliases: []
---

# BRO-59 — Regression test for classifyTarget bead-id boundary

## Problem

classifyTarget's boundary between a known bead id and free text is not pinned by a focused regression test: a known bead id with four numeric child segments should classify as a bead, while the same id shape with five numeric child segments should remain free text.

## Design

Add one small regression test in the existing packages/cli/src/commands/ship-args.test.ts that exercises classifyTarget at this exact boundary. Use a known bead id shape with four numeric child segments and assert bead classification, then assert the same shape extended to five numeric child segments is treated as free text. No production code, generated files, scanner config, or hot paths change.

## Requirements

- R1: Add a regression test in packages/cli/src/commands/ship-args.test.ts covering exactly one target-classification boundary: classifyTarget treats a known bead id with four numeric child segments as a bead, while the same id shape with five numeric child segments stays free text. Scope only that test file; no production code, generated files, scanner config, or hot paths. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args.test.ts'`

## Open points

- test-fixture-shape (implementer): Pick the concrete known bead id and five-segment variant used by the test so they follow existing fixtures/conventions in ship-args.test.ts.

## Verify

Run the scoped ship-args test command and confirm it passes, showing the new boundary case is covered without touching production code or files outside packages/cli/src/commands/ship-args.test.ts.
