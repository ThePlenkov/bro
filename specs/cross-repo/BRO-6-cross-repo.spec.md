---
template: brotocol/spec@2
id: BRO-6
title: Cross-repository requests
status: active
area: cross-repo
owns: []
beads: []
aliases:
  - bro-kim1e
  - bro-oam4
  - bro-y5zcw
---

## Problem

## Design

## Verify
<!-- markdownlint-disable -->



<!-- Migrated source: specs/cross-repo/bro-kim1e.md; preserved verbatim. -->

# bro-kim1e — cross-repo REMOTE phase: github-issue transport, wasteland board

## Problem

`bro request` (LOCAL) and `bro wait external:<ref>` (WAIT) both
assume the far side is a **beads store bro can name**. LOCAL resolves
a same-machine checkout and drops the envelope bead into it; WAIT
resolves `external:<project>:<capability>` against a foreign store and
reads bd's own `provides:<capability>` ship predicate. Both fall over
on the case the mesh spec names for the `github` transport row —
*repos without federation access* — and neither has a plane for the
public-rig case the `wasteland` row names.

The failure mode today is the pre-mesh one: a session with a finding
that belongs to a repo it cannot check out has three bad options
(patch it, hand-create a bead somewhere it does not own, drop it). It
patches or drops, and the request protocol silently does not apply.

Two shapes are missing, and they are not the same problem:

- **github** — a *directed* request to one rig that has a public repo
  but no federation surface (no dolt remote, no beads store). The
  delivery channel already exists: issues and comments are
  authenticated, versioned, and readable by anyone.
- **wasteland** — an *open* board where any rig may claim any item.
  There is no addressee; there is a queue and a registry.

## Design

### Two transports, one envelope, no new lifecycle

mesh/1 is unchanged. `github` and `wasteland` are **transport
bindings** under the existing seam (specs/mesh Transports), not new
kinds and not new verbs: the same `request → claim → result →
accept/reject` reduction in `thread.ts` reads both planes. A request
posted over github and one posted over wasteland are the same record
to every other layer.

### The github plane — the issue is the thread, a comment carries the record

**Delivery.** `POST /repos/{owner}/{repo}/issues` for the human half,
then `POST /repos/{owner}/{repo}/issues/{n}/comments` for the machine
half — one fenced `request` envelope in a comment, authored by the
rig's own account. `validateEnvelope` / `toEnvelope` already exist for
exactly this shape ("transports that carry the envelope as a document —
github-issue bodies, wasteland payloads",
`packages/mesh/src/envelope.ts`); that comment names bodies and this
plane lands on comments, which is the same document-carrying seam. Note
`validateEnvelope` is deliberately kind-agnostic — it checks the mesh/1
wire shape and accepts any `MESH_KINDS` member, which is right for a
shared validator, so narrowing an envelope to `kind === 'request'` is
the transport's job, not the validator's.

The issue body is prose — what is wanted, from which rig, and that the
record is the first comment — and carries **no** machine block. Every
mesh record on this plane is a comment, `request` through `reject`
alike. Why that split is not a preference is the provenance rule below.

**Parsing is tolerant, by necessity.** A comment is a shared editable
document too: its author appends checklists, bots inject footers, and
GitHub adds cross-reference lines below it. The read never anchors on
line offsets or on "the comment is only the envelope". It takes the
**last** fenced ` ```json ` block in the comment that satisfies
`validateEnvelope`, **and admits it as a request only when that block's
`kind` is `request`** — `claim`/`result`/`accept`/`reject` are
lifecycle records for a thread that already exists, never a way to open
one. A comment with no qualifying block is not a mesh record at all
(surfaced as an error line, never as a parsed request). This is the same
discipline the beads inbox applies by refusing to hand-labelled rows
(`envelopeFromBead`).

**Labels are a query index, never the record.** Two hard GitHub facts,
both verified against the API on this account:

- Label names cap at **50 characters** (`422 … name is too long
  (maximum is 50 characters)`). The mesh ref/evidence label scheme
  does not fit: `mesh:ref:url:https://github.com/org/repo/pull/1` is
  53, and even `mesh:to:mesh://<long-org>/<long-repo>` crosses 50.
- `gh issue create --label` and `gh issue edit --add-label` **fail**
  when a label does not already exist (`could not add label: 'X' not
  found`), while the REST `labels[]` parameter **creates** missing
  labels silently.

So: the comment is the single source of truth, and only routing labels
ride the issue, only when they fit in 50 characters. A label that
would overflow is dropped, not truncated — a truncated `mesh:to:` is a
different string that matches nothing, and a silently wrong routing
label is worse than no label. Nothing in the read path parses a label
to learn an envelope field; labels exist so `gh issue list --search
'label:mesh:kind:request'` can narrow a repo without fetching every
comment.

**The REST path, deliberately.** Delivery uses the API's `labels[]`
rather than `gh issue create --label`, because the API creates the
mesh labels on first use. A rig whose repo has never carried a mesh
issue — the normal case for a new plane — would otherwise fail its
first delivery on a missing label and every delivery after it.

**Provenance is the authenticated comment author.** The mesh Trust rule
("provenance is the transport, not the envelope") maps onto GitHub
exactly: the authenticated author of a comment *is* the transport, and
a comment is the only place a record lives on this plane.

That is why the record is not in the issue body. A body is editable by
anyone with write access, and a pull-only reader **cannot** authenticate
who edited it: the `issues.edited` webhook that reports a body change
is delivered to the repository's own side, and the reader sees nothing
from the REST API that names a body editor. An editable body attributed
to the issue author is precisely the broken-authentication shape — a
maintainer rewrites the block and the record is still admitted as the
original rig. So the body holds prose, the record lives in a comment,
and its identity is the one identity GitHub authenticates.

The check needs a name to compare against, and the peer binding has
none today: an entry is `{ rig, remote }` with the transport derived
(`packages/mesh/src/peers.ts`), which identifies a rig by URI, never by
account. So the binding gains an optional `login` — the GitHub account
that speaks for that rig, e.g.
`mesh.peers[bro-github] = { rig, remote, login: "theplenkov-brigade" }`.
A `claim`/`result`/`accept` is admitted to the thread reduction only
when its comment author equals the login the peer binding expects; a
mismatch is flagged exactly like the beads `mismatch` case, never
trusted and never silently dropped. This is strictly stronger than the
beads plane, where provenance is the binding a replica arrived over,
and no weaker than GitHub account authentication itself: a rig whose
binding has no `login` admits nothing and says so in an error line
rather than falling back to the advisory `from`.

**Reads need nothing but pull access.** A requester with no checkout
reads the far rig's requests through `gh issue list -R <owner>/<repo>`
(read permission is `pull:true`). Writing does not need push: an
authenticated account can comment on an issue in a repo it has no
association with — verified on a repo where this account holds only
`pull` (`author_association: "NONE"` on the created comment). That is
the sovereignty story for this plane — the requester writes as *its own
account*, into a public thread, and never mutates a foreign store.
Opening an issue is assumed to behave the same way, but that half is
**not verified** — posting a test issue to a stranger's repo is not a
price worth paying for a design detail, and a `403` on either verb is
an ordinary error line rather than a reason to retry with different
credentials. The e2e below settles it in a rig the team controls.

### The github plane does **not** wire an `external:` dep

This is the sharp edge, and it is the reason this plane needs its own
waiter rather than reusing WAIT's.

`bd dep add <bead> external:<project>:<capability>` is inert on bd
1.3.1 for this target, for two independent reasons, both verified
against the installed `bd` (1.3.1) rather than assumed:

1. **No query-time resolution in 1.3.1.** An issue with an unshipped
   external capability stays in `bd ready` and absent from `bd blocked`
   — verified in a clean store: `bd dep add v1-6ac
   external:someproject:somecap` then `bd ready` still lists the issue
   as ready. The `externaldeps` resolver/decorator package does not
   exist at tag `v1.3.1` (nor at `v1.3.2-rc.1`); it is on `main` only,
   and its design doc states the pre-fix problem plainly: the omission
   "makes an unsatisfied external blocker invisible to ready-work
   queries". `bd ship` and `provides:` exist in 1.3.1, but nothing
   consumes them.
2. **A GitHub issue is not a beads store.** Even with the decorator
   present, resolution goes `external_projects[name] → path →
   openProject(<path>/.beads)` and reads `provides:<capability>` off a
   local issue. An issue on github.com has no store at that path, so
   the ref could never resolve.

A `mesh://` rig URI makes it worse, and this is worth stating because
`wireDep` writes the URI verbatim today (`mesh: post.ts`): bd splits
the reference with `strings.SplitN(raw, ":", 3)`, so
`external:mesh://theplenkov/bro:bro-kim1e` parses as project=`mesh`,
capability=`//theplenkov/bro:bro-kim1e`. The format check passes
(both halves non-empty) and the edge is stored, pointing at a project
named `mesh`. Any `external:` ref carrying a rig URI is mis-parsed by
bd into a project name that will never be configured.

So the github plane posts a **mirror bead into the requester's own
store** — the own-store post `postEnvelope` already performs for
beads-remote, and the same one `bro mesh request` does today — and
the *thread* is the read. The mirror is what bd tracks locally; the
issue is what is read remotely. The foreign surface is never wired
into the local dep graph, which is also what keeps the requester from
inheriting a dep whose resolution rule does not exist.

The consequence for the phase map: WAIT's `bro wait external:<ref>`
answers the beads-plane question and is explicitly *not* this plane's
waiter. The github plane's waiter is a thread read over issues — the
`bro mesh wait` reduction, extended with comment envelopes as a
record source. WAIT's spec already names this as out of scope ("a
GitHub-issue / wasteland plane — phase REMOTE", `bro-y5zcw`).

### The wasteland plane — the board is the queue, posting is a fork

Wasteland's model is deliberately not the request model: a shared
commons database (`wl-commons`) holding a `wanted` board, a `rigs`
registry, and `completions`. A rig **joins by forking** the commons
into its own DoltHub org and registering itself; in the default PR
mode, mutations go to `wl/<rig-handle>/<wanted-id>` branches on the
rig's own fork and reach upstream only through a proposed PR.

That is the mesh sovereignty rule in a foreign key: **a wasteland rig
never writes the upstream board.** It writes its fork and proposes.
So the transport is genuinely pull-shaped and needs no sovereignty
argument of its own — it is `beads-remote`'s discipline with a
different backend.

**Claims are proposals; upstream is the serialization point.** The fork
discipline has a price, and it is a race: branches are per-rig, so two
rigs that read the same open `wanted` row each open a claim branch and
each open a PR for the same `w-<hash>`, and nothing on the two forks
conflicts. The invariant this plane keeps is therefore not exclusivity
of *effort* but a single authoritative claim *state*: reads come from
the commons database and never from the local fork (a fork read reports
the claim you already made), `wl accept` adjudicates by merge order —
the first claim PR to land upstream sets `claimed_by`, and a later
competing claim is superseded rather than merged. A second claimer
learns it lost by re-reading the board, not by being told by the
winner. So double-claiming is wasted work, not a corrupt board, and the
adapter must not read its own fork to decide whether a row is open.

**Field mapping.** The board's `wanted` row is close enough to a
mesh/1 request that the adapter is a projection, not a translation:

| mesh/1 | `wanted` | note |
| --- | --- | --- |
| — | `id` (`w-<hash>`) | board-native; the thread id on this plane, never a translation of `id` |
| `title` | `title` | 1:1 |
| `body` | `description` | 1:1 |
| `terms.priority` (`p0`–`p4`) | `priority` (0–4) | same scale, `pN` → `N` |
| `from` | `posted_by` | the rig handle |
| — | `project`, `type`, `effort_level`, `tags` | board-local vocabulary, left unset |

`claim` → `claimed_by` + `status=claimed`; `result` → a `completions`
row carrying `evidence`; `accept`/`reject` → the completion's
validated/rejected state.

**One id, one direction.** mesh ids are requester-side (`req-…`, bead
ids); board ids are `w-<hash>`. A request visible on both planes has
two identities and stays that way: the board row carries **no column**
for the mesh id, so there is nothing to translate on the way out and
nothing to reconstruct on the way back. Exactly one is authoritative:
**on the board plane the thread is the `wanted.id`**, and the
requester's mirror bead records it in a single field. The reverse
mapping is never reconstructed — the same "re-deriving the edge bd
holds is a second source of truth" argument that keeps `--for <bead>`
out of `bro wait` applies here, and it is why the board id is never
parsed back out of the mirror.

**Reputation stays wasteland's.** `wl accept` issues reputation
stamps; mesh/1 lists reputation scoring as a v1 non-goal
(specs/mesh). The adapter reads and writes the board and **does not
import stamps into bro**. A rig's character sheet is the board's
record, and bro gains no shadow copy of it.

**The `wl` CLI is the transport, not an embedded SDK.** The mesh spec
already rejected embedding the SDK as core (it couples v1 to a
DoltHub-hosted protocol). The adapter shells to `wl` exactly the way
`mesh/pull.ts` shells to `dolt`: the SDK would be a second
implementation of the same protocol, and it would be the one that
drifts. `wl` is absent on most machines, so every wasteland call
degrades to an error line naming the missing binary — the fail-open
policy `syncReplica` already uses for an unfetchable peer.

## Non-goals (this phase)

- **A general transport SDK.** Two bindings, each a thin shell-out
  over its native CLI. A `Transport` interface over beads/dolt/github/
  wasteland is the thing to build when the *third* non-beads plane
  shows up and the seams are known to be the same.
- **Any `external:` dep on a non-beads target.** Named above as
  broken on 1.3.1 for a reason that predates this phase.
- **Label-derived envelope fields.** 50 characters is the whole budget
  and it is not enough for the ref/evidence scheme.
- **Reputation, stamps, `the-pile` profiles, sandbox tiers** — the
  board's own vocabulary, read-only to bro where it is read at all.
- **Making bd resolve mesh refs.** bd's split of `external:` on the
  first colon cannot represent `mesh://<org>/<repo>`; that is an
  upstream beads issue and the fix is not bro's to make inside this
  phase. The mirror-bead design makes it unnecessary here.
- **A waiter with its own exit-code table.** The github plane's
  waiter is the thread reduction; WAIT's verdict table belongs to the
  beads plane and re-deriving it for issues would duplicate a
  judgement, not a read.
- **Fanout or claiming for a third party** — a session that posts to
  the board does not work the board.

## Owns

```text
packages/mesh/src/github.ts       envelope→issue body prose + comment
                                  record render/parse, label index
                                  (≤50 chars), author provenance,
                                  issue/comment reads
packages/mesh/src/wasteland.ts    wl CLI adapter: wanted row projection,
                                  claim/completion verbs, handle registry
packages/mesh/src/peers.ts        `github` | `wasteland` transport rows,
                                  optional `login` per binding
packages/cli/src/commands/mesh.ts github/wasteland delivery + inbox
                                  pass-through; `bro request` routing
AGENTS.md                         the no-checkout plane clause
```

## Plan

- [ ] `packages/mesh/src/github.ts` — `renderIssueBody` (human prose,
      no machine block), `parseComment` (last fenced `json` block that
      validates, admitted as a request only when `kind === 'request'`;
      unparseable → error line, never a request), `routingLabels`
      (drop-if-over-50, no truncation), `postRequest` (REST `labels[]`
      on the issue at create, not `gh issue create --label`; the
      `request` record goes in a follow-up issue comment),
      `issueComments` (envelope-bearing comments → `PeerRecord`s with
      author provenance), `scanIssues` (label-narrowed,
      comment-verified)
- [ ] `packages/mesh/src/wasteland.ts` — `wl` invocation + missing-
      binary fail-open, `postWanted` / `claimWanted` /
      `completeWanted`, `browseWanted` (open board → envelopes, read
      from the commons DB and never from the rig's own fork),
      `priorityTerms` (`pN` ↔ 0–4), board id as the thread id
- [ ] `packages/mesh/src/peers.ts` — extend `TRANSPORTS` with
      `github` and `wasteland`; derivation from remote shape (github
      URL / `wl` remote); explicit override keeps working, and an
      unrecognised explicit value stays `null`; optional `login` on the
      binding, absent ⇒ the `github` plane admits nothing and reports
      the gap rather than falling back to `from`
- [ ] `packages/cli/src/commands/mesh.ts` — `github` and `wasteland`
      delivery in `bro request`; both planes in `bro mesh inbox`;
      thread read over issue comments in `bro mesh wait`
- [ ] `bro mesh inbox` must not silently drop an unbound plane — a
      peer that fails to sync is an error line (the `syncReplica`
      fail-open rule), and `github`'s missing label set is likewise
      reported rather than read as "no requests"
- [ ] AGENTS.md foreign-findings bullet — one clause: a rig with no
      checkout is reached over the github issue plane, never patched
- [ ] tests: comment round-trip (render → parse → identical envelope);
      last-fence-wins with an appended footer on a comment; a comment
      with no valid block → error line; a non-`request` `MESH_KINDS`
      envelope in a comment never opens a request; a maintainer
      rewriting the issue body leaves the record intact (the body holds
      no machine block to rewrite); label budget (a >50-char
      `mesh:to:` is dropped, never truncated, and the envelope still
      parses from the comment); REST delivery auto-creates missing labels;
      provenance mismatch (author ≠ binding `login`) flagged, not
      admitted; a binding with no `login` admits nothing;
      `external:` + `mesh://` mis-parse regression test documenting the
      project=`mesh` outcome so the mirror-bead decision cannot be
      silently reverted; wasteland wanted-row projection round-trip and
      `pN` ↔ 0–4; `wl` absent → error line naming the binary, not a
      crash
- [ ] e2e (gated, opt-in, skipped when unauthenticated): two rigs,
      request → issue + `request` comment → worker claim comment →
      result comment → requester accept — run against two orgs the team
      controls, which is also what settles the unverified issue-create
      half above; and a wasteland post → claim → done against a local
      `wl --remote-base` file provider

## Alternatives

- **Reuse `bro wait external:<ref>` by giving github a fake project
  name** — rejected: bd resolves external refs by opening a beads
  store at a filesystem path. There is no path behind an issue, and on
  1.3.1 nothing resolves at all. A ref that can never release is worse
  than no ref, because it reads as a block that bd will keep.
- **Put the envelope in a gist or a repo file instead of an issue** —
  rejected: it loses issue comments, which are the only append-only
  authenticated channel a foreign surface offers, and it invents a
  second place to look for every request.
- **Put the envelope in the issue *title*** — rejected: titles cap at
  256 characters and are the one field humans rewrite.
- **Keep the record in the issue body and attribute it to the issue
  author** — rejected: a body is editable by anyone with write access
  and a pull-only reader has no way to authenticate the editor (no REST
  field names one; `issues.edited` is a repo-side webhook), so a
  maintainer could rewrite the block and have it admitted as the
  original rig. Prose in the body, records in comments.
- **Carry refs/evidence as labels on github, truncating to fit** —
  rejected: truncation produces a distinct string that matches
  nothing, and the 50-char budget is already exceeded by real URLs.
  The record carries them.
- **`gh issue create --label` for delivery** — rejected: it hard-fails
  on a label the repo does not have yet, so the first delivery on any
  repo fails and every one after it fails the same way. The REST path
  creates the labels.
- **Trust the envelope's `from` on github** — rejected: the
  authenticated author is sitting right there in the API response.
  Ignoring it to honour an advisory field would be strictly worse than
  the beads plane, where provenance is only as good as the binding.
- **Embed the wasteland SDK in `@broject/mesh`** — rejected earlier in
  specs/mesh for coupling v1 to DoltHub; unchanged. `wl` is the
  transport, the same way `dolt` is.
- **Import wasteland reputation stamps into bro** — rejected:
  reputation is a mesh/1 non-goal, and a shadow copy of a character
  sheet is a second source of truth that will drift from the board.
- **One `Transport` interface across all four bindings now** —
  rejected as premature: with two bead-shaped and two not, the seam is
  still being discovered. The github and wasteland modules keep their
  own shape and share only the envelope.

## Related

- specs/mesh/spec.md — envelope, lifecycle, the transport table's
  `github` and `wasteland` rows, Trust, and the two non-goals this
  phase leans on (reputation, encryption/identity proofs).
- specs/cross-repo/bro-oam4.md — LOCAL: `bro request`, the anchor-store
  delivery, and the peer-binding ensure this phase extends.
- specs/cross-repo/bro-y5zcw.md — WAIT: `bro wait external:<ref>`, and
  its explicit hand-off of the issue/wasteland plane here.
- specs/cross-repo/spec.md — the phase map (LOCAL / WAIT / REMOTE).
- bro-5nnj — epic; bro-5eaa — mesh epic.
- Upstream read during design: `gastownhall/wasteland` README and
  `schema/commons.sql` (wanted/rigs/completions shape, join-by-fork,
  PR mode); `gastownhall/beads` `internal/storage/externaldeps/*` and
  `engdocs/design/external-capability-dependencies.md` (why the
  `external:` ref is inert on 1.3.1); bd 1.3.1 and the GitHub REST API
  probed directly for the label and permission claims above.


<!-- Migrated source: specs/cross-repo/bro-oam4.md; preserved verbatim. -->

# bro-oam4 — cross-repo LOCAL phase: `bro request`, external deps, wait

## Problem

A bro session that finds work belonging to another repo has three bad
options: patch the foreign code (forbidden — sovereignty), hand-create
a bead in the foreign store (what sverka dogfood did — bro-1c78,
bro-wlal — convention, not protocol), or drop the finding entirely.
`bro mesh request` exists but wants a literal `mesh://` URI and posts
only on the requester's store — a same-machine peer that never bound
back sees nothing. The bilateral same-machine case, the common one on
a dev workstation, needs a one-command path: name the repo, post the
request, block my bead.

## Design

### `bro request <repo-or-alias> <title>`

Thin front over the mesh machinery (specs/mesh). The argument
resolves in order:

1. **`mesh.peers` alias** → the binding's rig + remote.
2. **`mesh://<org>/<repo>`** → the URI verbatim; delivery is plain
   `bro mesh request` (own-store post — the peer pulls).
3. **A local checkout**, tried in order:
   - an explicit path (contains `/`, or `.`/`..`);
   - a `local` peer's remote basename (already-known paths);
   - a sibling directory of this checkout — `<name>` or the
     `bro work` shape `<name>--<slug>` — whose store exists
     (`.beads/`). `<name>` wins over `<name>--*`; several `--`
     siblings and no bare `<name>` is ambiguous → exit 2 listing
     candidates.

   The rig is resolved exactly as `bro mesh me` resolves it for that
   checkout: the `mesh.rig` config pin wins, else
   `rigFromRemoteUrl(origin)` — the shared `selfRig` derivation run
   on the target dir, so `to` names the rig its own `bro mesh inbox`
   answers to. `.bro-rig.json` is a discovery hint, never an identity
   source — when it disagrees with the resolved rig, warn and still
   address the resolved rig. Unresolvable → exit 2, "target rig is
   unaddressed" (the `bro mesh me` wording).

### Delivery — the anchor store

For a target resolved to a same-machine checkout, the request is
delivered, not published: `bd -C <checkout> create` writes the task
bead **into the target's store**, then the mesh/1 label set +
`external_ref` are pinned exactly as `postEnvelope` does — plus
`export:<id>`, bd's capability marker for the ship step below (the
capability name IS the request id, the same `<id>` the requester's
`external:<rig>:<id>` dep waits on; the id exists once `create`
returns, so it rides the same follow-up update as the labels). The
bead id IS the thread. The target's `bd ready` shows it as ordinary
work — no mesh-aware session required — and `bro mesh inbox`
surfaces it (own-store scan below).

**The thread's home is the anchor store.** Every lifecycle message
on a locally-anchored thread — the worker's `claim`/`done`, the
requester's `accept`/`reject` — is written to that same store
(`bd -C <anchor>`), resolved through the peer binding. Readers point-
check with `bro mesh wait <thread>`; nothing sleeps.

**`done` ships the capability.** The dep's release condition is a
closed `provides:<id>` issue in the target store — what a
dep-resolving bd would check before unblocking the waiter. bd 1.3.1
stores `external:` deps verbatim and never resolves them
(bro-kim1e), so `bd ready` lists the waiter regardless; `bro mesh
wait` is the point check that reads the `provides:` landing, and
the ship wiring is what gives that landing one unambiguous shape.
`provides:` lands only through `bd ship` — which finds its issue by
`export:<id>` and refuses an open one. So when `bro mesh done` posts
the result into the anchor store it follows with `bd -C <anchor>
ship <thread>`: the worker's `bd close` of the request bead is the
ship's precondition, a still-open bead fails the ship and the output
names the remedy (`bd close`, then `bd -C <anchor> ship <thread>` —
the result is already posted, `done` will not re-run), and `--force`
is never passed — releasing the dep on open work is the lie the dep
exists to prevent. The requester never ships: its verdict is
`accept`/`reject`, and a self-pinned `provides:` is self-declared
completion (mesh Trust). Own-store posts are different — the request
bead stays on the requester's side, where an `export:` pin would arm
self-ship, so the pin rides delivery, not posting; the pull
topology's ship carrier is the mesh epic's slice, not this phase's.

**Reading the anchor back rewrites one `meshThread` rule.**
`admitPeerRecord` assumes a store's records are authored by its owner
— true under pull transports, false here: the request and both
requester verdicts carry a `from` that isn't the binding's rig, and
the strict check hides exactly the records `bro mesh wait` needs
(no `request` anchor → lifecycle verbs can't resolve the thread at
all). On `local` peers the binding attests the *store*, not the
author: a record whose `from` is the binding's rig **or the reader's
own rig** is admitted with provenance = `from` — a self-authored
record in a bound local store is the delivery working, not
impersonation — while any other `from` still drops and flags. Pull
transports keep the strict check: a foreign-authored record inside a
replica cannot be legitimate.

The `local` scan feeding `meshThread` also admits closed rows: the
request anchor's `bd close` is `done`'s own ship precondition, so a
closed `kind=request` bead is a healthy thread's terminal state, not
absence — an open-only scan loses the anchor the moment `done` lands,
and `bro mesh wait` plus both verdict verbs (which resolve the same
anchor) report no request. Inbox keeps the open-only filter — a
closed request is claimed work, never pending.

Sovereignty: same-machine checkouts are a shared trust domain — the
writer provably has filesystem access already. The drop writes
envelope beads only, never code, branches, or config; across
machines sovereignty stays structural (beads-remote remains
pull-only). This is the mesh spec's `local` row made concrete:
"`bd create` in a known same-machine checkout".

### Peer binding ensure

A resolvable local target that isn't bound gets an upsert:
`mesh.peers[<alias>] = { rig, remote: <checkout> }` — `local`
transport is derived from the path. An existing binding is left
untouched. The binding is what makes `bro mesh wait`, `inbox`, and
the anchor store reachable later; `<alias>` is the repo basename
unless the caller passes one.

### `bro mesh inbox` — own-store scan

Delivered requests live in the *recipient's* own store, so inbox
gains an own-store pass: beads carrying mesh labels with
`kind=request` and `to` = this rig. Provenance is advisory on the
drop path — the writer was a same-machine session, not a bound
transport — so a `from` matching no peer binding is surfaced flagged
(`unbound`), like `mismatch`, never silently dropped.

### Waiter wiring and policy text

`--for <bead>` (same flag as `bro mesh request`) runs
`bd dep add <bead> external:<rig>:<id>` — a marker, not a gate: bd
1.3.1 never resolves external deps, so `bd ready` lists the waiter
anyway; the wait is session discipline through `bro mesh wait`
point checks, and the `provides:` landing above is the release
condition a dep-resolving bd would honor. The
session-facing rule lands in AGENTS.md (Conventions), verbatim:

> **Foreign findings become requests, never patches** — work that
> belongs to another repo is posted to that rig's inbox, never
> edited in place: `bro request <repo> <title> --for <bead>` drops
> the request bead and pins an `external:<rig>:<id>` edge on mine —
> a marker, not a gate; `bro mesh wait <id>` point-checks the
> answer.

## Non-goals (this phase)

- `bro wait external:<ref>` — the dedicated watcher is phase WAIT;
  `bro mesh wait` already point-checks the thread.
- GitHub-issue / wasteland transports — phase REMOTE.
- Auto-pull or replica sync for local targets — a live store needs
  neither.
- Pre-binding the reverse direction — the target binds back (or not)
  when it works the thread; `bro request` only guarantees the
  requester's view.

## Owns

```text
packages/cli/src/commands/request.ts    bro request
packages/mesh/src/request.ts            resolve + deliver + ensure-binding,
                                        export:<id> pin on delivery
packages/mesh/src/identity.ts           selfRig hoisted in — shared rig resolver
packages/mesh/src/inbox.ts              own-store scan (unbound flag)
packages/mesh/src/thread.ts             local-anchor admit rule +
                                        closed-row scan
packages/cli/src/commands/mesh.ts       lifecycle writes → anchor store;
                                        done ships `bd ship <thread>`
AGENTS.md                               policy bullet
```

## Plan

- [ ] `packages/mesh/src/request.ts` — repo-or-alias resolution
      (alias → uri → path → peer basenames → siblings), rig
      derivation (target's `selfRig`: `mesh.rig` pin → origin —
      hoist it from mesh.ts so `me` and `request` share one
      resolver), `deliverRequest` (`bd -C` create + label pin +
      external_ref), peer-binding ensure
- [ ] `packages/cli/src/commands/request.ts` — `bro request
      <repo-or-alias> <title> [--body T] [--priority N] [--ref K:R]…
      [--for BEAD]`, prints `<id> → <rig>` + thread hint
- [ ] anchor-store writes for `claim`/`done`/`accept`/`reject` —
      resolve the thread's anchor (own store today; a `local` peer's
      checkout when the thread lives there) instead of always `dir`
- [ ] `export:`/`provides:` ship wiring — `deliverRequest` pins
      `export:<id>` in the delivered bead's label set; `bro mesh done`
      runs `bd -C <anchor> ship <thread>` after the result lands
      (open request bead → named remedy, never `--force`)
- [ ] `packages/mesh/src/thread.ts` — `admitPeerRecord` widened for
      `local` peers: `from` ∈ {binding rig, selfRig} admits with
      provenance = `from`; any other `from` still drops and flags;
      the `local` scan feeding `meshThread` includes closed rows so
      the anchor survives `done`'s `bd close` (inbox stays
      open-only)
- [ ] `bro mesh inbox` own-store scan + `unbound` provenance flag
- [ ] AGENTS.md Conventions bullet (verbatim text above)
- [ ] tests: resolution matrix (alias / uri / path / basename /
      ambiguous / unresolvable), drop shape (labels, thread, dep,
      `export:<id>` pin), inbox own-scan + unbound flag, anchor-write
      for each verb, requester-side `mesh wait` on an anchored thread
      (request + own verdicts visible, foreign `from` dropped), e2e
      two-checkouts: request → `bd ready` in target → claim → `bd
      close` → done → `provides:<id>` on the closed bead →
      requester's `bro mesh wait` still resolves the closed anchor
      (the dep stays a marker on bd 1.3.1) → accept; `done` on an
      unclosed request bead warns and ships nothing

## Alternatives

- **Own-store post only** (today's `bro mesh request`) — rejected
  for the local case: needs the target to peer back before anything
  is visible; a unilateral finding should arrive as work, not as a
  packet waiting for a subscription.
- **Dual write** (requester copy + target copy) — rejected: two ids
  for one thread, and the requester already tracks via the
  `external:` dep + `bro mesh wait`.
- **GitHub issue transport for local repos too** — rejected: one
  hop through the forge for repos on the same disk buys nothing;
  kept for phase REMOTE where no checkout exists.

## Related

- specs/mesh/spec.md — envelope fields, lifecycle, sovereignty rule.
- specs/cross-repo/spec.md — the phase map (LOCAL / WAIT / REMOTE).
- bro-5nnj — epic; bro-5eaa — mesh epic (wire contract this rides).


<!-- Migrated source: specs/cross-repo/bro-y5zcw.md; preserved verbatim. -->

# bro-y5zcw — cross-repo WAIT phase: `bro wait external:<ref>`

## Problem

`bro request <repo> <title> --for <bead>` (phase LOCAL) ends with
`bd dep add <bead> external:<rig>:<id>`. bd stores that edge verbatim
and resolves it at query time against the named project: the dependent
leaves `bd ready` only once that project holds a **closed** issue
carrying `provides:<capability>`. The block is therefore real and
machine-enforced, and it releases whether or not anyone is watching.

What a session still lacks is the read. `bro mesh wait <thread>`
reduces mesh/1 lifecycle envelopes across stores — it answers *whose
turn is it*, and it sees only what the mesh scan returns, which is open
rows: `scanLocal`/`scanReplica` drop closed beads. `bd`'s own readiness
view answers the local side of the question; the edge it resolves
carries no state, no reason, no liveness of its own. Neither can answer
what a waiter actually has — *may I pick my work back up yet, and if
not, why not?*

Without the watcher the failure modes are both silence: a session that
idles inside a turn waiting, or one that reports "waiting on the other
repo" with no evidence behind it. Neither notices the case that
actually costs a day — the far side closed the bead and nobody shipped
it, so the dep will never release and no poll of the thread would ever
say so.

## Design

### `bro wait external:<ref>` — the dep-plane watcher

One command, one question, a bounded poll over the dep's two stores —
the posting store and the foreign peer plane. It is read-only by
construction: no claim, no close, no `bd ship`, no dep writes — it
modifies neither store; a write into the peer plane would be a
sovereignty violation on top of the read contract.

**Ref parsing.** The argument is an external dep ref,
`external:<project>:<capability>`, where `<project>` is a rig URI
(`mesh://<org>/<repo>`) and `<capability>` is the request bead id —
exactly what `wireDep` writes (mesh: `post.ts`). The rig URI carries
its own colon, so the split is on the **last** colon after the
`external:` prefix, then `parseRigUri` must accept the project half.
Anything else — a bare `external:` fragment, a non-rig project, or an
argument that isn't an external ref at all — exits 2 with a message
naming the fix (`bro mesh wait <thread>` for the thread-plane read).

**Plane resolution.** `<project>` resolves through `mesh.peers`: the
binding whose `rig` matches picks the foreign read plane. A `local`
binding reads the peer's live store directly (`bd -C <checkout>`); a
`beads-remote` binding reads the replica as it stands — sync is not
this command's job (non-goals), so the verdict annotates the replica's
age rather than freshening it. No binding for the rig is a config
error, not a wait: exit 2 naming the rig, because polling a plane that
cannot exist reports "still waiting" forever.

The request bead's location depends on the transport — where `<id>`
lands is the transport's (specs/mesh Lifecycle): `local` delivers the
post into the peer's checkout, so the peer's store holds it;
`beads-remote` keeps the post on the requester's own store for the
peer to pull, so the replica never carries it. The request bead is
read on the **posting store** — the peer plane for `local`, `dir`
itself for `beads-remote`. An `<id>` absent there is a bad ref (exit
2), not a transient failure: the transport says where it must land,
and it is not there.

**The read.** Two store reads carry the dep verdict; a third, reused,
carries the thread's progress. All are status-bearing:

```text
bd -C <post-store> show <id> --json                      # request bead: status, labels
closed issues labelled `provides:<id>` on the peer plane # bd's ship rule, restated
meshThread(<dir>, peers, <id>, common, {pull: false})    # envelope set (rejected = a `reject` env is present) + stage/turn annotation
```

`<post-store>` is the posting store above; the peer plane is always
the foreign store — the worker ships `provides:` into its own store,
which is exactly the project the dep names. For `local` both calls hit
the same checkout; for `beads-remote` they deliberately split.

The second call is bd's own resolution rule, restated: the capability is
released when the target project holds a closed issue labelled
`provides:<capability>`. How the query reaches the store is the
transport's — `bd -C <checkout> list --label provides:<id> --json
--all` on a `local` peer's checkout; `dolt sql` on the replica for
`beads-remote`, the `meshIssues`/`issueLabels` precedent in pull.ts,
because a raw dolt clone is not a beads project and `bd` cannot
address it. It is deliberately *not* the inbox path —
`meshScan`/`scanLocal` drop closed rows (`packages/mesh/src/inbox.ts`),
because an inbox is open work. The single record the waiter needs is
precisely the one the inbox scan cannot return.

The third is `bro mesh wait`'s reduction with LOCAL's anchor-admit
rule (bro-oam4): on a `local`-anchored thread the requester's own
records live in the peer's store, so `admitPeerRecord` must admit a
`from` equal to the reader's rig there — the strict peer-rig check
still holds on pull transports. A request threads to itself, so the
capability *is* the thread id. It is the progress line and the one
lifecycle fact that is actionable from the requester's side — a
`reject` means the request must be re-posted. It is an annotation,
never the verdict. The rejected read is the envelope set, not the
reduced `stage`: concurrent `accept`/`reject` verdicts on the
requester's side can both pass the `submitted` check, `meshThread`
ranks the two terminal stages equally, and record order then picks
the reported stage — so `stage === 'rejected'` can hide a real
`reject`. `bro wait` reports the thread rejected iff a `reject`
envelope is present in the set; a thread carrying both verdicts is an
anomaly a human must untangle, and `actionable` is the honest answer.

### Verdicts — the exit code is the answer

`bro convoy wait` already sets the house shape: a bounded poll loop,
stdout stays parseable, the exit code tells the caller which verdict it
woke to. `bro wait` mirrors it, with one addition — a read that failed
is a *different answer* from a read that found nothing.

| exit | verdict   | meaning |
|------|-----------|---------|
| 0    | `free`    | the capability is shipped in the target project; bd releases the dep |
| 1    | `unreadable` | a store the dep names could not be read (checkout gone, `bd`/`dolt` read failed) — transient; retry, never a verdict |
| 2    | `unresolved` | bad ref (including `<id>` absent on its posting store), or no peer binding for the rig — loud, immediate, fix the config |
| 3    | `actionable` | the dep will not clear on its own: the request bead is closed without `provides:` (**closed-unshipped**), or the thread was **rejected** |
| 4    | `timeout`  | still open at the deadline; the ref rides out in the summary for re-arming |

Two properties are load-bearing. First, `closed-unshipped` is its own
verdict rather than a flavour of "waiting": on a delivered thread the
far side closed the request bead without shipping it, so the dep will
never release; on an own-posted thread the closed bead is ours — a
withdrawn or reaped record the dep still names. Either way the
session's next move is a decision it can take inside its own store
(`bd dep remove <bead> external:<…>`) or a nudge to the far side.
Surfacing that is the watcher's whole payoff.
Second, a replica-sourced `free` is annotated with the source and the
replica's age — a stale copy saying "free" is a claim the wait cannot
support. `local` bindings are authoritative; replicas are best-effort
and say so.

`free` and `actionable` outrank the deadline: a ref that resolves or
becomes decidable on the last poll is a verdict, not a timeout.

Consecutive read failures are tolerated (`maxFetchErrors: 3`, the
`waitForGate` precedent) so one `bd` blip does not kill a long poll —
but the loop still ends on a failure verdict rather than on the deadline.

### Flags

```text
bro wait external:<ref>… [--every SEC] [--timeout SEC] [--json]
```

The ref *is* the argument — there is no `--for <bead>` in this phase.
`bro request` prints the ref it wired, and bd 1.3.1 does not expose the
raw external edge in any JSON row (`bd dep list <bead> --json` and
`bd show <bead> --json`'s `dependencies[]` both hydrate *local* issues;
an `external:` edge has no local id to hydrate into), so re-deriving a
bead's refs would mean a second source of truth that can drift from the
edge bd actually holds. The caller reads its own edge and passes the
ref; `bd dep remove`/`bd dep list` stay bd's business.

`--every` is bounded by the same `MIN/MAX_INTERVAL_SEC` window
`convoy wait` uses (a NaN interval is a busy loop, not a poll).
`--timeout` defaults to **45 minutes**, the `bro act wait` default, so
the unbounded case is opt-in (`--timeout 0`) — the named pattern is
"act wait", and the doctrine is that a session never parks on a wait.

**Never a sleeping session.** The loop exists so a caller can wait
without hand-rolling `while … sleep`, which is the ad-hoc orchestration
bro exists to absorb. It is armed like `act wait`, never run as a
foreground between-turn point check — that stays `bro mesh wait`. The
command returns a verdict and the dep in bd is what frees the work.
Progress goes to stderr (`wait external:<rig>:<id>: stage=claimed
shipped=no`), the verdict to stdout (one line, or one JSON object with
`--json`) so a caller can re-arm on the ref it carries back.

### The loop must close: `provides:`

The dep cannot release until the target project has a closed
`provides:<capability>` issue, and bd's transition is `bd ship`. mesh/1
has no ship verb, so on today's wire a delivered request would block its
requester forever even after the work lands — the watcher would report
`closed-unshipped` forever, which is honest but not a fix.

The pin belongs on the **worker** side: a delivered request bead carries
`export:<id>` so the worker can `bd ship <id>` when it closes the thread
through `bro mesh done` (phase LOCAL's anchor-store write). The
requester never pins it — completion is never self-declared (specs/mesh
Trust), and `accept` is a verdict on a thread, not a licence to forge
the capability label in a store it merely reads. Wiring
`export:`/`provides:` into the delivery and `done` paths is LOCAL's
slice of this (named in its plan); this phase owns reading the labels,
and surfacing their absence as an actionable verdict.

## Non-goals (this phase)

- **Waking the session** — no notify emission, no mailbox drop, no
  background daemon, no detached resurrection. `bro watch` owns cadence;
  a cross-repo dep has no PR to merge on settle and no human arming
  decision to survive, so `act wait`'s rearm machinery has nothing to
  rearm.
- **Expanding a bead's edges (`--for <bead>`)** — bd 1.3.1 JSON rows
  hydrate local issues only, so an `external:` edge is not readable back;
  a bro-side record of what it wired would be a second source of truth
  that can drift from the edge bd holds. Revisit when bd exposes
  `depends_on_external` (or bro persists its wiring deliberately).
- **Any write to the foreign store**, including `provides:`.
- **A general dep viewer** — local edges stay `bd blocked`'s business.
- **Replica/sync management** — a stale replica is reported with its age,
  never papered over by a forced sync.
- **A GitHub-issue / wasteland plane** — phase REMOTE (bro-kim1e).

## Owns

```text
packages/mesh/src/wait.ts             externalRef parse, rig→store resolution,
                                      closed/shipped predicates, replica age
packages/cli/src/commands/wait.ts     bro wait — verdicts, exit codes, loop
packages/cli/src/plugins.ts           registry entry for `wait`
AGENTS.md                             session-facing point-check rule
```

## Plan

- [ ] `packages/mesh/src/wait.ts` — `parseExternalRef` (last-colon split
      after `external:`, project must `parseRigUri`),
      `resolveWaitPlane` (peer binding by rig → local checkout | replica,
      unbound is an error), `readForeignState` (`show <id> --json` on the
      posting store — peer checkout for `local`, `dir` for
      `beads-remote` — for status/labels; the ship predicate (closed +
      `provides:<id>`) queried `bd`-side on a local checkout and `dolt
      sql`-side on a replica; `meshThread` — LOCAL's anchor-admit
      included — reduced to stage/turn), replica source/age annotation
- [ ] `packages/cli/src/commands/wait.ts` — `bro wait external:<ref>…
      [--every SEC] [--timeout SEC] [--json]`; verdict → exit-code
      table above; stderr progress line, stdout one line or one JSON
      object; `maxFetchErrors` tolerance
- [ ] AGENTS.md Conventions bullet tail — the dep-plane point check
      (`bro mesh wait`) vs this watcher, and the truth clause
- [ ] tests: ref parse matrix (mesh:// rig, last-colon split, malformed,
      non-external arg → exit 2 + mesh-wait hint); unbound rig → exit 2;
      `<id>` absent on the posting store → exit 2; unreadable plane →
      exit 1 with 3-strike tolerance; open at deadline
      → exit 4 carrying the ref; closed without `provides:` → exit 3
      naming the ask; `reject` envelope → exit 3 as rejected; `accept`
      + `reject` on one thread → exit 3 (envelope-set read, not stage);
      shipped + closed → exit 0; replica-sourced `free` annotated;
      posting-store split (own-posted thread: `show` reads `dir`,
      `provides:` reads the replica); e2e two
      checkouts: `bro request --for` → waiter exits 3 closed-unshipped →
      far side `bd ship` → waiter exits 0

## Alternatives

- **Keep `bro mesh wait` as the only watcher** — rejected: it answers
  the thread-plane question from replicas, and the inbox path cannot
  return a closed record at all. "Whose turn" and "am I free" are
  different reads against different stores.
- **One read, no loop; the caller polls** — rejected: that hands every
  caller a hand-rolled wait loop, the exact anti-pattern bro absorbs.
  The bounded default keeps the loop from parking a session.
- **Detached watcher with rearm, like `bro act wait`** — rejected here:
  no PR, no merge, no human arming decision — a rearm marker would nag a
  session whose dep already released in bd. Point-check between turns.
- **The watcher pins `provides:` itself to unblock** — rejected:
  self-declared completion, and a write into a store the requester only
  reads. The actionable verdict names the ask instead.
- **Read every plane through the mesh replica (one code path)** —
  rejected: for a `local` peer the replica is a stale copy of a store we
  can read directly, and staleness is precisely the bug this command
  exists to remove.
- **`--for <bead>` to auto-expand a bead's external deps** — rejected
  for this phase: bd 1.3.1 does not surface raw external edges in any
  JSON row, so it would be bro re-deriving a second copy of the edge it
  wrote and trusting that copy over bd's. The ref is printed by
  `bro request` at wire time; passing it is one argument.

## Related

- specs/mesh/spec.md — envelope, lifecycle, Trust (completion is never
  self-declared), transports.
- specs/cross-repo/bro-oam4.md — LOCAL: `bro request`, the anchor-store
  delivery this phase reads, and the `export:`/`provides:` wiring it
  still owes.
- specs/cross-repo/spec.md — the phase map (LOCAL / WAIT / REMOTE).
- bro-5nnj — epic; bro-kim1e — REMOTE, the other plane this command
  must read the same way.


<!-- Migrated source: specs/cross-repo/spec.md; preserved verbatim. -->

---
parent: project
---

# cross-repo — request protocol between sovereign rigs

## Scope

A bro session must never fix another project's code. Findings that
belong to a foreign repo become **requests** posted to that rig's
inbox. On LOCAL the requester's own bead records an
`external:<rig>:<id>` dep marker; bd 1.3.1 stores that edge but does
not resolve it, so `bro mesh wait` is the point-check (and WAIT's
dedicated watcher is the bounded alternative). On REMOTE it records no
external dep — no checkout means no dep — and the thread itself is the
wait. This area owns bro's concrete phases on top of the vendor-neutral
wire contract (specs/mesh) — the bro-5nnj epic.

## Phases

- **LOCAL** — `bro request <repo-or-alias> <title>` resolves a
  same-machine checkout, drops a mesh/1 request envelope into the
  target rig's inbox store (the mesh sovereignty rule's `local`
  carve-out — a shared filesystem trust domain), and records the
  `bd dep add <bead> external:<rig>:<id>` edge as a marker; the
  target's closed `provides:<id>` issue is the release condition, while
  `bro mesh wait` is the point-check. Spec:
  specs/cross-repo/bro-oam4.md.
- **WAIT** — dedicated `bro wait external:<ref>` watcher (act wait
  pattern: a bounded poll up to `--timeout`, never a between-turn point
  check — that stays `bro mesh wait`) over foreign bead state: read the
  target store for the closed request bead and bd's `provides:` ship
  label, verdict in the exit code. The dep-marked block is the truth;
  the watcher is a convenience. Spec: specs/cross-repo/bro-y5zcw.md.
- **REMOTE** — GitHub-issue transport for repos with no local
  checkout (the issue body is prose, a comment carries the record, and
  labels are a query index only — GitHub caps label names at 50 chars);
  wasteland wanted board for public rigs, where posting is a
  fork-and-propose and the board id is the thread id. No `external:`
  dep on either plane, and no dep on the local mirror bead either: bd
  resolves external refs by opening a beads store at a filesystem path,
  which neither surface has, so the mirror is tracked and the thread is
  waited on. Spec: specs/cross-repo/bro-kim1e.md.

## Owns

```text
packages/cli/src/commands/request.ts    bro request — resolve + deliver
packages/mesh/src/                      local delivery, rig resolution
AGENTS.md                               foreign-findings policy text
```

## Related

- specs/mesh/spec.md — envelope, lifecycle, transport bindings.
- bro-5nnj — the cross-repo epic this area serves; context: sverka
  dogfood requests (bro-1c78, bro-wlal) were hand-created — this makes
  the pattern protocol instead of convention.
