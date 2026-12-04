/**
 * The ship molecule's production engine bindings (specs/BRO-21-ship.spec.md
 * R1, bead bro-l42lx.2): `interview`, `spec-author`, `incept`, `triage` and
 * `fanout` compose the merged library stages in @broject/pipeline with
 * this repo's seams. Nothing here re-implements a stage — every engine is
 * the library's, bound. A seam with no production surface refuses loudly
 * instead of faking a verdict (the pipeline-engines.ts boundary pattern).
 */
import {
  type JudgeFacade,
  type JudgeQuestion,
  loadConfig,
  type PrTarget,
  type ReviewFacade,
  reviewHost,
  type TaskStore,
} from '@broject/core';
import {
  type AcceptJudge,
  type AskedAnswer,
  type ChildOutcome,
  DOR_ELEMENTS,
  type DorElement,
  type DorRead,
  dorQuestionId,
  type EngineMap,
  type FanoutChild,
  fanoutStage,
  fileAnswerFeed,
  fileChannelRows,
  type InceptDeps,
  type InterviewAssessment,
  type InterviewInput,
  inceptStage,
  interviewStage,
  judgeDuplicate,
  type LiveClaim,
  type OpenPr,
  type PipelineFormula,
  type QuestionDelegate,
  type SpecDraft,
  type SpecDraftInput,
  type StageCall,
  specAuthorStage,
  triageStage,
} from '@broject/pipeline';
import { parseNativeSpec } from '@broject/spec';
import { developWorkspace } from './develop-workspace.ts';
import { inceptWorkspace } from './incept-workspace.ts';
import { specWorkspace } from './spec-engines.ts';

/** A seam the ship run reached that has no production surface yet. */
export class ShipSeamError extends Error {
  constructor(message: string) {
    super(`ship: ${message}`);
    this.name = 'ShipSeamError';
  }
}

/** The five ship-only engine slots this module binds. */
export const SHIP_ENGINE_SLOTS = [
  'interview',
  'spec-author',
  'incept',
  'triage',
  'fanout',
] as const;
export type ShipEngineSlot = (typeof SHIP_ENGINE_SLOTS)[number];

/** One text turn on a pooled agent — `bro fleet delegate --wait`. */
export type TextTurn = (prompt: string) => Promise<string>;

/** The claim ledger read triage's live-claim probe asks. */
export type ClaimRows = () => Promise<
  { resource: string; sid: string; leaseUntil: number | null }[]
>;

/** Drives one slice's child contract run to its outcome. */
export type DriveChild = (call: StageCall, child: FanoutChild) => Promise<ChildOutcome>;

export interface ShipEngineDeps {
  dir: string;
  store: TaskStore;
  judge: JudgeFacade;
  /** the standing-delegation judge — the accept gate's resolver */
  delegated: () => AcceptJudge;
  /** the agent turn spec-author drafts through */
  turn: TextTurn;
  /** the review host — open PRs + their files for triage */
  host: () => ReviewFacade;
  claims: ClaimRows;
  drive: DriveChild;
  /** `--max-slices` / `ship.maxSlices` — absent is unbounded */
  maxSlices?: number;
  now?: () => number;
}

// --- interview: the judge reads each DoR element off the intent ------------

const DOR_ASK = new Map<DorElement, string>([
  ['outcome', 'an observable outcome — what changes for its user once it ships'],
  ['acceptance', 'acceptance criteria a test or a probe can check'],
  ['scope', 'a bounded scope — what is in and what is out'],
]);
const askOf = (e: DorElement): string => DOR_ASK.get(e) ?? e;

const dorJudgeQuestion = (e: DorElement): JudgeQuestion => ({
  type: 'noul',
  instructions: `Probability that the intent (with the answers so far) states ${askOf(e)}.`,
});

function missingRead(e: DorElement): DorRead {
  return {
    status: 'missing',
    prompt: `The intent does not state ${askOf(e)}. How should ship proceed?`,
    options: [
      {
        id: 'as-written',
        label: 'Proceed with the intent as written',
        consequence: `the spec author infers the ${e} from the intent text`,
      },
      {
        id: 'decline',
        label: 'Decline the intent',
        consequence: 'the run closes; nothing is written',
      },
    ],
    default: 'as-written',
  };
}

const answerFor = (answers: readonly AskedAnswer[], e: DorElement): AskedAnswer | undefined =>
  answers.findLast(a => a.question === dorQuestionId(e));

/** `assess` over the run's judge: an answered element is the answer, a
 *  confidently-stated one is the intent, anything else is a question.
 *  A `decline` answer declines the intent. Judge outages propagate. */
type JudgeDecision = Awaited<ReturnType<JudgeFacade['decide']>>;

/** The assess gate — how confident a `noul` read must be to count as
 *  stated. One typed struct instead of a loose number argument. */
export interface AssessGate {
  threshold: number;
}
const DEFAULT_GATE: AssessGate = { threshold: 0.5 };

/** One assess pass's judged read — the input, the judge's decision (absent
 *  when every element was answered) and the gate it is held to. */
interface JudgedRead {
  input: InterviewInput;
  res: JudgeDecision | undefined;
  gate: AssessGate;
}

/** Did the judge read element `e` as confidently stated in the intent? */
function judgedStated(read: JudgedRead, e: DorElement): boolean {
  const { res, gate } = read;
  if (res === undefined || res.lowConfidence.includes(e)) return false;
  const j = new Map(Object.entries(res.answers)).get(e);
  return j?.type === 'noul' && j.noul >= gate.threshold;
}

/** One DoR element: the customer's answer, else the judged intent, else
 *  a question. */
function readElement(read: JudgedRead, e: DorElement): DorRead {
  const { input } = read;
  const a = answerFor(input.answers, e);
  if (a !== undefined) return { status: 'supplied', source: 'answer', value: a.label };
  return judgedStated(read, e)
    ? { status: 'supplied', source: 'intent', value: input.intent }
    : missingRead(e);
}

export function judgeAssess(judge: JudgeFacade, gate: AssessGate = DEFAULT_GATE) {
  return async (_call: StageCall, input: InterviewInput): Promise<InterviewAssessment> => {
    const declined = input.answers.find(
      a => a.question.startsWith('dor-') && a.option === 'decline'
    );
    if (declined !== undefined)
      return { verdict: 'declined', feedback: `declined at ${declined.question}` };
    const open = DOR_ELEMENTS.filter(e => answerFor(input.answers, e) === undefined);
    const questions = Object.fromEntries(open.map(e => [e, dorJudgeQuestion(e)]));
    const res =
      open.length === 0
        ? undefined
        : await judge.decide({ intent: input.intent, answers: input.answers }, questions);
    const read: JudgedRead = { input, res, gate };
    const dor = Object.fromEntries(DOR_ELEMENTS.map(e => [e, readElement(read, e)]));
    return { verdict: 'assessed', dor: dor as Record<DorElement, DorRead> };
  };
}

// --- spec-author: one agent turn drafts the spec as JSON -------------------

const DRAFT_KEYS = ['title', 'area', 'problem', 'design', 'verify'] as const;

export function draftPrompt(input: SpecDraftInput): string {
  return [
    `Draft BRO spec ${input.key} for this intent. Reply with ONE JSON object and nothing else:`,
    '{"title":string,"area":string,"owns":string[],"problem":string,"design":string,',
    ' "requirements":string[],"verify":string,"openPoints":string[]}',
    `Intent: ${input.intent}`,
    `Definition of ready: ${JSON.stringify(input.dor)}`,
    `Answers: ${JSON.stringify(input.answers)}`,
    input.findings.length > 0
      ? `Fix these lint findings from the last draft: ${JSON.stringify(input.findings)}`
      : '',
  ]
    .filter(l => l !== '')
    .join('\n');
}

const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(x => typeof x === 'string');

/** The one JSON object an agent reply carries; anything else throws. */
function replyObject(text: string): object {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start)
    throw new ShipSeamError('spec draft: the agent reply carries no JSON object');
  const raw: unknown = JSON.parse(text.slice(start, end + 1));
  if (typeof raw !== 'object' || raw === null) throw new ShipSeamError('spec draft: not an object');
  return raw;
}

/** The agent's reply → a {@link SpecDraft}; a malformed reply throws. */
export function parseDraft(text: string): SpecDraft {
  const raw = replyObject(text);
  const o = new Map(Object.entries(raw));
  const bad = [
    ...DRAFT_KEYS.filter(k => typeof o.get(k) !== 'string'),
    ...(['owns', 'requirements', 'openPoints'] as const).filter(k => !strings(o.get(k))),
  ];
  if (bad.length > 0) throw new ShipSeamError(`spec draft: malformed field(s) ${bad.join(', ')}`);
  return raw as SpecDraft;
}

/** No connector carries a PR-create surface, so the spec PR (slice 0)
 *  cannot be opened here — refuse loudly, never report a fake PR. */
function refusePublish(): never {
  throw new ShipSeamError(
    'spec PR publish: no review host exposes a PR-create surface yet — the spec is written ' +
      'and linted; open its PR from the ship/<key>-spec branch and wake the run'
  );
}

// --- triage: paths from the spec's owns, open PRs, live claims -------------

type SpecReader = Pick<InceptDeps, 'read'>;

async function specOwns(ws: SpecReader, call: StageCall): Promise<string[]> {
  const { key, path } = call.ctx;
  if (typeof key !== 'string') return [];
  const ref = typeof path === 'string' ? { key, path } : { key };
  const spec = await ws.read(call, ref);
  return parseNativeSpec(spec.text).owns;
}

/** How many host calls one fan-out keeps in flight — a validated
 *  positive integer, never a bare number. */
export type InFlightLimit = number & { readonly inFlightLimit: unique symbol };

/** A positive-integer in-flight bound; anything else fails loud. */
export function inFlightLimit(n: number): InFlightLimit {
  if (!Number.isInteger(n) || n < 1)
    throw new ShipSeamError(`in-flight limit must be a positive integer, got ${n}`);
  return n as InFlightLimit;
}

/** Per-PR file fetches triage keeps in flight — overlap without an
 *  unbounded fan-out against the host. */
export const PR_FILES_IN_FLIGHT = inFlightLimit(4);

/** One bounded fan-out: `fn` over `items`, at most `limit` in flight. */
export interface BoundedMap<T, R> {
  items: readonly T[];
  limit: InFlightLimit;
  fn: (item: T) => Promise<R>;
}

/**
 * Map `items` through `fn` in chunks of `limit`: a chunk's calls overlap,
 * chunks run in series (the promise chain makes the sequencing explicit).
 * Results keep the input order; a throw propagates.
 */
export function mapBounded<T, R>(run: BoundedMap<T, R>): Promise<R[]> {
  const { items, limit, fn } = run;
  const chunks = Array.from({ length: Math.ceil(items.length / limit) }, (_, i) =>
    items.slice(i * limit, (i + 1) * limit)
  );
  return chunks.reduce<Promise<R[]>>(async (previous, chunk) => {
    const done = await previous;
    const next = await Promise.all(chunk.map(item => fn(item)));
    return [...done, ...next];
  }, Promise.resolve([]));
}

/** The host's file lister — the async twin when it has one, so bounded
 *  fetches actually overlap; else the sync read. */
function prFilesOf(h: ReviewFacade): ((t: PrTarget) => Promise<string[]>) | undefined {
  if (h.prFilesAsync !== undefined) return h.prFilesAsync.bind(h);
  const sync = h.prFiles?.bind(h);
  return sync === undefined ? undefined : async t => sync(t);
}

export function hostOpenPrs(host: () => ReviewFacade, limit: InFlightLimit = PR_FILES_IN_FLIGHT) {
  return async (): Promise<OpenPr[]> => {
    const h = host();
    const repo = h.resolveRepo([]);
    const files = prFilesOf(h);
    if (h.openPrs === undefined || files === undefined) {
      throw new ShipSeamError('triage: the review host cannot list open PRs and their files');
    }
    return mapBounded({
      items: h.openPrs(repo),
      limit,
      fn: async p => ({ ref: h.prLink(repo, p.pr), files: await files({ repo, pr: p.pr }) }),
    });
  };
}

type ClaimRow = Awaited<ReturnType<ClaimRows>>[number];

/** One live-claim probe: the clock reading and the slice paths. */
interface ClaimProbe {
  at: number;
  paths: readonly string[];
}

/** The resource prefix with its trailing glob stars dropped — an index
 *  walk, linear in the length (an anchored `/\*+$/` backtracks
 *  quadratically over a long star run that does not end the string). */
function globPrefix(resource: string): string {
  let end = resource.length;
  while (end > 0 && resource.charCodeAt(end - 1) === 42 /* '*' */) end--;
  return resource.slice(0, end);
}

/** A claim row still leased at the probe time that covers a probed path. */
function liveCover(c: ClaimRow, probe: ClaimProbe): boolean {
  if (c.leaseUntil !== null && c.leaseUntil <= probe.at) return false;
  const r = globPrefix(c.resource);
  return probe.paths.some(p => p.startsWith(r) || r.startsWith(p));
}

export function liveClaims(rows: ClaimRows, now: () => number = Date.now) {
  return async (_call: StageCall, paths: readonly string[]): Promise<LiveClaim[]> => {
    const probe: ClaimProbe = { at: now(), paths };
    return (await rows())
      .filter(c => liveCover(c, probe))
      .map(c => ({ resource: c.resource, holder: c.sid }));
  };
}

// --- the bindings ------------------------------------------------------------

function asked(deps: Pick<ShipEngineDeps, 'dir' | 'delegated'>): {
  answers: ReturnType<typeof fileAnswerFeed>;
  delegate: QuestionDelegate;
} {
  const { dir, delegated } = deps;
  return {
    answers: fileAnswerFeed(dir),
    delegate: { resolve: delegated, channel: fileChannelRows(dir) },
  };
}

/** The ship-only slots of the production EngineMap. */
export function shipEngines(deps: ShipEngineDeps): Pick<EngineMap, ShipEngineSlot> {
  const { dir, store } = deps;
  const ask = asked(deps);
  const ws = developWorkspace(dir);
  const incept = inceptWorkspace(dir);
  return {
    interview: interviewStage({ ...ask, assess: judgeAssess(deps.judge) }),
    'spec-author': specAuthorStage({
      ...ask,
      ...specWorkspace(dir),
      draft: async (_call, input) => parseDraft(await deps.turn(draftPrompt(input))),
      publish: refusePublish,
    }),
    incept: inceptStage({
      ...ask,
      ...incept,
      ...(deps.maxSlices !== undefined ? { maxSlices: deps.maxSlices } : {}),
    }),
    triage: triageStage({
      ...ask,
      tasks: () => store,
      duplicateOf: (_call, item, peers) => judgeDuplicate(deps.judge, item, peers),
      paths: call => specOwns(incept, call),
      openPrs: hostOpenPrs(deps.host),
      claims: liveClaims(deps.claims, deps.now),
    }),
    fanout: fanoutStage({
      ...ask,
      drive: deps.drive,
      tasks: () => store,
      workOrder: ws.workOrder,
      compensation: () => store,
    }),
  };
}

/** The lazily-built review host the triage probe reads. */
export function lazyHost(dir: string): () => ReviewFacade {
  let rev: ReviewFacade | undefined;
  return () => {
    rev ??= reviewHost(dir, loadConfig(dir).connectors);
    return rev;
  };
}

/** The engine names a formula's stages bind — the acceptance probe. */
export const formulaEngines = (formula: PipelineFormula): string[] => [
  ...new Set(formula.stages.map(s => s.engine)),
];
