/**
 * The spawn formula — one md file whose frontmatter is the machine
 * contract for spawn decisions (design §2): the judgment `questions`,
 * the `lanes` (candidate lists per cost lane), and the hard `filters`
 * the code runs before the model is ever asked. The body is the prose
 * the decision model reads.
 *
 * The format rides the routing formula's conventions — a `---`
 * frontmatter block, a kind/version envelope, typed questions parsed
 * into the same `FormulaQuestion` shape — and adds only the spawn keys:
 * `lanes` and `filters`. Validation lists EVERY problem and throws
 * once: a spawn formula the parser half-understood would pick a lane
 * nobody wrote.
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { FormulaQuestion } from '@broject/router-routes';

export const SPAWN_FORMULA_KIND = 'spawn-formula';
export const SPAWN_FORMULA_VERSION = 1;

/** The judgment ids the decider asks — the formula declares a type for
 *  each; anything else in `questions` is a problem, never a silent
 *  extra (the decider would not ask it). */
export const SPAWN_QUESTIONS = [
  'isolate_worthwhile',
  'capacity',
  'profile',
  'agent_kind',
  'lane',
] as const;
export type SpawnQuestionId = (typeof SPAWN_QUESTIONS)[number];

/** One lane candidate — a concrete (provider, model) the spawn can land
 *  on, ordered by `costWeight` (cheapest first). */
export interface SpawnLaneCandidate {
  provider: string;
  model?: string;
  /** relative cost — finite, non-negative; default 1 */
  costWeight: number;
}

/** The hard filters the formula declares. Both default ON: the spawn
 *  layer's premise is that facts are code, and an operator who wants a
 *  filter off says so explicitly. */
export interface SpawnFilters {
  budget: boolean;
  capability: boolean;
}

export interface SpawnFormula {
  kind: typeof SPAWN_FORMULA_KIND;
  version: number;
  questions: Record<SpawnQuestionId, FormulaQuestion>;
  /** lane name → candidate list in cost order */
  lanes: Record<string, SpawnLaneCandidate[]>;
  filters: SpawnFilters;
  /** the md body — the prose rubric the decision model reads */
  prose: string;
}

/** Every problem the formula carries — thrown once, listed once (the
 *  FormulaError contract). */
export class SpawnFormulaError extends Error {
  readonly problems: string[];
  constructor(problems: string[], source = 'spawn formula') {
    super(`${source}: ${problems.length} problem(s)\n${problems.map(p => `  ${p}`).join('\n')}`);
    this.name = 'SpawnFormulaError';
    this.problems = problems;
  }
}

/** An own-key read — a computed key never reads the prototype chain. */
function own(map: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(map, key) ? Reflect.get(map, key) : undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An own-key write — defineProperty, not assignment: a lane or filter
 *  literally named '__proto__' must land as an own key, never trigger the
 *  prototype setter (the providers parser's convention). */
function put<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Reads + parses a spawn formula file. */
export function readSpawnFormula(file: string): SpawnFormula {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the path is the operator's configured ledger/formula, read-only
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new SpawnFormulaError([`cannot read ${file} — ${msgOf(err)}`], file);
  }
  return parseSpawnFormulaText(text, file);
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Splits the md — frontmatter block, then the prose body. */
export function parseSpawnFormulaText(text: string, source = 'spawn formula'): SpawnFormula {
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (block === null) {
    throw new SpawnFormulaError(
      ['a spawn formula is an md file — a --- frontmatter block, then the prose'],
      source
    );
  }
  let doc: unknown;
  try {
    // the regex's first capture group is always present when the block
    // matched, so ?? '' was dead defence (and no-unnecessary-condition)
    doc = parseYaml(block[1]);
  } catch (err) {
    throw new SpawnFormulaError([`invalid frontmatter YAML — ${msgOf(err)}`], source);
  }
  return spawnFormulaDoc(doc, source, text.slice(block[0].length));
}

const TOP_KEYS = new Set(['kind', 'version', 'questions', 'lanes', 'filters']);

class Diagnostic {
  constructor(
    readonly problems: string[],
    readonly path = ''
  ) {}

  at(field: string): Diagnostic {
    const separator = this.path === '' || field.startsWith('[') ? '' : '.';
    return new Diagnostic(this.problems, `${this.path}${separator}${field}`);
  }

  add(message: string): void {
    this.problems.push(`${this.path}: ${message}`);
  }
}

function checkKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  diag: Diagnostic
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) diag.at(key).add('unknown key');
  }
}

/** The whole document — every problem collected before the throw. */
export function spawnFormulaDoc(doc: unknown, source = 'spawn formula', prose = ''): SpawnFormula {
  const problems: string[] = [];
  if (!isRecord(doc)) {
    throw new SpawnFormulaError(['the frontmatter must be a map'], source);
  }
  const diag = new Diagnostic(problems);
  checkKeys(doc, TOP_KEYS, diag);
  if (doc.kind !== SPAWN_FORMULA_KIND) {
    problems.push(`kind: expected "${SPAWN_FORMULA_KIND}", got ${JSON.stringify(doc.kind)}`);
  }
  const version = versionOf(own(doc, 'version'), diag.at('version'));
  const lanes = lanesOf(own(doc, 'lanes'), diag.at('lanes'));
  const questions = questionsOf(own(doc, 'questions'), diag.at('questions'));
  validateOptions(questions, lanes, diag.at('questions'));
  const filters = filtersOf(doc.filters, problems);
  if (problems.length > 0) {
    throw new SpawnFormulaError(problems, source);
  }
  return {
    kind: SPAWN_FORMULA_KIND,
    version,
    questions,
    lanes,
    filters,
    prose: prose.trim(),
  };
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function versionOf(raw: unknown, diag: Diagnostic): number {
  if (raw === undefined) {
    return SPAWN_FORMULA_VERSION;
  }
  if (!positiveInt(raw)) {
    diag.add('must be a positive integer');
    return SPAWN_FORMULA_VERSION;
  }
  if (raw > SPAWN_FORMULA_VERSION) {
    diag.add(`v${raw} is newer than this parser understands (v${SPAWN_FORMULA_VERSION})`);
  }
  return raw;
}

/** The cost weight — absent (default 1) or a finite non-negative number.
 *  One complex conditional, one home. */
function validCostWeight(raw: unknown): boolean {
  return raw === undefined || (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0);
}

/** One lane's candidate list — provider required, costWeight finite and
 *  non-negative (default 1). */
const CANDIDATE_KEYS = new Set(['provider', 'model', 'costWeight']);

function decodeCandidate(raw: unknown, diag: Diagnostic): SpawnLaneCandidate | undefined {
  if (!isRecord(raw) || !nonEmpty(own(raw, 'provider'))) {
    diag.add('needs a non-empty provider');
    return undefined;
  }
  checkKeys(raw, CANDIDATE_KEYS, diag);
  const model = own(raw, 'model');
  const weight = own(raw, 'costWeight');
  if (Object.hasOwn(raw, 'model') && !nonEmpty(model))
    diag.at('model').add('must be a non-empty string');
  if (!validCostWeight(weight)) diag.at('costWeight').add('must be a finite number >= 0');
  return {
    provider: (raw['provider'] as string).trim(),
    ...(nonEmpty(model) ? { model: model.trim() } : {}),
    costWeight: typeof weight === 'number' ? weight : 1,
  };
}

function laneCandidates(raw: unknown, diag: Diagnostic): SpawnLaneCandidate[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    diag.add('must be a non-empty array of candidates');
    return [];
  }
  return raw.flatMap((entry, i) => {
    const candidate = decodeCandidate(entry, diag.at(`[${i}]`));
    return candidate === undefined ? [] : [candidate];
  });
}

function lanesOf(raw: unknown, diag: Diagnostic): Record<string, SpawnLaneCandidate[]> {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    diag.add('must declare at least one lane');
    return {};
  }
  const out: Record<string, SpawnLaneCandidate[]> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '' || name === '__proto__') {
      diag.add(`"${name}" is not a usable lane name`);
      continue;
    }
    const list = laneCandidates(value, diag.at(name));
    if (list.length > 0) {
      put(out, name, list);
    }
  }
  return out;
}

type QuestionSpec = { type: 'bool' } | { type: 'choice'; dynamic?: boolean };
const QUESTION_CONTRACT: Record<SpawnQuestionId, QuestionSpec> = {
  isolate_worthwhile: { type: 'bool' },
  capacity: { type: 'choice' },
  profile: { type: 'choice' },
  agent_kind: { type: 'choice', dynamic: true },
  lane: { type: 'choice' },
};
const BOOL_KEYS = new Set(['type', 'instructions']);
const CHOICE_KEYS = new Set([...BOOL_KEYS, 'options']);
const CAPACITY_OPTIONS = new Set(['current', 'subagent', 'worker']);

type Instructions = { instructions?: string };

function instructionsOf(raw: Record<string, unknown>, diag: Diagnostic): Instructions {
  const text = own(raw, 'instructions');
  if (Object.hasOwn(raw, 'instructions') && !nonEmpty(text))
    diag.at('instructions').add('must be a non-empty string');
  return nonEmpty(text) ? { instructions: text.trim() } : {};
}

function choiceQuestionOf(
  raw: Record<string, unknown>,
  spec: Extract<QuestionSpec, { type: 'choice' }>,
  diag: Diagnostic,
  instructions: Instructions
): FormulaQuestion | undefined {
  const dynamic = spec.dynamic === true && !Object.hasOwn(raw, 'options');
  const options = optionsOf(own(raw, 'options'), dynamic);
  if (options === undefined) {
    diag.at('options').add('must be a non-empty array of unique non-empty strings');
    return undefined;
  }
  return { type: 'choice', options, ...instructions };
}

function questionOf(
  raw: unknown,
  spec: QuestionSpec,
  diag: Diagnostic
): FormulaQuestion | undefined {
  if (!isRecord(raw)) {
    diag.add('must be a map with a type');
    return undefined;
  }
  if (own(raw, 'type') !== spec.type) {
    diag.at('type').add(`must be ${spec.type}`);
    return undefined;
  }
  const instructions = instructionsOf(raw, diag);
  checkKeys(raw, spec.type === 'bool' ? BOOL_KEYS : CHOICE_KEYS, diag);
  if (spec.type === 'bool') return { type: 'bool', ...instructions };
  return choiceQuestionOf(raw, spec, diag, instructions);
}

function optionsOf(raw: unknown, dynamic: boolean): string[] | undefined {
  if (raw === undefined && dynamic) return [];
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(nonEmpty)) return undefined;
  const options = raw.map(item => item.trim());
  return new Set(options).size === options.length ? options : undefined;
}

/** The five declared questions — missing ones are problems, extras are
 *  problems (the decider asks exactly this set). */
function questionsOf(raw: unknown, diag: Diagnostic): Record<SpawnQuestionId, FormulaQuestion> {
  const out = {} as Record<SpawnQuestionId, FormulaQuestion>;
  if (!isRecord(raw)) {
    diag.add(`must declare ${SPAWN_QUESTIONS.join(', ')}`);
    return out;
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(QUESTION_CONTRACT, key)) diag.at(key).add('not a spawn question');
  }
  for (const [id, spec] of Object.entries(QUESTION_CONTRACT)) {
    const node = diag.at(id);
    if (!Object.hasOwn(raw, id)) {
      node.add('missing');
    } else {
      const parsed = questionOf(own(raw, id), spec, node);
      if (parsed !== undefined) put(out, id, parsed);
    }
  }
  return out;
}

function validateOptions(
  questions: Partial<SpawnFormula['questions']>,
  lanes: SpawnFormula['lanes'],
  diag: Diagnostic
): void {
  if (questions.capacity?.type === 'choice') {
    for (const option of questions.capacity.options) {
      if (!CAPACITY_OPTIONS.has(option))
        diag.at('capacity.options').add(`"${option}" is not a capacity`);
    }
  }
  if (questions.lane?.type === 'choice') {
    for (const option of questions.lane.options) {
      if (!Object.hasOwn(lanes, option))
        diag.at('lane.options').add(`"${option}" names no declared lane`);
    }
  }
}

/** The filters — both default ON, an explicit boolean turns one off. */
function filtersOf(raw: unknown, problems: string[]): SpawnFilters {
  if (raw === undefined) {
    return { budget: true, capability: true };
  }
  if (!isRecord(raw)) {
    problems.push('filters: must be a map of booleans');
    return { budget: true, capability: true };
  }
  const KEYS = ['budget', 'capability'] as const;
  for (const key of Object.keys(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      problems.push(`filters.${key}: unknown filter (budget, capability)`);
    }
  }
  // the key set is closed — validate each known key by name, never index a bag
  const flagOf = (key: (typeof KEYS)[number], fallback: boolean): boolean => {
    const value = own(raw, key);
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
      problems.push(`filters.${key}: must be a boolean`);
      return fallback;
    }
    return value;
  };
  return { budget: flagOf('budget', true), capability: flagOf('capability', true) };
}

/** The candidates a lane offers, cheapest first — the decider's default
 *  when the agent_kind answer is not trusted. */
export function orderedLane(lane: SpawnLaneCandidate[]): SpawnLaneCandidate[] {
  return [...lane].sort((a, b) => a.costWeight - b.costWeight);
}
