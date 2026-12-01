---

title: bro self
description: Run bro's scenario and benchmark self-tests.
---

## Dogfood

| Command                                                                                     | What it does                                          |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `bro self dogfood scenarios`                                                                | List committed runnable scenarios.                    |
| `bro self dogfood run NAME [--backend C] [--analyst C\|same\|none] [--provider P] [--keep]` | Run a scenario through a runner and optional analyst. |
| `bro self dogfood status [RUN-ID] [--json]`                                                 | Show or advance a dogfood run.                        |
| `bro self dogfood report RUN-ID`                                                            | Print the run's verdict report.                       |

## Benchmark

`bro self benchmark` and `bro self dogfood benchmark` both expose:

| Command                                                   | What it does                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------- |
| `… corpus`                                                | Print the configured benchmark corpus.                                  |
| `… run [--targets PATH] [--record FILE\| -] [--out PATH]` | Record benchmark results, or run the paired benchmark when implemented. |
| `… report [--input PATH] [--format json]`                 | Build a JSON report from recorded results.                              |

```bash
bro self dogfood scenarios
```
