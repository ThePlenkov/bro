---

title: bro supervision
description: Run and install bro's repository supervisors.
---

These commands keep review, watch, and pulse work alive in the background.

## Commands

| Command                                                                       | What it does                                                                                                                                 |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bro drive [--once] [--every [SEC]] [--no-merge] [--connector NAME] [--json]` | Run the review-drive loop once or on a cadence; `--no-merge` disables landing and `--connector` selects a merge connector.                   |
| `bro drive install [--every N] [--print]`                                     | Install the durable drive supervisor.                                                                                                        |
| `bro drive uninstall`                                                         | Remove the drive supervisor.                                                                                                                 |
| `bro daemon up\|status\|down\|run [--every SEC] [--loop]`                     | Start, inspect, stop, or run the supervised loop. `run` is normally spawned by `up`; `--loop` selects the loop supervisor.                   |
| `bro watch [--every SEC] [--for SEC] [--json] [--notify]`                     | Poll the review/session snapshot; optionally notify the mailbox on transitions.                                                              |
| `bro watch install` / `bro watch uninstall`                                   | Install or remove the watch scheduler.                                                                                                       |
| `bro pulse [SECONDS] [--notify\|--no-notify] [-- <cmd>…]`                     | Repeat every SECONDS until interrupted; `-- <cmd>…` probes each tick; `--notify` default mails lock-holder beats; `--no-notify` stdout only. |

```bash
bro drive install --every 60
```
