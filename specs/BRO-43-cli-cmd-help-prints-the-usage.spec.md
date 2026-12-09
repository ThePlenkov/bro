---
template: brotocol/spec@2
id: BRO-43
title: "CLI '<cmd> --help' prints the Usage block twice (core printUsage writes then throws the same text)"
status: draft
area: "cli"
owns:
  - "packages/core/src/exits.ts printUsage render path"
  - "packages/command/src/exits.ts printUsage parity"
  - "--help single-'Usage:'-line regression tests"
beads: []
aliases: []
---

# BRO-43 — CLI '<cmd> --help' prints the Usage block twice (core printUsage writes then throws the same text)

## Problem

BRO-21 dogfood on 2026-12-04 showed that 'bro ship --help' and 'bro merge --help' each print the Usage block twice on stdout. Root cause: packages/core/src/exits.ts:114-120 printUsage writes the usage text via usageWriter AND throws CommandError(text, code, text); the host boundary then renders the thrown message again, duplicating the block. packages/command/src/exits.ts:111 printUsage only throws, so the two implementations disagree and core's write-then-throw is the defect.

## Design

Establish a single render site for usage text. Align core's printUsage with the command package's throw-only behavior: remove the usageWriter write from packages/core/src/exits.ts printUsage and keep only the CommandError(text, code, text) throw, leaving the host boundary as the sole renderer. Preserve the existing exit code and usage text content. Add regression tests asserting that '<cmd> --help' stdout contains exactly one 'Usage:' line (at minimum ship and merge), and sweep the exit helpers for other write-then-throw paths that could double-render.

## Requirements

- R1: packages/core/src/exits.ts printUsage must not write usage text itself; it must only throw CommandError(text, code, text) so the host boundary renders usage exactly once.
- R2: packages/command/src/exits.ts:111 printUsage (throw-only) is the reference behavior; core printUsage must reach parity with it.
- R3: 'bro ship --help' and 'bro merge --help' must print exactly one 'Usage:' line on stdout with the full usage block rendered once.
- R4: Exit code and usage text content for --help must be unchanged from current behavior.
- R5: No other exit path regresses: exits.ts helpers must not introduce new double-render or lost-output behavior.
- R6: Automated regression tests must capture stdout for every command exposing --help and assert exactly one 'Usage:' line.

## Open points

- op-1 (implementer): Which side gives up rendering: strip the usageWriter write from core printUsage (throw-only, matching packages/command) or keep the core write and suppress the host boundary re-render for usage-bearing CommandError?
- op-2 (implementer): Should CommandError carry an explicit usage/help kind so the host can distinguish help from failures (stdout vs stderr, styling), or reuse the existing CommandError(text, code, text) shape?
- op-3 (spike): Scope: fix printUsage only, or spike a sweep of packages/core/src/exits.ts and the host boundary for other write-then-throw helpers that double-render (error, version, and similar paths)?

## Verify

Run the CLI test suite including new regression tests that capture stdout for each --help-capable command (at minimum 'bro ship --help' and 'bro merge --help') and assert exactly one 'Usage:' line plus an unchanged exit code; then run the existing core and command test suites to confirm no error or exit path regressed, and repeat the BRO-21 dogfood --help checks manually to confirm the Usage block renders exactly once.
