/**
 * The `incept` stage engine (specs/BRO-21-ship.spec.md §Molecule,
 * slice S4) — turns the drafted spec into slice beads through the
 * `TaskStore` facade. The ship molecule's `incept` stage declares
 * `engine = "incept"` with verdicts `planned|questions`:
 *
 *   planned    every planned slice has a bead carrying `spec: KEY-N#Rn`
 *              (one line per cited requirement — `bro spec check`
 *              reports it as `link`), the `ship:<run>` label and the
 *              `blocks` edges of the spec's slice order (R5)
 *   questions  the plan exceeds `ship.maxSlices` (§Interview case 6) —
 *              the run parks on the budget question
 *
 * Idempotent on `(spec sha, slice key)` (§Failure and compensation:
 * a partial create re-runs clean): each bead carries a content label
 * hashed from that pair's canonical (JSON tuple) form, and a re-run
 * reuses the bead that label names instead of creating a second one.
 * Edges are read back before they are written, so a re-run adds only
 * the missing ones. The store is synchronous and walked in slice
 * order — one write in flight at a time.
 */
import { createHash } from 'node:crypto';
import {
  type MaybePromise,
  parseTaskSpecBody,
  type TaskInput,
  type TaskRow,
  type TaskStore,
  taskSpecFacade,
} from '@broject/core';
import { RUN_ID_RE } from '../journal.ts';
import { askQuestion, type Question } from '../questions.ts';
import type { EngineAlert, EngineHandler, EngineOutcome, StageCall } from '../runner.ts';
import {
  type AskedAnswer,
  type AskedDeps,
  priorAnswers,
  priorQuestions,
  settleQuestions,
} from './asked.ts';
import {
  type SliceDraft,
  specOwns,
  specRequirements,
  specRequirementTexts,
  specSlices,
} from './spec-slices.ts';

/** The stage's declared verdicts — the formula's enum. */
export const INCEPT_VERDICTS = ['planned', 'questions'] as const;
export type InceptVerdict = (typeof INCEPT_VERDICTS)[number];

/** The TaskStore members incept composes — a real facade satisfies it. */
export type InceptTasks = Pick<TaskStore, 'list' | 'create' | 'deps' | 'link' | 'get' | 'update'>;

/** The spec incept plans from. */
export interface InceptSpecRef {
  key: string;
  /** the spec stage's path — absent on a `KEY-N` entry */
  path?: string;
}

export interface InceptDeps extends AskedDeps {
  /** the spec's repo-relative path and text */
  read: (call: StageCall, ref: InceptSpecRef) => MaybePromise<{ path: string; text: string }>;
  /** the task facade the beads are written through */
  tasks: (call: StageCall) => InceptTasks;
  /** spec text → ordered slice drafts — default {@link specSlices} */
  slice?: (text: string) => SliceDraft[];
  /** `ship.maxSlices` — absent is unbounded */
  maxSlices?: number;
}

/** One planned slice as the payload carries it — what triage and
 *  develop read. */
export interface InceptSlice {
  key: string;
  id: string;
  title: string;
  requirements: string[];
  /** bead ids this slice's bead is blocked by */
  blocked_by: string[];
  /** false when a re-run found the bead already there */
  created: boolean;
}

export interface InceptPayload {
  verdict: InceptVerdict;
  key: string;
  path?: string;
  /** sha256 of the spec text the slices were planned from */
  sha?: string;
  slices: InceptSlice[];
  decisions?: AskedAnswer[];
  questions?: Question[];
}

export class InceptError extends Error {
  constructor(message: string) {
    super(`incept: ${message}`);
    this.name = 'InceptError';
  }
}

/** The budget question's id. */
export const BUDGET_QUESTION = 'slice-budget';

const KEY_RE = /^[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,9}$/;

/** A slice key rides a bead title and a label — bounded, no
 *  separators a label list would split on. */
const SLICE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const HASH_LEN = 16;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The run's label — every bead the run creates carries it. */
export const shipRunLabel = (runId: string): string => `ship:${runId}`;

/** The spec version's label — one store read finds every slice bead
 *  planned from this text. */
export const specVersionLabel = (sha: string): string => `ship-spec:${sha.slice(0, HASH_LEN)}`;

/** The content key — `(spec sha, slice key)` as a JSON tuple, hashed
 *  so `ab`+`c` and `a`+`bc` never collide. */
export const sliceContentLabel = (sha: string, sliceKey: string): string =>
  `ship-slice:${sha256(JSON.stringify([sha, sliceKey])).slice(0, HASH_LEN)}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

function specRefOf(call: StageCall): InceptSpecRef {
  const { key, path } = call.ctx;
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw new InceptError(`the run carries no spec KEY-N (ctx.key = ${JSON.stringify(key)})`);
  }
  if (path !== undefined && !nonEmpty(path)) {
    throw new InceptError(`ctx.path must be a repo-relative path, got ${JSON.stringify(path)}`);
  }
  return path === undefined ? { key } : { key, path };
}

function runLabelOf(call: StageCall): string {
  if (!RUN_ID_RE.test(call.runId)) {
    throw new InceptError(`run id ${JSON.stringify(call.runId)} is not label-safe`);
  }
  return shipRunLabel(call.runId);
}

function maxOf(deps: InceptDeps): number {
  const max = deps.maxSlices;
  if (max === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(max) || max < 1) {
    throw new InceptError(`ship.maxSlices must be a positive integer, got ${String(max)}`);
  }
  return max;
}

const emptyWhenPresent = (s: string | undefined): boolean => s !== undefined && !nonEmpty(s);

/** The first flaw of one draft against the drafts before it. The
 *  shape checks are data so adding a field cannot grow one large
 *  decision tree; the reference checks stay explicit because their
 *  messages quote the missing anchor. */
function draftIssue(
  d: SliceDraft,
  earlier: ReadonlySet<string>,
  reqs: ReadonlySet<string>
): string | undefined {
  const shape: Array<readonly [boolean, string]> = [
    [!SLICE_KEY_RE.test(d.key), `slice key ${JSON.stringify(d.key)} is not label-safe`],
    [earlier.has(d.key), `slice key ${d.key} repeats`],
    [!nonEmpty(d.title), `slice ${d.key} has no title`],
    [emptyWhenPresent(d.outcome), `slice ${d.key} has empty outcome text`],
    [emptyWhenPresent(d.ac), `slice ${d.key} has empty acceptance text`],
    [
      d.requirements.length === 0 && d.ac === undefined,
      `slice ${d.key} has neither requirements nor acceptance text`,
    ],
  ];
  const flawed = shape.find(([bad]) => bad);
  if (flawed !== undefined) return flawed[1];
  const unknown = d.requirements.find(r => !reqs.has(r));
  if (unknown !== undefined)
    return `slice ${d.key} cites ${unknown}, which the spec does not define`;
  const forward = (d.after ?? []).find(k => !earlier.has(k));
  return forward === undefined
    ? undefined
    : `slice ${d.key} waits on ${forward}, not an earlier slice`;
}

/** The drafts, checked — a malformed plan fails loud before any write. */
function checkDrafts(drafts: readonly SliceDraft[], text: string): void {
  if (drafts.length === 0) throw new InceptError('the spec has neither slices nor requirements');
  const reqs = new Set(specRequirements(text));
  const earlier = new Set<string>();
  for (const d of drafts) {
    const issue = draftIssue(d, earlier, reqs);
    if (issue !== undefined) throw new InceptError(issue);
    earlier.add(d.key);
  }
}

interface Plan {
  key: string;
  path: string;
  sha: string;
  drafts: SliceDraft[];
  /** requirement anchor → the requirement row's text */
  requirements: ReadonlyMap<string, string>;
  /** the spec frontmatter's scope boundary */
  owns: string[];
}

async function planOf(deps: InceptDeps, call: StageCall): Promise<Plan> {
  const ref = specRefOf(call);
  const spec = await deps.read(call, ref);
  const requirementRows = specRequirementTexts(spec.text);
  const empty = requirementRows.find(r => r.text.trim() === '');
  if (empty !== undefined) {
    throw new InceptError(`requirement ${empty.id} has no text in ${ref.key}`);
  }
  const drafts = (deps.slice ?? specSlices)(spec.text);
  checkDrafts(drafts, spec.text);
  return {
    key: ref.key,
    path: spec.path,
    sha: sha256(spec.text),
    drafts,
    requirements: new Map(requirementRows.map(r => [r.id, r.text])),
    owns: specOwns(spec.text),
  };
}

interface Prior {
  questions: Question[];
  decisions: AskedAnswer[];
}

function priorOf(call: StageCall): Prior {
  const p = call.ctx[call.stage.name];
  if (!isRecord(p)) return { questions: [], decisions: [] };
  return {
    questions: priorQuestions(p.questions),
    decisions: priorAnswers(p.decisions),
  };
}

function budgetQuestion(call: StageCall, n: number, max: number): Question {
  return askQuestion({
    id: BUDGET_QUESTION,
    stage: call.stage.name,
    prompt: `The spec plans ${n} slices; ship.maxSlices is ${max}.`,
    options: [
      {
        id: 'all',
        label: `plan all ${n} slices`,
        consequence: 'every slice gets a bead now',
      },
      {
        id: 'cap',
        label: `plan the first ${max} slices`,
        consequence: `the last ${n - max} slices stay in the spec without a bead until a later incept`,
      },
    ],
  });
}

/** How many slices the budget admits — or the park/alert it asks for. */
type Budget = { take: number; decisions: AskedAnswer[] } | { outcome: EngineOutcome };

const isAlert = (v: unknown): v is EngineAlert => isRecord(v) && typeof v.alert === 'string';

function takeFor(a: AskedAnswer | undefined, n: number, max: number): number | undefined {
  if (a === undefined) return undefined;
  return a.option === 'cap' ? max : n;
}

function parked(plan: Plan, decisions: AskedAnswer[], questions: Question[]): EngineOutcome {
  const payload: InceptPayload = {
    verdict: 'questions',
    key: plan.key,
    path: plan.path,
    slices: [],
    decisions,
    questions,
  };
  return { verdict: 'questions', payload };
}

async function budgetOf(deps: InceptDeps, call: StageCall, plan: Plan): Promise<Budget> {
  const n = plan.drafts.length;
  const max = maxOf(deps);
  const prior = priorOf(call);
  if (n <= max) return { take: n, decisions: prior.decisions };
  const settled = takeFor(
    prior.decisions.find(a => a.question === BUDGET_QUESTION),
    n,
    max
  );
  if (settled !== undefined) return { take: settled, decisions: prior.decisions };
  const fresh = prior.questions.length === 0;
  const open = fresh ? [budgetQuestion(call, n, max)] : prior.questions;
  if (fresh && deps.delegate === undefined) return { outcome: parked(plan, prior.decisions, open) };
  const round = await settleQuestions(deps, call, open, {
    key: plan.key,
    slices: n,
    maxSlices: max,
  });
  if (isAlert(round)) return { outcome: round };
  const decisions = [...prior.decisions, ...round.answered];
  const take = takeFor(
    round.answered.find(a => a.question === BUDGET_QUESTION),
    n,
    max
  );
  return take === undefined
    ? { outcome: parked(plan, decisions, round.open) }
    : { take, decisions };
}

/** The beads already planned from this spec text, by content label —
 *  the lowest id wins should a race have doubled one. */
function existingByContent(store: InceptTasks, sha: string): Map<string, TaskRow> {
  const rows = store.list({
    labels: [specVersionLabel(sha)],
    all: true,
    limit: 0,
  });
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  const out = new Map<string, TaskRow>();
  for (const row of sorted) {
    for (const label of row.labels ?? []) {
      if (label.startsWith('ship-slice:') && !out.has(label)) out.set(label, row);
    }
  }
  return out;
}

/** One cited requirement as a verifiable acceptance row. The anchor is
 *  guaranteed by checkDrafts; a missing text means the requirement scan
 *  drifted from the validation scan — fail loud rather than writing a
 *  bead whose AC no longer names the spec row. */
function requirementRow(plan: Plan, anchor: string): string {
  const text = plan.requirements.get(anchor);
  if (!nonEmpty(text)) {
    throw new InceptError(`requirement ${anchor} has no text in ${plan.key}`);
  }
  return `${plan.key}#${anchor} — ${text}`;
}

/** Acceptance rows — the requirement rows this slice maps, plus the
 *  slice's own AC sentence when the spec's Slices list carries one. */
function acceptanceLines(plan: Plan, d: SliceDraft): string[] {
  const rows = d.requirements.map(r => requirementRow(plan, r));
  return d.ac === undefined ? rows : [...rows, `Slice ${d.key} AC — ${d.ac}`];
}

/** Test scenarios — the slice AC where one exists, else one executable
 *  demonstration per requirement row. */
function scenarioLines(plan: Plan, d: SliceDraft): string[] {
  if (d.ac !== undefined) return [`Prove slice ${d.key}: ${d.ac}`];
  return d.requirements.map(r => `Demonstrate ${requirementRow(plan, r)}`);
}

/** The DoR scope lines — the spec path and the owns boundary copied out
 *  of frontmatter, so intake judges a self-contained item spec rather
 *  than an unresolvable `spec:` reference. */
function scopeLines(plan: Plan): string[] {
  const scope = `Scope: ${plan.key} (\`${plan.path}\`)`;
  return plan.owns.length === 0 ? [scope] : [scope, 'Owns:', ...plan.owns.map(o => `- ${o}`)];
}

function dorLines(plan: Plan, d: SliceDraft): string[] {
  return [`Outcome: ${d.outcome ?? d.title}`, ...scopeLines(plan)];
}

const DOD_LINES = [
  '- Every acceptance criterion above is verified with evidence.',
  '- The change stays inside the scoped owns; spec or ownership drift is corrected in the same diff.',
  '- Relevant tests, scanner gates, and review gates pass before merge.',
] as const;

export type SectionField = 'acceptance' | 'dod' | 'dor' | 'scenarios';

/** One TaskSpec section a slice bead carries — the shape creation and
 *  the legacy-bead repair pass share. */
export interface SpecSection {
  field: SectionField;
  heading: string;
  lines: string[];
}

/** The TaskSpec sections one slice bead carries — one representation
 *  shared by creation and by the legacy-bead repair pass. */
function sectionsOf(plan: Plan, d: SliceDraft): SpecSection[] {
  return [
    {
      field: 'acceptance',
      heading: 'Acceptance',
      lines: acceptanceLines(plan, d).map(line => `- ${line}`),
    },
    { field: 'dor', heading: 'DoR', lines: dorLines(plan, d) },
    { field: 'dod', heading: 'DoD', lines: [...DOD_LINES] },
    {
      field: 'scenarios',
      heading: 'Scenarios',
      lines: scenarioLines(plan, d).map(line => `- ${line}`),
    },
  ];
}

/** The bead body — `spec:` provenance plus the TaskSpec sections intake
 *  and verify read. The spec file remains the source of truth at incept
 *  time; copying its rows onto the bead is what makes the canonical
 *  pipeline's item-spec facade able to judge the item without a repo
 *  read it does not have. */
function descriptionOf(plan: Plan, d: SliceDraft, runId: string): string {
  const links =
    d.requirements.length > 0
      ? d.requirements.map(r => `spec: ${plan.key}#${r}`)
      : [`spec: ${plan.key}`];
  return [
    ...links,
    '',
    `Slice ${d.key} of ${plan.key} (\`${plan.path}\`) — planned by ship run ${runId}.`,
    ...sectionsOf(plan, d).flatMap(s => ['', `## ${s.heading}`, '', ...s.lines]),
  ].join('\n');
}

/** Bring a pre-fix bead up to the same contract without rewriting its
 *  prose: only absent TaskSpec fields are appended, through the facade's
 *  own metadata-preserving write path. A present but empty managed
 *  section makes annotate throw — that bead is malformed input, never
 *  silently treated as ready. Returns the headings actually appended —
 *  the repair audit a wake-time caller journals. */
export function enrichSliceRow(
  store: InceptTasks,
  row: TaskRow,
  sections: readonly SpecSection[]
): string[] {
  const parsed = parseTaskSpecBody(row.description);
  // The facade implementation reads only get/update — the two members
  // InceptTasks declares — while its public parameter is the full store.
  const specs = taskSpecFacade(store as TaskStore);
  const appended: string[] = [];
  for (const section of sections) {
    if (parsed[section.field] === undefined) {
      specs.annotate(row.id, section.heading, section.lines);
      appended.push(section.heading);
    }
  }
  return appended;
}

/** Re-derive one slice's TaskSpec sections from the spec text — incept's
 *  own derivation, exported so a wake-time repair (fanout's `repair`
 *  answer) composes the same contract instead of copying it. A spec
 *  that no longer carries the slice fails loud: repair cannot invent
 *  the sections, the slice needs a rescope instead. */
export function repairSectionsOf(input: {
  key: string;
  path: string;
  text: string;
  slice: string;
}): SpecSection[] {
  const drafts = specSlices(input.text);
  const d = drafts.find(x => x.key === input.slice);
  if (d === undefined) {
    throw new InceptError(
      `spec ${input.key} carries no slice ${input.slice} — repair cannot re-derive its sections`
    );
  }
  const plan: Plan = {
    key: input.key,
    path: input.path,
    sha: sha256(input.text),
    drafts,
    requirements: new Map(specRequirementTexts(input.text).map(r => [r.id, r.text])),
    owns: specOwns(input.text),
  };
  return sectionsOf(plan, d);
}

function inputOf(plan: Plan, d: SliceDraft, call: StageCall): TaskInput {
  return {
    title: `${plan.key} ${d.key} — ${d.title}`,
    description: descriptionOf(plan, d, call.runId),
    type: 'task',
    labels: [runLabelOf(call), specVersionLabel(plan.sha), sliceContentLabel(plan.sha, d.key)],
  };
}

/** The keys a draft waits on — `after`, else the previous slice. */
function afterKeys(draft: SliceDraft, prev: SliceDraft | undefined): string[] {
  if (draft.after !== undefined) return draft.after;
  return prev === undefined ? [] : [prev.key];
}

const edgeKey = (from: string, to: string): string => JSON.stringify([from, to]);

/** A checked `after` key's bead id — checkDrafts admitted only earlier
 *  keys, so a miss is a plan the cap cut mid-chain: fail loud. */
function idOf(ids: ReadonlyMap<string, string>, key: string): string {
  const id = ids.get(key);
  if (id === undefined) throw new InceptError(`slice ${key} has no bead to wait on`);
  return id;
}

/** A reused content-key bead joins this run's label set. The store's
 *  `add-label` patch is set-semantics on real backends, so concurrent
 *  incept re-runs cannot double it. */
function ensureRunLabel(store: InceptTasks, row: TaskRow, label: string): void {
  if ((row.labels ?? []).includes(label)) return;
  store.update(row.id, { 'add-label': label });
  row.labels = [...(row.labels ?? []), label];
}

/** Create (or find) every bead, then add the missing `blocks` edges. */
function materialize(store: InceptTasks, call: StageCall, plan: Plan): InceptSlice[] {
  const existing = existingByContent(store, plan.sha);
  const ids = new Map<string, string>();
  const slices: InceptSlice[] = [];
  let prev: SliceDraft | undefined;
  for (const d of plan.drafts) {
    const found = existing.get(sliceContentLabel(plan.sha, d.key));
    const row = found ?? store.create(inputOf(plan, d, call));
    if (found !== undefined) {
      enrichSliceRow(store, row, sectionsOf(plan, d));
      ensureRunLabel(store, row, runLabelOf(call));
    }
    ids.set(d.key, row.id);
    slices.push({
      key: d.key,
      id: row.id,
      title: d.title,
      requirements: d.requirements,
      blocked_by: afterKeys(d, prev).map(k => idOf(ids, k)),
      created: found === undefined,
    });
    prev = d;
  }
  linkMissing(store, slices);
  return slices;
}

function linkMissing(store: InceptTasks, slices: readonly InceptSlice[]): void {
  const present = new Set(
    store
      .deps(
        slices.map(s => s.id),
        { rel: 'blocked', direction: 'down' }
      )
      .filter(e => e.type === 'blocked')
      .map(e => edgeKey(e.issue_id, e.depends_on_id))
  );
  for (const s of slices) {
    for (const to of s.blocked_by) {
      if (!present.has(edgeKey(s.id, to))) store.link(s.id, to, 'blocked');
    }
  }
}

/**
 * The incept stage as an EngineHandler for the runner's `incept` slot.
 * A seam throw propagates (bounded re-fire); the re-fire is safe —
 * beads and edges are found by content before they are written.
 *
 *   engines: { incept: inceptStage(deps) }
 */
export function inceptStage(deps: InceptDeps): EngineHandler {
  return {
    invoke: async (call: StageCall): Promise<EngineOutcome> => {
      runLabelOf(call);
      const plan = await planOf(deps, call);
      const budget = await budgetOf(deps, call, plan);
      if ('outcome' in budget) return budget.outcome;
      const admitted: Plan = {
        ...plan,
        drafts: plan.drafts.slice(0, budget.take),
      };
      const slices = materialize(deps.tasks(call), call, admitted);
      const payload: InceptPayload = {
        verdict: 'planned',
        key: plan.key,
        path: plan.path,
        sha: plan.sha,
        slices,
        decisions: budget.decisions,
      };
      return { verdict: 'planned', payload };
    },
  };
}
