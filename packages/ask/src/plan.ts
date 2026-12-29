/**
 * `kind = "ask"` plans — an ordered list of prompt steps fanned out
 * over registered askers. Steps declare `{ id, asker, prompt }`; answers
 * are gathered concurrently up to `concurrency` (default from config)
 * and merged in declaration order.
 */
import { checkPlanVersion, PLAN_ENVELOPE_KEYS } from '@broject/core';

export const PLAN_KIND = 'ask';
export const PLAN_VERSION = 1;

const TOP_KEYS = new Set([...PLAN_ENVELOPE_KEYS, 'concurrency', 'steps']);
const STEP_KEYS = new Set(['id', 'asker', 'prompt']);

export interface AskStep {
  id: string;
  asker: string;
  prompt: string;
}

export interface AskPlan {
  concurrency?: number;
  steps: AskStep[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function checkKeys(
  table: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errors: string[],
  prefix = ''
): void {
  for (const key of Object.keys(table)) {
    if (allowed.has(key)) continue;
    errors.push(`${prefix}${key}: unknown key — allowed: ${[...allowed].join(', ')}`);
  }
}

function checkEnvelope(doc: Record<string, unknown>, errors: string[]): void {
  if (doc.kind !== PLAN_KIND) {
    errors.push(`kind: expected "${PLAN_KIND}" (got ${JSON.stringify(doc.kind)})`);
  }
  if (doc.$schema !== undefined && typeof doc.$schema !== 'string') {
    errors.push('$schema: must be a string');
  }
  checkKeys(doc, TOP_KEYS, errors);
  checkPlanVersion(doc.version, PLAN_KIND, PLAN_VERSION, errors);
}

function parseConcurrency(raw: unknown, errors: string[]): number | undefined {
  if (raw === undefined) return undefined;
  const limit = typeof raw === 'number' ? raw : Number.NaN;
  if (Number.isInteger(limit) && limit >= 1) return limit;
  errors.push(`concurrency: must be an integer ≥1 (got ${JSON.stringify(raw)})`);
  return undefined;
}

function requiredString(value: unknown, message: string, errors: string[]): string {
  if (typeof value === 'string' && value.trim() !== '') return value;
  errors.push(message);
  return '';
}

function parseStep(raw: unknown, i: number, errors: string[]): AskStep | undefined {
  const at = `steps[${i}]`;
  if (!isRecord(raw)) {
    errors.push(`${at}: must be a table ([[steps]])`);
    return undefined;
  }
  checkKeys(raw, STEP_KEYS, errors, `${at}.`);
  const id = requiredString(
    raw.id,
    `${at}.id: required non-empty string — it is the output key`,
    errors
  );
  const asker = requiredString(
    raw.asker,
    `${at}.asker: required non-empty string naming an asker`,
    errors
  );
  const prompt = requiredString(
    raw.prompt,
    `${at}.prompt: required non-empty string — the question to ask`,
    errors
  );
  return id ? { id: id.trim(), asker: asker.trim(), prompt } : undefined;
}

function stepEntries(raw: unknown, errors: string[]): unknown[] {
  if (!Array.isArray(raw)) {
    errors.push('steps: required array of tables ([[steps]])');
    return [];
  }
  if (raw.length === 0) errors.push('steps: at least one step is required');
  return raw;
}

function parseSteps(raw: unknown, errors: string[]): AskStep[] {
  const seen = new Set<string>();
  const steps: AskStep[] = [];
  stepEntries(raw, errors).forEach((value, i) => {
    const step = parseStep(value, i, errors);
    if (!step) return;
    if (seen.has(step.id)) {
      errors.push(`steps[${i}].id "${step.id}": duplicate — ids are output keys`);
    }
    seen.add(step.id);
    steps.push(step);
  });
  return steps;
}

/** Validate an already-parsed plan document — the plugin planSchema.
 *  Throws one error listing every problem so the author fixes the
 *  file once instead of iterating on single failures. */
export function parseAskPlan(doc: unknown, source = 'plan'): AskPlan {
  const errors: string[] = [];
  if (!isRecord(doc)) {
    throw new Error(`${source}: plan must be a TOML table`);
  }
  checkEnvelope(doc, errors);
  const concurrency = parseConcurrency(doc.concurrency, errors);
  const steps = parseSteps(doc.steps, errors);
  if (errors.length > 0) {
    throw new Error(`${source}:\n  ${errors.join('\n  ')}`);
  }
  return { concurrency, steps };
}
