---

title: bro clients and agents
description: Inspect sessions, delegate work, and manage agent skills.
---

## Sessions and delegation

| Command                                                                 | What it does                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro sessions [--project\|--all] [--host H] [--live] [--json]`          | List known client sessions; the default is all sessions on the machine.                                                                                                                                                                                   |
| `bro sessions resume [--print] [--last\|--pick] [HOST:SID\|SID\|AGENT]` | Print or execute the host-specific resume command for a session.                                                                                                                                                                                          |
| `bro delegate [PROMPT…] [--wait\|--detach] [options]`                   | Ask another agent synchronously (`--wait`, default) or spawn detached work. `--prompt`, `--prompt-file`, `--provider`, `--class`, `--model`, `--timeout`, `--connector`, `--worktree`, `--auto-approve`, `--beads-dir`, and `--json` control the request. |

```bash
bro sessions --project --live
```

## Agent registry

| Command                                                                                                                                                                                                            | What it does                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `bro agents status [ID\|STEP] [--json] [--connector NAME]`                                                                                                                                                         | Show agent state.                              |
| `bro agents up [STEP] [--connector NAME] [--worktree PATH] [--prompt-file FILE] [--beads-dir DIR] [--provider NAME] [--model M] [--profile NAME] [--class NAME] [--auto-approve]`                                  | Spawn a bead step agent.                       |
| `bro agents run [PROMPT…] [--prompt TEXT] [--prompt-file FILE] [--connector NAME] [--worktree PATH] [--provider NAME] [--model M] [--profile NAME] [--class NAME] [--auto-approve] [--beads-dir DIR] [--for BEAD]` | Spawn ad-hoc work, optionally bound to a bead. |
| `bro agents down [ID\|STEP] [--connector NAME]`                                                                                                                                                                    | Stop an agent.                                 |
| `bro agents log ID\|STEP [--follow] [--lines N] [--connector NAME]`                                                                                                                                                | Read or follow an agent log.                   |
| `bro agents prune [--connector NAME] [--older-than Nd] [--json]`                                                                                                                                                   | Remove terminal registry entries.              |

## Modes and skills

| Command                                                       | What it does                                                                                  |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `bro mode [get] [--session SID] [--host H] [--json]`          | Read the effective session mode.                                                              |
| `bro mode MODE\|off [--session SID] [--host H]`               | Set a session mode; `list`, `clear`, and `render [--mode M]` manage mode state and snapshots. |
| `bro skills sync\|list [--root DIR] [--json]`                 | Install configured skills or reconcile declared, locked, and installed skills.                |
| `bro skills add\|update\|remove SOURCE [--root DIR] [--json]` | Manage an external skill source.                                                              |

`--wait` and `--detach` are mutually exclusive. Detach-only delegation flags
(`--connector`, `--worktree`, and `--auto-approve`) require `--detach`.
