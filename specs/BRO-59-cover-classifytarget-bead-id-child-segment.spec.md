---
template: brotocol/spec@2
id: BRO-59
title: "Cover classifyTarget bead-id child-segment boundary"
status: draft
area: "cli/ship"
owns: []
beads: []
aliases: []
---

# BRO-59 — Cover classifyTarget bead-id child-segment boundary

## Problem

classifyTarget lacks a focused regression test for the numeric child-segment boundary: a known bead id with four numeric child segments should classify as a bead, while the same id shape with five numeric child segments should remain free text. Without this test, the boundary can regress unnoticed.

## Design

Add one small regression test in the existing packages/cli/src/commands/ship-args.test.ts covering only this boundary. The test uses a known bead id shape and asserts four numeric child segments classify as a bead and five numeric child segments classify as free text. Scope is limited to that test file; no production code, generated files, scanner config, or hot paths change.

## Requirements

- R1: Add a regression test in packages/cli/src/commands/ship-args.test.ts asserting classifyTarget treats a known bead id with four numeric child segments as a bead, while the same id shape with five numeric child segments stays free text; scope only that test file with no production code, generated files, scanner config, or hot paths. test: `sh -c 'test -d node_modules || npm ci --no-audit --no-fund; cd packages/cli && node --import tsx --test src/commands/ship-args.test.ts'`

## Verify

Run the ship-args test file and confirm the new boundary case passes, proving four numeric child segments classify as a bead and five numeric child segments remain free text without touching production or generated code.
