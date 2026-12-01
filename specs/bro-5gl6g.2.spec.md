---
id: bro-5gl6g.2
title: 'live-migration brain — mid-session wall detection, wait-vs-migrate decision, transparent lane swap in brouter acp facade'
status: draft
template: brotocol/spec@2
---


# bro-5gl6g.2 — live-migration brain — mid-session wall detection, wait-vs-migrate decision, transparent lane swap in brouter acp facade

## Problem

The `brouter acp` facade (bro-te3yf) puts an endpoint in front and a target
behind: any ACP client drives the router's configured agent as if it were
one agent. Today the lane is chosen once, at spawn time. When the lane dies
mid-session — rate limit, quota wall, expired token — the turn fails and the
failure reaches the client. The session is dead even though every byte of
its transcript already flowed through the facade's hands.

The router already knows how to route around walls at spawn time:
`survivingChain` drops walled lanes with reasons, the health ledger knows
wall windows (`recordLimit`/`activeLimits`). What does not exist is the
mid-session brain: detect the wall in a live turn, decide whether to wait
or migrate, and swap the lane behind the facade without the client ever
seeing a discontinuity. The session must survive the provider.

The continuity substrate already exists: `@broject/acp-handoff` (spec
bro-5gl6g.1) transcodes a journal into a seed briefing that a fresh session
can continue from. What is missing is everything around it.

## Design

Four pieces, in dependency order.

### 1. Facade journaling — the transcript is the facade's passive side effect

The facade relays every `session/update` and sees every prompt. It records
nothing. Migration needs a transcript to transcode, and journals are truth
(epic invariant): the facade writes `.events.jsonl` rows for its sessions
in the same shapes fleet workers write — `prompt` rows when the client
prompts, `update` rows verbatim as relayed, `turn` rows the facade
synthesizes (`start` when a prompt begins, `end` when it settles, carrying
the error text when it fails), `error` rows for lane-level failures.

- one journal per facade session, under the bro state dir, named by the
  facade's own session id — never the target's
- writes are append-only, best-effort: a journaling failure never breaks
  the relay (the ledger discipline: advisory, not a gate)
- the journal path rides in the migration seed as `archivePath`, so the
  continuation can grep what the digest compressed away

### 2. Wall classifier — turn-end failure text to a typed verdict

ACP-agent walls do not surface as HTTP 429s to bro — the provider bindings'
`recordProviderLimit` never fires for them. The wall appears as a turn
failure inside the session: error text like "Free usage limit reached",
"rate limit exceeded", "quota exhausted", a 429-shaped message, or a
stopReason carrying failure. The classifier is a pure function:

```text
classifyWall(text) → { wall: false }
                   | { wall: true, reason: 'rate-limited'|'quota'|'unknown-wall',
                       retryAfterMs: number | null }
```

- deterministic, zero IO, zero clock reads — the text in, the verdict out
- `retryAfterMs` parsed when the text carries it ("retry after 47 seconds",
  reset timestamps); null otherwise
- conservative: ambiguous text is not a wall. A false positive migrates a
  healthy session; a false negative only costs the failure the client would
  have seen anyway
- the reasons reuse the ledger vocabulary (`HealthReason`) so the wall
  lands in the ledger unchanged

### 3. Wait-vs-migrate decision — the policy object

When a wall hits, the brain decides: wait for the lane to heal, or migrate
the session to a surviving lane. Inputs: the classified wall, the ledger's
known wall windows, the route's surviving chain, the operator policy.
Output is one of: `wait` (retry the same lane after a delay), `migrate`
(swap lanes now), `fail` (nothing survives and waiting is pointless — the
error reaches the client as it would have without the brain). `maxWaitMs`
arbitrates wait-vs-migrate only: when no lane survives the tradeoff degrades
to wait-vs-fail, and a known window the remaining prompt budget covers is
waited regardless of the operator bound.

The operator policy is config-declared, never invented:

```text
bro.config.json
  "brouter": {
    "migration": {
      "auto": true,                  // master switch, default false
      "maxWaitMs": 300000,           // walls shorter than this are waited out
      "chains": {                    // allowed failover lanes per provider
        "opencode": ["claude", "pi"]
      }
    }
  }
```

- a migration to a lane the chain does not name is never taken — money is
  operator-declared, never silent free→paid jumps
- without `auto: true` the brain is inert and walls fail through as today —
  the feature is opt-in
- every decision (wait/migrate/fail, with reasons) is written to the
  journal as a `migration` row — decisions are auditable from the same
  truth the migration consumes

### 4. The migration act — transparent lane swap inside the prompt handler

Migration happens inside `session/prompt`: the client's prompt request is
still open, the dying lane's turn just failed. The act:

1. classify the wall; record it in the ledger (`recordLimit` with the
   parsed or default window, `source: 'brouter-acp-facade'`)
2. consult the decision object; on `wait` — delay, then re-issue on the
   same lane (bounded by the remaining prompt deadline); on `fail` — rethrow
3. on `migrate` — resolve the route's chain, `survivingChain` against the
   current health snapshot, pick the first chain-named surviving lane
4. transcode the facade journal via `@broject/acp-handoff` → seed package
5. open the new target on the migration lane, close the old one (best-effort —
   a walled lane may not close cleanly), swap the retained session behind
   the facade
6. re-issue the interrupted prompt wholesale, prepended by the rendered
   seed briefing (ACP has no partial-turn resume — the epic's recorded
   caveat)
7. relay the new lane's updates under the same facade session id — the
   client sees one continuous session that merely took a long turn

The facade session id never changes. The target behind the facade is a
replaceable lane — that is the point of the epic.

## Requirements

- the classifier is pure and unit-testable: wall texts from real journal
  captures (the "Free usage limit reached" family), negative cases
- the decision object is pure: given wall+windows+chain+policy, the verdict
  and its reason — every branch unit-tested
- journaling is best-effort and never breaks the relay: a write failure is
  dropped, not thrown
- migration rows in the journal make every wait/migrate/fail decision
  auditable after the fact
- the integration proof: a facade driven against a fake target that walls
  mid-turn migrates to a second fake target, and the client-facing session
  id, the re-issued prompt text (seed prepended), and the journal rows all
  evidence the act
- no partial-turn resume is invented: the interrupted prompt is re-issued
  whole, and the seed tells the continuation what already happened —
  including the in-flight tool calls the transcoder extracted
- `auto` absent/false → the facade behaves exactly as before this spec

## Verify

- `npm test` in `packages/brouter` — classifier, decision-object, and
  journaling unit tests plus the fake-target migration integration test
- `npm run typecheck` clean
- live evidence: run `brouter acp` against a scripted fake target that
  walls on the second turn, drive it with a real ACP client, show the
  session continuing on the failover lane with the journal on disk

## Changelog
