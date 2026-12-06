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
  enrichSliceRow,
  repairSectionsOf,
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
  type JournalRow,
  JUDGE_OPTION,
  judgeDuplicate,
  type LiveClaim,
  OPEN_POINT_DISPOSITIONS,
  type OpenPoint,
  type OpenPointDisposition,
  type OpenPr,
  type PipelineFormula,
  type QuestionDelegate,
  type SpecDraft,
  type SpecDraftInput,
  type StageCall,
  specAuthorStage,
  testCommandOf,
  triageStage,
} from '@broject/pipeline';
import { parseNativeSpec } from '@broject/spec';
import { developWorkspace } from './develop-workspace.ts';
import { inceptWorkspace } from './incept-workspace.ts';
import { specWorkspace } from './spec-engines.ts';
import { publishSpecPr } from './ship-publish.ts';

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
  ['acceptance', 'an executable acceptance test command a verifier can run'],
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

export function draftPrompt(input: SpecDraftInput, validationFeedback?: string): string {
  return [
    `Draft BRO spec ${input.key} for this intent. Reply with ONE JSON object and nothing else:`,
    '{"title":string,"area":string,"owns":string[],"problem":string,"design":string,',
    ' "requirements":string[],"verify":string,',
    ' "openPoints":[{"id":string,"point":string,"disposition":"spike|implementer|customer",',
    '  "options":[{"id":string,"label":string,"consequence":string}],"default":string}]}',
    'verify is ONE string of prose (never a list); owns names the exact',
    'repo-relative files the change touches (or a directory with a trailing',
    'slash), never broad area labels such as "docs". Every open point is an object',
    'with its own id, point and disposition (never a bare string). A customer open',
    'point must carry at least two unique well-formed options and none may use the',
    'reserved id "judge"; when the customer does not have to decide, use implementer',
    'or spike instead. Requirements are acceptance facets of one change, not a',
    'work-breakdown structure; keep their count proportional to observable behavior,',
    'and never turn implementation steps into a serialized chain. Every requirement must be executable acceptance:',
    'include a backticked command after test: in the requirement text itself (example shape:',
    'test: `npm test -- ship`). If the intent or definition-of-ready names',
    'an executable acceptance command, carry it forward faithfully into',
    'the requirement(s) it proves, with shell control syntax made explicit as',
    'sh -c; never drop it into only the verify prose.',
    validationFeedback !== undefined
      ? `The previous draft failed validation: ${validationFeedback}. Correct exactly the malformed field(s) and return one corrected JSON object.`
      : '',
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

const nonEmptyText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** `verify` — the model writes one prose string or a list of steps; both
 *  are the same content, so the list joins into one text (bro-l42lx.6:
 *  the natural shape must not kill the run). Anything else is no verify
 *  text at all. */
function normalizeVerify(v: unknown): string | undefined {
  const text = typeof v === 'string' ? v : strings(v) ? v.join('\n') : undefined;
  return text !== undefined && text.trim() !== '' ? text : undefined;
}

const DISPOSITION_SET: ReadonlySet<string> = new Set(OPEN_POINT_DISPOSITIONS);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The point's disposition — absent defaults to the implementer (a point
 *  the draft can resolve itself); an unknown name is no disposition. */
function dispositionOf(raw: unknown): OpenPointDisposition | undefined {
  const d = raw ?? 'implementer';
  if (typeof d !== 'string' || !DISPOSITION_SET.has(d)) return undefined;
  return d as OpenPointDisposition;
}

/** One question option the customer picks between — the shape
 *  `askQuestion` requires of every entry downstream. */
const isQuestionOption = (v: unknown): v is NonNullable<OpenPoint['options']>[number] => {
  if (!isRecord(v)) return false;
  return (
    nonEmptyText(Object.getOwnPropertyDescriptor(v, 'id')?.value) &&
    nonEmptyText(Object.getOwnPropertyDescriptor(v, 'label')?.value) &&
    nonEmptyText(Object.getOwnPropertyDescriptor(v, 'consequence')?.value)
  );
};

/** A customer point's options must survive the stage's own contract:
 *  `checkDraft` requires the array, `askQuestion` requires every entry
 *  well-formed, at least two of them, unique ids, none the reserved
 *  judge id. Anything less is a draft that parses here and dies in the
 *  stage — so the seam rejects it instead (bro kody finding). */
const isCustomerOptions = (v: unknown): v is NonNullable<OpenPoint['options']> => {
  if (!Array.isArray(v)) return false;
  if (v.length < 2) return false;
  if (!v.every(isQuestionOption)) return false;
  const ids = v.map(o => o.id);
  if (ids.includes(JUDGE_OPTION)) return false;
  return new Set(ids).size === ids.length;
};

/** Customer options are valid only when their default, when present,
 *  names one of them — exactly what `askQuestion` enforces downstream. */
function customerOptions(
  options: unknown,
  fallback: unknown
): options is NonNullable<OpenPoint['options']> {
  return (
    isCustomerOptions(options) &&
    (fallback === undefined || options.some(option => option.id === fallback))
  );
}

/** Free-tier draft models uppercase the canonical op-n id — and
 *  `OP-1` is exactly the spec scanner's KEY-N reference shape, so one
 *  uppercased id reads as a dangling spec reference downstream
 *  (bro-foj9d). The seam folds the model's casing back to canonical;
 *  any other id passes through untouched. */
function canonicalOpenPointId(id: string): string {
  return id.startsWith('OP-') ? `op-${id.slice(3)}` : id;
}

/** An object-shaped open point: id/point/disposition, with optional
 *  options/default carried through. Missing id/disposition are
 *  manufactured; a missing point text or unknown disposition is
 *  genuinely malformed — `undefined`. A customer point without valid
 *  options is malformed too: the stage's question contract cannot
 *  complete it, so passing it through would only move the failure
 *  past the retry. Implementer/spike points stay lenient — nothing
 *  downstream reads their options. */
function objectOpenPoint(p: Record<string, unknown>, fallbackId: string): OpenPoint | undefined {
  const o = new Map(Object.entries(p));
  const text = o.get('point');
  const disposition = dispositionOf(o.get('disposition'));
  if (!nonEmptyText(text) || disposition === undefined) return undefined;
  const id = o.get('id');
  const point: OpenPoint = {
    id: nonEmptyText(id) ? canonicalOpenPointId(id) : fallbackId,
    point: text,
    disposition,
  };
  const options = o.get('options');
  const fallback = o.get('default');
  if (disposition === 'customer') {
    if (!customerOptions(options, fallback)) return undefined;
    point.options = options;
  } else if (Array.isArray(options)) {
    point.options = options as OpenPoint['options'];
  }
  if (nonEmptyText(fallback)) point.default = fallback;
  return point;
}

/** One open point — a bare string is a point the implementer resolves
 *  (the model's natural shape); an object normalizes field by field. */
function normalizeOpenPoint(p: unknown, index: number): OpenPoint | undefined {
  const fallbackId = `op-${index + 1}`;
  if (nonEmptyText(p)) return { id: fallbackId, point: p, disposition: 'implementer' };
  return isRecord(p) ? objectOpenPoint(p, fallbackId) : undefined;
}

/** `openPoints` — absent means the draft raises no open points; a list
 *  normalizes entry by entry. One malformed entry malformed the field. */
function normalizeOpenPoints(v: unknown): OpenPoint[] | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return undefined;
  const points = v.map((p, i) => normalizeOpenPoint(p, i));
  return points.every((p): p is OpenPoint => p !== undefined) ? points : undefined;
}

/** The agent's reply → a {@link SpecDraft}. The LLM cannot be trusted
 *  with exact schema shapes, so the seam normalizes the model-natural
 *  variants (verify-as-list, openPoints-as-strings) into the canonical
 *  contract; a reply with no well-intentioned reading still throws. */
export function parseDraft(text: string): SpecDraft {
  const raw = replyObject(text);
  const o = new Map(Object.entries(raw));
  const verify = normalizeVerify(o.get('verify'));
  const openPoints = normalizeOpenPoints(o.get('openPoints'));
  const requirements = carryVerifyCommand(o.get('requirements'), verify);
  const bad = draftIssues(o, verify, openPoints, requirements);
  if (bad.length > 0) throw new ShipSeamError(`spec draft: malformed field(s) ${bad.join(', ')}`);
  return { ...(raw as object), requirements, verify, openPoints } as SpecDraft;
}

/** A conservative executable command read from verify prose. The preferred
 *  form is the canonical backticked `test:` span; `Run: <cmd>` is accepted
 *  because spec authors naturally render the verify section that way. Prose
 *  is never guessed into a command. */
export function verifyCommandOf(verify: string | undefined): string | undefined {
  if (verify === undefined) return undefined;
  const direct = testCommandOf(verify);
  if (direct !== undefined) return direct;
  const lines = verify
    .split('\n')
    .map(l => l.trim())
    .map(runCommandLineOf)
    .filter((c): c is string => c !== undefined);
  const distinct = [...new Set(lines)];
  // zero lines is prose-only verify; two or more DISTINCT commands are an
  // ambiguous mapping no honest carry can resolve — nothing is guessed,
  // the draft must name each requirement's own test command instead.
  return distinct.length === 1 ? distinct[0] : undefined;
}

/** The prose prefixes a verify command line may carry, longest first so
 *  the scan never reads `run:` inside a longer prefix. */
const RUN_PREFIXES = ['command:', 'run:'] as const;

/** A trailing sentence period is prose punctuation, not part of the
 *  command. */
const stripSentencePeriod = (text: string): string =>
  text.endsWith('.') ? text.slice(0, -1) : text;

/** The command a `Run:`/`Command:` prose line names — string scanning,
 *  never regex validation. The prefix must be followed by whitespace:
 *  `run:xyz` is prose, not a command line. */
function runCommandLineOf(line: string): string | undefined {
  const lower = line.toLowerCase();
  const prefix = RUN_PREFIXES.find(p => lower.startsWith(p));
  if (prefix === undefined) return undefined;
  const rest = line.slice(prefix.length);
  if (!rest.startsWith(' ') && !rest.startsWith('\t')) return undefined;
  const command = stripSentencePeriod(rest.trim());
  return command === '' ? undefined : command;
}

/** Shell control syntax — the tokens that make a command line a shell
 *  program rather than one argv. Detection is a plain substring scan with
 *  no whitespace requirement (`a&&b` is still shell syntax), and a false
 *  positive is harmless: `sh -c` runs a simple command exactly as written. */
const SHELL_TOKENS = ['&&', '||', ';', '|', '<', '>'] as const;

const hasShellSyntax = (command: string): boolean =>
  SHELL_TOKENS.some(token => command.includes(token));

/** The POSIX single-quote escape sequence: close the quote, emit an
 *  escaped quote, reopen — the one safe apostrophe shape inside single
 *  quotes. Hoisted so the escaping is a named constant, never an inline
 *  nested literal (and never a template-escape artifact — `'\''` written
 *  inline in a template literal silently loses its backslash). */
const ESCAPED_APOSTROPHE = "'\\''";

/** POSIX single-quote one shell word. */
function shellQuote(text: string): string {
  const body = text.replaceAll("'", ESCAPED_APOSTROPHE);
  return `'${body}'`;
}

/** Make a verify-prose command executable by the runner's no-shell argv
 *  contract. Simple commands stay verbatim; shell control syntax is wrapped
 *  explicitly as `sh -c ...` rather than reinterpreted or silently broken. */
export function executableVerifyCommand(command: string): string {
  return hasShellSyntax(command) ? `sh -c ${shellQuote(command)}` : command;
}

/** Carry the spec's declared executable verify command into the ONE
 *  requirement row that dropped it (bro-l42lx.18). This is not synthesis:
 *  the command comes from the draft's own verify contract — and it is only
 *  honest evidence when the mapping is unambiguous. With several prose-only
 *  rows one command cannot prove them each, so nothing is carried: the rows
 *  stay testless, the draft stays malformed, and the feedback turn must
 *  author each row's own honest test command. Rows with their own test
 *  command stay verbatim regardless. */
function carryVerifyCommand(requirements: unknown, verify: string | undefined): unknown {
  if (!strings(requirements)) return requirements;
  const command = verifyCommandOf(verify);
  if (command === undefined) return requirements;
  const proseOnly = requirements.filter(r => testCommandOf(r) === undefined);
  if (proseOnly.length !== 1) return requirements;
  return requirements.map(r =>
    testCommandOf(r) === undefined ? `${r} test: \`${executableVerifyCommand(command)}\`` : r
  );
}

/** Requirements are the develop loop's executable acceptance contract
 *  (bro-l42lx.18): every row must carry its own runnable `test:` command.
 *  Verify executes exactly this shape; prose-only acceptance is malformed,
 *  not merely weak. */
function executableRequirements(v: unknown): v is string[] {
  return strings(v) && v.length > 0 && v.every(r => testCommandOf(r) !== undefined);
}

/** The malformed draft fields — a data-driven check per field, never a
 *  hand-rolled conditional chain. */
function draftIssues(
  o: Map<string, unknown>,
  verify: string | undefined,
  openPoints: OpenPoint[] | undefined,
  requirements: unknown
): string[] {
  const checks: readonly (readonly [string, boolean])[] = [
    ...DRAFT_KEYS.filter(k => k !== 'verify').map(k => [k, nonEmptyText(o.get(k))] as const),
    ['owns', strings(o.get('owns'))],
    ['requirements', executableRequirements(requirements)],
    ['verify', verify !== undefined],
    ['openPoints', openPoints !== undefined],
  ];
  return checks.filter(([, ok]) => !ok).map(([k]) => k);
}

/** What one model turn left in the pipeline journal — the raw reply
 *  first, then the validation detail when the draft cannot parse. The
 *  entry rides an observation copy of the in-flight intent row: same
 *  seq for correlation, `observe` marking it diagnostic-only so journal
 *  reconstruction and resume semantics never change. */
export interface SpecDraftJournalEntry {
  turn: number;
  raw: string;
  error?: string;
}

type SpecDraftJournalRow = JournalRow & { spec_draft: SpecDraftJournalEntry };

/** The spec stage's in-flight draft intent — the row the runner appended
 *  immediately before invoking the engine. Its absence means the engine
 *  was invoked outside the runner contract: fail loud, never drop the
 *  observability the production seam promises. */
function draftIntentRow(call: StageCall): JournalRow | undefined {
  return call.journal
    .rows()
    .findLast(
      row =>
        row.run_id === call.runId &&
        row.item === call.item &&
        row.stage === call.stage.name &&
        row.intent === 'draft' &&
        row.observe === undefined &&
        row.attempt === call.attempt &&
        row.verdict === undefined &&
        row.alert === undefined
    );
}

/** Journal one raw model reply before validation can throw. The copy
 *  keeps every required journal field of the pending intent while
 *  `observe` keeps it out of lifecycle reconstruction; the raw rows
 *  remain in the JSONL for diagnosis. */
export function journalSpecDraft(call: StageCall, entry: SpecDraftJournalEntry): void {
  const intent = draftIntentRow(call);
  if (intent === undefined) {
    throw new ShipSeamError('spec draft journal: no in-flight draft intent row');
  }
  const row: SpecDraftJournalRow = {
    ...intent,
    observe: 'spec-draft',
    spec_draft: entry,
    ts: new Date().toISOString(),
  };
  call.journal.append(row);
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Retry budget after the first malformed reply — feedback-bearing turns,
 *  not the runner's identical wake-retry. */
export const SPEC_DRAFT_MAX_RETRIES = 2;

interface DraftTurnState {
  call: StageCall;
  input: SpecDraftInput;
  turn: TextTurn;
  turnNo: number;
  feedback?: string;
}

/** One bounded feedback turn. Recursion depth is SPEC_DRAFT_MAX_RETRIES + 1
 *  at most; the invariant is structural rather than a defensive post-loop
 *  throw the type checker cannot prove unreachable. */
async function draftSpecTurn(state: DraftTurnState): Promise<SpecDraft> {
  const raw = await state.turn(draftPrompt(state.input, state.feedback));
  journalSpecDraft(state.call, { turn: state.turnNo, raw });
  try {
    return parseDraft(raw);
  } catch (error) {
    const detail = errorText(error);
    journalSpecDraft(state.call, { turn: state.turnNo, raw, error: detail });
    if (state.turnNo > SPEC_DRAFT_MAX_RETRIES) {
      throw new ShipSeamError(
        `spec draft failed after ${state.turnNo} feedback-bounded turn(s): ${detail}`
      );
    }
    return draftSpecTurn({ ...state, turnNo: state.turnNo + 1, feedback: detail });
  }
}

/** Draft through the agent turn with bounded correction feedback. Every
 *  raw reply is journaled before validation; a malformed reply retries
 *  with the exact validation error in the prompt, and only exhaustion
 *  fails loud. */
export function draftSpecWithFeedback(
  call: StageCall,
  input: SpecDraftInput,
  turn: TextTurn
): Promise<SpecDraft> {
  return draftSpecTurn({ call, input, turn, turnNo: 1 });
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

/** The fanout repair seam (specs/BRO-21-ship.spec.md §Failure and
 *  compensation — develop, slice stopped): re-derives the slice's
 *  TaskSpec sections from the spec text through incept's own
 *  derivation and appends the absent ones onto the slice bead — the
 *  journaled repair a wake after an incept-contract fix performs
 *  before any abandon can be asked. A bead the store no longer knows
 *  or a spec that dropped the slice fails loud: repair cannot invent
 *  what the spec does not carry. */
export function fanoutRepair(
  ws: Pick<InceptDeps, 'read' | 'tasks'>
): NonNullable<Parameters<typeof fanoutStage>[0]['repair']> {
  return async (call, slice) => {
    const { key, path } = call.ctx;
    if (typeof key !== 'string') {
      throw new ShipSeamError('fanout repair: the run carries no spec KEY-N');
    }
    const ref = typeof path === 'string' ? { key, path } : { key };
    const spec = await ws.read(call, ref);
    const sections = repairSectionsOf({ key, path: spec.path, text: spec.text, slice: slice.key });
    const store = ws.tasks(call);
    const row = store.get(slice.id);
    if (row === undefined) {
      throw new ShipSeamError(`fanout repair: slice bead ${slice.id} is not a known bead`);
    }
    return { appended: enrichSliceRow(store, row, sections) };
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
      draft: (stageCall, input) => draftSpecWithFeedback(stageCall, input, deps.turn),
      // resolve the host inside the publish call — building the engine map
      // must not probe connector configuration for a stage the run may never reach
      publish: (stageCall, specPr) => publishSpecPr(dir, deps.host())(stageCall, specPr),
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
      repair: fanoutRepair(incept),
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
