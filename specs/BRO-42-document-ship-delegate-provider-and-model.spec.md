---
template: brotocol/spec@2
id: BRO-42
title: "Document ship.delegate provider and model config keys"
status: draft
area: "docs/ship"
owns:
  - "site/content/docs/commands/ship.md"
beads: []
aliases: []
---

# BRO-42 — Document ship.delegate provider and model config keys

## Problem

The ship command guide documents ship.evidence.timeoutMin and ship.prePush but omits the existing ship.delegate.provider and ship.delegate.model config keys, which pin the spec-author draft turn and are supported by the BRO-21 config surface.

## Design

Add accurate Config table rows for ship.delegate.provider and ship.delegate.model only in site/content/docs/commands/ship.md, describing their purpose and the provider-required-when-model-is-set constraint consistent with the ship config implementation. Leave all other content unchanged.

## Requirements

- R1: In site/content/docs/commands/ship.md, add Config table rows for `ship.delegate.provider` and `ship.delegate.model` only, accurately documenting that they optionally pin the spec-author draft turn and that `ship.delegate.model` requires `ship.delegate.provider`, with no other config keys added. test: `grep -q 'delegate.provider' site/content/docs/commands/ship.md && grep -q 'delegate.model' site/content/docs/commands/ship.md`

## Verify

Run the requirement's executable acceptance test and confirm the diff is limited to the two new Config table rows in site/content/docs/commands/ship.md.
