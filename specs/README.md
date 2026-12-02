# specs/ — convention

The model is changing to enduring **product specs**, not per-bead decision
records: see [bro-y1jtm](sdd/bro-y1jtm.md). That design introduces KEY-N
identity, lifecycle and conformance; its dogfood migration replaces the
legacy conventions below. Product specs are never archived on bead closure.

## Product-spec layout

Product specs are enduring contracts, not per-bead design records. Each
product has one `KEY-N` identity, a lifecycle (`draft`, `active`,
`deprecated`, or `removed`), explicit ownership, and aliases for legacy
bead citations. A bead links the product spec it changes; closing the bead
does not move or delete the spec. A removed product is marked `removed` in
git before its files are deleted.

## What lives at the top level

- **Normative references** — specs cited from code comments, skills,
  or docs (`spec bro-x` in a comment is a load-bearing pointer).
- **In-flight work** — the spec of an open or in-progress bead.
- **Topic dirs** (`mesh/`, `cross-repo/`, `sdd/`, `plans/`, …) —
  curated spec areas, kept whole.

## Adding or changing a spec

Use `bro spec new` to allocate a `KEY-N` identity, then link the bead to
that product or one of its parts. Consolidation uses `bro spec migrate`
with a reviewed mapping: every legacy source is preserved verbatim in its
target, aliases keep old citations resolving, and originals are removed
only after target validation. Reference the parent product spec when
appropriate; child specs own independent lifecycle and ownership.
