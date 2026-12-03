/**
 * The ship question contract (specs/BRO-21-ship.spec.md §Interview
 * contract, R2/R3). Every question a stage asks its customer is
 * journaled and delivered through the existing customer channel in
 * one shape:
 *
 *   { id, stage, prompt, options: [{ id, label, consequence }],
 *     default?, judge: { offered: true } }
 *
 * - The `judge` option is ALWAYS offered: authors write a
 *   {@link QuestionDraft} and {@link askQuestion} appends the
 *   "let the judge decide" option — an author cannot omit it, and
 *   {@link validateQuestion} rejects any question that lacks it.
 * - Delegation is an explicit, requester-authorized `decide()`: a
 *   `choice` over the OTHER options plus the stage payload. Because
 *   it is explicit, `judge.mode` (which gates AMBIENT consumers)
 *   does not apply. The answer is honored only at/above the
 *   `judge.confidence` threshold; low confidence, an abstention, or
 *   an unconfigured/unreachable judge hands the question back to the
 *   customer marked `judge-abstained`/`judge-unavailable` — never a
 *   silent default.
 *
 * Stage-agnostic on purpose: interview, spec-author, incept and
 * triage (later slices) author drafts; accept's delegated sign-off is
 * the first consumer.
 */
import {
  type DecideResult,
  type JudgeFacade,
  type JudgeQuestion,
  JudgeUnavailable,
} from '@broject/core';

/** The reserved option id the core appends to every question. */
export const JUDGE_OPTION = 'judge';
/** The appended option's label — what the customer reads. */
export const JUDGE_OPTION_LABEL = 'let the judge decide';
const JUDGE_OPTION_CONSEQUENCE =
  'the judge picks one of the other options; below judge.confidence the question comes back to you';

export interface QuestionOption {
  id: string;
  label: string;
  /** what picking this option does — the customer decides on it */
  consequence: string;
}

/** What a question's author writes — no judge option, no marker:
 *  the core owns both. */
export interface QuestionDraft {
  id: string;
  /** the asking stage — routes the answer back */
  stage: string;
  prompt: string;
  options: QuestionOption[];
  /** an author option id the customer may confirm — never `judge` */
  default?: string;
}

/** Why a question came back to the customer. */
export type QuestionReturn = 'judge-abstained' | 'judge-unavailable';

/** The journaled question — a draft plus the core-appended judge
 *  option and marker; `returned` is set when a delegation handed it
 *  back. */
export interface Question extends QuestionDraft {
  judge: { offered: true };
  returned?: { marker: QuestionReturn; detail: string };
}

/** A question that fails the schema — `issues` lists every rule it
 *  broke, so the author fixes them in one pass. */
export class QuestionSchemaError extends Error {
  override name = 'QuestionSchemaError';
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`question schema: ${issues.join('; ')}`);
    this.issues = issues;
  }
}

const RETURN_MARKERS: ReadonlySet<string> = new Set<QuestionReturn>([
  'judge-abstained',
  'judge-unavailable',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** One schema rule — the issues it finds on a raw record. */
type Rule = (raw: Record<string, unknown>) => string[];

const textField =
  (name: 'id' | 'stage' | 'prompt'): Rule =>
  raw =>
    nonEmpty(raw[name]) ? [] : [`${name} must be a non-empty string`];

const optionIssues = (o: unknown, i: number): string[] => {
  if (!isRecord(o)) {
    return [`options[${i}] must be a record`];
  }
  const fields = ['id', 'label', 'consequence'] as const;
  return fields
    .filter(f => !nonEmpty(o[f]))
    .map(f => `options[${i}].${f} must be a non-empty string`);
};

const optionIds = (raw: Record<string, unknown>): string[] =>
  Array.isArray(raw.options)
    ? raw.options.map(o => (isRecord(o) && typeof o.id === 'string' ? o.id : ''))
    : [];

/** Every option well-formed, ids unique. */
const optionsWellFormed: Rule = raw => {
  if (!Array.isArray(raw.options)) {
    return ['options must be an array'];
  }
  // Array.from visits every index — flatMap would skip a sparse hole,
  // which JSON then journals as null and fails on read-back
  const issues = Array.from(raw.options, (o: unknown, i) => optionIssues(o, i)).flat();
  const ids = optionIds(raw);
  const dup = ids.find((id, i) => id !== '' && ids.indexOf(id) !== i);
  return dup === undefined ? issues : [...issues, `option id ${JSON.stringify(dup)} is not unique`];
};

/** At least two options besides the judge — the judge's choice (and
 *  the customer's) needs alternatives. */
const authorOptionsCount: Rule = raw =>
  optionIds(raw).filter(id => id !== JUDGE_OPTION).length >= 2
    ? []
    : ['a question needs at least two options besides the judge option'];

/** `default` names an author option — never the judge, never nothing. */
const defaultNamesOption: Rule = raw => {
  if (raw.default === undefined) {
    return [];
  }
  if (raw.default === JUDGE_OPTION) {
    return ['default must not be the judge option — delegation is never silent'];
  }
  return optionIds(raw).includes(raw.default as string)
    ? []
    : [`default ${JSON.stringify(raw.default)} names no option`];
};

/** The option the core appends — its id, label and consequence are
 *  all core-owned, so a journaled question cannot carry a look-alike. */
const JUDGE_OPTION_RECORD: Readonly<QuestionOption> = {
  id: JUDGE_OPTION,
  label: JUDGE_OPTION_LABEL,
  consequence: JUDGE_OPTION_CONSEQUENCE,
};

/** The closing option is the core's own judge option, field for
 *  field — the right id under a rewritten label or consequence would
 *  let a journaled question impersonate the appended option. */
const isCoreJudgeOption = (o: unknown): boolean =>
  isRecord(o) &&
  o.id === JUDGE_OPTION_RECORD.id &&
  o.label === JUDGE_OPTION_RECORD.label &&
  o.consequence === JUDGE_OPTION_RECORD.consequence;

/** The core-appended judge: the marker AND the option, last. */
const judgeOffered: Rule = raw => {
  const issues: string[] = [];
  if (!isRecord(raw.judge) || raw.judge.offered !== true) {
    issues.push('judge must be { offered: true } — the judge option is always offered');
  }
  if (optionIds(raw).at(-1) !== JUDGE_OPTION) {
    issues.push(`the judge option (id ${JSON.stringify(JUDGE_OPTION)}) must close the options`);
  } else if (Array.isArray(raw.options) && !isCoreJudgeOption(raw.options.at(-1))) {
    issues.push(
      `the judge option must carry the core's label and consequence — ` +
        `${JSON.stringify(JUDGE_OPTION_LABEL)}, never an author rewrite`
    );
  }
  return issues;
};

const returnedWellFormed: Rule = raw => {
  const r = raw.returned;
  if (r === undefined) {
    return [];
  }
  return isRecord(r) && RETURN_MARKERS.has(r.marker as string) && typeof r.detail === 'string'
    ? []
    : ['returned must be { marker: judge-abstained|judge-unavailable, detail }'];
};

/** The judge option id is the core's — an author option using it
 *  would let a draft pre-empt (or impersonate) the appended one. */
const judgeReserved: Rule = raw =>
  optionIds(raw).includes(JUDGE_OPTION)
    ? [`option id ${JSON.stringify(JUDGE_OPTION)} is reserved — the core appends it`]
    : [];

const DRAFT_RULES: readonly Rule[] = [
  textField('id'),
  textField('stage'),
  textField('prompt'),
  optionsWellFormed,
  judgeReserved,
  authorOptionsCount,
  defaultNamesOption,
];

const QUESTION_RULES: readonly Rule[] = [
  textField('id'),
  textField('stage'),
  textField('prompt'),
  optionsWellFormed,
  authorOptionsCount,
  defaultNamesOption,
  judgeOffered,
  returnedWellFormed,
];

const issuesBy = (rules: readonly Rule[], raw: unknown): string[] =>
  isRecord(raw) ? rules.flatMap(rule => rule(raw)) : ['a question must be a record'];

/** Every rule a raw journaled question breaks — [] when it holds. */
export const questionIssues = (raw: unknown): string[] => issuesBy(QUESTION_RULES, raw);

/** A raw (journaled, channel-delivered) question → the typed
 *  {@link Question}; throws {@link QuestionSchemaError} on any
 *  issue — notably a question without the judge option (R2). */
export function validateQuestion(raw: unknown): Question {
  const issues = questionIssues(raw);
  if (issues.length > 0) {
    throw new QuestionSchemaError(issues);
  }
  return raw as Question;
}

/** An author's draft → the journaled question: the core appends the
 *  judge option and marker. A malformed draft (or one claiming the
 *  reserved `judge` id) fails loud. */
export function askQuestion(draft: QuestionDraft): Question {
  const issues = issuesBy(DRAFT_RULES, draft);
  if (issues.length > 0) {
    throw new QuestionSchemaError(issues);
  }
  return validateQuestion({
    ...draft,
    options: [...draft.options, { ...JUDGE_OPTION_RECORD }],
    judge: { offered: true },
  });
}

const authorOptions = (q: Question): QuestionOption[] =>
  q.options.filter(o => o.id !== JUDGE_OPTION);

/** The delegated decide's typed question — a `choice` over the
 *  question's OTHER options; the rubric is each option's label and
 *  consequence. */
export function judgeQuestionFor(q: Question): JudgeQuestion {
  return {
    type: 'choice',
    instructions:
      `${q.prompt}\nThe requester delegated this decision to you. ` +
      'Pick the option whose consequence best fits the payload.',
    criteria: Object.fromEntries(
      authorOptions(q).map(o => [o.id, `${o.label} — ${o.consequence}`])
    ),
  };
}

/** A delegation's outcome. `decided` carries the journal provenance
 *  R3 requires (`decided_by`, model, confidence); the hand-back arms
 *  name why the question returns to the customer. */
export type JudgeDecision =
  | { status: 'decided'; option: string; decided_by: 'judge'; model: string; confidence: number }
  | { status: QuestionReturn; detail: string; model?: string; confidence?: number };

export interface DelegateOpts {
  /** the judge facade — undefined when none is configured */
  judge: JudgeFacade | undefined;
  /** `judge.confidence` — the honor threshold, in [0, 1] */
  confidence: number;
  question: Question;
  /** the stage payload the judge decides over */
  state: unknown;
}

/** A probability — finite and in [0, 1]. Guards the threshold AND
 *  the judge's own confidence: `NaN < t` is false, so an unguarded
 *  comparison would honor a non-finite or out-of-range answer. */
const isProbability = (c: number): boolean => Number.isFinite(c) && c >= 0 && c <= 1;

/** decide() under the unavailability contract: no judge or an
 *  unreachable one → `{unavailable}` (hand back); a caller bug
 *  propagates. */
async function decideOrUnavailable(
  opts: DelegateOpts
): Promise<DecideResult | { unavailable: string }> {
  if (opts.judge === undefined) {
    return { unavailable: 'no judge configured' };
  }
  try {
    return await opts.judge.decide(
      { question: opts.question.prompt, payload: opts.state },
      { [opts.question.id]: judgeQuestionFor(opts.question) }
    );
  } catch (e) {
    if (e instanceof JudgeUnavailable) {
      return { unavailable: e.message };
    }
    throw e;
  }
}

/** The decide's answer → honored option or abstention. Honored only
 *  when the answer is a choice naming an author option, the chain
 *  did not flag it under-confident, and its confidence is a
 *  probability at/above the threshold. */
function interpret(opts: DelegateOpts, res: DecideResult): JudgeDecision {
  const qid = opts.question.id;
  const a = Object.hasOwn(res.answers, qid) ? res.answers[qid] : undefined;
  const ids = authorOptions(opts.question).map(o => o.id);
  if (a?.type !== 'choice' || !ids.includes(a.choice)) {
    return { status: 'judge-abstained', detail: 'the judge named no option', model: res.model };
  }
  if (!isProbability(a.confidence)) {
    return {
      status: 'judge-abstained',
      detail: `judge leaned ${a.choice} at confidence ${a.confidence} — not a probability in 0..1`,
      model: res.model,
    };
  }
  const prov = { model: res.model, confidence: a.confidence };
  if (res.lowConfidence.includes(qid)) {
    return {
      status: 'judge-abstained',
      detail: `judge leaned ${a.choice} at confidence ${a.confidence} — the judge chain flagged it low-confidence`,
      ...prov,
    };
  }
  if (a.confidence < opts.confidence) {
    return {
      status: 'judge-abstained',
      detail: `judge leaned ${a.choice} at confidence ${a.confidence} < judge.confidence ${opts.confidence}`,
      ...prov,
    };
  }
  return { status: 'decided', option: a.choice, decided_by: 'judge', ...prov };
}

/** The requester-authorized delegation (R3) — one explicit decide;
 *  `judge.mode` does not apply. */
export async function delegateQuestion(opts: DelegateOpts): Promise<JudgeDecision> {
  if (!isProbability(opts.confidence)) {
    throw new Error(
      `judge delegation: confidence must be a number in 0..1, got ${opts.confidence}`
    );
  }
  validateQuestion(opts.question);
  const res = await decideOrUnavailable(opts);
  if ('unavailable' in res) {
    return { status: 'judge-unavailable', detail: res.unavailable };
  }
  return interpret(opts, res);
}

/** The question handed back to the customer — marked with why; the
 *  judge option stays offered (the schema requires it). */
export function reaskQuestion(
  q: Question,
  d: Exclude<JudgeDecision, { status: 'decided' }>
): Question {
  return validateQuestion({ ...q, returned: { marker: d.status, detail: d.detail } });
}

/** A customer's answer, resolved: an author option is the customer's
 *  own decision; `judge` delegates through {@link delegateQuestion};
 *  anything else fails loud. */
export type QuestionResolution =
  | { status: 'answered'; option: string; decided_by: 'customer' }
  | JudgeDecision;

export async function answerQuestion(
  q: Question,
  option: string,
  delegate: Omit<DelegateOpts, 'question'>
): Promise<QuestionResolution> {
  // every resolution enforces the schema — a customer answer to a
  // question without the judge option is as invalid as a delegation
  validateQuestion(q);
  if (option === JUDGE_OPTION) {
    return delegateQuestion({ ...delegate, question: q });
  }
  if (!authorOptions(q).some(o => o.id === option)) {
    throw new QuestionSchemaError([`answer ${JSON.stringify(option)} names no option of ${q.id}`]);
  }
  return { status: 'answered', option, decided_by: 'customer' };
}
