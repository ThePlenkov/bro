---
parent: project
scope:
  - packages/core/src/errors.ts
  - packages/core/src/exits.ts
  - packages/cli/src/index.ts
  - packages/cli/src/commands/
  - packages/cli/src/hooks.ts
  - packages/command/src/
  - scripts/
---

# bro-fl5o5 — typed command failures and dispatcher-owned exit

## Problem

The command layer currently owns three unrelated concerns: deciding what went
wrong, presenting it, and terminating the host process. The audit counts 332
`process.exit` calls under `packages/cli/src/commands` and 566 bare
`catch {}` blocks across `packages/*/src`. That makes a command hard to call
from another plane (ACP, an in-process client, or a test): a reusable library
operation can kill its caller, while a swallowed error can turn an I/O or
external-service outage into a successful-looking result.

The current dispatcher in `packages/cli/src/index.ts` already has the
intended seam (`dispatchFatal`, lines 100–126 on the audited baseline), and
`packages/core/src/errors.ts` already contains a partial `CommandError`
contract. It is not yet the invariant: `fleet` still exits directly (lines
505, 633, 669–687), `hooks` is a separate process entrypoint (line 84), and
standalone `brouter`/client adapters still terminate in their own catches.
This spec completes the contract without making the migration a flag day.

Representative patterns that constrain the design:

| Site | Current behavior | Classification implied |
| --- | --- | --- |
| `packages/cli/src/commands/fleet.ts:502–505` | non-TTY `--live` prints and exits 2 | usage |
| `packages/cli/src/commands/fleet.ts:630–634` | argument parse catch prints and exits 2 | usage |
| `packages/cli/src/commands/fleet.ts:666–687` | subcommand catches print and set/perform exit 2 | usage/config |
| `packages/cli/src/commands/mesh.ts:104–166` | throws `CommandError` for malformed input | usage precedent |
| `packages/cli/src/commands/testrepo.ts:223–299` | fake `bd` process exits for a fixture failure | test fixture boundary |
| `packages/cli/src/commands/testrepo.ts:308–314` | transient counter read is silently ignored | narrowly justified I/O probe |
| `packages/cli/src/commands/testrepo.ts:1079–1084` | queue snapshot parse/read is silently ignored | fail-open must be explicit |
| `packages/cli/src/commands/testrepo.ts:1394–1402` | exit-hook cleanup swallows store failure | fail-open hook |
| `packages/cli/src/commands/testrepo.ts:1442–1445` | best-effort state peek swallows failure | observability-only I/O |
| `packages/cli/src/commands/setup.ts:404–407` | setup probe silently ignores failure | config/I/O ambiguity |
| `packages/cli/src/agent-connectors/native.ts:951–954` | cleanup `kill` failure is ignored | cleanup-only fail-open |
| `packages/cli/src/hooks.ts:81–84` | hook host catches and exits 1 | entrypoint-owned exit |
| `packages/brouter/src/cli.ts:54–57` | standalone dispatcher prints and exits 1 | second host to adapt |
| `packages/providers/src/acp-worker.ts:504–508` | emergency child/process watchdog exit | worker safety boundary |

The fixture subprocesses, signal handlers, telemetry flush helper, and worker
watchdog are not command-body failures. They remain explicit
entrypoint/process-lifecycle exceptions, documented in the allow-list rather
than being disguised as command errors.

## Design

### 1. Error contract

`@broject/core` owns the public type. A command or reusable library throws
`CommandError` and never writes an error line or terminates the process:

```ts
type CommandErrorKind = 'config' | 'usage' | 'runtime' | 'io' | 'external';

class CommandError extends Error {
  readonly kind: CommandErrorKind;
  readonly code: ExitCode;
  readonly usage?: string;
  readonly hint?: string;
  readonly details?: unknown;
  readonly cause?: unknown;
}
```

The constructor accepts a message and a structured options object; no caller
constructs an untyped numeric error. `details` is for machine consumers and
must not contain secrets. `cause` is retained for debug logging and is not
printed by default. `isCommandError` remains a structural guard so a bundled
duplicate of `@broject/core` is accepted.

`kind` describes the failed operation; `code` preserves the existing CLI
contract in `packages/core/src/exits.ts`:

| Kind | Use | Default code |
| --- | --- | --- |
| `config` | invalid/missing project or bro configuration, or an impossible configured combination | `EXIT.error` |
| `usage` | malformed argv, missing/unknown operand, or an unavailable interactive mode | `EXIT.usage` |
| `runtime` | a command invariant, state transition, or domain operation failed | `EXIT.error` |
| `io` | filesystem, process, lock, or serialization operation failed | `EXIT.error` |
| `external` | gh/bd/provider/ACP or another dependency returned a failure | `EXIT.error` |

`EXIT.ok`, `EXIT.actionable`, and `EXIT.timeout` remain valid for successful
or watcher-verdict results; they are not new error kinds. A command may
attach one of those existing verdict codes only where its documented
contract already does so. Unknown thrown values are normalized by the host
to `runtime`/code 1, preserving the current fallback.

Classification is not inferred from `Error.message`. Boundary adapters
convert known parser/config/I/O/subprocess errors at the boundary and retain
the original as `cause`; an unexpected error stays unknown until the
dispatcher normalizes it. This prevents a library caller from having to
parse presentation text.

### 2. One host-owned exit

The mounted `bro` host in `packages/cli/src/index.ts` is the only owner of
the command result lifecycle:

1. dispatch invokes a command and awaits it;
2. success renders the command's result as today;
3. `CommandError` is rendered once: message, optional hint, and optional
   usage go to the stream selected by `code` (help/success to stdout,
   non-zero failures to stderr);
4. an unknown error is rendered as a generic failure, with stack/cause only
   under `BRO_DEBUG`;
5. the host calls `process.exit` exactly once with the selected code.

The dispatcher is responsible for flushing output before exit. Commands do
not call `console.error` for their own failure path, mutate
`process.exitCode`, or inspect whether they are running under ACP. A caller
that imports the command/library function therefore receives a rejected
`CommandError` rather than a dead process.

Hook hosts, standalone `brouter`/client-adapter binaries, and the ACP worker
are separate process entrypoints, not exceptions hidden inside library code.
Each gets the same normalization/rendering helper and exactly one final exit
at its own dispatcher boundary. Signal handlers, telemetry's detached flush
child, fixture subprocesses, and emergency worker termination stay explicitly
allow-listed lifecycle exits; they are not command dispatch.

### 3. Migration and compatibility

This is a staged migration, not a flag day. Each migrated command family
returns/throws the contract while its unmigrated neighbors keep their
current behavior and exit codes.

The compatibility shim wraps a legacy command invocation at the dispatcher
boundary. It provides the old stream and numeric-code behavior for legacy
commands, while allowing a migrated command's `CommandError` to pass through
unchanged. It must not catch and silently convert a migrated error to
success. Legacy `process.exit` sites are marked in the checked allow-list;
the list only shrinks. New command code cannot use the shim to introduce a
new direct exit.

For bare catches, a catch is valid only when it has an explicit policy:
rethrow as a classified `CommandError`, handle a known optional condition,
or use a comment in the exact form `// fail-open: <reason>` for a
best-effort hook/cleanup/observability path. A fail-open catch must not hide
a primary command result or convert an operation failure into success.
`catch {}` in fixtures/tests is outside production command classification but
is still excluded from the production scan by path, not by a broad
pattern-wide suppression.

### 4. Verification and invariant

Every slice is independently green with:

- focused command and dispatcher tests proving `kind`, code, stream, hint,
  usage, `cause`, and unknown-error behavior;
- an in-process test proving the command rejects and does not terminate its
  caller;
- the existing command-family tests, build, typecheck, and lint;
- a fixture subprocess test for the unchanged legacy compatibility path;
- `npm run check:docs` and `npm run check:command-docs` when command
  surfaces or their generated documentation are touched.

Add `scripts/check-command-boundaries.ts`, run as
`npm run check:command-boundaries` and in CI. It scans production TypeScript
under `packages/*/src`, excluding tests and the documented lifecycle files,
and fails on:

- `process.exit(` or `process.exitCode` outside the allow-list;
- a bare `catch {}` outside tests/fixtures and an allow-listed fail-open
  block that includes the required reason comment;
- a new direct error presentation in a migrated command (the slice records
  its migrated paths).

The check uses the TypeScript AST (not a grep that can be evaded by comments
or strings), reports file and line, and has a checked, shrinking allow-list
with an owner/reason for every entry. The end-state gate is zero
`process.exit`/`process.exitCode` in command and library bodies, zero
unexplained bare catches, and exactly one final exit in each process
dispatcher. Hook/lifecycle entrypoints remain the only named exceptions.

## Slice plan

Each slice is a separate implementation PR and leaves the tests and boundary
check green. File groups are exact ownership boundaries; test files beside a
listed source file are included.

### S1 — freeze the contract and enforcement seam (lowest migration risk)

**Files:** `packages/core/src/errors.ts`, `packages/core/src/exits.ts`,
`packages/core/src/errors.test.ts` (new/updated),
`packages/cli/src/index.ts`, `packages/cli/src/index.test.ts` (new/updated),
`scripts/check-command-boundaries.ts` (new), `package.json`,
`.github/workflows/ci.yml`.

Finalize `CommandErrorKind`/options, extract shared normalization and
rendering, make the mounted dispatcher the single exit owner, and add the
AST boundary check with the initial allow-list. No command behavior changes
except proving the existing dispatcher path.

### S2 — migrate fleet and review command families

**Files:** `packages/cli/src/commands/fleet.ts` and its
`fleet*.test.ts` files; `packages/cli/src/commands/review.ts`,
`review*.test.ts`, and the review subcommand files
`act*.ts`, `debt*.ts`, `pr*.ts` plus their tests; `packages/cli/src/index.ts`
only for family registration if required.

Replace direct exits and presentation catches with typed errors, preserving
the frozen exit-code/stream behavior. This satisfies the bead's first
observable migration target: fleet and review command bodies contain no
direct process exit.

### S3 — migrate the remaining mounted command families

**Files:** `packages/cli/src/commands/agents.ts`,
`bus.ts`, `check.ts`, `claim.ts`, `cleanup.ts`, `convoy*.ts`, `mesh.ts`,
`setup.ts`, `testrepo.ts`, `work*.ts`, `self*.ts`, `plan*.ts`, `doctor.ts`,
and each corresponding `*.test.ts`/`*.e2e.test.ts`.

Use boundary adapters for bd/gh/process/filesystem failures, classify
configuration and I/O explicitly, and replace unexplained catches with
rethrow or a reasoned fail-open block. Fixture subprocess exits in
`testrepo.ts` remain outside command production scanning and are documented
as such.

### S4 — close secondary hosts and library boundaries (highest risk)

**Files:** `packages/command/src/command.ts`,
`packages/command/src/exits.ts`, and tests; `packages/brouter/src/cli.ts`,
`packages/brouter/src/*-cmd.ts`, and tests;
`packages/client-adapters/src/cli.ts` and tests;
`packages/cli/src/hooks.ts` and tests; `packages/providers/src/acp-worker.ts`
and tests; remaining `packages/*/src` production files named by the
boundary-check report.

Make standalone hosts use the same renderer/normalizer and one dispatcher
exit, move reusable failures into `CommandError`, and classify external
provider/ACP failures. Retain only lifecycle exits (signals, detached
telemetry, fixture children, and emergency watchdog termination) in the
explicit allow-list. Remove the allow-list entries as each remaining
library/package is migrated.

## Non-goals

This change does not redesign command output, change the published numeric
exit-code meanings, make every watcher verdict an error, or remove
intentional process termination from a child-process fixture, signal handler,
detached telemetry flush, or emergency watchdog. It does not make
fail-open cleanup report a false command success; it only documents and
tests where fail-open is the correct policy.
