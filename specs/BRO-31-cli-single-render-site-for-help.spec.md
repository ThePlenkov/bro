---
template: brotocol/spec@2
id: BRO-31
title: "CLI: single render site for --help usage"
status: draft
area: "cli"
owns:
  - "packages/core/src/exits.ts (printUsage and its CommandError path)"
  - "host boundary rendering of usage and CommandError text"
  - "regression test asserting exactly one Usage: line for --help"
beads: []
aliases: []
---

# BRO-31 — CLI: single render site for --help usage

## Problem

'<cmd> --help' prints the usage text twice. packages/core/src/exits.ts printUsage writes the usage text via usageWriter and also throws a CommandError carrying the same text; the host boundary renders the thrown error, so the identical usage block is emitted a second time. There is no single agreed render site for usage text and no test pinning how many times 'Usage:' may appear.

## Design

Establish one render site for usage text. Preferred shape: printUsage in packages/core/src/exits.ts writes the usage text exactly once via usageWriter and no longer throws a CommandError carrying that text; the --help path terminates through the normal exit path, and the host boundary renders CommandError messages only for genuine errors, with any host-side special case for usage-bearing errors removed. The alternative shape (printUsage stops writing and only a typed usage/help error crosses the boundary, which the host renders once) stays live as an open point. Either way the invariant is identical: a single invocation emits the usage block at most once, and a regression test at the CLI boundary captures a --help invocation and asserts exactly one line beginning with 'Usage:'.

## Requirements

- R1: printUsage in packages/core/src/exits.ts emits the usage text through exactly one mechanism - the usageWriter write or the thrown CommandError - never both.
- R2: The host boundary renders usage text at most once per invocation; no code path can emit the same usage block twice.
- R3: A '<cmd> --help' invocation prints exactly one line beginning with 'Usage:'.
- R4: A regression test covers the --help invocation, captures the combined output, and asserts exactly one 'Usage:' line.
- R5: The --help exit code is pinned by a test so the render-site refactor cannot silently change it.
- R6: Every caller of printUsage inherits the single-render behavior; no caller bypasses the chosen render site, and non-usage error rendering (e.g., unknown flag messages) is unchanged.

## Open points

- render-site (implementer): Which site becomes the single renderer of usage text: core's usageWriter or the host boundary's error handler?
- exit-code (implementer): What exit code should '<cmd> --help' produce once the throw no longer (or still does) drive it?
- sibling-scope (spike): Should the single-render invariant be verified (or fixed) for sibling exit paths such as invalid-args usage and --version, or scoped strictly to --help?

## Verify

Add and run the regression test: invoke the CLI with --help in a spawned or otherwise captured process, assert the combined stdout/stderr contains exactly one line matching /^Usage:/, and assert the exit code agreed in the open points. Run the existing core and CLI test suites to confirm no output or exit-code regressions, and spot-check one non-help error path (e.g., an unknown flag) to confirm its message still renders exactly once.
