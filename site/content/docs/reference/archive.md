---
title: "bro archive"
description: "Git-linked session archival: status|run|prune — verdict legs (dirty/unpushed/pr/active), fail closed; export + git sidecar; prune only with a completed archive"
---

**`bro archive`** — Git-linked session archival: status|run|prune — verdict legs (dirty/unpushed/pr/active), fail closed; export + git sidecar; prune only with a completed archive

`bro archive status|run|prune`

| | |
| --- | --- |
| group | `fleet` |
| npm latest | unreleased — lands in `0.4.0` |
| config | `sessionStore` in bro.config |

Exports are single documents at the archive root; each git sidecar lives in the archive root's `sidecars/` namespace as `<encoded-session>.git.json`. Prune accepts only the canonical export plus a valid bound sidecar.

