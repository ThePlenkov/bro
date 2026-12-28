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

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

function parseStep(raw: unknown, i: number, errors: string[]): AskStep | undefined {
  const at = `steps[${i}]`;
  if (!isRecord(raw)) {
    errors.push(`${at}: must be a table ([[steps]])`);
    return undefined;
  }
  for (const k of Object.keys(raw)) {
    if (!STEP_KEYS.has(k)) {
      errors.push(`${at}.${k}: unknown key — allowed: ${[...STEP_KEYS].join(', ')}`);
    }
  }
  const step: AskStep = { id: '', asker: '', prompt: '' };
  if (!nonEmpty(raw.id)) {
    errors.push(`${at}.id: required non-empty string — it is the output key`);
  } else {
    step.id = raw.id.trim();
  }
  if (!nonEmpty(raw.asker)) {
    errors.push(`${at}.asker: required non-empty string naming an asker`);
  } else {
    step.asker = raw.asker.trim();
  }
  if (!nonEmpty(raw.prompt)) {
    errors.push(`${at}.prompt: required non-empty string — the question to ask`);
  } else {
    step.prompt = raw.prompt;
  }
  return errors.length > 0 && !nonEmpty(step.id) ? undefined : step;
}

/** Validate an already-parsed plan document — the plugin planSchema.
 *  Throws one error listing every problem so the author fixes the
 *  file once instead of iterating on single failures. */
export function parseAskPlan(doc: unknown, source = 'plan'): AskPlan {
  const errors: string[] = [];
  if (!isRecord(doc)) {
    throw new Error(`${source}: plan must be a TOML table`);
  }
  if (doc.kind !== undefined && doc.kind !== PLAN_KIND) {
    errors.push(`kind: expected "${PLAN_KIND}" (got ${JSON.stringify(doc.kind)})`);
  }
  for (const k of Object.keys(doc)) {
    if (!TOP_KEYS.has(k)) {
      errors.push(`${k}: unknown key — allowed: ${[...TOP_KEYS].join(', ')}`);
    }
  }
  checkPlanVersion(doc.version, PLAN_KIND, PLAN_VERSION, errors);

  if (doc.concurrency !== undefined) {
    const c = doc.concurrency;
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 1) {
      errors.push(`concurrency: must be an integer ≥1 (got ${JSON.stringify(c)})`);
    }
  }

  const rawSteps = doc.steps;
  const steps: AskStep[] = [];
  if (rawSteps === undefined) {
    errors.push('steps: required — an ask plan with no steps runs nothing');
  } else if (!Array.isArray(rawSteps)) {
    errors.push('steps: must be an array of tables ([[steps]])');
  } else {
    const seen = new Set<string>();
    rawSteps.forEach((raw, i) => {
      const step = parseStep(raw, i, errors);
      if (step && step.id !== '') {
        if (seen.has(step.id)) {
          errors.push(`steps[${i}].id "${step.id}": duplicate — ids are output keys`);
        } else {
          seen.add(step.id);
        }
      }
      if (step && step.id !== '' && nonEmpty(step.asker) && nonEmpty(step.prompt)) {
        steps.push(step);
      }
    });
  }

  if (errors.length > 0) {
    throw new Error(`${source}:\n  ${errors.join('\n  ')}`);
  }
  return {
    concurrency: doc.concurrency as number | undefined,
    steps,
  };
}
