# Hook connectors

## Problem

Clients currently need one hook entry for every Stop/PostToolUse integration.
That makes ordering client-specific and lets a slow integration consume an
unbounded part of the agent's hook budget.

## Design

`bro.config.json` gains `hooks.connectors`, an ordered array of
`{ event, command, timeoutMs, failOpen }`. `bro hooks <event>` runs matching
commands after bro's built-in dispatch, in declaration order. The event JSON is
written to each command's stdin; JSON objects emitted on stdout are forwarded
in order, so host adapters receive one merged stream. Every child is run in
its own process group and killed on timeout. `failOpen` skips a failed or
timed-out connector; otherwise the hook reports the connector failure through
the existing fail-closed dispatch path. Connector duration, timeout, and error
are recorded by the existing hook perf/telemetry machinery. `bro doctor`
lists configured connectors and their p50 from those rows.

## Verify

Unit tests cover declared ordering and output forwarding, timeout process-group
killing, fail-open and fail-closed outcomes, configuration/schema normalization,
and connector timing rows. The CLI package build, full tests, and typecheck
must pass; the generated config schema is regenerated and checked.
