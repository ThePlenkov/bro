---

title: bro pipeline
description: Start durable pipeline runs, write customer input, and wake parked runs when their awaited input may have settled.
---

`bro pipeline` is the operator surface for durable pipeline runs. A run
journals under `<git-common>/bro/pipeline/`; linked worktrees share that
plane. Customer input is appended to the run's customer channel, and the
waker resumes only runs whose journaled wait may have settled.

## Commands

| Command                                                         | What it does                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `bro pipeline run [<item>…] --formula <file>`                   | Start fresh runs for explicit items or ready beads carrying `--label` (default `pipeline`) |
| `bro pipeline accept <item> <accepted\|rejected\|abandon>`      | Record the customer's accept-gate verdict                                                  |
| `bro pipeline answer <item> (-m <text>\|--answers-file <path>)` | Record answers for an intake `questions` park                                              |
| `bro pipeline delegate <item> <judge\|judge=<stage>,…\|none>`   | Record or revoke a standing judge delegation                                               |
| `bro pipeline wake`                                             | Scan journaled runs and resume the ones whose awaited input may have settled               |

`run` starts new work only; it never resumes parked runs. `wake` resumes
journaled work only; it never admits new work. `bro ship` uses the same
answer/wake channel rather than adding a second one.

## Starting runs

```bash
bro pipeline run --formula formulas/contract.pipeline.toml --label pipeline
bro pipeline run --formula formulas/contract.pipeline.toml bro-abc123 --dry-run
```

Without explicit items or `--item`, `run` scans ready beads carrying the
queue label. Important flags:

| Flag                  | Meaning                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------- |
| `--customer <id>`     | Recorded customer and accept authority (default: `$BRO_CUSTOMER`, then the bd actor)    |
| `--label <label>`     | Queue label to scan (default: `pipeline`)                                               |
| `--item <id>`         | Explicit bead id; repeatable and bypasses the label scan, not dedup/admission/occupancy |
| `--limit <n>`         | Cap how many candidates this invocation scans                                           |
| `--max-in-flight <n>` | Machine in-flight cap; `0` means uncapped                                               |
| `--engines <module>`  | Replace the built-in production engine map wholesale                                    |
| `--dry-run`           | Resolve and report what would start without invoking the run                            |
| `--json`              | Emit the machine-readable start report                                                  |

## Customer input

`accept` writes the customer's verdict for the run parked at the item's
accept gate; when the channel key resolves, the record carries its MAC
proof. `rejected` requires `--notes`; those notes are the fix scope.
`abandon` is terminal.

```bash
bro pipeline accept bro-abc123 accepted
bro pipeline accept bro-abc123 rejected --notes "cover the empty-input case"
```

`answer` writes raw text from `-m`/`--message`, or reads `--answers-file`.
A file that parses as JSON is recorded as structured answers; otherwise its
raw text is recorded.

```bash
bro pipeline answer bro-abc123 -m "Use the existing journal format."
bro pipeline answer bro-abc123 --answers-file answers.json
```

Both commands normally resolve the sole run parked for `<item>`.
`--run <id>` pins the run explicitly. `--by <id>` overrides the signer
identity (default: `$BRO_AGENT_ID`, then the store actor chain).

## Judge delegation

```bash
bro pipeline delegate bro-abc123 judge
bro pipeline delegate bro-abc123 judge=accept,review
bro pipeline delegate bro-abc123 none
```

`judge` delegates every question. `judge=<stage>,…` delegates only the
listed stages. `none` revokes the standing delegation. A delegated judge
signs accept only at or above `judge.confidence`; below that the decision
returns to the customer.

## Waking runs

```bash
bro pipeline wake
bro pipeline wake --json
```

One wake pass scans the journal plane for live resume anchors: customer
verdicts or answers, delegation records, provider walls, fleet capacity,
PR settle state, evidence state, and crash residue. It reports each run as
`woken`, `waiting`, `unresolved`, `skipped`, or `failed`.

The waker resolves a run's formula from its `<runId>.formula.toml` sidecar
by default. `--formula <file>` names one formula for every run;
`--formula-dir <dir>` searches TOML files and uses the one whose sha matches
the journaled formula sha. `--engines <module>` replaces the production
engine map for the pass.
