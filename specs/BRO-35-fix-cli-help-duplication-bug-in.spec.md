---
template: brotocol/spec@2
id: BRO-35
title: "Fix CLI help duplication bug in printUsage"
status: draft
area: "packages/core"
owns:
  - "core"
beads: []
aliases: []
---

# BRO-35 — Fix CLI help duplication bug in printUsage

## Problem

In packages/core/src/exits.ts, the printUsage function both writes the usage text to output and throws the same text, causing 'bro ship --help' to print the Usage block twice due to duplicate rendering.

## Design

Refactor printUsage to have a single render site for the usage message: either write to stdout without throwing, or throw without prior write, ensuring the usage text is rendered exactly once. Update the help invocation path accordingly. In the same atomic slice, add a regression test that executes 'bro ship --help' and asserts exactly one 'Usage:' line is printed.

## Requirements

- R1: Modify printUsage in packages/core/src/exits.ts to consolidate to one render site for the usage text so that 'bro ship --help' prints the Usage block exactly once, and add a regression test in the same atomic slice that verifies a '--help' invocation outputs exactly one 'Usage:' line.

## Verify

Execute the added regression test to confirm it passes, demonstrating that invoking 'bro ship --help' produces exactly one 'Usage:' line; optionally manually run the command to observe a single Usage block.
