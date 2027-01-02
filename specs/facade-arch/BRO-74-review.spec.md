---
template: brotocol/spec@2
id: BRO-74
title: bro review facade
status: draft
area: facade-arch
owns:
  - specs/facade-arch/BRO-74-review.spec.md
beads: []
aliases: []
---

## Problem

The review surface is split across `act`, `debt`, connector packages, and CLI orchestration. Shared command logic currently knows about
`gh`/`glab`, threads, watch state, merge slots, handoff files, bd projections, agent spawning, and branch cleanup at once. That lets
GitHub and GitLab diverge exactly where automation is dangerous: evidence completeness, pinned merges, thread mutation, approval trust,
and post-merge debt.

The target is one replaceable `review` facade. GitHub and GitLab are backends behind one typed contract, not vocabulary in it. Review
debt is a review-native ledger with one-way projection into `task` (ratified decision 1), never loose bd records. Waiting, rearming,
leases, spawning, retrospection, and cleanup are owned elsewhere; this spec draws those boundaries so migration cannot recreate the
current blob under a facade name.

## Design

### Scope and migration boundaries

The canonical machine surface is `bro review <op> --json`; old grouped/flat spellings (`bro review act ...`, `bro act ...`, `bro debt ...`)
are permanent compatibility aliases or group-member shim paths per BRO-4. Flat leaf aliases register with `aliasOf` pointing at the canonical
spelling; grouped-path shims are mappings, not flat-plugin spellings, so `flatDeprecated` cannot attach to them. No spelling carries
`flatDeprecated` unless BRO-4 retires that individual flat leaf spelling by per-name decision, never a bulk retirement. Machine stdout is one result envelope; diagnostics go to stderr. Primitive `op`
discriminants in the typed unions are canonical operation tokens unless the operation is explicitly sealed below a composite;
composite canonical operations are `status`, `gate`, `merge`, `debt.collect`, `debt.project`, `debt.prs`, and `drive.decide` (outputs respectively: `ReviewSnapshot`, `ReviewGateVerdict`,
`LandingEvidence`, `DebtHarvestSummary`, `DebtProjectionSummary`, `DebtPrCoverageRow[]`, and `ReviewDriveAction[]`). Legacy TOML review/debt plans are migration glue that compiles to these same operations; no plan executor is a review slot.

| current surface | target ownership |
| --- | --- |
| `act status`, `annotations`, `threads`, `notes` | `review` snapshot and gate-evidence queries |
| `act resolve`, `reply`, `dismiss` | `review` host mutations |
| `act merge`, `review merge` | `review` composite landing operation guarded by a `coordinate` merge lease |
| `act defer` | `review` debt harvest/projection composition; any reply/resolve remains an explicit host mutation step |
| `act wait`, `rearm` | `coordinate` gates/state; review supplies evaluation input only |
| `act handoff` | `coordinate` coverage state, never a parallel act file store |
| `review react` | `review` reaction mutation |
| `review watch` | composition over `coordinate` gates plus facade reads |
| `review drive` | `review` action computation composed with `session` spawning and `coordinate` leases |
| `review debt collect/list/status/stats/trend/prs/next/mark/set/import` | `review` debt ledger, verdict operations, deterministic collection, and coverage metadata |
| `review debt mark` specifically | review-native coverage metadata; host `debt:*` labels are legacy import/evidence only, never the v1 processed cursor |
| `review debt sync` | explicit one-way projection through `task`; no ledger-specific tracker access |
| `review debt watch` | scheduling composition through `coordinate`/`session` |
| `review cleanup` | `workspace`; review may supply merged-PR evidence but never deletes branches/worktrees |
| post-merge retro capture | `learning`; review only supplies landing evidence |

Composite facade operations may invoke other locked facades. Implementations never do: a host implementation receives only host input,
and a debt implementation receives only ledger input. This prevents implementation-to-implementation dependencies while allowing one
user verb to orchestrate.

### Slots and invocation envelope

| slot | contract |
| --- | --- |
| `review.command` | shape `command`; semver `1.0.0`; modes `["single"]`; timeout 15,000 ms; `mcp.agentSafe: false` |
| `review.query` | shape `query`; semver `1.0.0`; modes `["single"]`; merge `tagged-union`; timeout 10,000 ms; onError `fail-closed` |
| `review.debt.command` | shape `command`; semver `1.0.0`; modes `["single"]`; timeout 10,000 ms; `mcp.agentSafe: false` |
| `review.debt.query` | shape `query`; semver `1.0.0`; modes `["single","multi"]`; merge `tagged-union`; timeout 5,000 ms; onError `fail-open-with-provenance` |

The BRO-71 envelope rules supply `Actor`, `Provenance`, `Failure`, `CommandResult`, `QueryResult`, implementation results, idempotency,
and error refinements. Review adds no second error model. Host queries fail closed because missing thread/check evidence is never green.
Debt fan-out may be partial only with provenance; empty, error, and timeout stay distinct.

Every value canonicalized with RFC 8785 by this facade is prevalidated as I-JSON input before canonicalization. In particular, every
string must be a sequence of Unicode scalar values; a lone surrogate is `invalid` before sorting, canonicalization, hashing, or storage,
never implementation-dependent replacement or normalization. Setup treats such a string in policy/projection input as a loud setup
failure; harvest/import and other runtime inputs reject the containing row or request as `invalid`.

`review.command` and `review.query` bind to exactly one active host implementation at setup. Passing another repository is input to that
locked implementation, never runtime host detection. `review.debt.command` has exactly one write store. Several read-only debt query
providers may fan out; setup warns when the write store is absent from query fan-out for read-only use. A `projectionMode:"manual"`
configuration instead fails setup in that case: projection requires the write implementation in query fan-out so task creation and
`attach-task` address the same store. Auxiliary read-only providers never become projection sources merely because they can return
matching records.

### Host-neutral review model

`repo` is the host's opaque project path. `pr` means pull or merge request. Thread, note, review, and artifact ids are opaque outside
the implementation that emitted them; shared logic never parses or synthesizes them. Implementations accept host-equivalent repo spellings but emit only one host-canonical spelling; shared logic compares those emitted bytes exactly and never implements host casing rules itself.

```ts
type ReviewTarget = { repo:string; pr:number };
type ReviewReactionKind = "up"|"down"|"eyes";
type ReviewReactionResult = { artifact:string; reaction:ReviewReactionKind; removed:boolean; counts:Record<ReviewReactionKind,number> };
type ReviewComment = { author:string; bot:boolean; path:string|null; line:number|null; body:string; createdAt:string };
type ReviewThread = { id:string; resolved:boolean; outdated:boolean; comment:ReviewComment|null; comments?:ReviewComment[] }; // comments oldest-first; absent means host cannot answer history
type ReviewNote = { id:string; author:string; bot:boolean; body:string; createdAt:string; updatedAt?:string; url?:string };
type CheckInfo = { name:string; state:string; bucket:"pass"|"fail"|"pending"|"skipping"|"cancel"; app?:string }; type RequiredCheckSpec = { name:string; app?:string };
type MergeRoute = { base?:string; stacked?:boolean; queued?:boolean };
type ApprovalVerdict =
  | { approved:false; reason?:string; headSha?:string; hostApproved?:boolean }
  | { approved:true; reason?:string; headSha:string; hostApproved?:boolean };
type VetoReview = { id:string; author:string; submittedAt:string; commitSha:string; threads:number; stale:boolean; body?:string };
type EvidenceGap = { dimension:string; reason:string };
type ReviewSnapshot = {
  target:ReviewTarget; observedAt:string; state:"OPEN"|"MERGED"|"CLOSED"; isDraft:boolean; url:string; headSha:string; headCommittedAt?:string; headRef:string; baseRef:string;
  mergeable:"MERGEABLE"|"CONFLICTING"|"UNKNOWN"; mergeState:"CLEAN"|"BEHIND"|"DIRTY"|"UNKNOWN"; reviewDecision?:"APPROVED"|"CHANGES_REQUESTED"|"REVIEW_REQUIRED"; mergedBy?:string; mergeSha?:string; mergeRoute?:MergeRoute;
  threads?:ReviewThread[]; notes?:ReviewNote[]; files?:string[]; checks?:CheckInfo[]; requiredChecks?:CheckInfo[]; requiredCheckSpecs?:RequiredCheckSpec[]; requiredChecksMissing?:string[]; annotations?:Record<string,number|null>;
  reviewedShas?:string[]; humanApproval?:ApprovalVerdict; vetoReviews?:VetoReview[]; complete:boolean; incomplete:EvidenceGap[];
};
type MergedPrInfo = { title:string; url:string; mergedAt:string|null; mergeSha:string; state?:"MERGED"|"CLOSED"; closedAt?:string|null };
type MergedPrRef = { target:ReviewTarget; mergedAt:string|null; closedAt?:string|null; updatedAt:string|null; author:string; labels:string[]; headRef:string; headSha:string; state?:"MERGED"|"CLOSED" };
type OpenPrRef = { target:ReviewTarget; headRef:string; updatedAt:string|null }; type OpenPrList = { rows:OpenPrRef[]; truncated:boolean };
type MergedReviewScan = { target:ReviewTarget; info:MergedPrInfo; threads:ReviewThread[]; labels:string[]; updatedAt:string|null }; type MergedReviewScanResult = { status:"ok"; scan:MergedReviewScan } | { status:"error"; target:ReviewTarget; error:Failure };
type CommitEvidence = { repo:string; sha:string; treeSha?:string; committedAt?:string; checks:CheckInfo[]; complete:boolean; incomplete:EvidenceGap[] };
```

Non-chronological arrays sort by UTF-8 byte order of their stable key: threads and notes by `id`, files by path, checks by
`name`/`app`/`state`, SHAs by SHA, labels by label, gaps by `dimension`. Scans and scan-result rows sort by UTF-8 byte order of repo, then numeric PR.
Thread comments are oldest first; timestamp ties preserve a stable implementation-native order. `thread.comment` is the first visible comment, or null for a deleted/minimized/comment-less thread. `CheckInfo.state` is the normalized uppercase host state; `bucket` is normative: terminal success/neutral is `pass`, skipped is `skipping`, cancelled is `cancel`, incomplete is `pending`, other terminal outcomes are `fail`, and unknown spellings are never `pass`.

A snapshot is point-in-time evidence, not a claimed host transaction. `mergeable`/`mergeState` describe branch structure only; CI, approval, and discussion blocks never rewrite them.
Requested evidence that is truncated, malformed, partially paginated, or read against a moved head sets `complete:false` and a gap. Unsupported requested evidence is `unsupported`; silent omission is forbidden.
An empty array is an affirmative empty host answer, never “not fetched”. `requiredChecks`/`requiredCheckSpecs` derive from one host ruleset snapshot, never two racing reads; a spec `app` is the required integration pin, while a check row `app` is the reporting integration.

### Review-host queries

```ts
type EvidenceRequest = { threads?:boolean; notes?:boolean; files?:boolean; checks?:boolean; requiredChecks?:boolean; commitTime?:boolean;
  annotationsFor?:string[]; reviewedShas?:boolean; mergeRoute?:boolean; approvals?:{ approvers:string[] }; vetoes?:boolean };
type ReviewHostQueryInput =
| { op:"repo.resolve"; positional?:string[] } | { op:"pr.current" } | { op:"pr.parse"; text:string }
| { op:"pr.for-branch"; branch:string; state?:"open"|"all" }
| { op:"pr.snapshot"; target:ReviewTarget; evidence:EvidenceRequest }
| { op:"open.list"; repo:string; limit:number } | { op:"pr.digest"; target:ReviewTarget }
| { op:"merged.list"; repo:string; ids?:number[]; author?:string; label?:string; limit:number; mergedSince?:string; state?:"merged"|"closed"|"all" }
| { op:"merged.scan"; targets:ReviewTarget[]; concurrency?:number }
| { op:"commit.evidence"; repo:string; sha:string };
```

`repo.resolve` yields the opaque repo string; `pr.current` yields zero/one `{pr,state:"OPEN"|"MERGED"|"CLOSED",url}` item for the bound checkout branch and never guesses from an unrelated open PR; `pr.parse` yields zero/one canonical `ReviewTarget` for the host's own URL shape, never another host's URL. Empty is the affirmative no-match answer for both. `pr.for-branch` yields unique PR numbers ascending numerically. `pr.snapshot` yields `ReviewSnapshot`; `commit.evidence` yields `CommitEvidence` and without it a host cannot claim landing-evidence support.
`open.list` yields `OpenPrList`; rows sort `updatedAt` descending with null last, ties by UTF-8 byte order of repo then numeric PR, and `limit` is 1–100 with `truncated` set when more rows exist. `pr.digest` yields one opaque string whose equality is the only contract.
`merged.list` yields `MergedPrRef` rows; absent `state` means `merged`, and `limit` is 1–100. A present `ids` list must contain 1–100 unique ids, is the explicit selection, and makes author/label/mergedSince `invalid`; otherwise those filters apply. Rows sort `updatedAt` descending with null last, ties by UTF-8 byte order of repo then numeric PR. `merged.scan` accepts 1–100 unique targets and returns exactly one `MergedReviewScanResult` per input target; a nonterminal target or per-target read failure is an error row (`invalid`/`unavailable`), never a dropped row. In scan info `mergedAt` is the terminal timestamp (merge time, else close time, else empty) and empty `mergeSha` means no landing; both are explicit compatibility values, not missing-evidence silence. A batch-wide outage is `unavailable`, not empty.

Approval evidence means a non-bot human approval stands on the current head. A non-empty `approvers` list narrows trusted humans.
Standing vetoes are separate evidence and never cancel silently. A veto is `stale` only when at least one referenced thread exists and every referenced thread is both resolved and outdated; zero referenced threads is live evidence, never stale. Hosts that cannot bind approval to a head must say so; moved or
unbound evidence is not approval of the candidate.

### Review-host mutations

```ts
type MergeMethod = "squash"|"merge"|"rebase"; type MergeMode = "direct"|"enqueue"|"arm-auto";
type ReviewHostCommandInput =
| { op:"thread.reply"; threadId:string; body:string; actor:Actor; idempotencyKey:string }
| { op:"thread.resolve"|"thread.unresolve"; threadId:string; actor:Actor }
| { op:"review.dismiss"; target:ReviewTarget; reviewId:string; message:string; actor:Actor }
| { op:"reaction.apply"|"reaction.remove"; artifact:ReviewTarget|string; reaction:ReviewReactionKind; actor:Actor }
| { op:"branch.update"; target:ReviewTarget; expectedHeadSha:string; actor:Actor }
| { op:"pr.merge"; target:ReviewTarget; method:MergeMethod; mode:MergeMode; expectedHeadSha:string; admin?:boolean; actor:Actor; idempotencyKey:string };
```

Resolve, unresolve, reaction removal, and same-end-state reactions are idempotent; reaction counts are post-mutation canonical totals, zero-filled. `thread.reply` and `pr.merge` are not naturally
idempotent, so the implementation must honor their keys through durable state or a host mechanism; a retry returns the original outcome
and never posts or lands twice. If that is impossible, the implementation must not fill `review.command`.

Reaction names are canonical; implementations map `up`, `down`, and `eyes` to host spellings internally. URL parsing happens through `pr.parse` in composition; a string passed to `reaction.apply/remove` is already an opaque artifact id, never a URL to inspect. Unsupported kinds or artifacts
fail `unsupported`. `branch.update` returns `{disposition:"updated"|"already-current"|"refused"}`. A refusal is never merge success.
`pr.merge` is sealed below composite `review merge`: it is implementation input only, never a canonical top-level operation. CLI, server, and MCP projections must reject an externally supplied `review.command` envelope whose op is `pr.merge` with `invalid.sealed` before dispatch; only the composite merge's internal dispatch may use it. The operation has no branch-delete option because cleanup belongs to `workspace`.
The mutation is pinned to `expectedHeadSha`; a moved head fails `conflict.revision`. The host implementation must also reject a draft target with `invalid.draft` rather than relying on the caller, because draft is the TRY-work representation and no machine landing is permitted. `admin:true` is an explicit operator override never supplied by drive/automation or defaulted by policy. It is valid only for an authenticated `kind:"human"` actor whose host permission is verified at mutation time; `agent`/`system` actors or a merely caller-asserted identity fail `invalid.actor`, and a host without the capability fails `unsupported`. Repeating one pinned request joins or resumes the
same host landing where possible and never submits an independent second landing. Its result is `{state,url,mergeSha?,route?,observedAt}`.
`enqueue` and `arm-auto` are not landed until a later snapshot proves `state:"MERGED"` and supplies `mergeSha`.

### Gate evaluation is review; waiting is coordinate

The review facade owns pure deterministic gate evaluation over locked policy, a snapshot, and optional prior evidence (resolve history, check history, and prior observation). It does not own timers, polling, process rearm, or waits.

```ts
type IgnoreCheckRule = { name:string; consecutiveFailures:number; threadWindowDays:number };
type ReviewGatePolicy = { maxRounds:number; docsMaxRounds:number; docsPaths:string[]; requireApproval:boolean; approvers:string[]; botPatterns:string[]; reviewerNames:string[]; sastNameStems:string[]; ignoreChecks:IgnoreCheckRule[]; selfCheck?:string; noteReviewers:{ author:string; mode:"advisory"|"gate"; blockPattern?:string }[]; blockOnMissingRequired:boolean };
type GateBlocker = { code:string; message:string; count?:number; dimension:string };
type ReviewGateVerdict = { ok:boolean; blockers:GateBlocker[]; alerts:string[]; fixRounds:number; maxRounds:number;
  docsOnly:boolean; rebaseNeeded:boolean; evaluatedHeadSha:string; evidenceComplete:boolean; evaluatedAt:string };
```

Policy is operator config resolved at setup. Blockers sort by UTF-8 byte order of `code`, then `dimension`, then `message`. Evidence incompleteness blocks merge automation; alerts never merge into blockers.
Reviewer/SAST tables are facade-owned versioned data and may be replaced only by setup config; host connectors never classify checks. A reviewer name matches case-insensitively on an alphanumeric word boundary; a SAST stem matches after lowercasing and stripping non-alphanumerics. Setup normalizes a bare ignore string to `{consecutiveFailures:3,threadWindowDays:7}`. An ignore rule is a case-insensitive substring match and excludes its check from gate blocking. A failing ignored check earns quiet ignore only with both `consecutiveFailures` failing heads and fresh thread activity inside `threadWindowDays`; otherwise it is an alert. A configured `selfCheck` name is normalized case-insensitively and excluded from every check dimension so the gate never waits for itself.
Draft state, conflict/behind-base state, unresolved threads, reopened-thread evidence, CI, missing required contexts, reviewer infrastructure, SAST/annotation state, vetoes, approval, watched notes, and round caps are independent host-neutral dimensions. Watched notes scope to the head by a full/seven-character hex token or activity at/after `headCommittedAt`; missing clock evidence fails open but is incomplete. Only the newest scoped note per author decides; a valid `blockPattern` blocks in `gate` mode and alerts in `advisory` mode. A `blockPattern` is not evaluated with a backtracking host regex engine: setup must compile it in an RE2-compatible linear-time subset, reject constructs outside that subset (including backreferences and look-around), and treat an invalid or over-512-character pattern as a loud configuration blocker. Evaluation scans at most 65,536 UTF-8 bytes of a note, cutting only at a codepoint boundary; an oversized note is scanned only within that bound and always marks the watched-note evidence incomplete, so automation cannot pass by truncation.
A positive annotation count blocks for every non-ignored live SAST check; an unreadable annotation endpoint blocks as unknown only when that check is required, never merely because it exists. `fixRounds` counts reviewed head SHAs after the first reviewer comment; `maxRounds:0` means uncapped.

`docsPaths` is gitignore-lite: no slash matches the basename glob, trailing `/` matches that directory at any depth, otherwise the full path glob; `*` stays in one segment and `**` crosses `/`. Empty files or patterns are unknown scope, never docs-only, and `docsMaxRounds` may only tighten `maxRounds`.

`act wait`/`rearm` migrate to coordinate. Review may derive `{repo,pr,headSha}` plus a policy hash, but coordinate owns gate creation,
checks, timers, reclaim, and persisted prior observations. Review implementations must not write watch, pid, handoff, or polling state.
Handoff coverage is coordinate state or a coordination object, not a review-host artifact or act-owned side file.

### Landing evidence and the merge lease

Canonical `review merge` is composite and must: (1) resolve target/policy from locked setup output; (2) acquire a coordinate merge lane
before any host mutation; (3) read a fresh snapshot, evaluate the gate, and pin `headSha`; (4) stop before every host mutation when the
snapshot is draft/TRY, gate evaluation cannot complete, `evidenceComplete` is false, `ok` is false, or `evaluatedHeadSha` differs from the pinned
head; (5) heartbeat before mutation when more than half the TTL elapsed, aborting on lease loss; (6) invoke the sealed pinned `pr.merge`
only after a complete `ok:true` verdict on that exact head; (7) re-read PR state and commit evidence before reporting success; and (8)
release with the same fencing token. A draft/TRY target fails `invalid.draft` before mutation. If the lease is lost after mutation, report
that loudly rather than pretending rollback is possible.

The lane key is `review.merge/<percent-encoded-repo>/<percent-encoded-baseRef>`.
Every byte outside `[A-Za-z0-9._~-]` is uppercase UTF-8 percent-encoded.

```ts
type LandingEvidenceBase = { target:ReviewTarget; observedAt:string; headSha:string; mergeSha?:string; mergedAt?:string; mergedBy?:string;
  state:"OPEN"|"MERGED"|"CLOSED"; route?:MergeRoute; commit?:CommitEvidence; headCommit?:CommitEvidence; requiredChecks?:CheckInfo[]; requiredCheckSpecs?:RequiredCheckSpec[]; incomplete:EvidenceGap[] };
type LandedEvidence = Omit<LandingEvidenceBase,"state"|"mergeSha"|"mergedAt"|"mergedBy"|"commit"|"headCommit"|"requiredChecks"|"requiredCheckSpecs"|"incomplete"> & {
  state:"MERGED"; mergeSha:string; mergedAt:string; mergedBy:string;
  commit:CommitEvidence & { complete:true; incomplete:[] }; headCommit:CommitEvidence & { complete:true; incomplete:[] };
  requiredChecks:CheckInfo[]; requiredCheckSpecs:RequiredCheckSpec[]; incomplete:[]; verdict:"landed-green"|"landed-unproven" };
type LandingEvidence =
  | LandedEvidence
  | (LandingEvidenceBase & { state:"OPEN"|"CLOSED"; verdict:"not-landed" })
  | (LandingEvidenceBase & { verdict:"evidence-incomplete" });
```

Both landed variants require the complete landed-evidence shape: merged state, merge SHA, terminal merge timestamp, merging actor, `commit.complete` and `headCommit.complete` true, their `incomplete` arrays and the top-level `incomplete` array empty, and `requiredChecks`/`requiredCheckSpecs` from one complete ruleset snapshot. If any of that evidence is missing, partial, unreachable, or unpinned, the verdict is `evidence-incomplete`, never a landed verdict.
`landed-green` additionally requires every required spec to have a direct landed `pass`. A direct pass counts only when the spec is unpinned or its app pin equals the reporting row app; an absent or different row app is never a match for a pinned spec. The only exception is tree-identical inheritance: when the spec never reports on the landed SHA and both tree SHAs are equal, a settled head `pass` may inherit under that same app-pin rule. A landed row always overrides inheritance, even when red; pending, cancel, skipping, unknown, or missing head rows are never proof.
`not-landed` means unmerged or merely queued/armed; `landed-unproven` means landed with red required evidence; `evidence-incomplete` means missing, partial, unreachable, or unpinned evidence. Missing actor/checks/requiredness/commit evidence is never green. Learning consumes this object for retro capture; review never writes retrospective artifacts.

### Review-native debt ledger

Review debt records the unfinished review finding; the ledger is authoritative for status and verdicts. Task rows are derived. Legacy snake_case JSONL is migration input only.
A non-PR scanner/artifact row uses `sourcePr:0`, empty PR URL/SHA fields, the source label as `sourcePrTitle`, and the finding creation time as `mergedAt`; the sentinel is migration compatibility, not evidence of a PR.

```ts
type DebtStatus = "open"|"claimed"|"done"|"wontfix"|"duplicate";
type DebtPriority = "blocking"|"human"|"nit"|"scan"|"noise"; type DebtNeeds = "code_change"|"reply_only"|"skip";
type DebtTaskRef = { backend:string; id:string; projectedRevision?:string };
type ReviewDebtRecord = {
  id:string; revision:string; dedupeKey:string; status:DebtStatus; priority:DebtPriority; needs:DebtNeeds; threadId:string; threadUrl:string;
  fingerprint:string; area:string; sourcePr:number; sourcePrUrl:string; sourcePrTitle:string; mergedAt:string; mergedSha:string;
  path:string; line:number|null; author:string; body:string; bodyPreview:string; firstSeen:string; harvestedAt:string; harvestRunId:string; timesSeen:number;
  fixPr?:number|null; fixedAt?:string|null; notes?:string|null; source?:string; artifact?:string; kind?:"note"; taskRefs:DebtTaskRef[];
};
type ReviewDebtHarvestRow = Omit<ReviewDebtRecord,"id"|"revision"|"firstSeen"|"timesSeen"|"fixPr"|"fixedAt"|"notes"|"taskRefs">;
type DebtPrMark = "collected"|"clean"|"skipped"; type DebtHarvestCoverage = { target:ReviewTarget; targetUpdatedAt:string|null; scannedAt:string; runId:string; outcome:"complete"|"failed"; threadCount:number; findingCount:number }; type DebtPrCoverage = { target:ReviewTarget; scan:DebtHarvestCoverage|null; mark:DebtPrMark|null; markedAt:string|null; revision:string };
type ReviewDebtStoreCommandInput =
| { op:"harvest"; rows:ReviewDebtHarvestRow[]; coverage:DebtHarvestCoverage[]; runId:string; actor:Actor; idempotencyKey:string }
| { op:"claim"; id:string; actor:Actor } | { op:"verdict"; id:string; status:DebtStatus; fixPr?:number|null; notes?:string|null; actor:Actor }
| { op:"mark-pr"; target:ReviewTarget; mark:DebtPrMark|null; actor:Actor }
| { op:"set"; id:string; patch:Partial<Pick<ReviewDebtRecord,"priority"|"needs"|"fixPr"|"fixedAt"|"notes"|"area">>; baseRevision:string; actor:Actor }
| { op:"attach-task"; id:string; task:DebtTaskRef; actor:Actor }
| { op:"import"; format:"bro-debt-jsonl-legacy"|"sarif-artifact"; records:unknown[]; artifact?:string; actor:Actor; idempotencyKey:string };
type DebtFilter = { status?:DebtStatus[]; priority?:DebtPriority[]; areas?:string[]; authors?:string[]; sourcePr?:number; sources?:string[]; limit:number };
type DebtStatusSummary = { total:number; byStatus:Record<DebtStatus,number>; openCount:number; byArea:Record<string,number>; byAuthor:Record<string,number>; duplicateFingerprints:{ fingerprint:string; count:number; prs:number[] }[]; oldestOpen:string|null };
type DebtStatBucket = { key:string; total:number; open:number; claimed:number; done:number; wontfix:number; duplicate:number; fixRate:number|null };
type DebtTrendPoint = { bucket:string; key:string; opened:number; closed:number; open:number };
type ReviewDebtQueryInput =
| { op:"get"; id:string } | { op:"list"; filter:DebtFilter } | { op:"next"; filter:Omit<DebtFilter,"status"> } | { op:"status" }
| { op:"stats"; by:"author"|"source"|"area" }
| { op:"trend"; by?:"author"|"source"|"area"; granularity:"day"|"week"; since?:string }
| { op:"coverage"; targets?:ReviewTarget[] };
type DebtHarvestSummary = { runId:string; scanned:number; complete:number; failed:number; inserted:number; updated:number; skipped:number; noteRows:number };
type DebtProjectionSummary = { projected:number; created:number; updated:number; closed:number; reopened:number; conflicts:{ debtId:string; task?:DebtTaskRef; reason:string }[] };
type DebtPrCoverageRow = { target:ReviewTarget; coverage:"unprocessed"|"covered"|"stale"; mark:DebtPrMark|null; findingCount:number|null; mergedAt:string|null; author:string };
```

`harvest` upserts by `dedupeKey`; every row's `harvestRunId` must equal command `runId` or input is `invalid`. Insert sets `firstSeen` to the row `harvestedAt`; reharvest preserves `firstSeen` while `harvestedAt` is the latest sighting. Repeating the same `idempotencyKey` returns the original summary and does not increment `timesSeen`; a new `runId` upserting the same `dedupeKey` increments it. A complete reharvest of a still-present finding reopens any terminal status to `open` and clears `fixPr`/`fixedAt`; otherwise open/claimed status, task refs, operator metadata edits, and notes survive reharvest.
Host-resolved threads may remain `kind:"note"` audit input, but note rows are excluded from consumer list/status/stats/trend/next and projection by construction. `verdict` entering a terminal status from non-terminal stamps `fixedAt` at mutation time; repeating the same terminal state is idempotent, and reopening to open/claimed clears `fixedAt` plus `fixPr` unless `fixPr` is explicitly supplied.
`claim` compare-and-swaps exactly `open`→`claimed`; a non-open row fails `conflict.claimed`. `set` compare-and-swaps (`conflict.revision`). `mark-pr` is same-end-state idempotent coverage metadata, never a host label write; a complete harvest refreshes scan facts and machine `collected`/`clean` unless the mark is `skipped`, while failed harvest leaves the mark unchanged. Artifact rows close only from a complete re-read of the same artifact scope. Legacy import maps snake_case fields to this schema, derives `firstSeen` from harvest archives when present and otherwise uses `harvestedAt`, and treats malformed rows as `invalid` rather than skipping them silently.

Debt query results are typed by operation: `get`/`list`/`next` yield `ReviewDebtRecord` items, `status` one `DebtStatusSummary`,
`stats` `DebtStatBucket` items, `trend` `DebtTrendPoint` items, and `coverage` one mutable `DebtPrCoverage` row per target sorted by UTF-8 byte order of repo then numeric PR. In the status summary `byStatus` zero-fills every canonical status; `openCount`, area/author buckets, duplicate fingerprints, and `oldestOpen` count status `open` only (never `claimed`), with oldest measured by `firstSeen`. Duplicate fingerprint rows sort count descending then UTF-8 byte order of fingerprint; their `prs` sort numerically ascending. List filters are conjunctive
across fields and unions inside array fields; a `sources` filter treats absent source as `review-threads`; `limit` is required and positive. `stats` uses the same source default and missing author/area as `unknown`,
computes `fixRate` as done divided by decided rows only (`done`+`wontfix`+`duplicate`), and sorts count descending then key in UTF-8 byte order. `trend` uses UTC day
or Monday-start week buckets ascending, labels each bucket by its UTC start `YYYY-MM-DD`, spans earliest open edge through the current bucket unless `since` is later, and emits dense zero-filled rows per bucket/group; each finding contributes `[firstSeen,closeAt)` where `closeAt` is `fixedAt` or, for a decided legacy row without one, latest `harvestedAt`; `opened`/`closed` count those two edges in their buckets, `open` is active at `min(bucketEnd,now)`, undecided rows have no close edge, an unparseable open edge is conservative debt before the first bucket, an unparseable close edge is still open, and a close
before open clamps to zero length. `next` considers open rows only and uses locked rank order, default exactly `blocking`, `human`, `nit`, `scan`, `noise`; ties sort
by `firstSeen` ascending, UTF-8 byte order of `dedupeKey`, then UTF-8 byte order of `id`; `list` uses that same ordering after filtering. Multi-source results remain tagged union and
are never deduplicated across ledgers.

Coverage `targetUpdatedAt` is the scan-time host `updatedAt` when present, otherwise the selection row value. `debt.prs` is composite, not a ledger query: select terminal PRs with `merged.list`, join `coverage`, and emit scan facts plus the independent mark. Coverage is `unprocessed` without a complete scan. It is `covered` only when a complete scan's `targetUpdatedAt` and the current list row's `updatedAt` are both non-null and equal; it is `stale` when either version is missing or they differ. Two missing timestamps are never proof of coverage. `findingCount` is null without a complete scan.
Rows sort by UTF-8 byte order of repo then numeric PR. Failed coverage is never processed evidence. During one-time migration a host `debt:*` label may seed an absent native mark with precedence `skipped`>`collected`>`clean`; it never overrides native coverage afterward. Compatibility rendering may collapse `skipped` first, then `collected`/`clean`, then the coverage word, but must not erase the underlying fields.

Collection is facade composition, not host access inside the debt store. The facade selects candidates with `merged.list` when explicit ids are absent, seeds a legacy `debt:skipped` label into absent native coverage and skips that target during the same one-time migration, reads `merged.scan`, converts threads under locked
author policy, and invokes `harvest`; review-thread `dedupeKey` is exactly the RFC 8785 canonical JSON serialization of the
three-element array whose elements are the scan row's `target.repo`, `target.pr`, and the opaque `threadId`. `target.repo` is the
host-canonical spelling emitted by the locked host implementation. The key is never the bare opaque `threadId` or an ambiguous
concatenation, so equal host thread ids from different repositories or PRs cannot merge. `fingerprint` is the first 16 lowercase
hex characters of SHA-256 over RFC 8785 canonical JSON `[body,path]`; `bodyPreview` collapses whitespace, trims, and if over 120 characters is exactly `slice(0,119)+"…"`;
`area` is the first two non-empty `/` path segments or `(root)`. Baseline policy: skip outdated/comment-less threads and `excludedAuthors`;
non-bot authors classify `human`/`code_change`; bot authors classify `nit`/`code_change` unless policy says skip. Host bot facts, not
host-specific name guessing in shared logic, drive classification. A scan error row yields failed coverage for that target and never an inferred empty scan. Coverage `threadCount` is raw host threads examined; `findingCount` is non-note rows submitted for that target.

### One-way projection into task

`review debt.project` replaces `debt sync`. It composes `review.debt.query`, `review.debt.command`, and `task` only. It never invokes
a work-store backend or ledger-specific sync plugin directly. Projection reads only the tagged query source whose provenance implementation is the locked
`writeImplementation`; records returned by auxiliary read-only providers remain query-visible but are never projected, because their ids
and revisions do not belong to the write store that receives `attach-task`. An error, timeout, or missing write-source result fails the
projection loudly rather than falling back to another provider. Unprojected open/claimed write-store records create one task using locked
mapping. Defaults: type `bug` for `blocking`, otherwise `task`; task priority `1`/`2`/`3`/`3`/`4` for
`blocking`/`human`/`nit`/`scan`/`noise`; labels are exactly the locked projection labels. The body carries thread URL,
source PR URL, author, path/line, fingerprint, and debt id. Success attaches `{backend,id,projectedRevision}` in that same write store.

Later projection closes terminal debt and reopens reopened debt. Closure uses the `task.command` close operation, so the mapping is
into BRO-71's `CloseResolution` vocabulary (`"done"|"wontdo"|"duplicate"|"superseded"`), never into task status directly: debt `done`
closes with resolution `done`, debt `wontfix` with resolution `wontdo`, and debt `duplicate` with resolution `duplicate`. These are
close resolutions on a `closed` task, exactly as BRO-71 defines them; projection never writes a resolution word as a task status. Before close or reopen, projection re-reads the task and compares its revision with `projectedRevision`. If task
revision differs from `projectedRevision`, projection reports `conflict.projection` and does not overwrite unless `force:true`. Because BRO-71's `close` and `reopen` operations currently accept no `baseRevision`, that guard is explicitly best-effort and non-atomic: a concurrent task mutation after the check can still win, and projection must not claim atomic protection until BRO-71 ratifies revision-guarded lifecycle operations. Task
edits never write back. Conflicts sort by UTF-8 byte order of `debtId`. The ledger remains authoritative; task is a derived work view.

### Drive, watch, and composition boundaries

Review owns what a driver should do next, not the actor doing it:

```ts
type ReviewDriveAction =
| { kind:"wait"|"merge"|"stop"; target:ReviewTarget; reason:string }
| { kind:"spawn-fixer"; target:ReviewTarget; threadIds:string[]; reason:string }
| { kind:"handoff"; target:ReviewTarget; owner:string; reason:string };
```

Multiple actions sort by UTF-8 byte order of `kind`, then repo, then numeric PR. Composition maps `spawn-fixer` to the future `session`
spawn contract, `wait` to coordinate gates, `merge` to the guarded operation above, and `handoff` to coordinate coverage state. `drive.decide`
must never emit a `merge` action for a draft/TRY target; when current draft state is unavailable it chooses `wait` or `stop`, never `merge`.
Host/debt implementations never spawn agents, install daemons, or mutate coordinate state. Until session exists, drive may expose the decision half
but must not claim autonomous completion. Watch is the same boundary read-only: review contributes snapshots/verdicts; coordinate and
session own scheduling and supervision.

### Lockfile projections and trust

Setup emits three projections; runtime reads them and the slot table, never
rediscovering hosts, config, credentials, or capabilities. Order-insensitive string arrays sort by UTF-8 byte order; object arrays sort by UTF-8 byte order
of their first string field. `debt.rank` is the explicit exception because its sequence is the policy.

```ts
interface ReviewHostProjection {
  schema:"bro-74.reviewHost.v1"; implementation:string; hostKind:string; host:string; defaultRepo?:string; reactionKinds:ReviewReactionKind[];
  capabilities:{ threads:boolean; notes:boolean; files:boolean; checks:boolean; requiredChecks:boolean; commitTime:boolean;
    reviewedShas:boolean; mergeRoute:boolean; approvals:boolean; vetoReviews:boolean; reactions:boolean; dismissReview:boolean;
    merge:boolean; mergeQueue:boolean; commitEvidence:boolean; annotations:boolean; labels:boolean; branchUpdate:boolean;
    digest:boolean; adminMerge:boolean };
}
interface ReviewPolicyProjection {
  schema:"bro-74.reviewPolicy.v1"; gate:ReviewGatePolicy; debt:{ excludedAuthors:string[]; nonActionableAuthors:string[]; rank:DebtPriority[];
    projection:{ typeByPriority:Record<DebtPriority,"task"|"bug"|"feature"|"epic"|"chore">; taskPriority:Record<DebtPriority,0|1|2|3|4>; labels:string[] } };
}
interface ReviewDebtProjection { schema:"bro-74.reviewDebt.v1"; writeImplementation:string; queryImplementations:string[];
  projectionMode:"disabled"|"manual"; legacyImport:"disabled"|"migration-only" }
```

Keys are exactly `"bro-74.reviewHost"`, `"bro-74.reviewPolicy"`, and
`"bro-74.reviewDebt"`. Capability bits are validated implementation facts copied
at setup. Every evidence dimension in `EvidenceRequest` maps to exactly one capability bit (`annotationsFor` uses `annotations`, and
`vetoes` uses `vetoReviews`), with no implied support. A gate policy or composite operation that can require evidence whose capability
bit is false, or a merge mode the host lacks, fails setup loudly before runtime evaluation. Policy hash is SHA-256 of RFC 8785 canonical JSON of
`ReviewPolicyProjection`, schema included. Automatic task projection is not v1;
`"manual"` is the only enabled mode.

For v1, `untrusted` and `distilled` plugins never fill review slots;
`review.command` and `review.debt.command` require `core`, `verified`, `org`, or
`local` trust. Runtime verifies implementation tree hashes per BRO-63.
Credentials, tokens, and host CLI environments never appear in `bro.lock`,
projections, argv echo, stdout payloads, or audit details. Authentication
failure is `unavailable` or `invalid` with provenance, never empty review state.

### Forbidden behavior

- No direct host CLI or host API, tracker-backend, session-store, or provider access in shared logic/composition; cross-facade work uses facades.
- No runtime host/plugin resolution, probing to choose an implementation, hot reload, hidden fallback host, or parsing opaque ids outside their emitter.
- No treating missing, truncated, unauthenticated, or partial evidence as empty/green; no merge without lease, pinned head, a complete passing gate, and post-landing evidence.
- No externally dispatched `pr.merge`, automated merge of draft/TRY work, or agent/system use of `admin:true`.
- No agent spawning, daemon installation, polling loops, or lease mutation in host/debt implementations.
- No review-owned branch/worktree deletion, retrospective writes, drill/lesson state, bidirectional task sync, ledger sync bypassing `task.command`, or cost claims without arena numbers.

## Verify

- `bro spec lint` accepts this document and the facade-architecture index remains valid.
- Every slot declares shape, semver, modes, timeout, merge/error policy, and MCP exposure exactly as above.
- GitHub and GitLab pass the same host-neutral vectors: snapshot normalization, incomplete evidence, thread history, reply/resolve idempotency, reactions, approval trust, vetoes, pinned merge, queue/arm distinction, commit evidence, direct `pr.merge` rejection, draft/TRY refusal, and admin-actor enforcement.
- A non-JSONL debt backend passes harvest retry idempotence, reharvest reopen/preservation rules, note exclusion, atomic claim CAS, stale set CAS, deterministic `next`, skipped-precedence coverage marks, artifact-scoped close, and tagged multi-source reads.
- Collection vectors prove identical opaque thread ids on different repo/PR targets upsert distinct rows, and policy/collection vectors reject lone surrogates before RFC 8785 canonicalization.
- Setup vectors prove a policy requiring threads, checks, approvals, or another unsupported evidence dimension fails against a host whose corresponding capability bit is false.
- Gate vectors prove backtracking-regex rejection, bounded oversized-note scanning, and mandatory `ok:true` plus complete evidence before merge mutation.
- A forced partial host page never produces a green gate or `landed-green` evidence; a same-named check from the wrong app never satisfies a pinned required spec.
- A migrated merge path proves lease acquisition before mutation and release or loud lease-loss reporting afterward.
- `debt.project` reads only the locked write store's tagged source, creates/closes derived tasks solely through `task.command`, and reports projection conflicts without overwriting them.
- `debt.prs` reports `stale`, never `covered`, when either the scan or current row lacks `updatedAt`.
- Migrated `act`/`debt` commands contain no direct host/tracker calls; wait/rearm/handoff is coordinate state, drive spawning is session composition, and cleanup is workspace-owned.

## Open points

1. **Host-neutral coordinate gate kind — resolved.** BRO-71 now ratifies host-neutral `ci_run`/`review_pr` gate kinds instead of vendor-named ones; review migration composes those. Any remaining host-specific gate need is a ratified namespaced extension, never vendor spelling in the closed union.
2. **Session spawn contract.** Translation of `spawn-fixer` depends on the future session facade. This spec fixes ownership and the action boundary, not session input shape.
3. **Coverage handoff representation.** Non-expiring handoff coverage does not fit a lease cleanly. Coordinate must choose small state versus a coverage object; review must not keep the legacy file store as a parallel contract.
4. **Richer debt feeds.** SARIF/scanner import scopes are represented, but the boundary between review-native artifact debt and core scanner findings needs one scanner-owner decision before more sources are ratified.
5. **Full PR-management surface.** Creation, retargeting, general label mutation, body trailers, and stack operations remain connector capabilities used by flow/workspace and are outside this migration contract until their owning facades are specified.
6. **Cross-facade composition mechanics.** BRO-71 ratifies facade-level composition through locked slots, with implementations still forbidden from cross-facade calls. Review relies on that direction and does not invent a private mechanism. Exact composite input payloads (`status`, `gate`, `merge`, `debt.*`, `drive.decide`) and the shared invocation/cancellation/provenance envelope remain command-adapter/root-mechanism work.
7. **Atomic task lifecycle projection.** BRO-71 does not yet provide revision-guarded `close`/`reopen`. Until it does, projection's lifecycle revision check is documented best-effort, not atomic compare-and-swap.
