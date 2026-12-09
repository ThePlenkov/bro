---
template: brotocol/spec@2
id: BRO-60
title: "Regression test for classifyTarget bead depth boundary"
status: draft
area: "cli/ship"
owns:
  - "packages/cli/src/commands/ship-args-bead-depth.test.ts"
beads: []
aliases: []
---

# BRO-60 — Regression test for classifyTarget bead depth boundary

## Problem

`classifyTarget` accepts bead-shaped ids only up to four numeric child segments; the boundary at four versus five segments is not pinned by a focused regression test, so a future change to bead-shape parsing could misclassify deep bead ids as free text or accept over-deep ids as beads.

## Design

Add a single new node:test regression file under packages/cli/src/commands that imports `classifyTarget` from ./ship-args.ts and asserts exactly one target-classification boundary: a known bead id with four numeric child segments classifies as `{ kind: 'bead', id }`, while the same base id shape with five numeric child segments classifies as free text `{ kind: 'text', text }` even when the store would recognize the string. Scope is limited to this new test file; no production code, generated files, scanner config, existing tests, or hot paths change.

## Requirements

- R1: Add only packages/cli/src/commands/ship-args-bead-depth.test.ts; do not modify production code, generated files, scanner config, existing test files, or hot paths. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args-bead-depth.test.ts'`
- R2: The new test covers exactly one target-classification boundary for classifyTarget: a known bead id with four numeric child segments resolves as kind `bead` with the original id, while the same id shape with five numeric child segments resolves as kind `text` with the original trimmed text (not a bead). test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args-bead-depth.test.ts'`

## Verify

Run the scoped acceptance command and confirm the new test file passes and asserts only the four-vs-five numeric child-segment classifyTarget boundary: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args-bead-depth.test.ts'`.
