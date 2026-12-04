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

/** Did the judge read element `e` as confidently stated in the intent? */
function judgedStated(res: JudgeDecision | undefined, e: DorElement, threshold: number): boolean {
  if (res === undefined || res.lowConfidence.includes(e)) return false;
  const j = new Map(Object.entries(res.answers)).get(e);
  return j?.type === 'noul' && j.noul >= threshold;
}

/** One DoR element: the customer's answer, else the judged intent, else
 *  a question. */
function readElement(
  input: InterviewInput,
  res: JudgeDecision | undefined,
  e: DorElement,
  threshold: number
): DorRead {
  const a = answerFor(input.answers, e);
  if (a !== undefined) return { status: 'supplied', source: 'answer', value: a.label };
  return judgedStated(res, e, threshold)
    ? { status: 'supplied', source: 'intent', value: input.intent }
    : missingRead(e);
}

export function judgeAssess(judge: JudgeFacade, threshold = 0.5) {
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
    const dor = Object.fromEntries(
      DOR_ELEMENTS.map(e => [e, readElement(input, res, e, threshold)])
    );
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

async function specOwns(dir: string, call: StageCall): Promise<string[]> {
  const { key, path } = call.ctx;
  if (typeof key !== 'string') return [];
  const ref = typeof path === 'string' ? { key, path } : { key };
  const spec = await inceptWorkspace(dir).read(call, ref);
  return parseNativeSpec(spec.text).owns;
}

export function hostOpenPrs(host: () => ReviewFacade) {
  return (): OpenPr[] => {
    const h = host();
    const repo = h.resolveRepo([]);
    if (h.openPrs === undefined || h.prFiles === undefined) {
      throw new ShipSeamError('triage: the review host cannot list open PRs and their files');
    }
    const files = h.prFiles.bind(h);
    return h
      .openPrs(repo)
      .map(p => ({ ref: h.prLink(repo, p.pr), files: files({ repo, pr: p.pr }) }));
  };
}

const overlaps = (resource: string, path: string): boolean => {
  const r = resource.replace(/\*+$/, '');
  return path.startsWith(r) || r.startsWith(path);
};

export function liveClaims(rows: ClaimRows, now: () => number = Date.now) {
  return async (_call: StageCall, paths: readonly string[]): Promise<LiveClaim[]> => {
    const t = now();
    return (await rows())
      .filter(
        c => (c.leaseUntil === null || c.leaseUntil > t) && paths.some(p => overlaps(c.resource, p))
      )
      .map(c => ({ resource: c.resource, holder: c.sid }));
  };
}

// --- the bindings ------------------------------------------------------------

function asked(
  dir: string,
  delegated: () => AcceptJudge
): { answers: ReturnType<typeof fileAnswerFeed>; delegate: QuestionDelegate } {
  return {
    answers: fileAnswerFeed(dir),
    delegate: { resolve: delegated, channel: fileChannelRows(dir) },
  };
}

/** The ship-only slots of the production EngineMap. */
export function shipEngines(deps: ShipEngineDeps): Pick<EngineMap, ShipEngineSlot> {
  const { dir, store } = deps;
  const ask = asked(dir, deps.delegated);
  const ws = developWorkspace(dir);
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
      ...inceptWorkspace(dir),
      ...(deps.maxSlices !== undefined ? { maxSlices: deps.maxSlices } : {}),
    }),
    triage: triageStage({
      ...ask,
      tasks: () => store,
      duplicateOf: (_call, item, peers) => judgeDuplicate(deps.judge, item, peers),
      paths: call => specOwns(dir, call),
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
