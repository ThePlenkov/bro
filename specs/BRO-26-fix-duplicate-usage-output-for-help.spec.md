---
template: brotocol/spec@2
id: BRO-26
title: "Fix duplicate usage output for --help"
status: draft
area: "packages/core"
owns:
  - "packages/core/src/exits.ts"
beads: []
aliases: []
---

# BRO-26 — Fix duplicate usage output for --help

## Problem

In packages/core/src/exits.ts, printUsage writes the usage text through usageWriter and then throws a CommandError carrying the same usage text. The top-level exit handler renders the CommandError message, so <cmd> --help prints the usage block twice. This is the bro-mjv6e regression: help output is noisy and cannot be reliably parsed.

## Design

Make printUsage the single render site for help output. It writes usage once via usageWriter and then raises a control-flow exception that deliberately carries no usage text (or marks the CommandError as already printed) so the exit handler does not render the message a second time. The exit handler should catch this exception, refrain from writing anything, and terminate with the appropriate exit status for an explicit --help request. Add a regression test that captures the full output of a --help invocation and asserts exactly one line starts with 'Usage:'.

## Requirements

- R1: printUsage must be the single code path that writes usage text for a --help invocation.
- R2: After printUsage writes usage, the resulting control-flow exception must not cause the usage text to be written again.
- R3: The command must stop after help is shown; it must not continue parsing or executing the command body.
- R4: A regression test must assert that <cmd> --help output contains exactly one 'Usage:' line.

## Open points

- op-usage-exception (implementer): How should printUsage signal that usage has already been rendered while still stopping command execution?

## Verify

Add a regression test to packages/core (e.g., in the existing exits test file) that runs a representative command with --help, captures stdout and stderr together, and asserts the output contains exactly one line whose trimmed text starts with 'Usage:'. Run the package test suite; all tests must pass. Also manually invoke a core binary with --help and confirm the combined output shows the usage block exactly once.
