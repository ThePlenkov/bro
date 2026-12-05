---
template: brotocol/spec@2
id: BRO-44
title: "Document ship mode flags in ship command docs"
status: draft
area: "docs"
owns:
  - "site/content/docs/commands/ship.md"
beads: []
aliases: []
---

# BRO-44 — Document ship mode flags in ship command docs

## Problem

The `bro ship` command docs list `--dry-run` and `--json` but do not document the existing `--interactive` and `--orchestrated` mode flags, leaving users without guidance on default mode selection and how mode relates to customer-owned question handling.

## Design

Add a small documentation section (or expand the command/options text) in `site/content/docs/commands/ship.md` that documents `--interactive` and `--orchestrated`: interactive is the default when a TTY or host agent is present, orchestrated otherwise. Connect this mode behavior to the existing customer ownership rule for `--customer` in the Questions and the judge section, noting that customer-owned answers remain required and mode affects how questions are surfaced. Keep the change limited to this one doc file with no code or generated artifact changes.

## Requirements

- R1: Document the existing `--interactive` flag for `bro ship` in `site/content/docs/commands/ship.md`.
- R2: Document the existing `--orchestrated` flag for `bro ship` in `site/content/docs/commands/ship.md`.
- R3: Explain that interactive mode is the default when a TTY or host agent is present and orchestrated otherwise.
- R4: Connect the mode documentation to the existing customer ownership rule for `--customer` / question answering.
- R5: Limit scope to `site/content/docs/commands/ship.md` only; no production code, generated files, scanner config, or hot paths.

## Verify

Run: grep -q -- "--interactive" site/content/docs/commands/ship.md && grep -q -- "--orchestrated" site/content/docs/commands/ship.md && grep -q -- "orchestrated otherwise" site/content/docs/commands/ship.md
