# bro-1855 — serve e2e flake: watchdog respawn × fixture teardown

## Problem

`bro serve` arms a detached watchdog per generation that respawns the
listener while its dead pid stands in `serve.json`. The e2e fixture's
teardown killed the listener first and deleted the tree second: a slow
graceful shutdown escalated to SIGKILL leaves the dead-pid record
standing, the watchdog's next poll respawns `bro serve` into the tree
mid-`rmSync`, and the respawn's first writes fail the sweep with
ENOTEMPTY — after every assertion already passed. Cost when it fires:
a full required-check failure on an unrelated PR.

## Fix (fixture-side, no product change)

Teardown order inverts the window structurally:

1. **Neutralize first** — delete `serve.json` BEFORE killing the
   listener. A cleared record retires the watchdog leg at its next
   poll (`state === undefined` → 'retire'). While the record is gone
   the watchdog can never respawn, and while the listener is still
   alive the verdict is 'alive' either way — no interleaving of the
   two operations produces a respawn.
2. **Then stop the listener** — SIGTERM, await death, SIGKILL
   escalation as before.
3. **Exit sweep with backoff** — `rmSync` retried on ENOTEMPTY for up
   to 10s rides out any stray writer armed before the neutralization.

## Verification

- The four `bro serve e2e` tests pass repeatedly with the new
  teardown; the respawn test (which needs the watchdog mid-test) uses
  the same neutralize-first teardown against the respawned generation.
