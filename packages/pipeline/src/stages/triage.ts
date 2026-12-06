/**
 * The `triage` stage engine (specs/BRO-21-ship.spec.md §Molecule,
 * slice S5) — the gate between incept and develop. The ship molecule's
 * `triage` stage declares `engine = "triage"` with verdicts
 * `clear|duplicate|conflict`:
 *
 *   clear      no slice duplicates open backlog work and no slice's
 *              paths overlap an open PR or a live claim — or every
 *              finding was settled by the customer (or their judge)
 *   duplicate  a slice bead looks like a duplicate of an open bead —
 *              the run parks on link-and-close · proceed · judge
 *   conflict   a slice's paths overlap an open PR's files or a live
 *              claim — the run parks on the proposed `blocks` edge
 *              (serialize) · proceed · judge, or recheck · proceed ·
 *              judge when the overlap names no bead to wait on
 *   superseded every slice is closed after the settled duplicate writes —
 *              the foreign beads carry the work, so the run closes without
 *              handing develop an empty slice set
 *   abandon    every slice is closed without a triage duplicate settle
 *              accounting for those closures — there is no work to fan
 *              out, but foreign beads are not known to carry it either
 *
 * R6 is composed, not rebuilt: duplicates are classify's own `dup_of`
 * choice over the open backlog ({@link judgeDuplicate} over
 * {@link backlogPeers}), the run's own slice beads excluded; the
 * conflict probe intersects each slice's declared paths with the open
 * PRs' files and asks the claim runtime which live claims cover them.
 * Questions settle through the S3 round ({@link settleQuestions}), so
 * the core-appended `judge` option and its confidence gate hold here
 * too (R2/R3). A finding is never dropped: the run parks until each
 * one is answered (R10), and the answered writes — a `duplicates` edge
 * plus a close, or a `blocks` edge — are read back before they are
 * written, so a re-fire after a crash writes nothing twice.
 */
import type { JudgeFacade, MaybePromise, TaskDepEdge, TaskRow, TaskStore } from '@broject/core';
import { type JournalRow, RUN_ID_RE } from '../journal.ts';
import { askQuestion, type Question } from '../questions.ts';
import type { EngineAlert, EngineHandler, EngineOutcome, StageCall } from '../runner.ts';
import {
  type AskedAnswer,
  type AskedDeps,
  priorAnswers,
  priorQuestions,
  settleQuestions,
} from './asked.ts';
import { referencedBeadIds } from './bead-references.ts';
import { backlogPeers, DEFAULT_MAX_PEERS, DEFAULT_PEER_LIMIT, judgeDuplicate } from './classify.ts';
import { blockedCloseOrder, closeFailureDetail, depsUnsupported } from './close-order.ts';
import { type InceptSlice, shipRunLabel } from './incept.ts';

/** The stage's declared verdicts — the formula's enum. */
export const TRIAGE_VERDICTS = ['clear', 'duplicate', 'conflict', 'superseded', 'abandon'] as const;
export type TriageVerdict = (typeof TRIAGE_VERDICTS)[number];

/** The TaskStore members triage composes — a real facade satisfies it. */
export type TriageTasks = Pick<
  TaskStore,
  'get' | 'list' | 'ready' | 'deps' | 'link' | 'close' | 'forceClose'
>;

/** One open PR as the host reports it — `bead` names the work it
 *  carries when the host knows it (the edge a serialize writes). */
export interface OpenPr {
  /** the PR link — what the customer reads */
  ref: string;
  /** repo-relative paths the PR touches */
  files: string[];
  bead?: string;
}

/** One live claim covering a slice path — the claim runtime owns the
 *  glob semantics, so the probe asks it with the paths. */
export interface LiveClaim {
  /** the claimed resource as recorded (`packages/cli/src/`, a glob) */
  resource: string;
  /** the holding session */
  holder: string;
  bead?: string;
}

export interface TriageDeps extends AskedDeps {
  /** the task facade — slice rows, the open backlog, the settled writes */
  tasks: (call: StageCall) => TriageTasks;
  /** the open-backlog peer a slice bead duplicates, or undefined —
   *  bind {@link judgeDuplicates} (classify's dedup) */
  duplicateOf: (
    call: StageCall,
    item: TaskRow,
    peers: readonly TaskRow[]
  ) => MaybePromise<string | undefined>;
  /** the repo-relative paths a slice will touch (its `owns`) — a
   *  directory ends in `/` or is a plain prefix segment */
  paths: (call: StageCall, slice: InceptSlice) => MaybePromise<string[]>;
  /** the repo's open PRs and their files */
  openPrs: (call: StageCall) => MaybePromise<OpenPr[]>;
  /** the live claims (other sessions) that cover any of `paths` */
  claims: (call: StageCall, paths: readonly string[]) => MaybePromise<LiveClaim[]>;
  /** backlog peers offered to one dedup decide — default
   *  {@link DEFAULT_MAX_PEERS} */
  maxPeers?: number;
}

/** A slice bead that looks like a duplicate of open backlog work. */
export interface TriageDuplicate {
  slice: string;
  id: string;
  dupOf: string;
}

/** One overlap the conflict probe found. */
export interface ConflictHit {
  kind: 'pr' | 'claim';
  /** the PR link or the claimed resource */
  ref: string;
  holder?: string;
  bead?: string;
  /** the overlapping paths */
  paths: string[];
}

/** A `blocks` edge triage proposes — `from` waits on `to`. */
export interface ProposedEdge {
  from: string;
  to: string;
  rel: 'blocked';
}

export interface TriageConflict {
  slice: string;
  id: string;
  hits: ConflictHit[];
  proposed: ProposedEdge[];
}

/** A slice bead triage found closed — by a `link` answer or before. */
export interface ClosedSlice {
  key: string;
  id: string;
  dupOf?: string;
}

/** The journaled payload. `slices` is what develop fans out: the
 *  incept slices minus closed beads, `blocked_by` extended by the
 *  serialized edges. */
export interface TriagePayload {
  verdict: TriageVerdict;
  slices: InceptSlice[];
  closed: ClosedSlice[];
  duplicates: TriageDuplicate[];
  conflicts: TriageConflict[];
  decisions: AskedAnswer[];
  questions?: Question[];
  /** why a terminal abandon fired — no live work and no duplicate-linked
   *  foreign bead accounting for every closure */
  reason?: string;
  /** the settled-write failure a retry/abandon repair question parked on */
  settle_failure?: string;
}

export class TriageError extends Error {
  constructor(message: string) {
    super(`triage: ${message}`);
    this.name = 'TriageError';
  }
}

/** The duplicate question's id for a slice. */
export const duplicateQuestionId = (sliceKey: string): string => `dup-${sliceKey}`;
/** The conflict question's id for a slice. */
export const conflictQuestionId = (sliceKey: string): string => `conflict-${sliceKey}`;

/** Option ids — the customer's choices (§Interview case 4). */
const LINK = 'link';
const PROCEED = 'proceed';
const SERIALIZE = 'serialize';
const RECHECK = 'recheck';
const RETRY = 'retry';
const ABANDON_RUN = 'abandon';

/** The repair question a failed settled write parks on. The question id
 *  is stable within a run — every retry is a fresh customer/judge answer,
 *  never a silently reused one. */
export const TRIAGE_SETTLE_QUESTION = 'triage-settle-write';

/** The dep rel a `link` answer writes — bd's native `duplicates`. */
const DUPLICATES_REL = 'duplicates';
const BLOCKED_REL = 'blocked';

/** Fail-closed park when a settled write itself refuses — journaled by
 *  the runner with stderr/stdout detail, never an empty exit-1 crash. */
export const TRIAGE_SETTLE_FAILED = 'triage-settle-failed';

/** Incept's slice-key shape — label-safe, so it is id-safe here. */
const SLICE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(x => typeof x === 'string');

/** Classify's dedup as the `duplicateOf` seam. */
export const judgeDuplicates =
  (judge: JudgeFacade): TriageDeps['duplicateOf'] =>
  (_call, item, peers) =>
    judgeDuplicate(judge, item, peers);

// --- paths ---------------------------------------------------------------------

const trimDir = (p: string): string => (p.endsWith('/') ? p.slice(0, -1) : p);

/** `a` names `b` or a directory holding it — segment-aware, so
 *  `packages/cli` never covers `packages/cli2/x`. */
const covers = (a: string, b: string): boolean => {
  const dir = trimDir(a);
  return dir === trimDir(b) || b.startsWith(`${dir}/`);
};

/** Any path in `xs` overlaps any in `ys` — either side may be the
 *  directory. This is the claim-resource relation; spec ownership
 *  patterns use the stricter {@link ownedPathsOverlap} semantics. */
export const pathsOverlap = (xs: readonly string[], ys: readonly string[]): boolean =>
  xs.some(x => ys.some(y => covers(x, y) || covers(y, x)));

interface GlobMatch {
  path: string;
  pattern: string;
}

interface GlobSegmentMatch {
  value: string;
  pattern: string;
}

/** One path segment against one glob segment — `*` stays inside the
 *  segment, `?` is one character. A linear glob walk, never regex. */
function globSegmentMatch({ value, pattern }: GlobSegmentMatch): boolean {
  let valueIndex = 0;
  let patternIndex = 0;
  let star = -1;
  let retry = -1;
  while (valueIndex < value.length) {
    const current = pattern.charAt(patternIndex);
    if (current === '?' || current === value.charAt(valueIndex)) {
      valueIndex += 1;
      patternIndex += 1;
    } else if (current === '*') {
      star = patternIndex;
      retry = valueIndex;
      patternIndex += 1;
    } else if (star < 0) {
      return false;
    } else {
      patternIndex = star + 1;
      retry += 1;
      valueIndex = retry;
    }
  }
  while (pattern.charAt(patternIndex) === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

/** Match path segments against ownership pattern segments. `**` is the
 *  only cross-segment wildcard; a trailing `/` means the directory's
 *  whole subtree. Bare words such as `docs` are exact entries, never a
 *  recursive area-wide match. */
function globPartsMatch(path: readonly string[], pattern: readonly string[]): boolean {
  const memo = new Map<string, boolean>();
  const match = (pi: number, si: number): boolean => {
    const key = `${pi}:${si}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (pi === pattern.length) return si === path.length;
    const part = pattern.at(pi) ?? '';
    const result =
      part === '**'
        ? match(pi + 1, si) || (si < path.length && match(pi, si + 1))
        : si < path.length &&
          globSegmentMatch({ value: path.at(si) ?? '', pattern: part }) &&
          match(pi + 1, si + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/** The spec ownership matcher: exact entries stay exact, a trailing
 *  slash owns a directory tree, and glob segments keep their brotocol
 *  meaning. This is deliberately stricter than claim-prefix overlap —
 *  a generic `docs` or `documentation` scope cannot conflict with every
 *  unrelated file below that directory. */
function ownedPathMatch({ path, pattern }: GlobMatch): boolean {
  const normalized = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
  const parts = normalized.split('/');
  return globPartsMatch(path.split('/'), pattern.endsWith('/') ? [...parts, '**'] : parts);
}

/** Any ownership pathspec in `xs` covers any repo file in `ys`. */
export const ownedPathsOverlap = (xs: readonly string[], ys: readonly string[]): boolean =>
  xs.some(x => ys.some(y => ownedPathMatch({ path: y, pattern: x })));

/** Rooted: a leading `/` or `\`, or a drive letter (`C:`). */
const ROOTED_RE = /^(?:[/\\]|[A-Za-z]:)/;

/** A declared slice path → its repo-relative form, or why it is not
 *  one (absolute, drive-rooted, or climbing out of the repo). */
function pathIssue(p: unknown): string | undefined {
  if (!nonEmpty(p)) return 'a slice path must be a non-empty string';
  if (ROOTED_RE.test(p)) {
    return `slice path ${JSON.stringify(p)} is absolute`;
  }
  return p.split(/[\\/]/).includes('..')
    ? `slice path ${JSON.stringify(p)} leaves the repo`
    : undefined;
}

function checkedPaths(raw: unknown, key: string): string[] {
  if (!Array.isArray(raw)) throw new TriageError(`paths for ${key} must be an array`);
  const issue = raw.map(pathIssue).find(i => i !== undefined);
  if (issue !== undefined) throw new TriageError(issue);
  return (raw as string[]).map(p => (p.startsWith('./') ? p.slice(2) : p));
}

// --- the run's slices ------------------------------------------------------------

/** [holds?, issue] — the first failing check names the slice's flaw. */
const SLICE_CHECKS: readonly (readonly [(v: Record<string, unknown>) => boolean, string])[] = [
  [v => typeof v.key === 'string' && SLICE_KEY_RE.test(v.key), 'slice key is not label-safe'],
  [v => nonEmpty(v.id), 'slice needs its bead id'],
  [v => typeof v.title === 'string', 'slice needs a title'],
  [v => isStringArray(v.requirements), 'slice requirements must be strings'],
  [v => isStringArray(v.blocked_by), 'slice blocked_by must be bead ids'],
];

function sliceIssue(v: unknown): string | undefined {
  if (!isRecord(v)) return 'slice must be an object';
  return SLICE_CHECKS.find(([holds]) => !holds(v))?.[1];
}

/** The incept stage's planned slices — the stage-scoped payload, so
 *  triage's own flat `slices` never feeds back into its input. */
function slicesOf(call: StageCall): InceptSlice[] {
  const incept = call.ctx.incept;
  const raw = isRecord(incept) ? incept.slices : undefined;
  if (!Array.isArray(raw)) throw new TriageError('the run carries no incept slices');
  if (raw.length === 0) throw new TriageError('the run carries an empty incept slice list');
  const issue = raw.map(sliceIssue).find(i => i !== undefined);
  if (issue !== undefined) throw new TriageError(issue);
  return raw as InceptSlice[];
}

interface Cx {
  deps: TriageDeps;
  call: StageCall;
  store: TriageTasks;
  slices: InceptSlice[];
  /** the run's own work — its item, slice beads, and beads the intent
   *  explicitly ships; never a peer, never a conflict */
  own: ReadonlySet<string>;
  runLabel: string;
}

function ownBeads(call: StageCall, slices: readonly InceptSlice[]): Set<string> {
  const intent = typeof call.ctx.intent === 'string' ? call.ctx.intent : '';
  return new Set([
    ...slices.map(s => s.id),
    call.item,
    ...referencedBeadIds({ intent, item: call.item }),
  ]);
}

function contextOf(deps: TriageDeps, call: StageCall): Cx {
  if (!RUN_ID_RE.test(call.runId)) {
    throw new TriageError(`run id ${JSON.stringify(call.runId)} is not label-safe`);
  }
  const slices = slicesOf(call);
  const store = deps.tasks(call);
  const missing = slices.find(s => store.get(s.id) === undefined);
  if (missing !== undefined) {
    throw new TriageError(`slice ${missing.key} names bead ${missing.id}, which the store lacks`);
  }
  return {
    deps,
    call,
    store,
    slices,
    own: ownBeads(call, slices),
    runLabel: shipRunLabel(call.runId),
  };
}

const rowOf = (cx: Cx, id: string): TaskRow => {
  const row = cx.store.get(id);
  if (row === undefined) throw new TriageError(`bead ${id} left the store mid-triage`);
  return row;
};

const isClosed = (row: TaskRow): boolean => row.status === 'closed';

function maxPeersOf(deps: TriageDeps): number {
  const max = deps.maxPeers ?? DEFAULT_MAX_PEERS;
  if (!Number.isInteger(max) || max < 0) {
    throw new TriageError(`maxPeers must be a non-negative integer, got ${String(max)}`);
  }
  return max;
}

// --- probes --------------------------------------------------------------------

/** The open backlog a slice bead is compared against — classify's
 *  peer read, minus every bead this run planned. */
function peersOf(cx: Cx, item: TaskRow): TaskRow[] {
  const max = maxPeersOf(cx.deps);
  const limit = Math.max(DEFAULT_PEER_LIMIT, max);
  return backlogPeers(cx.store, item, limit, {
    excludeLabels: [cx.runLabel],
    excludeIds: [...cx.own],
  })
    .filter(p => !cx.own.has(p.id) && !(p.labels ?? []).includes(cx.runLabel))
    .slice(0, max);
}

async function duplicateFor(cx: Cx, s: InceptSlice): Promise<TriageDuplicate | undefined> {
  const item = rowOf(cx, s.id);
  const peers = peersOf(cx, item);
  if (peers.length === 0) return undefined;
  const dupOf = await cx.deps.duplicateOf(cx.call, item, peers);
  if (dupOf === undefined) return undefined;
  if (!peers.some(p => p.id === dupOf)) {
    throw new TriageError(`duplicateOf named ${dupOf}, which is not an offered peer`);
  }
  return { slice: s.key, id: s.id, dupOf };
}

/** A hit the slice already waits on, or one naming the run's own
 *  work, is no conflict. */
const foreign = (cx: Cx, s: InceptSlice, hit: ConflictHit): boolean =>
  hit.bead === undefined || (!cx.own.has(hit.bead) && !s.blocked_by.includes(hit.bead));

function prHits(prs: readonly OpenPr[], paths: readonly string[]): ConflictHit[] {
  return prs
    .map(pr => ({ pr, files: pr.files.filter(f => ownedPathsOverlap(paths, [f])) }))
    .filter(x => x.files.length > 0)
    .map(({ pr, files }) => ({
      kind: 'pr' as const,
      ref: pr.ref,
      ...(pr.bead === undefined ? {} : { bead: pr.bead }),
      paths: files,
    }));
}

function claimHit(claim: LiveClaim, paths: readonly string[]): ConflictHit {
  const literal = paths.filter(p => pathsOverlap([p], [claim.resource]));
  return {
    kind: 'claim',
    ref: claim.resource,
    holder: claim.holder,
    ...(claim.bead === undefined ? {} : { bead: claim.bead }),
    paths: literal.length > 0 ? literal : [...paths],
  };
}

/** One `blocks` edge per distinct bead the hits name. */
function proposedFor(s: InceptSlice, hits: readonly ConflictHit[]): ProposedEdge[] {
  const beads = [...new Set(hits.map(h => h.bead).filter((b): b is string => b !== undefined))];
  return beads.map(to => ({ from: s.id, to, rel: BLOCKED_REL }));
}

async function conflictFor(
  cx: Cx,
  s: InceptSlice,
  prs: readonly OpenPr[]
): Promise<TriageConflict | undefined> {
  const paths = checkedPaths(await cx.deps.paths(cx.call, s), s.key);
  if (paths.length === 0) return undefined;
  const claims = await cx.deps.claims(cx.call, paths);
  const hits = [...prHits(prs, paths), ...claims.map(c => claimHit(c, paths))].filter(h =>
    foreign(cx, s, h)
  );
  if (hits.length === 0) return undefined;
  return { slice: s.key, id: s.id, hits, proposed: proposedFor(s, hits) };
}

/** `probe` over `slices`, one provider call in flight at a time, in
 *  slice order — the promise chain makes the sequencing explicit. */
async function eachSlice<T>(
  slices: readonly InceptSlice[],
  probe: (s: InceptSlice) => Promise<T | undefined>
): Promise<T[]> {
  const out: T[] = [];
  await slices.reduce(async (previous, s) => {
    await previous;
    const found = await probe(s);
    if (found !== undefined) out.push(found);
  }, Promise.resolve());
  return out;
}

async function conflictsFor(cx: Cx, slices: readonly InceptSlice[]): Promise<TriageConflict[]> {
  if (slices.length === 0) return [];
  const prs = await cx.deps.openPrs(cx.call);
  return eachSlice(slices, s => conflictFor(cx, s, prs));
}

interface Findings {
  duplicates: TriageDuplicate[];
  conflicts: TriageConflict[];
}

async function probeAll(cx: Cx): Promise<Findings> {
  const live = cx.slices.filter(s => !isClosed(rowOf(cx, s.id)));
  const duplicates = await eachSlice(live, s => duplicateFor(cx, s));
  return { duplicates, conflicts: await conflictsFor(cx, live) };
}

// --- questions -----------------------------------------------------------------

const sliceById = (cx: Cx, id: string): InceptSlice | undefined => cx.slices.find(s => s.id === id);

function duplicateQuestion(cx: Cx, d: TriageDuplicate): Question {
  const peer = cx.store.get(d.dupOf);
  const title = sliceById(cx, d.id)?.title ?? '';
  return askQuestion({
    id: duplicateQuestionId(d.slice),
    stage: cx.call.stage.name,
    prompt: `Slice ${d.slice} (${d.id} "${title}") looks like a duplicate of open bead ${d.dupOf} "${peer?.title ?? ''}".`,
    options: [
      {
        id: LINK,
        label: `link and close ${d.id}`,
        consequence: `${d.id} is linked as a duplicate of ${d.dupOf} and closed; ${d.dupOf} carries the work`,
      },
      {
        id: PROCEED,
        label: 'proceed with both',
        consequence: `${d.id} stays in the run alongside ${d.dupOf}`,
      },
    ],
  });
}

const WAIT_OPTION = (c: TriageConflict) => {
  const beads = c.proposed.map(e => e.to).join(', ');
  return c.proposed.length > 0
    ? {
        id: SERIALIZE,
        label: `serialize — ${c.id} waits on ${beads}`,
        consequence: `adds the blocks edge ${c.id} → ${beads}; develop starts slice ${c.slice} once ${beads} closes`,
      }
    : {
        id: RECHECK,
        label: 'probe again',
        consequence: `triage re-runs the conflict probe for slice ${c.slice}; a still-overlapping slice is asked again`,
      };
};

function conflictQuestion(cx: Cx, c: TriageConflict): Question {
  const refs = c.hits.map(h => (h.holder === undefined ? h.ref : `${h.ref} (${h.holder})`));
  const paths = [...new Set(c.hits.flatMap(h => h.paths))];
  const wait = WAIT_OPTION(c);
  return askQuestion({
    id: conflictQuestionId(c.slice),
    stage: cx.call.stage.name,
    prompt: `Slice ${c.slice} (${c.id}) overlaps ${refs.join(', ')} on ${paths.join(', ')}.`,
    options: [
      wait,
      {
        id: PROCEED,
        label: 'develop in parallel',
        consequence: 'no edge; the overlap may surface as a merge conflict on one of the PRs',
      },
    ],
    ...(wait.id === SERIALIZE ? { default: SERIALIZE } : {}),
  });
}

function questionsFor(cx: Cx, f: Findings): Question[] {
  return [
    ...f.duplicates.map(d => duplicateQuestion(cx, d)),
    ...f.conflicts.map(c => conflictQuestion(cx, c)),
  ];
}

// --- the journaled round -----------------------------------------------------------

interface Round {
  findings: Findings;
  decisions: AskedAnswer[];
  questions: Question[];
  settleFailure?: string;
}

const isDuplicate = (v: unknown): v is TriageDuplicate =>
  isRecord(v) && nonEmpty(v.slice) && nonEmpty(v.id) && nonEmpty(v.dupOf);

const isEdge = (v: unknown): v is ProposedEdge =>
  isRecord(v) && nonEmpty(v.from) && nonEmpty(v.to) && v.rel === BLOCKED_REL;

const isConflict = (v: unknown): v is TriageConflict =>
  isRecord(v) &&
  nonEmpty(v.slice) &&
  nonEmpty(v.id) &&
  Array.isArray(v.hits) &&
  Array.isArray(v.proposed) &&
  v.proposed.every(isEdge);

function journaled<T>(raw: unknown, guard: (v: unknown) => v is T, what: string): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every(guard)) {
    throw new TriageError(`journaled ${what} are malformed`);
  }
  return raw;
}

/** Observation marker for one consumed decision. Observation rows
 *  never become lifecycle state; triage reads its own marker stream
 *  explicitly, so a settle-write failure resumes the consumed decisions
 *  instead of asking the customer to answer them again. */
const TRIAGE_DECISION_OBSERVE = 'triage-decision';

const isAskedAnswer = (v: unknown): v is AskedAnswer =>
  isRecord(v) &&
  nonEmpty(v.question) &&
  nonEmpty(v.option) &&
  nonEmpty(v.label) &&
  (v.decided_by === 'customer' || v.decided_by === 'judge') &&
  (v.model === undefined || typeof v.model === 'string') &&
  (v.confidence === undefined || typeof v.confidence === 'number');

function progressDecision(row: JournalRow): AskedAnswer {
  if (!isRecord(row.payload) || !isAskedAnswer(row.payload.decision)) {
    throw new TriageError(`journaled triage decision at seq ${row.seq} is malformed`);
  }
  return row.payload.decision;
}

/** A row belongs to this invocation's namespace — same rule the
 *  runner's `recordsOf` applies: a shared/injected journal may carry
 *  rows for other run ids AND items, and a foreign decision must never
 *  suppress this run's question or authorize its close/link writes. */
const ownRow = (call: StageCall, r: JournalRow): boolean =>
  r.run_id === call.runId && r.item === call.item;

/** Consumed decisions durable in this run's journal. Latest wins per
 *  question; duplicate markers are retries of the same idempotent write
 *  path, never independent decisions. */
function journaledDecisions(call: StageCall): AskedAnswer[] {
  const rows = call.journal
    .rows()
    .filter(
      r => r.observe === TRIAGE_DECISION_OBSERVE && r.stage === call.stage.name && ownRow(call, r)
    )
    .map(progressDecision);
  return [...new Map(rows.map(a => [a.question, a])).values()];
}

const mergeDecisions = (
  base: readonly AskedAnswer[],
  progress: readonly AskedAnswer[]
): AskedAnswer[] => [...new Map([...base, ...progress].map(a => [a.question, a])).values()];

/** This stage's own parked round — re-validated (a tampered payload
 *  fails loud). A settled (`clear`) prior is no round. */
function priorOf(call: StageCall): Round | undefined {
  const p = call.ctx[call.stage.name];
  if (!isRecord(p) || p.verdict === 'clear') return undefined;
  const questions = priorQuestions(p.questions);
  if (questions.length === 0) return undefined;
  return {
    questions,
    decisions: mergeDecisions(priorAnswers(p.decisions), journaledDecisions(call)),
    findings: {
      duplicates: journaled(p.duplicates, isDuplicate, 'duplicates'),
      conflicts: journaled(p.conflicts, isConflict, 'conflicts'),
    },
    ...(typeof p.settle_failure === 'string' ? { settleFailure: p.settle_failure } : {}),
  };
}

const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

const judgeState = (cx: Cx, f: Findings): Record<string, unknown> => ({
  slices: cx.slices.map(s => ({ key: s.key, id: s.id, title: s.title })),
  duplicates: f.duplicates,
  conflicts: f.conflicts,
});

/** The rechecked slices re-probed — a cleared overlap drops out, a
 *  standing one comes back as a fresh question. */
async function recheck(
  cx: Cx,
  f: Findings,
  rechecks: readonly AskedAnswer[]
): Promise<{ findings: Findings; questions: Question[] }> {
  if (rechecks.length === 0) return { findings: f, questions: [] };
  const keys = new Set(rechecks.map(a => a.question));
  const again = cx.slices.filter(s => keys.has(conflictQuestionId(s.key)));
  const fresh = await conflictsFor(cx, again);
  const kept = f.conflicts.filter(c => !keys.has(conflictQuestionId(c.slice)));
  return {
    findings: { duplicates: f.duplicates, conflicts: [...kept, ...fresh] },
    questions: fresh.map(c => conflictQuestion(cx, c)),
  };
}

interface ParkedRound {
  cx: Cx;
  findings: Findings;
  decisions: AskedAnswer[];
  questions: Question[];
  settleFailure?: string;
}

function parked(round: ParkedRound): EngineOutcome {
  const verdict: TriageVerdict =
    round.settleFailure !== undefined
      ? round.findings.duplicates.length > 0
        ? 'duplicate'
        : 'conflict'
      : round.questions.some(q => q.id.startsWith('dup-'))
        ? 'duplicate'
        : 'conflict';
  const payload: TriagePayload = {
    verdict,
    slices: round.cx.slices,
    closed: [],
    ...round.findings,
    decisions: round.decisions,
    questions: round.questions,
    ...(round.settleFailure === undefined ? {} : { settle_failure: round.settleFailure }),
  };
  return { verdict, payload };
}

/** Terminal abandon after a settle-write failure: a terminal outcome
 *  must not leave slice beads open — unfinished work would survive the
 *  run it belongs to. Every still-open slice closes (blockers first,
 *  the cancelled-work close), and the payload reports the closures it
 *  effected, not just the ones already closed. */
function settleAbandoned(
  cx: Cx,
  round: Round,
  decisions: AskedAnswer[],
  answer: AskedAnswer
): EngineOutcome {
  const detail = round.settleFailure ?? 'settled write failed';
  const reason = `run abandoned after a triage settle write failure — ship triage (${cx.call.runId})`;
  const open = cx.slices.filter(s => !isClosed(rowOf(cx, s.id)));
  const byId = new Map(open.map(s => [s.id, s]));
  for (const id of blockedCloseOrder(cx.store, [...byId.keys()])) {
    const s = byId.get(id);
    if (s === undefined) throw new TriageError(`close order named non-slice ${id}`);
    closeCancelling(cx, s.id, reason);
  }
  const payload: TriagePayload = {
    verdict: 'abandon',
    slices: [],
    closed: cx.slices.filter(s => isClosed(rowOf(cx, s.id))).map(s => ({ key: s.key, id: s.id })),
    ...round.findings,
    decisions: [...decisions, answer],
    reason: `${answer.decided_by} abandoned the run after a triage settle write failure`,
    settle_failure: detail,
  };
  return { verdict: 'abandon', payload };
}

async function settleRound(cx: Cx, round: Round): Promise<EngineOutcome> {
  const decided = new Set(round.decisions.map(a => a.question));
  const undecided = round.questions.filter(q => !decided.has(q.id));
  if (undecided.length === 0) return finish(cx, round.findings, round.decisions);
  const state = {
    ...judgeState(cx, round.findings),
    ...(round.settleFailure === undefined ? {} : { settle_failure: round.settleFailure }),
  };
  const res = await settleQuestions(cx.deps, cx.call, undecided, state);
  if (isAlert(res)) return res;
  const settle = res.answered.filter(a => a.question === TRIAGE_SETTLE_QUESTION);
  const answers = res.answered.filter(a => a.question !== TRIAGE_SETTLE_QUESTION);
  const abandon = settle.find(a => a.option === ABANDON_RUN);
  if (abandon !== undefined) {
    return settleAbandoned(cx, round, [...round.decisions, ...answers], abandon);
  }
  if (settle.some(a => a.option === RETRY)) {
    return finish(cx, round.findings, [...round.decisions, ...answers, ...settle]);
  }
  const rechecks = answers.filter(a => a.option === RECHECK);
  const decisions = [...round.decisions, ...answers.filter(a => a.option !== RECHECK)];
  const next = await recheck(cx, round.findings, rechecks);
  const open = [...res.open, ...next.questions];
  return open.length > 0
    ? parked({
        cx,
        findings: next.findings,
        decisions,
        questions: open,
        settleFailure: round.settleFailure,
      })
    : finish(cx, next.findings, decisions);
}

// --- the settled writes ------------------------------------------------------------

/** The edge `from → to` of `rel` is already in the store. */
function hasEdge(store: TriageTasks, from: string, to: string, rel: string): boolean {
  return store
    .deps([from], { rel, direction: 'down' })
    .some(e => e.issue_id === from && e.depends_on_id === to && e.type === rel);
}

function linkOnce(store: TriageTasks, from: string, to: string, rel: string): void {
  if (!hasEdge(store, from, to, rel)) store.link(from, to, rel);
}

/** Open beads still gating `id`'s close. A store without dep reads has
 *  no beads-style close gate either (the close-order contract), so it
 *  reads as ungated; a real dep-read failure stays loud. */
function openCloseBlockers(cx: Cx, id: string): string[] {
  let edges: TaskDepEdge[];
  try {
    edges = cx.store.deps<TaskDepEdge>([id], { rel: BLOCKED_REL, direction: 'down' });
  } catch (error) {
    if (depsUnsupported(error)) return [];
    throw error;
  }
  return edges
    .filter(e => e.issue_id === id && e.type === BLOCKED_REL)
    .map(e => e.depends_on_id)
    .filter(blocker => {
      const row = cx.store.get(blocker);
      return row !== undefined && !isClosed(row);
    });
}

/** Close a bead whose work is cancelled. BRO-21 structural choice:
 *  this close cancels work; it is not an attestation that the bead's
 *  own dependency chain completed. Beads documents --force for exactly
 *  that gate bypass, while graph surgery would rewrite planning
 *  evidence the run does not own. Use the backend's explicit force
 *  capability only when a surviving blocker gates the close; an
 *  ungated close stays ordinary. */
function closeCancelling(cx: Cx, id: string, reason: string): void {
  if (openCloseBlockers(cx, id).length > 0 && cx.store.forceClose !== undefined) {
    cx.store.forceClose(id, reason);
  } else {
    cx.store.close(id, reason);
  }
}

function closeDuplicate(cx: Cx, d: TriageDuplicate): void {
  linkOnce(cx.store, d.id, d.dupOf, DUPLICATES_REL);
  if (!isClosed(rowOf(cx, d.id))) {
    closeCancelling(cx, d.id, `duplicate of ${d.dupOf} — ship triage (${cx.call.runId})`);
  }
}

/** Each decision's finding — keyed by the question it answered. */
function chosen<T>(
  decisions: readonly AskedAnswer[],
  option: string,
  byQuestion: ReadonlyMap<string, T>
): T[] {
  return decisions
    .filter(a => a.option === option)
    .map(a => byQuestion.get(a.question))
    .filter((f): f is T => f !== undefined);
}

function settleQuestion(cx: Cx, detail: string): Question {
  return askQuestion({
    id: TRIAGE_SETTLE_QUESTION,
    stage: cx.call.stage.name,
    prompt: `A settled triage write failed — ${detail}. The decisions are journaled; no write is re-answered.`,
    options: [
      {
        id: RETRY,
        label: 'retry the settled writes',
        consequence: 'triage re-applies the journaled decisions after the task store is repaired',
      },
      {
        id: ABANDON_RUN,
        label: 'abandon the run',
        consequence:
          'the run settles terminal abandon; the already-written edges/closes stay journaled',
      },
    ],
  });
}

/** A settled-write refusal parks a repair question instead of the
 *  unresumable operator-domain alert round 12 hit. The detail rides the
 *  payload so the judge decides against the actual failure. */
const settleFailure = (
  cx: Cx,
  f: Findings,
  decisions: AskedAnswer[],
  error: unknown
): EngineOutcome => {
  const detail = `settled write failed: ${closeFailureDetail(error)}`;
  return parked({
    cx,
    findings: f,
    decisions,
    questions: [settleQuestion(cx, detail)],
    settleFailure: detail,
  });
};

/** The lifecycle intent this invocation is writing under. Direct engine
 *  embedders can invoke without the runner's intent row; a synthetic
 *  base keeps their observation row well-formed without becoming a
 *  lifecycle row itself. */
function observationBase(call: StageCall): JournalRow {
  const rows = call.journal.rows();
  const pending = rows
    .filter(
      r =>
        r.observe === undefined &&
        r.verdict === undefined &&
        r.alert === undefined &&
        r.stage === call.stage.name &&
        ownRow(call, r)
    )
    .at(-1);
  if (pending !== undefined) return pending;
  return {
    run_id: call.runId,
    item: call.item,
    seq: rows.reduce((max, r) => Math.max(max, r.seq), 0) + 1,
    stage: call.stage.name,
    intent: 'triage',
    attempt: call.attempt,
    formula_sha: rows.at(-1)?.formula_sha ?? '',
    ts: new Date().toISOString(),
  };
}

interface DecisionJournal {
  record(answer: AskedAnswer): void;
}

/** Per-decision write-ahead progress. Each consumed decision is
 *  journaled before the writes it authorizes; a crash anywhere in the
 *  write batch replays the decision and the read-back-idempotent write
 *  instead of asking the customer for an answer the run already consumed. */
function decisionJournal(call: StageCall): DecisionJournal {
  const recorded = new Set(journaledDecisions(call).map(a => a.question));
  return {
    record(answer: AskedAnswer): void {
      if (recorded.has(answer.question)) return;
      call.journal.append({
        ...observationBase(call),
        observe: TRIAGE_DECISION_OBSERVE,
        payload: { decision: answer },
        ts: new Date().toISOString(),
      });
      recorded.add(answer.question);
    },
  };
}

function closeLinkedDuplicates(cx: Cx, linked: readonly TriageDuplicate[]): void {
  const byId = new Map(linked.map(d => [d.id, d]));
  blockedCloseOrder(cx.store, [...byId.keys()]).forEach(id => {
    const d = byId.get(id);
    if (d === undefined) throw new TriageError(`close order named non-duplicate ${id}`);
    closeDuplicate(cx, d);
  });
}

function linkSerializeEdges(cx: Cx, picked: readonly TriageConflict[]): Map<string, string[]> {
  return new Map(
    picked.map((c): [string, string[]] => {
      if (!isClosed(rowOf(cx, c.id))) {
        c.proposed.forEach(e => {
          linkOnce(cx.store, e.from, e.to, e.rel);
        });
      }
      return [c.id, c.proposed.map(e => e.to)];
    })
  );
}

/** Apply the settled decisions; the slices develop fans out. Write
 *  failures park the explicit retry/abandon repair question — a backend
 *  refusal must never be the bare exit-1 crash the wake deterministically
 *  re-executes, nor the unresumable operator-domain alert round 12 hit. */
function finish(cx: Cx, f: Findings, decisions: AskedAnswer[]): EngineOutcome {
  const dups = new Map(f.duplicates.map(d => [duplicateQuestionId(d.slice), d]));
  const conflicts = new Map(f.conflicts.map(c => [conflictQuestionId(c.slice), c]));
  const linked = chosen(decisions, LINK, dups);
  const progress = decisionJournal(cx.call);
  let waits: Map<string, string[]>;
  try {
    // Repair answers authorize the retry but are not themselves settled
    // write decisions. Write-ahead journaling excludes them: a failed
    // retry must ask again, never consume its own stale retry forever.
    decisions
      .filter(a => a.question !== TRIAGE_SETTLE_QUESTION)
      .forEach(a => {
        progress.record(a);
      });
    closeLinkedDuplicates(cx, linked);
    waits = linkSerializeEdges(cx, chosen(decisions, SERIALIZE, conflicts));
  } catch (error) {
    return settleFailure(
      cx,
      f,
      decisions.filter(a => a.question !== TRIAGE_SETTLE_QUESTION),
      error
    );
  }
  const dupOf = new Map(linked.map(d => [d.id, d.dupOf]));
  const closed = cx.slices.filter(s => isClosed(rowOf(cx, s.id)));
  const remaining = cx.slices
    .filter(s => !closed.includes(s))
    .map(s => ({
      ...s,
      blocked_by: [...new Set([...s.blocked_by, ...(waits.get(s.id) ?? [])])],
    }));
  // `clear` means develop has work to fan out. `superseded` is reserved
  // for the case the settled duplicate answers account for every closure;
  // an externally closed slice is not proof a foreign bead carries its
  // work. An empty remainder with any unaccounted closure is terminal
  // no-work, never an empty clear and never a false superseded (R6/R10).
  const linkedIds = new Set(linked.map(d => d.id));
  const unaccounted = closed.filter(s => !linkedIds.has(s.id));
  const verdict: TriageVerdict =
    remaining.length > 0 ? 'clear' : unaccounted.length === 0 ? 'superseded' : 'abandon';
  const payload: TriagePayload = {
    verdict,
    slices: remaining,
    closed: closed.map(s => closedOf(s, dupOf.get(s.id))),
    ...f,
    decisions,
    ...(verdict === 'abandon'
      ? { reason: 'every slice is closed without a triage duplicate settle' }
      : {}),
  };
  return { verdict, payload };
}

const closedOf = (s: InceptSlice, dupOf: string | undefined): ClosedSlice =>
  dupOf === undefined ? { key: s.key, id: s.id } : { key: s.key, id: s.id, dupOf };

async function freshRound(cx: Cx): Promise<EngineOutcome> {
  const findings = await probeAll(cx);
  const decisions = journaledDecisions(cx.call);
  const decided = new Set(decisions.map(a => a.question));
  const questions = questionsFor(cx, findings).filter(q => !decided.has(q.id));
  if (questions.length === 0) return finish(cx, findings, decisions);
  if (cx.deps.delegate === undefined) return parked({ cx, findings, decisions, questions });
  return settleRound(cx, { findings, decisions, questions });
}

/**
 * The triage stage as an EngineHandler for the runner's `triage` slot.
 * A seam throw propagates (bounded re-fire); the re-fire is safe —
 * the probes only read, and the settled writes are read back first.
 *
 *   engines: { triage: triageStage(deps) }
 */
export function triageStage(deps: TriageDeps): EngineHandler {
  return {
    invoke: async (call: StageCall): Promise<EngineOutcome> => {
      const cx = contextOf(deps, call);
      const prior = priorOf(call);
      return prior === undefined ? freshRound(cx) : settleRound(cx, prior);
    },
  };
}
