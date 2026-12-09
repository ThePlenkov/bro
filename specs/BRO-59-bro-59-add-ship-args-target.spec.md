---
template: brotocol/spec@2
id: BRO-59
title: "BRO-59: Add ship-args target classification boundary regression test"
status: draft
area: "cli/ship"
owns:
  - "packages/cli/src/commands/ship-args.test.ts"
beads: []
aliases: []
---

# BRO-59 — BRO-59: Add ship-args target classification boundary regression test

## Problem

The existing ship-args tests do not pin the exact target-classification boundary for bead-like ids with trailing numeric segments, leaving ambiguity about when classifyTarget should treat an input as a known bead versus free text.

## Design

Add one small regression test case in the existing ship-args test file that exercises classifyTarget at the single boundary: a known bead id with four numeric child segments classifies as a bead, while the same id shape with five numeric child segments remains free text. The change is test-only, contained to one atomic slice, and touches no production code, generated files, scanner config, or hot paths.

## Requirements

- R1: In packages/cli/src/commands/ship-args.test.ts, add a regression test covering exactly one target-classification boundary: classifyTarget treats a known bead id with four numeric child segments as a bead, while the same id shape with five numeric child segments stays free text; scope is limited to that test file with no production code, generated files, scanner config, or hot path changes. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args.test.ts'`

## Verify

Run the ship-args test file and confirm the new boundary case passes, proving the four-segment known bead id is classified as a bead while the five-segment same-shape id is classified as free text, with no changes outside the scoped test file.
