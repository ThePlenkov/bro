---

title: bro bus
description: Publish and consume local repository events.
---

`bro bus` is the local event broker. It stores a bounded replay window and
delivers events by topic, kind, key, or recipient.

## Usage

```text
bro bus <serve|publish|subscribe|status> [options]
```

| Command                                        | What it does                                                                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bro bus serve [--json]`                       | Run the broker until interrupted.                                                                                                                                                                      |
| `bro bus publish --topic T --kind K [options]` | Publish one event and exit. `--key`, `--source`, `--to`, `--cause`, `--ref`, and `--payload JSON` add event fields; `--json` emits JSON.                                                               |
| `bro bus subscribe [options]`                  | Stream matching events until interrupted. `--topic`, `--kind`, and `--key` are repeatable filters; `--to` selects addressed delivery; `--since N` replays from a sequence number; `--json` emits JSON. |
| `bro bus status [--json]`                      | Show broker liveness and counters. It exits successfully when the broker is down.                                                                                                                      |

Topics support a trailing `*` for subscriber matching. Events without `--to`
are broadcast; addressed events reach the declared recipient.

```bash
bro bus publish --topic agent:events --kind started --key agent-1 --payload '{"step":"build"}'
```
