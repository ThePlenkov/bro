---
template: brotocol/spec@2
id: BRO-53
title: "Add bro pipeline command documentation page"
status: draft
area: "docs"
owns:
  - "documentation"
beads: []
aliases: []
---

# BRO-53 — Add bro pipeline command documentation page

## Problem

The bro CLI has pipeline subcommands (run, accept, answer, delegate, wake) that lack a concise user-facing guide. The docs command index doesn't link to a pipeline page. Users have to infer behavior from CLI help. We need a small, scoped docs-only slice adding pipeline.md and registering it in meta.json under Plumbing.

## Design

Create site/content/docs/commands/pipeline.md with a short overview and one subsection per command: bro pipeline run, accept, answer, delegate, wake. Add the page path to the Plumbing list in site/content/docs/commands/meta.json. Do not touch production code, generated files, scanner config, or hot paths.

## Requirements

- R1: Create site/content/docs/commands/pipeline.md as a concise user guide covering `bro pipeline run`, `accept`, `answer`, `delegate`, and `wake`, and add `pipeline` to site/content/docs/commands/meta.json under Plumbing. test: `sh -c 'test -f site/content/docs/commands/pipeline.md && grep -q pipeline site/content/docs/commands/meta.json && grep -q accept site/content/docs/commands/pipeline.md && grep -q delegate site/content/docs/commands/pipeline.md && grep -q wake site/content/docs/commands/pipeline.md'`

## Verify

Run the acceptance test command: `sh -c 'test -f site/content/docs/commands/pipeline.md && grep -q pipeline site/content/docs/commands/meta.json && grep -q accept site/content/docs/commands/pipeline.md && grep -q delegate site/content/docs/commands/pipeline.md && grep -q wake site/content/docs/commands/pipeline.md'`. It must exit 0, confirming the pipeline page exists, the meta.json references it, and the page mentions accept, delegate, and wake.
