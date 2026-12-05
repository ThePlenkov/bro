---
template: brotocol/spec@2
id: BRO-37
title: "Document missing ship.maxSlices configuration key in ship command guide"
status: draft
area: "documentation"
owns:
  - "implementer"
beads: []
aliases: []
---

# BRO-37 — Document missing ship.maxSlices configuration key in ship command guide

## Problem

The ship guide's Config table in site/content/docs/commands/ship.md omits the ship.maxSlices configuration key, although the CLI and BRO-21 already support ship.maxSlices / --max-slices to bound incept's slice count.

## Design

Add one accurate row to the Config table in site/content/docs/commands/ship.md explaining that ship.maxSlices bounds how many slice beads incept may plan, as a single small atomic documentation slice.

## Requirements

- R1: Add one accurate row to the Config table in site/content/docs/commands/ship.md explaining that ship.maxSlices bounds how many slice beads incept may plan, matching existing CLI and BRO-21 support for ship.maxSlices / --max-slices. test: `grep -q maxSlices site/content/docs/commands/ship.md`

## Verify

Run the acceptance test to confirm the ship.maxSlices row exists in the ship guide; the documentation now includes the missing key so users can discover how to bound incept's planned slice beads.
