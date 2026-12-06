/**
 * The `act-gate` stage engine (specs/BRO-21-ship.spec.md §Watch and
 * merge) — the PR settle probe AND the pinned landing it authorizes.
 * The formula's `merge` stage declares `engine = "act-gate"` with
 * verdicts `landed|blocked|dropped`; this factory binds it:
 *
 *   invoke  — resolve the run's PR identity from pipeline ctx and probe
 *             the act state. Still settling → 'pending'. Settled red →
 *             blocked. Settled green on OPEN → perform the pinned merge
 *             through the injected host seam IN-BAND (never a blind
 *             auto-merge arm), then re-probe: only a MERGED observation
 *             carrying the host's merge commit sha may journal `landed`.
 *   recheck — the same settle path on wake. The probe always answers
 *             the current state first, so a crash after a successful
 *             merge re-reads MERGED instead of merging twice; a still
 *             OPEN green PR means the mutation did not land and the
 *             pinned merge may safely fire again. A non-MERGED merge
 *             result means the host/queue owns the landing and stays
 *             pending until a later probe reaches a terminal state;
 *             CLOSED is terminal and journals dropped.
 *
 * Lifecycle → verdict:
 *
 *   MERGED + mergeSha         → landed   (landed means a merged sha)
 *   CLOSED                    → dropped  (closed unmerged → close)
 *   OPEN + gate.settling      → pending  (still in flight — wait)
 *   OPEN + settled + gate.ok  → merge, then as above
 *   OPEN + settled + !gate.ok → blocked  (scoped work fix rounds when
 *                                        the formula routes it there,
 *                                        bounded by pipeline.fixRounds)
 *
 * `settling` is checked FIRST: a PR carrying a settled blocker AND a
 * pending check is still settling — 'pending' waits for free on the
 * next wake instead of burning the retry budget on a gate that has
 * not finished computing (the @broject/act `gatePending` semantics,
 * which the probe dep owns).
 *
 * PR identity comes from the pipeline ctx — the work stage's payload
 * carries `pr`/`worktree` (bro-qjji2.12), `draft_pr` is the accept
 * bundle's established alias. Absent or malformed identity parks
 * fail-closed (`pr-identity-missing`). A probe answering `undefined` —
 * definitive "no PR at this ref" — parks `pr-unreadable`; read and
 * merge failures THROW (the pending intent is the crash marker and the
 * wake report's honest failure, never a silent open).
 *
 * Injected seams keep the stage provider- and store-agnostic: `probe`
 * normalizes `fetchPrActState` + the exit gate; `merge` is the review
 * host's pinned-sha merge primitive (`mergePr` in production), with the
 * same no-blind-arm discipline `bro merge` owns. This file never sees a
 * vendor type.
 */
import type { MaybePromise } from '@broject/core';
import type { JournalRow } from '../journal.ts';
import {
  type EngineAlert,
  type EngineHandler,
  type EngineOutcome,
  PARK_ALERTS,
  type PipelineContext,
  replayJournalContext,
  type StageCall,
} from '../runner.ts';

/** The stage's declared verdicts — the formula's enum. */
export const ACT_GATE_VERDICTS = ['landed', 'blocked', 'dropped'] as const;
export type ActGateVerdict = (typeof ACT_GATE_VERDICTS)[number];

/** The PR ref the stage resolved from ctx and hands the probe —
 *  number (`42`), string (`'pr://77'`, a URL, `'#42'`), or record
 *  (`{repo, number}`, …). The stage validates presence + shape only;
 *  host-vocabulary interpretation is the seam's job. */
export type ActGatePrRef = number | string | Record<string, unknown>;

/** The gate's settle read for an OPEN PR — the dep's normalized
 *  answer (prod: `evaluateExitGate.ok` + `gatePending` + the named
 *  blockers). `settling` is the still-in-flight signal — pending CI,
 *  pending AI reviewers, mergeability still computing; while it
 *  holds the stage answers 'pending', never 'blocked'. */
export interface ActGateRead {
  /** the evaluated gate verdict — every blocker cleared */
  ok: boolean;
  /** still settling — the gate has not finished computing */
  settling: boolean;
  /** the named settled blockers — payload detail on `blocked` */
  blockers?: string[];
  /** settle counts for payload detail — optional telemetry */
  ciPending?: number;
  reviewersPending?: number;
  ciFailing?: number;
  openThreads?: number;
  /** unresolved review-thread text, one bounded line per thread — the
   *  fix scope a blocked merge returns to work. Host/probe adapters own
   *  the formatting; the stage treats the lines as opaque text. */
  threads?: string[];
}

/** What the probe reports — the PR's lifecycle plus, for an OPEN
 *  PR, the gate's settle read. `state` uses the host-normalized
 *  PrMeta vocabulary ('OPEN' | 'MERGED' | 'CLOSED'); anything else is
 *  a malformed seam answer and throws. */
export interface ActGateObservation {
  /** PR lifecycle — 'OPEN' | 'MERGED' | 'CLOSED' */
  state: string;
  /** head sha the probe read — landed/blocked provenance */
  headSha?: string;
  /** the merge commit sha the host recorded — REQUIRED when state is
   *  'MERGED': `landed` is a merged sha, never a merge-ready open PR */
  mergeSha?: string;
  /** PR url — display provenance */
  url?: string;
  /** who landed it — `landed` provenance when the host reports it */
  mergedBy?: string;
  /** the gate's settle read — REQUIRED when state is 'OPEN' */
  gate?: ActGateRead;
  /** probe provenance — which backend/connector answered; journaled
   *  nested inside the payload's `gate` slot, never flat */
  provider?: string;
  model?: string;
}

export interface ActGateDeps {
  /** the act-state read — idempotent, `undefined` only for a
   *  definitive "no PR at this ref", throws on read failure. */
  probe: (call: StageCall, pr: ActGatePrRef) => MaybePromise<ActGateObservation | undefined>;
  /** the pinned in-band merge on the exact head the gate evaluated.
   *  Returns the host's post-merge lifecycle: 'MERGED' when the landing
   *  completed, OPEN when a host/queue owns the landing, CLOSED when
   *  the PR closed before landing. Throws on a refusal/conflict —
   *  never arms blind auto-merge and never reports success for a
   *  still-open PR. Re-entry after an OPEN answer must join or resume
   *  the same host-side landing — never submit a second independent
   *  merge for the same pinned head. */
  merge: (call: StageCall, pr: ActGatePrRef, headSha: string) => MaybePromise<string>;
}

/** The stage's typed payload — merged into the pipeline context flat
 *  AND under the stage name (spec §typed stage outputs: the merge
 *  stage emits the act gate's settle state). `gate` nests the whole
 *  settle read + probe provenance — flat `provider`/`model` would
 *  overwrite route's in the merged context. */
export interface ActGatePayload {
  /** the emitted verdict, restated in the payload per the spec's
   *  `{verdict, …}` shape */
  verdict: ActGateVerdict;
  /** the PR lifecycle the proof probe read — 'OPEN' | 'MERGED' |
   *  'CLOSED'. `landed` is only ever paired with MERGED plus mergeSha;
   *  a merge-ready OPEN is pending or blocked, never landed. */
  state: string;
  /** the resolved PR ref, echoed verbatim — capture's land scan
   *  reads it as lesson evidence */
  pr: ActGatePrRef;
  /** the probed head sha */
  headSha?: string;
  /** the merge commit sha — required evidence on `landed` */
  mergeSha?: string;
  /** the PR url */
  url?: string;
  /** who merged — `landed` provenance when the host reports it */
  mergedBy?: string;
  /** the gate's settle read + probe provenance — nested, never flat */
  gate?: {
    ok?: boolean;
    settling?: boolean;
    blockers?: string[];
    ciPending?: number;
    reviewersPending?: number;
    ciFailing?: number;
    openThreads?: number;
    /** bounded unresolved-thread text — the blocked round's scope */
    threads?: string[];
    provider?: string;
    model?: string;
  };
  /** the scoped fix instruction — required by the runner when `blocked`
   *  transitions back to work; carries the blocker/thread text, never a
   *  bare re-entry */
  notes?: string;
  /** the derived headline — a deterministic line off the observation */
  summary?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// --- PR identity -------------------------------------------------------------

/** ctx keys carrying the run's PR, contract order — flat merged keys
 *  first (the view `gate_on` reads; the freshest `pr`/`draft_pr`
 *  across every settled payload wins), then the `work` stage's own
 *  scoped record as the defensive fallback (its payload may nest the
 *  ref where a later stage's flat key would mask it). `draft_pr` is
 *  the accept bundle's alias for the same ref. */
/** A usable PR ref — positive integer, non-empty string, or non-empty
 *  record. The stage validates presence + shape only; what the ref
 *  MEANS (number vs url vs {repo, pr}) is the probe's vocabulary. */
export function isActGatePrRef(v: unknown): v is ActGatePrRef {
  if (typeof v === 'number') {
    return Number.isInteger(v) && v > 0;
  }
  if (typeof v === 'string') {
    return v !== '';
  }
  return isRecord(v) && Object.keys(v).length > 0;
}

/** The first DEFINED PR candidate in contract order — flat merged keys
 *  first, then the work-scoped fallback. */
function prCandidate(ctx: PipelineContext): unknown {
  const work = isRecord(ctx.work) ? ctx.work : undefined;
  const candidates: unknown[] = [
    ctx.pr,
    ctx.draft_pr,
    ...(work === undefined ? [] : [work.pr, work.draft_pr]),
  ];
  return candidates.find(v => v !== undefined);
}

/** The validated PR ref a replayed context names — the read-only form
 *  wake probes use. Malformed identity answers undefined here; the
 *  stage's own resolver keeps the malformed-vs-missing detail for its
 *  fail-closed alert. */
function actGatePrFromContext(ctx: PipelineContext): ActGatePrRef | undefined {
  const raw = prCandidate(ctx);
  return isActGatePrRef(raw) ? raw : undefined;
}

/** The PR ref a pending act-gate journal was acting on, reconstructed
 *  through the runner's exact seed/payload replay semantics. */
export function journaledActGatePr(records: readonly JournalRow[]): ActGatePrRef | undefined {
  return actGatePrFromContext(replayJournalContext(records));
}

/** The resolved PR ref, or the fail-closed alert — first DEFINED
 *  candidate wins (a malformed `pr` does not fall through to a valid
 *  `draft_pr`: garbage identity is a broken context, parked for a
 *  human, never silently re-pointed). */
function resolvePr(call: StageCall): { ref: ActGatePrRef } | { alert: EngineAlert } {
  const raw = prCandidate(call.ctx);
  if (raw === undefined) {
    return {
      alert: {
        alert: PARK_ALERTS.prIdentityMissing,
        detail:
          'pipeline ctx carries no pr/draft_pr (flat or under work) — ' +
          'the merge gate cannot probe a PR it cannot name',
      },
    };
  }
  if (!isActGatePrRef(raw)) {
    return {
      alert: {
        alert: PARK_ALERTS.prIdentityMissing,
        detail:
          `malformed pr identity in pipeline ctx — expected a positive integer, ` +
          `non-empty string, or non-empty record, got ${JSON.stringify(raw)}`,
      },
    };
  }
  return { ref: raw };
}

// --- observation validation ----------------------------------------------------

const LIFECYCLE = ['OPEN', 'MERGED', 'CLOSED'] as const;

const isLifecycle = (v: unknown): v is (typeof LIFECYCLE)[number] =>
  typeof v === 'string' && (LIFECYCLE as readonly string[]).includes(v);

const isOptString = (v: unknown): boolean => v === undefined || typeof v === 'string';
const isOptCount = (v: unknown): boolean => v === undefined || typeof v === 'number';

/** The optional string fields on the observation — present must be
 *  strings (a number headSha is malformed data laundered toward the
 *  payload, same rule as verify's evidence rows). Static field reads
 *  keep the validation scanner-explicit: this is a fixed contract, not
 *  a key-driven dispatch surface. */
function checkStrings(obs: Record<string, unknown>): void {
  const fields: Array<[string, unknown]> = [
    ['headSha', obs.headSha],
    ['mergeSha', obs.mergeSha],
    ['url', obs.url],
    ['mergedBy', obs.mergedBy],
    ['provider', obs.provider],
    ['model', obs.model],
  ];
  for (const [k, v] of fields) {
    if (!isOptString(v)) {
      throw new Error(`act-gate: probe returned a malformed observation — ${k} must be a string`);
    }
  }
}

/** The gate read's contract — `ok`/`settling` required booleans,
 *  `blockers` a string list when present, the counts numbers when
 *  present. Anything less is a seam answer the stage cannot map. */
function checkGate(gate: unknown): asserts gate is ActGateRead {
  if (!isRecord(gate)) {
    throw new Error('act-gate: probe returned a malformed observation — gate must be a record');
  }
  if (typeof gate.ok !== 'boolean' || typeof gate.settling !== 'boolean') {
    throw new Error(
      'act-gate: probe returned a malformed gate read — ok and settling must be booleans'
    );
  }
  if (
    gate.blockers !== undefined &&
    !(Array.isArray(gate.blockers) && gate.blockers.every(b => typeof b === 'string'))
  ) {
    throw new Error('act-gate: probe returned a malformed gate read — blockers must be strings');
  }
  if (
    gate.threads !== undefined &&
    !(Array.isArray(gate.threads) && gate.threads.every(t => typeof t === 'string'))
  ) {
    throw new Error('act-gate: probe returned a malformed gate read — threads must be strings');
  }
  const counts: Array<[string, unknown]> = [
    ['ciPending', gate.ciPending],
    ['reviewersPending', gate.reviewersPending],
    ['ciFailing', gate.ciFailing],
    ['openThreads', gate.openThreads],
  ];
  for (const [k, v] of counts) {
    if (!isOptCount(v)) {
      throw new Error(`act-gate: probe returned a malformed gate read — ${k} must be a number`);
    }
  }
}

/** The whole observation, validated before it becomes a verdict —
 *  the seam's contract, enforced like every other stage's. A `gate`
 *  read is shape-checked whenever present (it echoes into the
 *  payload on any lifecycle) and REQUIRED on OPEN — the only state
 *  whose verdict consults it. */
function checkObservation(raw: unknown): asserts raw is ActGateObservation {
  if (!isRecord(raw)) {
    throw new Error(
      'act-gate: the probe seam returned a malformed observation — expected a record'
    );
  }
  if (!isLifecycle(raw.state)) {
    throw new Error(
      `act-gate: the probe seam returned an unknown PR state ${JSON.stringify(raw.state)} — ` +
        `expected ${LIFECYCLE.join('|')}`
    );
  }
  checkStrings(raw);
  if (raw.gate !== undefined) {
    checkGate(raw.gate);
  }
  if (raw.state === 'OPEN' && raw.gate === undefined) {
    throw new Error(
      'act-gate: probe returned an OPEN PR with no gate read — the settle state is required'
    );
  }
  if (raw.state === 'MERGED' && (typeof raw.mergeSha !== 'string' || raw.mergeSha === '')) {
    throw new Error(
      'act-gate: probe returned a MERGED PR with no merge sha — landed requires the merge commit'
    );
  }
}

// --- the verdict -----------------------------------------------------------------

/** The payload's gate slot — the settle read plus probe provenance,
 *  nested so flat provider/model keep route's meaning. Absent fields
 *  stay absent (a sparse read journals sparse, never fabricated). */
function gateSlot(obs: ActGateObservation): ActGatePayload['gate'] {
  const g = obs.gate;
  if (g === undefined) {
    return undefined;
  }
  const slot: NonNullable<ActGatePayload['gate']> = { ok: g.ok, settling: g.settling };
  if (g.blockers !== undefined && g.blockers.length > 0) {
    slot.blockers = [...g.blockers];
  }
  if (g.ciPending !== undefined) {
    slot.ciPending = g.ciPending;
  }
  if (g.reviewersPending !== undefined) {
    slot.reviewersPending = g.reviewersPending;
  }
  if (g.ciFailing !== undefined) {
    slot.ciFailing = g.ciFailing;
  }
  if (g.openThreads !== undefined) {
    slot.openThreads = g.openThreads;
  }
  if (g.threads !== undefined && g.threads.length > 0) {
    slot.threads = [...g.threads];
  }
  if (obs.provider !== undefined) {
    slot.provider = obs.provider;
  }
  if (obs.model !== undefined) {
    slot.model = obs.model;
  }
  return slot;
}

/** Notes stay bounded in the journal while preserving short review
 *  findings verbatim. */
const BLOCKED_NOTES_CHARS = 4000;

const clipNotes = (text: string): string =>
  text.length <= BLOCKED_NOTES_CHARS ? text : `${text.slice(0, BLOCKED_NOTES_CHARS - 1)}…`;

/** The blocked merge's scoped fix instruction. The worker must receive
 *  the review findings themselves — a bare count would send it back to
 *  work with no actionable scope. Short thread text survives verbatim;
 *  only very large host output is clipped. */
function blockedNotes(obs: ActGateObservation): string {
  const gate = obs.gate;
  const blockers = gate?.blockers ?? [];
  const threads = gate?.threads ?? [];
  const headline =
    blockers.length > 0
      ? `the pull request cannot merge — ${blockers.join('; ')}`
      : 'the pull request cannot merge';
  const threadText =
    threads.length === 0
      ? ''
      : `\nUnresolved review threads:\n${threads.map(t => `- ${t}`).join('\n')}`;
  return clipNotes(
    `${headline}. Address these findings in this worktree, then push the fix so the pull request can settle green.${threadText}`
  );
}

/** The deterministic headline — off the observation, never the seam. */
function summaryFor(verdict: ActGateVerdict, obs: ActGateObservation): string {
  switch (verdict) {
    case 'landed':
      return obs.state === 'MERGED'
        ? `pr merged${obs.mergedBy !== undefined ? ` by ${obs.mergedBy}` : ''}`
        : 'act gate settled green — merge-ready';
    case 'blocked': {
      const b = obs.gate?.blockers ?? [];
      return b.length > 0 ? `act gate blocked — ${b.join('; ')}` : 'act gate blocked';
    }
    case 'dropped':
      return 'pr closed unmerged — dropped';
  }
}

/** The typed payload — verdict restated, the resolved ref echoed,
 *  head/url/mergedBy provenance, the nested gate read, the headline. */
function payloadFor(
  verdict: ActGateVerdict,
  obs: ActGateObservation,
  ref: ActGatePrRef
): ActGatePayload {
  const p: ActGatePayload = { verdict, state: obs.state, pr: ref };
  if (obs.headSha !== undefined) {
    p.headSha = obs.headSha;
  }
  if (obs.mergeSha !== undefined) {
    p.mergeSha = obs.mergeSha;
  }
  if (obs.url !== undefined) {
    p.url = obs.url;
  }
  if (obs.mergedBy !== undefined) {
    p.mergedBy = obs.mergedBy;
  }
  const gate = gateSlot(obs);
  if (gate !== undefined) {
    p.gate = gate;
  }
  if (verdict === 'blocked') {
    p.notes = blockedNotes(obs);
  }
  p.summary = summaryFor(verdict, obs);
  return p;
}

/** The merge seam's answer, normalized onto the host lifecycle. An
 *  unknown word is malformed host data — never a quiet indefinite pend. */
function mergeState(raw: string): string {
  const state = raw.toUpperCase();
  if (!isLifecycle(state)) {
    throw new Error(
      `act-gate: the merge seam returned an unknown PR state ${JSON.stringify(raw)} — ` +
        `expected ${LIFECYCLE.join('|')}`
    );
  }
  return state;
}

/** The merge pin — a green OPEN without a head sha cannot be landed
 *  honestly, so the missing input is malformed seam data. */
function mergePin(obs: ActGateObservation): string {
  const headSha = obs.headSha;
  if (!headSha) {
    throw new Error('act-gate: cannot merge a green PR whose probe omitted headSha — no pin');
  }
  return headSha;
}

/** The post-merge probe must independently confirm the seam's terminal
 *  claim. A missing or different lifecycle means the host seam and the
 *  read seam disagree — never payload provenance. */
async function terminalObservation(
  call: StageCall,
  deps: ActGateDeps,
  ref: ActGatePrRef,
  after: string
): Promise<ActGateObservation> {
  const terminal = await deps.probe(call, ref);
  if (terminal === undefined) {
    throw new Error(`act-gate: ${after} post-merge probe found no PR at ${JSON.stringify(ref)}`);
  }
  checkObservation(terminal);
  if (terminal.state !== after) {
    throw new Error(
      `act-gate: merge seam reported ${after} but the post-merge probe read ${terminal.state}`
    );
  }
  return terminal;
}

/** Perform the pinned merge authorized by one green gate read, then
 *  re-probe the world. Only the post-merge observation may become the
 *  verdict payload: a merge result is a host claim, the probe is the
 *  journaled proof. OPEN means the host/queue still owns the landing. */
async function mergeAndObserve(
  call: StageCall,
  deps: ActGateDeps,
  ref: ActGatePrRef,
  obs: ActGateObservation
): Promise<ActGateObservation | 'pending'> {
  const after = mergeState(await deps.merge(call, ref, mergePin(obs)));
  return after === 'OPEN' ? 'pending' : terminalObservation(call, deps, ref, after);
}

/** One validated observation → the stage's answer. Lifecycle decides
 *  first (MERGED/CLOSED never consult the gate read); OPEN is either
 *  still settling or blocked here — a green OPEN must already have gone
 *  through mergeAndObserve, so reaching this branch would be an internal
 *  contract break, never a landed verdict. */
function outcomeFor(obs: ActGateObservation, ref: ActGatePrRef): EngineOutcome {
  if (obs.state === 'MERGED') {
    return { verdict: 'landed', payload: payloadFor('landed', obs, ref) };
  }
  if (obs.state === 'CLOSED') {
    return { verdict: 'dropped', payload: payloadFor('dropped', obs, ref) };
  }
  const gate = obs.gate as ActGateRead;
  if (gate.settling) {
    return 'pending';
  }
  if (gate.ok) {
    throw new Error('act-gate: internal contract break — merge-ready OPEN bypassed the merge seam');
  }
  return { verdict: 'blocked', payload: payloadFor('blocked', obs, ref) };
}

/** The one observation shape that authorizes a merge attempt. Kept as
 *  a named predicate so the state machine reads as data, not as one
 *  compound boolean at the mutation boundary. */
function greenOpen(obs: ActGateObservation): boolean {
  if (obs.state !== 'OPEN') {
    return false;
  }
  const gate = obs.gate;
  if (gate === undefined) {
    return false;
  }
  if (gate.settling) {
    return false;
  }
  return gate.ok === true;
}

/** ctx identity → probe → optional pinned merge → outcome — the one
 *  path invoke and recheck share. Identity failures and probe-undefined
 *  are fail-closed EngineAlerts; malformed seam answers and merge
 *  failures throw (the pending intent is the crash marker). */
async function settle(call: StageCall, deps: ActGateDeps): Promise<EngineOutcome> {
  const pr = resolvePr(call);
  if ('alert' in pr) {
    return pr.alert;
  }
  let obs = await deps.probe(call, pr.ref);
  if (obs === undefined) {
    return {
      alert: PARK_ALERTS.prUnreadable,
      detail: `the act-state probe found no PR at the journaled ref ${JSON.stringify(pr.ref)}`,
    };
  }
  checkObservation(obs);
  if (greenOpen(obs)) {
    const landed = await mergeAndObserve(call, deps, pr.ref, obs);
    if (landed === 'pending') {
      return 'pending';
    }
    obs = landed;
  }
  return outcomeFor(obs, pr.ref);
}

/**
 * The act-gate stage as an EngineHandler for the runner's `act-gate`
 * slot — probe the run's PR settle state, perform the pinned merge a
 * settled green gate authorizes, and map only the post-merge proof onto
 * landed|blocked|dropped. `invoke` and `recheck` share one settle path:
 * the current-state probe comes first, so a completed merge is never
 * re-fired and a still-open green PR can safely resume the pinned landing.
 */
export function actGateStage(deps: ActGateDeps): EngineHandler {
  return {
    invoke: (call: StageCall): Promise<EngineOutcome> => settle(call, deps),
    recheck: (call: StageCall): Promise<EngineOutcome> => settle(call, deps),
  };
}
