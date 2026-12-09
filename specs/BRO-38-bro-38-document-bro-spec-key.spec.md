---
template: brotocol/spec@2
id: BRO-38
title: "BRO-38: Document bro spec key command in commands guide"
status: draft
area: "documentation"
owns:
  - "maintainers"
beads: []
aliases: []
---

# BRO-38 — BRO-38: Document bro spec key command in commands guide

## Problem

The command table in site/content/docs/commands/spec.md omits the existing 'bro spec key' CLI command, which reserves and prints the next free KEY-N and supports the --namespace and --json flags.

## Design

Insert a single accurate row for 'bro spec key' into the command table in site/content/docs/commands/spec.md, describing its purpose and flags, as a small atomic documentation change.

## Requirements

- R1: Document the existing bro spec key command in site/content/docs/commands/spec.md by adding one accurate row for that command only to the guide's command table, reflecting that it reserves and prints the next free KEY-N with --namespace and --json, as one small atomic documentation slice. test: `grep -q 'bro spec key' site/content/docs/commands/spec.md`

## Verify

Confirm the documentation slice is complete by executing the acceptance test that greps for the command in the target file and reviewing that the added row correctly states that bro spec key reserves and prints the next free KEY-N with optional --namespace and --json flags.
