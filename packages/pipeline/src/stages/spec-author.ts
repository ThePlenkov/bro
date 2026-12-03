/**
 * The `spec-author` stage engine (specs/BRO-21-ship.spec.md
 * §Molecule, slice S3) — turns a ready intent into a brotocol/spec@2
 * spec and opens it as slice 0. The ship molecule's `spec` stage
 * declares `engine = "spec-author"` with verdicts
 * `drafted|questions|failed`:
 *
 *   drafted    the spec passes `bro spec lint` and its PR is open —
 *              slice 0, on a CLI-derived branch
 *   questions  the draft has an open point that can be neither spiked
 *              nor delegated to implementers (§Interview case 2) —
 *              the run parks with one question per such point
 *   failed     the rendered spec fails lint — the findings ride the
 *              payload and the retry re-drafts against them
 *
 * The KEY-N is allocated once (the `allocate` seam binds
 * `@broject/spec`'s `allocateKey`, the same allocator `bro spec key`
 * exposes) and carried across question rounds and retries in the
 * payload. Open points the draft can resolve itself — `spike` and
 * `implementer` — are written into the spec and never asked (R4);
 * mechanics (branch name, path, PR) are derived here, never asked.
 */
import type { MaybePromise } from '@broject/core';
import { askQuestion, type Question, type QuestionOption } from '../questions.ts';
import type { EngineAlert, EngineHandler, EngineOutcome, StageCall } from '../runner.ts';
import {
  type AskedAnswer,
  type AskedDeps,
  priorAnswers,
  priorQuestions,
  settleQuestions,
} from './asked.ts';

/** The stage's declared verdicts — the formula's enum. */
export const SPEC_AUTHOR_VERDICTS = ['drafted', 'questions', 'failed'] as const;
export type SpecAuthorVerdict = (typeof SPEC_AUTHOR_VERDICTS)[number];

/** Who resolves an open point: a spike, the implementer, or — only
 *  when neither can — the customer (§Interview case 2). */
export const OPEN_POINT_DISPOSITIONS = ['spike', 'implementer', 'customer'] as const;
export type OpenPointDisposition = (typeof OPEN_POINT_DISPOSITIONS)[number];

export interface OpenPoint {
  id: string;
  point: string;
  disposition: OpenPointDisposition;
  /** customer points only — the question's options */
  options?: QuestionOption[];
  default?: string;
}

/** What the `draft` seam writes — the spec's content; the stage owns
 *  the frontmatter, the file name, and the render. */
export interface SpecDraft {
  title: string;
  area: string;
  owns: string[];
  beads?: string[];
  problem: string;
  design: string;
  requirements: string[];
  verify: string;
  openPoints: OpenPoint[];
}

/** One `bro spec lint` finding, as the lint seam reports it. */
export interface SpecLintFinding {
  code: string;
  message: string;
  path?: string;
}

export interface SpecDraftInput {
  key: string;
  intent: string;
  /** the interview's supplied DoR elements (ctx.dor) */
  dor: Record<string, unknown>;
  /** interview + spec answers so far */
  answers: AskedAnswer[];
  /** the previous attempt's lint findings — the retry fixes them */
  findings: SpecLintFinding[];
}

/** The spec PR — slice 0. */
export interface SpecPullRequest {
  key: string;
  path: string;
  branch: string;
  title: string;
  body: string;
}

export interface SpecAuthorDeps extends AskedDeps {
  /** reserve the next KEY-N — binds `allocateKey` */
  allocate: (call: StageCall) => MaybePromise<string>;
  draft: (call: StageCall, input: SpecDraftInput) => MaybePromise<SpecDraft>;
  /** write the rendered spec at a repo-relative path */
  write: (call: StageCall, file: { path: string; text: string }) => MaybePromise<void>;
  /** `bro spec lint` over the tree the spec was written into — the
   *  stage hands over the spec's path AND its key, so the seam never
   *  re-derives the key from the file name */
  lint: (call: StageCall, spec: { path: string; key: string }) => MaybePromise<SpecLintFinding[]>;
  /** open (or find — MUST be idempotent on `branch`) the spec PR */
  publish: (call: StageCall, pr: SpecPullRequest) => MaybePromise<{ pr: string }>;
  /** the spec root — `sdd.dir`, default `specs` */
  dir?: string;
}

export interface SpecAuthorPayload {
  verdict: SpecAuthorVerdict;
  key: string;
  path?: string;
  branch?: string;
  pr?: string;
  slice?: 0;
  /** the spec stage's own settled questions — named apart from the
   *  interview's flat `answers` so the merge never clobbers them */
  decisions?: AskedAnswer[];
  questions?: Question[];
  findings?: SpecLintFinding[];
}

export class SpecAuthorError extends Error {
  constructor(message: string) {
    super(`spec-author: ${message}`);
    this.name = 'SpecAuthorError';
  }
}

const KEY_RE = /^[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,9}$/;

/** The slice-0 branch — a CLI-owned mechanic, derived, never asked. */
export const specBranch = (key: string): string => `ship/${key.toLowerCase()}-spec`;

/** The open point's question id. */
export const openPointQuestionId = (id: string): string => `open-${id}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const stringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(nonEmpty);

/** A filesystem-safe title slug — bounded, lowercase, `-`-joined. */
export function specSlug(title: string): string {
  const words = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const slug = words.slice(0, 6).join('-');
  return slug === '' ? 'spec' : slug;
}

const SLASH = '/'.charCodeAt(0);

/** `dir` without its trailing `/`s — a string scan, linear on any
 *  input (a `/\/+$/` replace backtracks quadratically on a long run
 *  of `/` that is not at the end). */
function trimTrailingSlashes(dir: string): string {
  let end = dir.length;
  while (end > 0 && dir.charCodeAt(end - 1) === SLASH) end--;
  return dir.slice(0, end);
}

/** The spec's repo-relative path: `<dir>/<KEY-N>-<slug>.spec.md`. */
export const specPath = (dir: string, key: string, title: string): string =>
  `${trimTrailingSlashes(dir)}/${key}-${specSlug(title)}.spec.md`;

const yamlItem = (i: string): string => `  - ${JSON.stringify(i)}`;

const yamlList = (items: readonly string[]): string =>
  items.length === 0 ? ' []' : `\n${items.map(yamlItem).join('\n')}`;

const decisionLine = (a: AskedAnswer): string =>
  `- ${a.question}: ${a.label} (decided by ${a.decided_by})`;

const openPointLine = (p: OpenPoint): string => `- ${p.id} (${p.disposition}): ${p.point}`;

/** The draft → brotocol/spec@2 markdown (status draft). Customer
 *  points reach here only once answered — they render as decisions. */
export function renderSpec(key: string, draft: SpecDraft, answers: readonly AskedAnswer[]): string {
  const delegated = draft.openPoints.filter(p => p.disposition !== 'customer');
  const lines = [
    '---',
    'template: brotocol/spec@2',
    `id: ${key}`,
    `title: ${JSON.stringify(draft.title)}`,
    'status: draft',
    `area: ${JSON.stringify(draft.area)}`,
    `owns:${yamlList(draft.owns)}`,
    `beads:${yamlList(draft.beads ?? [])}`,
    'aliases: []',
    '---',
    '',
    `# ${key} — ${draft.title}`,
    '',
    '## Problem',
    '',
    draft.problem,
    '',
    '## Design',
    '',
    draft.design,
    '',
    '## Requirements',
    '',
    ...draft.requirements.map((r, i) => `- R${i + 1}: ${r}`),
    '',
  ];
  if (answers.length > 0) lines.push('## Decisions', '', ...answers.map(decisionLine), '');
  if (delegated.length > 0) lines.push('## Open points', '', ...delegated.map(openPointLine), '');
  lines.push('## Verify', '', draft.verify, '');
  return lines.join('\n');
}

const DISPOSITIONS = new Set<string>(OPEN_POINT_DISPOSITIONS);

const isDisposition = (d: unknown): boolean => typeof d === 'string' && DISPOSITIONS.has(d);
const hasIdentity = (p: unknown): p is Record<string, unknown> =>
  isRecord(p) && nonEmpty(p.id) && nonEmpty(p.point);
const customerWithoutOptions = (p: Record<string, unknown>): boolean =>
  p.disposition === 'customer' && !Array.isArray(p.options);

function openPointIssue(p: unknown): string | undefined {
  if (!hasIdentity(p)) return 'open point needs id + point';
  if (!isDisposition(p.disposition)) {
    return `open point ${p.id}: disposition must be ${OPEN_POINT_DISPOSITIONS.join('|')}`;
  }
  return customerWithoutOptions(p)
    ? `open point ${p.id}: a customer point needs options`
    : undefined;
}

const DRAFT_TEXT = ['title', 'area', 'problem', 'design', 'verify'] as const;

const nonEmptyList = (v: unknown): boolean => stringList(v) && v.length > 0;
const optionalList = (v: unknown): boolean => v === undefined || stringList(v);

/** The list-shaped draft fields: [field, valid?, issue]. */
const DRAFT_LISTS: readonly (readonly [string, (v: unknown) => boolean, string])[] = [
  ['owns', stringList, 'owns must be a list of paths'],
  ['requirements', nonEmptyList, 'requirements must be a non-empty list'],
  ['beads', optionalList, 'beads must be a list of ids'],
  ['openPoints', Array.isArray, 'openPoints must be a list'],
];

function openPointIssues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(openPointIssue).filter((i): i is string => i !== undefined);
}

/** The seam's draft, checked — malformed fails loud (bounded re-fire,
 *  then attempts-exhausted park). */
function checkDraft(raw: unknown): SpecDraft {
  if (!isRecord(raw)) throw new SpecAuthorError('draft must be an object');
  const issues = [
    ...DRAFT_TEXT.filter(k => !nonEmpty(raw[k])).map(k => `${k} must be a non-empty string`),
    ...DRAFT_LISTS.filter(([k, valid]) => !valid(raw[k])).map(([, , issue]) => issue),
    ...openPointIssues(raw.openPoints),
  ];
  if (issues.length > 0) throw new SpecAuthorError(`malformed draft — ${issues.join('; ')}`);
  return raw as unknown as SpecDraft;
}

const isCustomerPoint = (p: OpenPoint): boolean => p.disposition === 'customer';

/** The question ids of the draft's customer points. */
const customerPointIds = (draft: SpecDraft): Set<string> =>
  new Set(draft.openPoints.filter(isCustomerPoint).map(p => openPointQuestionId(p.id)));

/** The decisions the spec records: an upstream answer that settled
 *  one of the draft's customer points (customer points render only as
 *  decisions, so dropping it would lose the point), then the stage's
 *  own. */
function recordedDecisions(
  draft: SpecDraft,
  upstream: readonly AskedAnswer[],
  own: readonly AskedAnswer[]
): AskedAnswer[] {
  const ids = customerPointIds(draft);
  return [...upstream.filter(a => ids.has(a.question)), ...own];
}

/** Customer open points not yet settled → the parked questions. */
function customerQuestions(
  call: StageCall,
  draft: SpecDraft,
  answers: readonly AskedAnswer[]
): Question[] {
  const settled = new Set(answers.map(a => a.question));
  return draft.openPoints
    .filter(p => isCustomerPoint(p) && !settled.has(openPointQuestionId(p.id)))
    .map(p =>
      askQuestion({
        id: openPointQuestionId(p.id),
        stage: call.stage.name,
        prompt: p.point,
        options: p.options ?? [],
        default: p.default,
      })
    );
}

interface Prior {
  key: string | undefined;
  questions: Question[];
  answers: AskedAnswer[];
  findings: SpecLintFinding[];
}

function findingsOf(raw: unknown): SpecLintFinding[] {
  if (raw === undefined) return [];
  const ok =
    Array.isArray(raw) &&
    raw.every(f => isRecord(f) && nonEmpty(f.code) && typeof f.message === 'string');
  if (!ok) throw new SpecAuthorError('journaled findings are malformed');
  return raw as SpecLintFinding[];
}

const isKey = (v: unknown): v is string => typeof v === 'string' && KEY_RE.test(v);

function journaledKey(raw: unknown): string | undefined {
  if (raw === undefined || isKey(raw)) return raw;
  throw new SpecAuthorError(`journaled key ${JSON.stringify(raw)} is not KEY-N`);
}

/** This stage's own earlier payload — the allocated key, a parked
 *  round, a failed attempt's findings. */
function priorOf(call: StageCall): Prior {
  const p = call.ctx[call.stage.name];
  if (!isRecord(p)) return { key: undefined, questions: [], answers: [], findings: [] };
  return {
    key: journaledKey(p.key),
    questions: priorQuestions(p.questions),
    answers: priorAnswers(p.decisions),
    findings: p.verdict === 'failed' ? findingsOf(p.findings) : [],
  };
}

async function keyFor(deps: SpecAuthorDeps, call: StageCall, prior: Prior): Promise<string> {
  if (prior.key !== undefined) return prior.key;
  const key = await deps.allocate(call);
  if (!KEY_RE.test(key))
    throw new SpecAuthorError(`allocator returned ${JSON.stringify(key)} — not KEY-N`);
  return key;
}

/** The interview's brief off ctx (its payload merges flat) — intent
 *  required, dor and answers optional. */
function briefOf(call: StageCall): {
  intent: string;
  dor: Record<string, unknown>;
  answers: AskedAnswer[];
} {
  const intent = call.ctx.intent;
  if (!nonEmpty(intent)) throw new SpecAuthorError('the run carries no intent — seed ctx.intent');
  const answers = priorAnswers(call.ctx.answers);
  return { intent, dor: isRecord(call.ctx.dor) ? call.ctx.dor : {}, answers };
}

const prBody = (key: string, path: string, intent: string): string =>
  [
    `Slice 0 of \`bro ship\`: the spec for ${key}.`,
    '',
    `Intent: ${intent}`,
    '',
    `Spec: \`${path}\``,
  ].join('\n');

const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

/** Render → write → lint → publish: the drafted half of invoke. */
async function writeAndPublish(
  deps: SpecAuthorDeps,
  call: StageCall,
  spec: {
    key: string;
    intent: string;
    draft: SpecDraft;
    /** the spec stage's own decisions — what the payload carries */
    answers: AskedAnswer[];
    /** the decisions the spec records — the stage's own plus any
     *  earlier round's answer that settled one of its customer points */
    recorded: AskedAnswer[];
  }
): Promise<EngineOutcome> {
  const { key, draft, answers } = spec;
  const path = specPath(deps.dir ?? 'specs', key, draft.title);
  await deps.write(call, { path, text: renderSpec(key, draft, spec.recorded) });
  const findings = await deps.lint(call, { path, key });
  if (findings.length > 0) {
    const payload: SpecAuthorPayload = {
      verdict: 'failed',
      key,
      path,
      decisions: answers,
      findings,
    };
    return { verdict: 'failed', payload };
  }
  const branch = specBranch(key);
  const { pr } = await deps.publish(call, {
    key,
    path,
    branch,
    title: `spec(${key}): ${draft.title}`,
    body: prBody(key, path, spec.intent),
  });
  const payload: SpecAuthorPayload = {
    verdict: 'drafted',
    key,
    path,
    branch,
    pr,
    slice: 0,
    decisions: answers,
  };
  return { verdict: 'drafted', payload };
}

/** The `questions` verdict — the run parks with the key it holds. */
const parked = (key: string, decisions: AskedAnswer[], questions: Question[]): EngineOutcome => {
  const payload: SpecAuthorPayload = { verdict: 'questions', key, decisions, questions };
  return { verdict: 'questions', payload };
};

interface Drafting {
  deps: SpecAuthorDeps;
  call: StageCall;
  key: string;
  brief: { intent: string; dor: Record<string, unknown>; answers: AskedAnswer[] };
  findings: SpecLintFinding[];
}

/** Draft, then either park on the customer points it leaves open or
 *  write + lint + publish. A FRESH round goes through a standing
 *  delegation once (the parked wake listens for customer answers, so
 *  a delegation must settle it now); the re-draft parks on whatever
 *  it still asks. */
async function draftRound(
  d: Drafting,
  answers: AskedAnswer[],
  delegated: boolean
): Promise<EngineOutcome> {
  const { deps, call, key, brief } = d;
  // one settled set for the draft and the re-ask filter: a point any
  // earlier round settled is never asked again (R4)
  const settled = [...brief.answers, ...answers];
  const input: SpecDraftInput = {
    key,
    intent: brief.intent,
    dor: brief.dor,
    answers: settled,
    findings: d.findings,
  };
  const draft = checkDraft(await deps.draft(call, input));
  const questions = customerQuestions(call, draft, settled);
  if (questions.length === 0) {
    const recorded = recordedDecisions(draft, brief.answers, answers);
    return writeAndPublish(deps, call, { key, intent: brief.intent, draft, answers, recorded });
  }
  if (delegated || deps.delegate === undefined) return parked(key, answers, questions);
  const round = await settleQuestions(deps, call, questions, { key, intent: brief.intent });
  if (isAlert(round)) return round;
  const next = [...answers, ...round.answered];
  return round.open.length > 0 ? parked(key, next, round.open) : draftRound(d, next, true);
}

/**
 * The spec-author stage as an EngineHandler for the runner's
 * `spec-author` slot. A seam throw propagates (bounded re-fire);
 * `publish` must find an existing PR on the branch so a re-fire after
 * a crash never opens a second one.
 *
 *   engines: { 'spec-author': specAuthorStage(deps) }
 */
export function specAuthorStage(deps: SpecAuthorDeps): EngineHandler {
  return {
    invoke: async (call: StageCall): Promise<EngineOutcome> => {
      const brief = briefOf(call);
      const prior = priorOf(call);
      const key = await keyFor(deps, call, prior);
      const round = await settleQuestions(deps, call, prior.questions, {
        key,
        intent: brief.intent,
      });
      if (isAlert(round)) return round;
      const answers = [...prior.answers, ...round.answered];
      if (round.open.length > 0) return parked(key, answers, round.open);
      return draftRound({ deps, call, key, brief, findings: prior.findings }, answers, false);
    },
  };
}
