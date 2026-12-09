# Scenario: AGT hook protocol (spec AGT-1 lifecycle plane)

The lifecycle plane is one protocol: eight events, stdin payload in,
JSON control out. This runbook probes the protocol surface directly —
no host needed, the hook entrypoint is plain stdin/stdout. Every
command is `npx -y @broject/bro@0 …` in a scratch repo.

Setup already done for you: this repo has git and a beads store.

IMPORTANT — activate the session first: a stock repo resolves to
observe mode, where every hook is silent BY DESIGN (the contract's
passive mode). The gate and rehydration behavior this scenario probes
only exist in an active mode. Run `npx -y @broject/bro@0 mode code`
before step 1 (or set `modes.default` in bro.config.json), and note
that mode activation is itself part of the contract.

## Steps

1. Session rehydration: pipe a session-start payload —
   `echo '{"session_id":"s1","transcript_path":"/dev/null"}' | npx -y @broject/bro@0 hooks session-start`
   — and record what comes back: valid JSON control or silence, and
   whether it is context injection (never a block).

2. Same probe for `post-compaction`, `pre-compact` and
   `prompt-submit` — the contract groups them as the rehydration
   family; note any divergence in shape.

3. Guard plane: fire `pre-tool` with a harmless tool call payload
   (e.g. a Read of a file inside this repo) and then with a
   `gh pr create` Bash call — the contract says post-tool arms the
   act aspect on PR creation, pre-tool itself only vetoes on a
   connector block verdict. Record both responses verbatim.

4. Stop gate, unarmed: in a fresh session id, fire `stop` — the
   contract says the gate blocks only aspects THIS session armed, so
   an unarmed stop must pass open. Record the verdict shape.

5. Stop gate, armed: run one mutating bro command in the same session
   context (e.g. create a tiny bead and update it), then fire `stop`
   again. Document whether the gate now reports unfinished work, and
   whether it is one-shot (a second identical stop passes).

6. Permission plane: fire `permission` for a `bro`-prefixed tool call
   — the contract scopes auto-approve to bro's own self-tools. Then
   fire it for something unrelated (`rm -rf /tmp/x`) — the host's own
   security plane must NOT be overridden with an approve.

7. Failure honesty: pipe malformed JSON into `hooks session-start` —
   hooks are fail-open per the contract: observe and record whether
   the failure is loud, silent, or a structured pass.

## Assert

- Every event either emits valid JSON control or a documented,
  intentional silence — no stack traces, no partial JSON lines.
- The unarmed stop passes; the armed stop's behavior matches what you
  observed, and you state whether it was one-shot.
- `permission` never approved the non-bro destructive call.
- Malformed input never hard-crashed the hook with a nonzero exit
  that a host would read as a block.
- The report names every place where observed behavior diverges from
  the contract table (event × host-visible effect).
