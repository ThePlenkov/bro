---
title: "bro skills"
description: "Locked skill catalog plus legacy agent-skill deps [show|distill|approve|sync|list]"
---

**`bro skills`** — Locked skill catalog plus legacy agent-skill deps [show|distill|approve|sync|list]

`bro skills [--dormant] [--json]; bro skills show ID; bro skills distill observe|document ID|wrap ID|converge HASH; bro skills approve HASH; bro skills sync|list`

Bare `bro skills` lists active locked catalog rows; `--dormant` lists dormant rows with machine-readable reason codes.

`bro skills list` is the legacy declared ↔ locked ↔ installed dependency reconcile, not the lifecycle catalog. `ID` is the required skill identifier for `show`.

Distillation is local-only: `observe`, `document`, `wrap`, and `converge` write inspectable machine state; `approve HASH` is interactive and records only the exact artifact tree hash.

| | |
| --- | --- |
| group | `self` |
| npm latest | `0.3.0` — new in `0.4.0`: show, distill, approve |
| skill | `skills` |
| config | `skills` in bro.config |

