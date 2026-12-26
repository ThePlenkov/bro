# bro-oa7 — opencode TUI board fetch races plugin registration

## Problem

On every co-boot the TUI fires its first `board` RPC before the server
half finishes registering the `bro` contract — the host never waits for
plugins (documented in its own SDK helper: "The server doesn't wait for
plugins"). The first read is a logged 400 (`rpc.unavailable`) on every
boot; the retry ladder masks the user-facing impact but cannot remove
the noise, because the 400 is emitted by the host's HTTP layer the
moment the request is sent.

## Decision

**Never send the read before positive evidence or bounded ignorance.**
The host exposes a plugin inventory (`client.plugin.list()` — entries
`{id, source, features, state}` where state is `{status:'active'} |
{status:'failed', error}`, and a still-loading plugin is simply absent)
plus a `plugin.updated` event (empty payload — a re-read ping). The
TUI's board feed gates its first read on that inventory:

- bro present + any state → read immediately (a failed plugin is a
  broken setup the retry ladder handles as before);
- bro absent → hold the read, re-probe every 500ms, and re-probe
  promptly on every `plugin.updated`;
- 10s of continuous absence → bypass: detection drift (renamed id,
  changed inventory shape) must never silence the board forever;
- older host without the plugin API, probe error, or unparseable shape
  → immediate bypass, exactly the pre-fix behavior.

Detection is strict: bro's entry is `id === 'bro'` (the id the server
part declares). Only positive absence holds the read back; everything
unknown degrades to reading.

## What this is not

- Not a host-side fix — the race is architectural (the server boot
  path does not await plugin activation; `server.connected` is not a
  readiness signal). No endpoint exists that would mean "plugins
  ready"; the inventory is the only honest evidence.
- Not a removal of the retry ladder — post-registration transient
  failures still ride it unchanged.

## Verification

- unit: inventory absent → zero board RPC calls while loading;
  `plugin.updated` after activation → exactly one read;
  re-probe cadence picks up activation even when the event is missed;
  host without the plugin API → immediate read (pre-fix behavior).
