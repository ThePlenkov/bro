import { loadConfig } from '@broject/core';
import type { AskPlan, AskStep } from './plan.ts';
import { dispatchTransport, type TransportRegistry } from './transports.ts';

export interface AskStepResult {
  asker: string;
  answer?: string;
  error?: string;
}

export interface AskPlanResult {
  ok: boolean;
  asks: Record<string, AskStepResult>;
}

export interface RunAskPlanOptions {
  transports?: TransportRegistry;
}

export async function runAskPlan(
  plan: AskPlan,
  dir = process.cwd(),
  opts: RunAskPlanOptions = {}
): Promise<AskPlanResult> {
  const cfg = loadConfig(dir);
  const cap = Math.max(1, plan.concurrency ?? cfg.ask.concurrency);

  const results: Record<string, AskStepResult> = Object.create(null);
  const it = plan.steps.values();
  await Promise.all(
    Array.from({ length: Math.min(cap, plan.steps.length) }, async () => {
      for (const step of it) {
        results[step.id] = await runStep(step, cfg.ask.askers, opts.transports);
      }
    })
  );

  const ordered: Record<string, AskStepResult> = Object.create(null);
  for (const step of plan.steps) {
    ordered[step.id] = results[step.id]!;
  }
  return { ok: !Object.values(ordered).some(stepFailed), asks: ordered };
}

export async function applyAskPlan(
  plan: AskPlan,
  dir = process.cwd(),
  opts: RunAskPlanOptions = {}
): Promise<number> {
  const result = await runAskPlan(plan, dir, opts);
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

async function runStep(
  step: AskStep,
  askers: ReturnType<typeof loadConfig>['ask']['askers'],
  transports?: TransportRegistry
): Promise<AskStepResult> {
  const entry = askers[step.asker];
  if (entry === undefined) {
    return { asker: step.asker, error: `${step.asker}: asker is not configured` };
  }
  try {
    const answer = await dispatchTransport(
      entry.transport,
      { name: step.asker, entry },
      step.prompt,
      transports
    );
    return { asker: step.asker, answer };
  } catch (err) {
    return { asker: step.asker, error: err instanceof Error ? err.message : String(err) };
  }
}

function stepFailed(r: AskStepResult): boolean {
  return r.error !== undefined;
}
