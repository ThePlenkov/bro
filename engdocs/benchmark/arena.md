# Benchmark arena adapter and run ledger

The benchmark slice-1 implementation lives in `packages/cli/src/benchmark/`.
`runArenaTrial` creates a fresh checkout at the corpus revision and executes
one bare, bro, or native trial with the same command, model, environment, and
timeout controls. Tests inject the command runner so fixture repositories never
call a provider or GitHub.

Each trial emits a versioned `RunLedger` (`schemaVersion: 1`), whose JSONL
contract is `packages/cli/schemas/benchmark/run-ledger.schema.json`. Evidence
is joined by `runId` with `collectRunLedger`; unavailable values stay `null`.
`toPairedResult` is the handoff to the existing `bro self dogfood benchmark run
--record` seam and rejects unresolved required metrics rather than converting
them to zero.
