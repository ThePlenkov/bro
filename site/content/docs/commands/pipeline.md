---
title: bro pipeline
description: Customer-verdict surface for agile pipeline runs — start runs, record input, and wake parked runs.
---

`bro pipeline` is the customer surface for pipeline runs. A run suspended at
a customer gate waits on durable input; these commands write that input to the
run's customer channel (`<git-common>/bro/pipeline/<run>.customer.jsonl`) so the
next wake can settle the gate.

## Commands

| Command | What it does |
| --- | --- |
| `bro pipeline run [<item>…] [--formula <file>] [--label <label>] [--item <id>] [--customer <id>] [--engines <module>] [--limit <n>] [--max-in-flight <n>] [--dry-run] [--json]` | Start fresh pipeline runs for queued items. Scans ready beads carrying `--label` (default `pipeline`), or explicit `<item>`/`--item` ids. `--formula` is required. |
| `bro pipeline accept <item> <accepted\|rejected\|abandon> [--notes <text>] [--by <id>] [--run <id>]` | Record the customer's accept-gate verdict. `--notes` is required on `rejected` (it is the fix scope). Only the recorded customer can move the gate. |
| `bro pipeline answer <item> (-m <text>\|--answers-file <path>) [--by <id>] [--run <id>]` | Record the customer's answers for an intake `questions` park. `--answers-file` parses as JSON when possible, else raw text. |
| `bro pipeline delegate <item> <judge\|judge=<stage>,…\|none> [--by <id>] [--run <id>]` | Record a standing judge delegation. `judge` delegates every question, `judge=<stage>,…` limits it to listed stages, and `none` revokes. The judge signs accept only at/above `judge.confidence`, else hands it back. |
| `bro pipeline wake [--engines <module>] [--formula <file>] [--formula-dir <dir>] [--json]` | One run-waker pass. Resumes journaled runs whose awaited input may have settled (customer records, provider walls, fleet capacity, PR settle, crash residue). Never admits new work. |

## Notes

- `--run` pins the target run; otherwise the command resolves the sole run parked at the matching gate for `<item>`.
- `--by` sets the signer identity (default: `$BRO_AGENT_ID`, else the bd actor). An unresolvable signer is refused.
- `accept` and `answer` sign records when a pipeline channel key resolves; unsigned records are labeled but only label-checked.
- `bro drive` performs the same wake pass on its tick; `bro pipeline wake` is the manual/operator entry point.
