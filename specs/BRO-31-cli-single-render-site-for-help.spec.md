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

'CMD --help' prints the usage text twice. packages/core/src/exits.ts printUsage writes the usage text via usageWriter and also throws a CommandError carrying the same text; the host boundary renders the thrown error, so the identical usage block is emitted a second time. There is no single agreed render site for usage text and no test pinning how many times 'Usage:' may appear.

## Design

Establish one render site for usage text. Preferred shape: printUsage in packages/core/src/exits.ts writes the usage text exactly once via usageWriter and no longer throws a CommandError carrying that text; the --help path terminates through the normal exit path, and the host boundary renders CommandError messages only for genuine errors, with any host-side special case for usage-bearing errors removed. The alternative shape (printUsage stops writing and only a typed usage/help error crosses the boundary, which the host renders once) stays live as an open point. Either way the invariant is identical: a single invocation emits the usage block at most once, and a regression test at the CLI boundary captures a --help invocation and asserts exactly one line beginning with 'Usage:'.

## Requirements

- R1: printUsage in packages/core/src/exits.ts emits the usage text through exactly one mechanism - the usageWriter write or the thrown CommandError - never both.
- R2: The host boundary renders usage text at most once per invocation; no code path can emit the same usage block twice.
- R3: A 'CMD --help' invocation prints exactly one line beginning with 'Usage:' (matched case-insensitively — existing usage text casing varies).
- R4: A regression test invokes a core-backed subcommand's --help (e.g. 'bro cleanup --help' — bare 'bro --help' routes through the command renderer, not core printUsage, so it cannot regress-cover the core path), and asserts exactly one 'Usage:' line **on stdout** — a stderr-only render breaks the established 'bro --help | grep' contract even if combined output passes.
- R5: 'CMD --help' exits with code 0 — existing core documentation and CLI tests already specify this; the pin makes it explicit so the refactor cannot silently change it.
- R6: Every caller of printUsage inherits the single-render behavior; no caller bypasses the chosen render site, and non-usage error rendering (e.g., unknown flag messages) is unchanged.

## Open points

- render-site (implementer): Which site becomes the single renderer of usage text: core's usageWriter or the host boundary's error handler?
- exit-code (resolved): exit 0 — see R5.
- sibling-scope (resolved): the invariant covers **every** printUsage caller, including invalid-argument usage paths — scoping to --help alone would leave the duplicate render in place, contradicting R1/R6. --version is out of scope (no usage text involved).

## Verify

Add and run the regression test: invoke a core-backed subcommand with --help in a spawned or otherwise captured process, assert stdout contains exactly one line matching /^usage:/i, and assert exit code 0. Run the existing core and CLI test suites to confirm no output or exit-code regressions, and spot-check one non-help error path (e.g., an unknown flag) to confirm its message still renders exactly once.
