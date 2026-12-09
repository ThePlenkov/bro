---
template: brotocol/spec@2
id: BRO-54
title: "BRO-54: Add documentation for bro merge command"
status: draft
area: "Documentation"
owns:
  - "docs"
beads: []
aliases: []
---

# BRO-54 — BRO-54: Add documentation for bro merge command

## Problem

The bro merge command has no documentation page, and the commands index does not list merge. Users cannot discover or understand the ready, gate, land, settle, retro, and bead discharge phases. This change adds a concise guide and registers merge in the index under Review.

## Design

Create site/content/docs/commands/merge.md as a concise user guide for the existing bro merge command. The guide will briefly explain the command and then walk through the ready, gate, land, settle, retro, and bead discharge phases. In site/content/docs/commands/meta.json, add a merge entry under the Review heading. No production code, generated files, scanner config, or hot paths will be changed.

## Requirements

- R1: Create site/content/docs/commands/merge.md as a concise user guide covering ready, gate, land, settle, retro, and bead discharge phases, and add merge to site/content/docs/commands/meta.json under Review. This is proven by test: `sh -c 'test -f site/content/docs/commands/merge.md && grep -q '"'"'merge'"'"' site/content/docs/commands/meta.json && grep -q ready site/content/docs/commands/merge.md && grep -q gate site/content/docs/commands/merge.md && grep -q retro site/content/docs/commands/merge.md'`.

## Verify

Run the acceptance command from the requirement at the repository root and confirm it exits 0; the command checks that merge.md exists, meta.json contains merge, and merge.md mentions ready, gate, and retro. Also manually review merge.md for a concise treatment of all six phases and confirm meta.json places merge under Review.
