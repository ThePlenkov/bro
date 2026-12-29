import { isIntegerIndexKey, loadConfig, type AskerEntry, type AskSection } from '@broject/core';
import type { AskPlan } from './plan.ts';
import {
  dispatchTransport,
  requireAsker,
  withRunTransports,
  type TransportRegistry,
} from './transports.ts';
import { TransportFailure, type AskErrorInfo } from './transports/shared.ts';

export interface AskStepResult {
  /** The original id, including when the JSON key needed escaping. */
  id: string;
  asker: string;
  answer?: string;
  error?: string;
  errorInfo?: AskErrorInfo;
}

export interface AskPlanResult {
  ok: boolean;
  asks: Record<string, AskStepResult>;
}

export interface RunAskPlanOptions {
  transports?: TransportRegistry;
  /** Use the same registry snapshot for selection and execution. */
  config?: AskSection;
  /** Whole fan-out bound, including queue time. Never raises an asker's own limit. */
  timeoutSec?: number;
}

interface WorkItem {
  entry: AskerEntry;
  prompt: string;
  result: AskStepResult;
}

/** JS enumerates array-index keys first even on null-prototype objects.
 * Escape those and the escape character itself, leaving all other ids intact. */
export function askResultKey(id: string): string {
  return isIntegerIndexKey(id) || id.startsWith('~') ? `~${id}` : id;
}

export async function runAskPlan(
  plan: AskPlan,
  dir = process.cwd(),
  opts: RunAskPlanOptions = {}
): Promise<AskPlanResult> {
  if (!plan.steps.length) throw new Error('steps: an ask plan requires at least one step');
  const deadline = performance.now() + (opts.timeoutSec ?? Infinity) * 1000;
  const cfg = opts.config ?? loadConfig(dir).ask;
  const cap = Math.max(1, plan.concurrency ?? cfg.concurrency);
  // Resolve every binding before the first (potentially billable) dispatch.
  const items: WorkItem[] = plan.steps.map(({ id, asker, prompt }) => ({
    entry: requireAsker(cfg, asker, `step "${id}"`),
    prompt,
    result: { id, asker },
  }));
  const queue = items.values();
  await withRunTransports(async transports => {
    const worker = async () => {
      for (const item of queue) await runStep(item, transports, deadline);
    };
    await Promise.all(Array.from({ length: Math.min(cap, items.length) }, worker));
  }, opts.transports);

  const asks = Object.fromEntries(items.map(({ result }) => [askResultKey(result.id), result]));
  Object.setPrototypeOf(asks, null);
  return { ok: items.every(({ result }) => result.error === undefined), asks };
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
  item: WorkItem,
  transports: TransportRegistry,
  deadline: number
): Promise<void> {
  const { entry, prompt, result } = item;
  try {
    const remaining = deadline - performance.now();
    if (remaining < 1) {
      throw new TransportFailure(`${result.asker}: fan-out timed out before dispatch`, {
        errorClass: 'Timeout',
      });
    }
    const timeoutSec = Math.min(entry.timeoutSec, Math.ceil(remaining) / 1000);
    const asker = { name: result.asker, entry: { ...entry, timeoutSec } };
    result.answer = await dispatchTransport(entry.transport, asker, prompt, transports);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const prefix = `${result.asker}: `;
    result.error = message.startsWith(prefix) ? message : prefix + message;
    result.errorInfo = err instanceof TransportFailure ? err.info : { errorClass: 'Transport' };
  }
}
