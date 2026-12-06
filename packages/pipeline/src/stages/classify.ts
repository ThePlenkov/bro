/**
 * The `classify` stage engine (specs/bro-7d5nb.md §stages, epic child
 * bro-7d5nb.3) — G1 intake intelligence. One item, one decide(): the
 * judge reads the bead + its candidate peers and answers typed
 * questions the core interprets into the stage's verdict enum:
 *
 *   duplicate — the item is a semantic dup of a peer → close
 *   defer     — not ready / wrong time              → park
 *   clump     — shares surface with peers           → route (grouped)
 *   solo      — stands alone                        → route
 *
 * The payload the runner absorbs into the pipeline context:
 * `{group, complexity, rank, clumpId?, dupOf?, reason?}` — `group` IS
 * the verdict; `complexity` is the typed field `review.gate_on`
 * reads; `rank` orders the item (LIFO stays the tie-breaker inside a
 * group, per spec).
 *
 * Two injected seams keep the stage provider- and store-agnostic:
 * `judge` is the existing JudgeFacade call path (the decide contract —
 * never a second judge client); `backlog` fronts the task store so
 * tests drive fakes and prod wires `taskBacklog(taskStore(dir))`.
 * Labels (`dup:<id>`, `clump:<id>`) are the bead-visible side effects
 * the spec assigns to classify — written through the seam, never
 * through bd argv.
 *
 * Judge mechanics: the facade answers choice/score/noul only, so every
 * datum the stage needs is shaped as typed questions — dedup is a
 * `choice` over the peer ids, clump-mates are per-peer `noul`s, defer
 * reason is a `choice` over declared reason codes. A `lowConfidence`
 * answer is NOT honored for the gating questions (dup/defer/clump) —
 * uncertain intake falls back to the safe shape (solo + complex),
 * never to closing or parking someone's work on a dim answer.
 */
import type {
  DecideResult,
  JudgeFacade,
  JudgeQuestion,
  TaskFilter,
  TaskRow,
  TaskStore,
} from '@broject/core';
import { RUN_ID_RE } from '../journal.ts';
import {
  STAGE_INTENTS,
  type EngineFn,
  type EngineHandler,
  type EngineResult,
  type StageCall,
} from '../runner.ts';
import { affirmed, choiceOf, confident, scoreOf } from './answers.ts';
import { shipRunLabel } from './incept.ts';

/** Label a duplicate carries — `dup:<id>` names the peer it duplicates. */
export const DUP_LABEL_PREFIX = 'dup:';
/** Label every member of a group carries — `clump:<id>` names the group. */
export const CLUMP_LABEL_PREFIX = 'clump:';
/** Peers shown to the judge in one decide — bounds the criteria the
 *  prompt carries; the seam may return more for its own scoping. */
export const DEFAULT_MAX_PEERS = 8;
/** Store-side peer cap for {@link taskBacklog} — ready ∪ open ∪
 *  in-progress rows deduped down to this many candidates. */
export const DEFAULT_PEER_LIMIT = 16;
/** Defer reason codes the `defer_reason` choice declares — the answer
 *  is an enum, never prose. */
export const DEFER_REASONS = [
  'blocked',
  'not-ready',
  'wrong-time',
  'needs-info',
  'other',
  'unspecified',
] as const;
export type DeferReason = (typeof DEFER_REASONS)[number];

/** rank emitted when the judge gives no confident rank — the 1..5
 *  midpoint, so an uncertain item queues in the middle instead of
 *  jumping first-in-line on silence. */
const DEFAULT_RANK = 3;
/** rank score scale — criteria low→high; emitted rank inverts it
 *  (highest precedence = rank 1). */
const RANK_LEVELS = [
  'works last — every peer first',
  'late — after most peers',
  'middle of the order',
  'early — before most peers',
  'works first — ahead of every peer',
] as const;

/** `dup_of` criteria key for "not a duplicate of any peer". */
const NO_DUP = 'none';
/** `clump` choice naming a freshly-formed group — the item's own id
 *  becomes the clump id (the founding member names the group). */
const NEW_CLUMP = 'new';
/** `clump` choice for a standalone item. */
const NO_CLUMP = 'solo';
const mateQid = (peerId: string): string => `mate_${peerId}`;

export type ClassifyGroup = 'solo' | 'clump' | 'duplicate' | 'defer';
export type ClassifyComplexity = 'cheap' | 'complex';

/** Context key a ship fanout child carries — the parent run and the
 *  intent epic the child slice implements. The runner JSON-seeds it, so
 *  the relation is canonical run lineage rather than title similarity. */
export const SHIP_LINEAGE_CTX = 'ship_lineage';
export interface ShipRunLineage {
  run: string;
  item: string;
  /** intent-referenced input beads the parent triage excluded — child
   *  classification inherits exactly that exclusion contract */
  exclude?: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const own = (o: Record<string, unknown>, key: string): unknown =>
  Object.getOwnPropertyDescriptor(o, key)?.value;

const LINEAGE_INPUT_ERROR = `classify: ${SHIP_LINEAGE_CTX} needs label-safe run, non-empty item, and optional non-empty exclude ids`;

function assertLineagePart(v: unknown): asserts v is string {
  if (typeof v !== 'string') throw new Error(LINEAGE_INPUT_ERROR);
  if (v.trim() === '') throw new Error(LINEAGE_INPUT_ERROR);
}

/** The seeded ship lineage, or undefined outside a ship child. A present
 *  but malformed lineage is invalid input — never silently ignored,
 *  because ignoring it can close the slice as a duplicate of its parent. */
const invalidExcludeId = (v: unknown): boolean => {
  if (typeof v !== 'string') return true;
  return v.trim() === '';
};

function lineageExclude(raw: Record<string, unknown>): string[] {
  const value = own(raw, 'exclude');
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(LINEAGE_INPUT_ERROR);
  }
  if (value.some(invalidExcludeId)) {
    throw new Error(LINEAGE_INPUT_ERROR);
  }
  return [...new Set(value as string[])];
}

function shipLineageOf(ctx: Record<string, unknown>): ShipRunLineage | undefined {
  const raw = own(ctx, SHIP_LINEAGE_CTX);
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) {
    throw new Error(`classify: ${SHIP_LINEAGE_CTX} must be an object`);
  }
  const run = own(raw, 'run');
  const item = own(raw, 'item');
  assertLineagePart(run);
  if (!RUN_ID_RE.test(run)) throw new Error(LINEAGE_INPUT_ERROR);
  assertLineagePart(item);
  const exclude = lineageExclude(raw);
  return { run, item, ...(exclude.length > 0 ? { exclude } : {}) };
}

/** Own-lineage peers are implementation coordinates, not duplicate
 *  backlog: the parent intent epic itself, plus every bead already
 *  carrying this ship run's label (the sibling slices). */
const lineagePeer = (p: TaskRow, lineage: ShipRunLineage | undefined): boolean => {
  if (lineage === undefined) return false;
  if (p.id === lineage.item) return true;
  if (lineage.exclude?.includes(p.id) === true) return true;
  return (p.labels ?? []).includes(shipRunLabel(lineage.run));
};

/** The stage's typed payload — merged into the pipeline context flat
 *  AND under `classify`, so `complexity` resolves for review's
 *  `gate_on`. */
export interface ClassifyPayload {
  group: ClassifyGroup;
  complexity: ClassifyComplexity;
  rank: number;
  clumpId?: string;
  dupOf?: string;
  reason?: string;
  /** question ids the chain left under-confidence — telemetry, the
   *  dimmed answers were not honored. */
  lowConfidence?: string[];
}

/** Peer-read exclusions — backend-aware seams push labels into their
 *  store filter and over-read ids so excluded lineage cannot consume the
 *  candidate cap before the stage's own defensive filter. When present
 *  they are mandatory pre-cap filters, not hints: a seam that caps its
 *  result must apply them before the cap (or expose enough uncapped rows
 *  for the stage to do so). */
export interface ClassifyPeerOptions {
  excludeLabels?: readonly string[];
  excludeIds?: readonly string[];
}

/** The task-store seam — prod binds {@link taskBacklog} over
 *  `TaskStore`, tests fake it. Peers are the candidate set the judge
 *  compares against: ready/open (and claimed) beads minus the item. */
export interface ClassifyBacklog {
  /** the item under classification — undefined when the store misses
   *  it (a miss is invalid input: the engine throws, never classifies
   *  a phantom) */
  item(id: string): TaskRow | undefined;
  /** candidate peers for dedup/grouping — the item itself excluded. A
   *  capped read applies `opts` before its cap; otherwise excluded lineage
   *  can crowd every eligible foreign peer out of the page. */
  peers(item: TaskRow, opts?: ClassifyPeerOptions): TaskRow[];
  addLabel(id: string, label: string): void;
  removeLabel(id: string, label: string): void;
}

export interface ClassifyDeps {
  judge: JudgeFacade;
  backlog: ClassifyBacklog;
  /** peers offered to one decide — default {@link DEFAULT_MAX_PEERS} */
  maxPeers?: number;
  /** write `dup:`/`clump:` labels — default true; tests and dry
   *  consumers disable with `false` */
  labels?: boolean;
}

/** The verdict arm + the fields its payload carries — interpreted
 *  from the decide's answers, never read off a single "verdict"
 *  question (typed questions are the contract; the group is derived). */
interface Classification {
  group: ClassifyGroup;
  clumpId?: string;
  dupOf?: string;
  reason?: string;
  /** peer ids sharing the item's clump — label targets */
  mates: string[];
}

/** Invocation context — one bag keeps the helpers under the arg
 *  ceiling (same Checks-pattern as formula.ts). */
interface Cx {
  deps: ClassifyDeps;
  itemId: string;
  item: TaskRow;
  peers: TaskRow[];
  res: DecideResult;
}

/** Peer → the criteria row the judge reads — title plus the labels
 *  that already mark its group/class lanes. */
const peerText = (p: TaskRow): string =>
  [p.title ?? '', p.labels?.length ? `labels: ${p.labels.join(', ')}` : '']
    .filter(s => s !== '')
    .join(' — ');

/** `clump:<id>` → the joinable id, or undefined — ids colliding with
 *  the `solo`/`new` sentinels are skipped: a `clump:solo` label is a
 *  name some other scheme wrote, never this stage's sentinel, and
 *  letting it into the criteria would make the sentinel ambiguous. */
const clumpIdOf = (l: string): string | undefined => {
  if (!l.startsWith(CLUMP_LABEL_PREFIX)) {
    return undefined;
  }
  const id = l.slice(CLUMP_LABEL_PREFIX.length);
  return id !== '' && id !== NO_CLUMP && id !== NEW_CLUMP ? id : undefined;
};

/** The clump ids already claimed on peer labels — `clump` choices the
 *  judge can join without minting a new group. */
function existingClumps(peers: TaskRow[]): string[] {
  const ids = new Set<string>();
  for (const p of peers) {
    for (const l of p.labels ?? []) {
      const id = clumpIdOf(l);
      if (id !== undefined) {
        ids.add(id);
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/** Semantic dedup — a `choice` over the peer ids (+`none`): the judge
 *  names WHICH peer the item duplicates, never a free-form string. */
const dupQuestion = (peers: TaskRow[]): JudgeQuestion => {
  const criteria: Record<string, string> = { [NO_DUP]: 'not a duplicate of any peer' };
  for (const p of peers) {
    criteria[p.id] = `duplicates peer ${p.id} — ${peerText(p)}`;
  }
  return {
    type: 'choice',
    instructions:
      'Is the item a semantic duplicate of one of the peers — the same problem, the same fix, ' +
      'overlapping scope such that only one should be worked? Judge by the work described, ' +
      'not by identical titles.',
    criteria,
  };
};

const deferQuestion = (): JudgeQuestion => ({
  type: 'noul',
  instructions:
    'Probability that this item should be deferred — not ready to work (scope/spec unclear) ' +
    'or the wrong time for it, beyond the blockers its metadata already lists.',
});

const deferReasonQuestion = (): JudgeQuestion => ({
  type: 'choice',
  instructions: 'When the item should be deferred, the closest reason:',
  criteria: {
    blocked: 'waiting on other work or other people',
    'not-ready': 'scope, spec, or detail is not ready to execute',
    'wrong-time': 'ready, but now is the wrong moment (freeze, sequencing)',
    'needs-info': 'missing information only a human can supply',
    other: 'a reason none of the above covers',
  },
});

/** The group choice — `solo`, `new` (the founding member names the
 *  clump), or an existing `clump:<id>` seen on a peer's labels. */
const clumpQuestion = (peers: TaskRow[]): JudgeQuestion => {
  const criteria: Record<string, string> = Object.fromEntries([
    [NO_CLUMP, 'stands alone — shares no surface with any peer'],
    [
      NEW_CLUMP,
      'forms a NEW group with one or more peers — name the shared surface via the mate_* answers',
    ],
    ...existingClumps(peers).map(id => [id, `joins the existing group "${id}"`] as const),
  ]);
  return {
    type: 'choice',
    instructions:
      'Which group does the item belong to — work sharing its surface (same spec, epic, area, ' +
      'or touched paths) such that the items should be ordered and worked together?',
    criteria,
  };
};

const complexityQuestion = (): JudgeQuestion => ({
  type: 'choice',
  instructions: 'How hard is this item to land correctly?',
  criteria: {
    cheap: 'mechanical or small — a correct diff is near-obvious',
    complex: 'judgment calls, cross-cutting change, or real risk of landing wrong',
  },
});

const rankQuestion = (): JudgeQuestion => ({
  type: 'score',
  instructions:
    'Where does the item belong in the working order — weighing value, dependency order, ' +
    'and grouping? 0 = work it last, 4 = work it first.',
  criteria: [...RANK_LEVELS],
});

const mateQuestion = (p: TaskRow): JudgeQuestion => ({
  type: 'noul',
  instructions:
    `Probability that peer ${p.id} (${peerText(p)}) shares the item's surface — same spec, ` +
    "epic, area, or paths — and belongs in the item's group.",
});

/** One decide's worth of questions — dedup + defer + clump (+ per-peer
 *  mates) + complexity + rank, batched so the backends evaluate them
 *  in parallel. Domain vocabulary only: the judge sees work items and
 *  peers, never pipeline mechanics. */
function classifyQuestions(peers: TaskRow[]): Record<string, JudgeQuestion> {
  const q: Record<string, JudgeQuestion> = {
    dup_of: dupQuestion(peers),
    defer: deferQuestion(),
    defer_reason: deferReasonQuestion(),
    clump: clumpQuestion(peers),
    complexity: complexityQuestion(),
    rank: rankQuestion(),
  };
  for (const p of peers) {
    q[mateQid(p.id)] = mateQuestion(p);
  }
  return q;
}

/** The judge-visible state — bead fields only, trimmed to what
 *  dedup/group/complexity judge on. */
const stateFor = (item: TaskRow, peers: TaskRow[]): Record<string, unknown> => ({
  item: rowView(item),
  peers: peers.map(rowView),
});

const rowView = (r: TaskRow): Record<string, unknown> => ({
  id: r.id,
  title: r.title,
  description: r.description,
  labels: r.labels,
  priority: r.priority,
  parent: r.parent,
  status: r.status,
});

/** The peer a confident `dup_of` names — validated against the peer
 *  set (a fake/drifted answer naming a non-peer is no dup). */
function dupOf(cx: Pick<Cx, 'res' | 'peers'>): string | undefined {
  const id = confident(cx.res, 'dup_of') ? choiceOf(cx.res, 'dup_of') : undefined;
  return id !== undefined && id !== NO_DUP && cx.peers.some(p => p.id === id) ? id : undefined;
}

/**
 * Classify's dedup on its own — the same `dup_of` choice over the peer
 * ids, the same judge-visible state and the same confidence rule (a
 * dim answer is no duplicate), without the group/defer/rank questions.
 * Ship's triage (specs/BRO-21-ship.spec.md R6) reuses it to check a
 * slice bead against the open backlog. No peers → no decide.
 */
export async function judgeDuplicate(
  judge: JudgeFacade,
  item: TaskRow,
  peers: readonly TaskRow[]
): Promise<string | undefined> {
  const candidates = peers.filter(p => p.id !== item.id);
  if (candidates.length === 0) return undefined;
  const res = await judge.decide(stateFor(item, candidates), { dup_of: dupQuestion(candidates) });
  return dupOf({ res, peers: candidates });
}

function deferred(cx: Cx): boolean {
  return affirmed(cx.res, 'defer');
}

function deferReason(cx: Cx): string {
  const r = confident(cx.res, 'defer_reason') ? choiceOf(cx.res, 'defer_reason') : undefined;
  return r !== undefined && (DEFER_REASONS as readonly string[]).includes(r) ? r : 'unspecified';
}

/** Peers the judge affirmed as clump-mates — confident `mate_*` nouls
 *  at/above the affirm line. */
function mateIds(cx: Cx): string[] {
  return cx.peers
    .filter(p => {
      const qid = mateQid(p.id);
      return affirmed(cx.res, qid);
    })
    .map(p => p.id);
}

/** The clump arm — 'solo' or an unconfident answer folds into the
 *  default (the caller's solo), 'new' mints a clump id from the
 *  founding member, an existing id joins that group. */
function clumpOf(cx: Cx): Pick<Classification, 'group' | 'clumpId' | 'mates'> {
  const pick = confident(cx.res, 'clump') ? choiceOf(cx.res, 'clump') : undefined;
  if (pick === undefined || pick === NO_CLUMP) {
    return { group: 'solo', mates: [] };
  }
  const mates = mateIds(cx);
  if (pick === NEW_CLUMP) {
    // A 'new' clump needs at least one affirmed mate — otherwise the
    // item stands alone and minting a self-named clump label lies.
    return mates.length === 0
      ? { group: 'solo', mates: [] }
      : { group: 'clump', clumpId: cx.itemId, mates };
  }
  // Any other value must name an OFFERED existing clump — a confident
  // answer outside the criteria is malformed, not a new group.
  if (!existingClumps(cx.peers).includes(pick)) {
    return { group: 'solo', mates: [] };
  }
  return { group: 'clump', clumpId: pick, mates };
}

/** Answers → verdict. Precedence is decisive-first: duplicate (a
 *  terminal close) outranks defer (a park) outranks grouping. */
function verdictOf(cx: Cx): Classification {
  const dup = dupOf(cx);
  if (dup !== undefined) {
    return { group: 'duplicate', dupOf: dup, mates: [] };
  }
  if (deferred(cx)) {
    return { group: 'defer', reason: deferReason(cx), mates: [] };
  }
  return clumpOf(cx);
}

/** `complexity` — cheap only on a confident cheap; anything else
 *  stays complex so a dimmed judge never sneaks work past review. */
function complexityOf(cx: Cx): ClassifyComplexity {
  return confident(cx.res, 'complexity') && choiceOf(cx.res, 'complexity') === 'cheap'
    ? 'cheap'
    : 'complex';
}

/** `rank` — the score's level inverted into an int position: level 4
 *  (works first) → rank 1, level 0 → rank 5. */
function rankOf(cx: Cx): number {
  const score = confident(cx.res, 'rank') ? scoreOf(cx.res, 'rank') : undefined;
  if (score === undefined) {
    return DEFAULT_RANK;
  }
  return Math.min(RANK_LEVELS.length, Math.max(1, RANK_LEVELS.length - Math.round(score)));
}

function payloadOf(cx: Cx, v: Classification): ClassifyPayload {
  const p: ClassifyPayload = {
    group: v.group,
    complexity: complexityOf(cx),
    rank: rankOf(cx),
  };
  if (v.clumpId !== undefined) p.clumpId = v.clumpId;
  if (v.dupOf !== undefined) p.dupOf = v.dupOf;
  if (v.reason !== undefined) p.reason = v.reason;
  if (cx.res.lowConfidence.length > 0) p.lowConfidence = [...cx.res.lowConfidence];
  return p;
}

/** The one label this verdict writes on the item — undefined for
 *  solo/defer (they mark the bead nowhere). */
function itemLabel(v: Classification): string | undefined {
  if (v.group === 'duplicate') {
    return `${DUP_LABEL_PREFIX}${v.dupOf}`;
  }
  return v.group === 'clump' ? `${CLUMP_LABEL_PREFIX}${v.clumpId}` : undefined;
}

const classifyMark = (l: string): boolean =>
  l.startsWith(DUP_LABEL_PREFIX) || l.startsWith(CLUMP_LABEL_PREFIX);

/** The item is RELABELED — stale `dup:`/`clump:` marks are removed
 *  first so re-classification never double-tags, then the verdict's
 *  own label lands (skipped when already present). Best-effort: the
 *  seam has no conditional/transactional write, so two classifiers
 *  racing one item can still interleave — one run per item is the
 *  pipeline's execution shape, atomic claim is a store-seam gap. */
function retagItem(cx: Cx, tag: string | undefined): void {
  const b = cx.deps.backlog;
  // Re-read through the seam — same stale-snapshot guard as tagMates:
  // a label landing mid-run must be seen, not clobbered.
  const labels = b.item(cx.itemId)?.labels ?? [];
  for (const l of labels) {
    if (classifyMark(l) && l !== tag) {
      b.removeLabel(cx.itemId, l);
    }
  }
  if (tag !== undefined && !labels.includes(tag)) {
    b.addLabel(cx.itemId, tag);
  }
}

/** Clump-mates get the group label only when they carry none — an
 *  existing membership wins over a second tag. Best-effort, same
 *  process only: the check and `addLabel` are separate seam calls and
 *  the store has no conditional write, so concurrent runs can still
 *  land two `clump:` labels on one mate. */
function tagMates(cx: Cx, tag: string, mates: string[]): void {
  for (const id of mates) {
    // Re-read through the seam — cx.peers is a snapshot from invoke's
    // start and a concurrent run's write must not be clobbered on a
    // stale label check.
    const mate = cx.deps.backlog.item(id);
    const clumped = mate?.labels?.some(l => l.startsWith(CLUMP_LABEL_PREFIX)) ?? false;
    if (mate !== undefined && !clumped) {
      cx.deps.backlog.addLabel(id, tag);
    }
  }
}

/** Bead-visible output (spec §classify: "output lands as bead
 *  labels") — the item is relabeled to the verdict's mark, then
 *  clump-mates join the group label. */
function relabel(cx: Cx, v: Classification): void {
  if (cx.deps.labels === false) {
    return;
  }
  const tag = itemLabel(v);
  retagItem(cx, tag);
  if (v.group === 'clump' && tag !== undefined) {
    tagMates(cx, tag, v.mates);
  }
}

/**
 * The classify stage as an EngineHandler for the runner's `judge`
 * slot — one decide over item+peers, typed answers interpreted into
 * the verdict, labels written through the backlog seam. Judge
 * unavailability and a missing item THROW: the runner's pending
 * intent is the crash marker, and a judge-side intent is safe to
 * re-fire (labels remove-then-add idempotently).
 */
export function classifyStage(deps: ClassifyDeps): EngineHandler {
  return {
    async invoke(call: StageCall): Promise<EngineResult> {
      const item = deps.backlog.item(call.item);
      if (item === undefined) {
        throw new Error(`classify: item "${call.item}" is not in the backlog`);
      }
      const maxPeers = deps.maxPeers ?? DEFAULT_MAX_PEERS;
      if (!Number.isInteger(maxPeers) || maxPeers < 0) {
        throw new Error(`classify: maxPeers must be a non-negative integer, got ${maxPeers}`);
      }
      const lineage = shipLineageOf(call.ctx);
      const peers = peerPool(deps, item, maxPeers, lineage)
        .filter(p => p.id !== item.id && !lineagePeer(p, lineage))
        .slice(0, maxPeers);
      const res = await deps.judge.decide(stateFor(item, peers), classifyQuestions(peers));
      const cx: Cx = { deps, itemId: call.item, item, peers, res };
      const v = verdictOf(cx);
      relabel(cx, v);
      return { verdict: v.group, payload: payloadOf(cx, v) };
    },
  };
}

/**
 * One engine slot, several stages — the formula binds classify,
 * route, and review all to `judge`; the runner resolves handlers by
 * ENGINE name, so this handler multiplexes on `call.stage.name`.
 * Bind what the formula uses:
 *
 *   engines: { judge: stageDispatch({ classify: classifyStage(deps),
 *                                    route: routeStage(deps) }) }
 *
 * An unbound stage throws loudly — a misbound engine map is a wiring
 * bug, never a silent wrong-stage verdict. `recheck` forwards to the
 * stage's own hook; when the bound stage has none, the wrapper cannot
 * just return undefined — that attests "didn't land", which re-fires
 * ANY pending intent including spawn-like ones (the runner's
 * fail-closed no-hook park only sees `recheck === undefined`, and this
 * wrapper always binds one). Spawn-like intents get 'pending' — park,
 * never a blind respawn; read intents keep undefined, the bounded
 * re-fire judge stages want. `admitIntents` is REQUIRED and must be
 * the same set the run's `admit` option got — a judge stage declared
 * spawn-like by run policy must park here too, which only the
 * caller-passed set can express (defaulting to DEFAULT_ADMIT_INTENTS
 * would silently revert a custom policy).
 */
export function stageDispatch(
  bindings: Record<string, EngineFn | EngineHandler>,
  admitIntents: readonly string[]
): EngineHandler {
  const map = new Map<string, EngineHandler>();
  for (const [stage, h] of Object.entries(bindings)) {
    map.set(stage, typeof h === 'function' ? { invoke: h } : h);
  }
  const bound = (call: StageCall): EngineHandler => {
    const h = map.get(call.stage.name);
    if (h === undefined) {
      throw new Error(`stageDispatch: no engine bound for stage "${call.stage.name}"`);
    }
    return h;
  };
  return {
    invoke: call => bound(call).invoke(call),
    recheck: call => {
      const h = bound(call);
      if (h.recheck !== undefined) {
        return h.recheck(call);
      }
      const intent = STAGE_INTENTS[call.stage.engine];
      return admitIntents.includes(intent) ? 'pending' : undefined;
    },
  };
}

/** Significant title tokens — ≥4 chars, the overlap signal affinity
 *  scores on (short tokens are noise: "the", "a", "fix"). */
const titleTokens = (s: string | undefined): Set<string> =>
  new Set(
    (s ?? '')
      // NFC first — composed and decomposed spellings tokenize alike,
      // \p{M} keeps stray combining marks inside their token
      .normalize('NFC')
      .toLowerCase()
      .split(/[^\p{L}\p{N}\p{M}]+/u)
      // code points, not UTF-16 units — astral letters count once
      .filter(t => [...t].length >= 4)
  );

/** |A ∩ B| over a set — shared labels/tokens counted without
 *  embedding a loop in the scorer. */
const countShared = (xs: readonly string[], set: Set<string>): number =>
  xs.reduce((n, x) => (set.has(x) ? n + 1 : n), 0);

/** How relevant a peer is to THIS item's classification — the signal
 *  the candidate cap should keep. Shared parent (one epic's siblings
 *  clump) outranks shared labels (same surface) outranks title-token
 *  overlap (likely duplicates read alike). */
function affinity(item: TaskRow, p: TaskRow): number {
  const parent = item.parent !== undefined && item.parent === p.parent ? 4 : 0;
  const labels = countShared(p.labels ?? [], new Set(item.labels ?? []));
  const tokens = countShared([...titleTokens(p.title)], titleTokens(item.title));
  return parent + 2 * labels + tokens;
}

export interface BacklogPeerOptions {
  /** labels excluded before the cap — pushed into the backend filter AND
   *  enforced locally, so capped rows cannot crowd out eligible peers */
  excludeLabels?: readonly string[];
  /** ids excluded before the cap — the list reads over-fetch by this
   *  count so lineage rows cannot consume the candidate cap */
  excludeIds?: readonly string[];
}

/** Widest page scan a peer read pays for while refilling around rows a
 *  backend could only post-filter. Matches the remote connectors' own
 *  page ceiling; scans stop as soon as enough eligible candidates exist. */
const PEER_SCAN_CAP = 1000;

interface PeerScan {
  rows: TaskRow[];
  /** at least one bounded tier came back full — a larger read may expose
   *  rows that the post-filtered page hid */
  saturated: boolean;
}

interface PeerScanInput {
  store: Pick<TaskStore, 'ready' | 'list'>;
  filter: (f: TaskFilter) => TaskFilter;
  excludedIds: ReadonlySet<string>;
  eligible: (r: TaskRow) => boolean;
  scanLimit: number;
}

/** One scan at `scanLimit`. `ready` stays unbounded (it is already the
 *  backend's claimable queue); open/in-progress are the bounded pages a
 *  connector may post-filter, so their fullness drives the refill loop. */
function scanPeers(input: PeerScanInput): PeerScan {
  const { store, filter, excludedIds, eligible, scanLimit } = input;
  const seen = new Set(excludedIds);
  const rows: TaskRow[] = [];
  let saturated = false;
  const push = (tier: TaskRow[], capped: boolean): void => {
    saturated = saturated || capped;
    const fresh = [...new Map(tier.filter(eligible).map(r => [r.id, r])).values()].filter(
      r => !seen.has(r.id)
    );
    fresh.forEach(r => {
      seen.add(r.id);
      rows.push(r);
    });
  };
  push(store.ready(filter({})), false);
  const open = store.list(filter({ status: 'open', limit: scanLimit }));
  push(open, open.length >= scanLimit);
  const inProgress = store.list(filter({ status: 'in_progress', limit: scanLimit }));
  push(inProgress, inProgress.length >= scanLimit);
  return { rows, saturated };
}

/** An explicitly excluded id in the seam's answer is a broken peer read,
 *  not a noisy page: once the cap is unknown the stage cannot know which
 *  foreign duplicates it hid, so classify fails loud instead of degrading
 *  to a false negative. */
function assertExclusionsHonored(batch: readonly TaskRow[], excluded: ReadonlySet<string>): void {
  const ignored = batch.find(p => excluded.has(p.id));
  if (ignored !== undefined) {
    throw new Error(`classify: backlog returned excluded peer ${ignored.id}`);
  }
}

/** Read lineage exclusions adaptively: a seam that post-filters labels
 *  but honors ids gets the discovered lineage ids on the next read, so
 *  the first capped page cannot be the end of the candidate set. The loop
 *  is bounded by the decide's peer budget plus the initial read. */
function peerPool(
  deps: ClassifyDeps,
  item: TaskRow,
  maxPeers: number,
  lineage: ShipRunLineage | undefined
): TaskRow[] {
  if (lineage === undefined) return deps.backlog.peers(item);
  const label = shipRunLabel(lineage.run);
  const excluded = new Set([lineage.item, ...(lineage.exclude ?? [])]);
  const foreign = new Map<string, TaskRow>();
  let round = 0;
  for (;;) {
    const before = excluded.size;
    const batch = deps.backlog.peers(item, {
      excludeLabels: [label],
      excludeIds: [...excluded],
    });
    assertExclusionsHonored(batch, excluded);
    for (const p of batch) {
      if (lineagePeer(p, lineage)) {
        excluded.add(p.id);
      } else if (p.id !== item.id) {
        foreign.set(p.id, p);
      }
    }
    round += 1;
    if (round >= maxPeers + 1) break;
    if (excluded.size === before) break;
  }
  return [...foreign.values()];
}

/**
 * The open backlog's candidate peers for `item` — ready ∪ open ∪
 * in-progress rows, the item excluded, capped at `limit` by
 * {@link affinity} (stable, so equal-affinity rows keep tier order).
 * {@link taskBacklog}'s peer read, and ship triage's backlog (R6).
 */
export function backlogPeers(
  store: Pick<TaskStore, 'ready' | 'list'>,
  item: TaskRow,
  limit: number,
  opts: BacklogPeerOptions = {}
): TaskRow[] {
  if (limit === 0) {
    return []; // a zero cap never touches the store
  }
  const excluded = new Set(opts.excludeLabels ?? []);
  const eligible = (r: TaskRow): boolean =>
    [...excluded].every(label => !(r.labels ?? []).includes(label));
  const filter = (f: TaskFilter): TaskFilter =>
    excluded.size === 0 ? f : { ...f, excludeLabels: [...excluded] };
  const excludedIds = new Set([item.id, ...(opts.excludeIds ?? [])]);
  const needed = limit + excludedIds.size;
  const ceiling = Math.max(PEER_SCAN_CAP, needed);
  let scanLimit = Math.min(needed, PEER_SCAN_CAP);
  const input = { store, filter, excludedIds, eligible, scanLimit };
  let scan = scanPeers(input);
  for (;;) {
    if (scan.rows.length >= limit) break;
    if (!scan.saturated) break;
    if (scanLimit >= ceiling) break;
    scanLimit = Math.min(ceiling, scanLimit * 2);
    scan = scanPeers({ ...input, scanLimit });
  }
  return scan.rows
    .map((r, i) => ({ r, i, s: affinity(item, r) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .map(e => e.r);
}

/**
 * The prod backlog — the TaskStore-facing ClassifyBacklog. Peers are
 * the intake candidate set: the ready queue, then open and
 * in-progress rows to the cap — dedup must see claimed work (a
 * duplicate of an in-flight item is still a duplicate). The cap is
 * taken by AFFINITY, not position: an unrelated ready queue must not
 * crowd a likely duplicate out of the judge's criteria — the sort is
 * stable, so equal-affinity peers keep their tier order (ready →
 * open → in_progress). Label writes ride `bd update
 * --add-label/--remove-label` through the store's patch map.
 */
export function taskBacklog(store: TaskStore, opts: { limit?: number } = {}): ClassifyBacklog {
  const limit = opts.limit ?? DEFAULT_PEER_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`taskBacklog: limit must be a non-negative integer, got ${limit}`);
  }
  return {
    item: id => store.get(id),
    peers: (item, peerOpts) => backlogPeers(store, item, limit, peerOpts ?? {}),
    addLabel: (id, label) => store.update(id, { 'add-label': label }),
    removeLabel: (id, label) => store.update(id, { 'remove-label': label }),
  };
}
