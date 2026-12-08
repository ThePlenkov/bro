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

/** The whole document — every problem collected before the throw. */
export function spawnFormulaDoc(doc: unknown, source = 'spawn formula', prose = ''): SpawnFormula {
  const problems: string[] = [];
  if (!isRecord(doc)) {
    throw new SpawnFormulaError(['the frontmatter must be a map'], source);
  }
  for (const key of Object.keys(doc)) {
    if (!TOP_KEYS.has(key)) {
      problems.push(`${key}: unknown key`);
    }
  }
  if (doc.kind !== SPAWN_FORMULA_KIND) {
    problems.push(`kind: expected "${SPAWN_FORMULA_KIND}", got ${JSON.stringify(doc.kind)}`);
  }
  const version = versionOf(doc.version, problems);
  const lanes = lanesOf(doc.lanes, problems);
  const questions = questionsOf(doc.questions, lanes, problems);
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

function versionOf(raw: unknown, problems: string[]): number {
  if (raw === undefined) {
    return SPAWN_FORMULA_VERSION;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    problems.push('version: must be a positive integer');
    return SPAWN_FORMULA_VERSION;
  }
  if (raw > SPAWN_FORMULA_VERSION) {
    problems.push(
      `version: v${raw} is newer than this parser understands (v${SPAWN_FORMULA_VERSION})`
    );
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
function laneCandidates(lane: string, raw: unknown, problems: string[]): SpawnLaneCandidate[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    problems.push(`lanes.${lane}: must be a non-empty array of candidates`);
    return [];
  }
  const out: SpawnLaneCandidate[] = [];
  raw.forEach((entry, i) => {
    if (!isRecord(entry) || !nonEmpty(entry.provider)) {
      problems.push(`lanes.${lane}[${i}]: needs a non-empty provider`);
      return;
    }
    const weight = entry.costWeight;
    if (!validCostWeight(weight)) {
      problems.push(`lanes.${lane}[${i}].costWeight: must be a finite number >= 0`);
      return;
    }
    out.push({
      provider: entry.provider.trim(),
      ...(nonEmpty(entry.model) ? { model: entry.model.trim() } : {}),
      costWeight: typeof weight === 'number' ? weight : 1, // validated above — number-or-absent
    });
  });
  return out;
}

function lanesOf(raw: unknown, problems: string[]): Record<string, SpawnLaneCandidate[]> {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    problems.push('lanes: must declare at least one lane');
    return {};
  }
  const out: Record<string, SpawnLaneCandidate[]> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name.trim() === '' || name === '__proto__') {
      problems.push(`lanes: "${name}" is not a usable lane name`);
      continue;
    }
    const list = laneCandidates(name, value, problems);
    if (list.length > 0) {
      put(out, name, list);
    }
  }
  return out;
}

/** The choice question — declared options validate, absent options are
 *  filled by the decider from the live candidates. */
function choiceQuestion(
  id: string,
  raw: Record<string, unknown>,
  problems: string[]
): FormulaQuestion | undefined {
  if (raw.options === undefined) {
    return { type: 'choice', options: [] } as FormulaQuestion;
  }
  const options = optionsOf(raw.options);
  if (options === undefined) {
    problems.push(`questions.${id}.options: must be non-empty strings`);
    return undefined;
  }
  return { type: 'choice', options } as FormulaQuestion;
}

/** The score question — 2–10 levels (the judge's bound). */
function scoreQuestion(
  id: string,
  raw: Record<string, unknown>,
  problems: string[]
): FormulaQuestion | undefined {
  const levels = optionsOf(raw.levels);
  if (levels === undefined || levels.length < 2 || levels.length > 10) {
    problems.push(`questions.${id}.levels: must be 2–10 non-empty strings`);
    return undefined;
  }
  return { type: 'score', levels } as FormulaQuestion;
}

/** Per-type validators — the dispatch table. Adding a question type costs
 *  one row here, not one branch in a cascade. */
const QUESTION_TYPES: Record<
  string,
  (id: string, raw: Record<string, unknown>, problems: string[]) => FormulaQuestion | undefined
> = {
  bool: () => ({ type: 'bool' }) as FormulaQuestion,
  choice: choiceQuestion,
  score: scoreQuestion,
};

/** A typed question — the type names its validator in the table; an
 *  unknown type is a problem, never a guess. */
function questionOf(id: string, raw: unknown, problems: string[]): FormulaQuestion | undefined {
  if (!isRecord(raw)) {
    problems.push(`questions.${id}: must be a map with a type`);
    return undefined;
  }
  const validate = typeof raw.type === 'string' ? QUESTION_TYPES[raw.type] : undefined;
  if (validate === undefined) {
    problems.push(`questions.${id}.type: must be one of bool|choice|score`);
    return undefined;
  }
  const parsed = validate(id, raw, problems);
  if (parsed === undefined) return undefined;
  const instructions = nonEmpty(raw.instructions) ? raw.instructions.trim() : undefined;
  return (instructions === undefined ? parsed : { ...parsed, instructions }) as FormulaQuestion;
}

function optionsOf(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of raw) {
    if (!nonEmpty(item)) {
      return undefined;
    }
    out.push(item.trim());
  }
  return out;
}

/** The five declared questions — missing ones are problems, extras are
 *  problems (the decider asks exactly this set). */
function questionsOf(
  raw: unknown,
  lanes: Record<string, SpawnLaneCandidate[]>,
  problems: string[]
): Record<SpawnQuestionId, FormulaQuestion> {
  const out = {} as Record<SpawnQuestionId, FormulaQuestion>;
  if (!isRecord(raw)) {
    problems.push(`questions: must declare ${SPAWN_QUESTIONS.join(', ')}`);
    return out;
  }
  for (const key of Object.keys(raw)) {
    if (!(SPAWN_QUESTIONS as readonly string[]).includes(key)) {
      problems.push(`questions.${key}: not a spawn question (${SPAWN_QUESTIONS.join(', ')})`);
    }
  }
  for (const id of SPAWN_QUESTIONS) {
    if (!Object.hasOwn(raw, id)) {
      problems.push(`questions.${id}: missing`);
      continue;
    }
    const parsed = questionOf(id, own(raw, id), problems);
    if (parsed === undefined) {
      continue;
    }
    if (id === 'lane' && parsed.type === 'choice' && parsed.options.length > 0) {
      for (const option of parsed.options) {
        if (!Object.hasOwn(lanes, option)) {
          problems.push(`questions.lane.options: "${option}" names no declared lane`);
        }
      }
    }
    put(out, id, parsed);
  }
  return out;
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
  const valueOf = (key: (typeof KEYS)[number], fallback: boolean): boolean => {
    const value = own(raw, key);
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
      problems.push(`filters.${key}: must be a boolean`);
      return fallback;
    }
    return value;
  };
  return { budget: valueOf('budget', true), capability: valueOf('capability', true) };
}

/** The candidates a lane offers, cheapest first — the decider's default
 *  when the agent_kind answer is not trusted. */
export function orderedLane(lane: SpawnLaneCandidate[]): SpawnLaneCandidate[] {
  return [...lane].sort((a, b) => a.costWeight - b.costWeight);
}
