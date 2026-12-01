---

title: bro maintenance
description: Run the local service and maintenance checks.
---

| Command                                      | What it does                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `bro serve [--port N]`                       | Start the HTTP/JSON facade on loopback; an ephemeral port is used by default.                                              |
| `bro serve ensure --port N`                  | Probe a repo-bound listener, start it detached when needed, and print its API key.                                         |
| `bro cleanup [--remote] [--dry-run]`         | Plan or delete local branches whose PRs merged; `--remote` also opts into remote cleanup and `--dry-run` makes no changes. |
| `bro doctor [--json] [--strict] [--network]` | Run local health checks; `--strict` turns schema warnings into failures and `--network` enables remote probes.             |

```bash
bro doctor --json
```
