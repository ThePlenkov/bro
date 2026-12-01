---

title: bro workflow primitives
description: Run merge cycles, manage drill queues, and execute checks.
---

## Merge

```text
bro merge <PR> [--squash|--merge|--rebase] [--bead ID[,ID…]]
         [--no-retro] [--interval S] [--timeout M] [--admin] [--json]
```

The full cycle marks a draft ready, gates, lands the pinned head, settles, and
records a retro. `--admin` permits the fallback merge to bypass review rules;
`--bead` discharges beads after a merged result.

## Queue

| Command                                             | What it does                                                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `bro queue <subject…>` / `bro queue add <subject…>` | Enqueue an item under the current drill frame; `--under F`, `--description TEXT`, and `--priority N` set metadata. |
| `bro queue ls [--under F]`                          | List the queue in rank order.                                                                                      |
| `bro queue drill ID`                                | Promote an item to a drill frame.                                                                                  |
| `bro queue bump ID [--to N] [--under F]`            | Reprioritize an item.                                                                                              |
| `bro queue rm ID [--under F]`                       | Dequeue an item without closing its bead.                                                                          |

## Check

```text
bro check [--root DIR] [--config PATH] [--entry ID]
         [--executor host|docker] [--evaluate]
         [--format text|json|--json] [-q|--quiet] [-v|--verbose]
```

Runs the configured sverka workflow and reports per-step stats and findings.
`--evaluate` collects SARIF artifacts and runs the policy gate; flags override
the matching `bro.config.json` `check` settings.

```bash
bro check --json
```
