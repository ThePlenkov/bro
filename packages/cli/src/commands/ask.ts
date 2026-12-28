/**
 * `bro ask [flags] "prompt"` — fan a prompt over the configured askers
 * in one call, or run a `kind = "ask"` plan file with --plan over the
 * same pipeline `bro run` uses. The fan-out core (askFanout) is the
 * one the askers plane verb runs too, so the CLI, REST POST
 * /planes/askers/ask, and the MCP bro_askers_ask tool serve one
 * contract.
 *
 *   bro ask [--agents a,b] [--role r] "prompt"
 *           fan the prompt over the selected askers — with no
 *           selector this refuses loud, naming the configured
 *           askers and their roles (never an all-askers default)
 *   bro ask --plan <file>
 *           run a `kind = "ask"` TOML plan
 *
 * Merged results print as JSON in asker/step order; any asker error
 * exits 1 with the error attributed in the merged doc.
 */
import {
  CommandError,
  EXIT,
  flag,
  loadConfig,
  passthroughExitCode,
  positionals,
} from '@broject/core';
import { runAskPlan, selectAskers, type AskPlan } from '@broject/ask';
import { resolvePlanDoc } from './plan.ts';
import type { BroPlugin } from '@broject/core';
import { publishAskEvents } from './ask-events.ts';

/** One asker's merged fan-out row — the shape every surface returns. */
export interface AskFanoutRow {
  asker: string;
  answer?: string;
  error?: string;
}

export interface AskFanoutResult {
  ok: boolean;
  asks: Record<string, AskFanoutRow>;
}

/** The loud empty-selection refusal, typed so the askers plane can map
 *  it to PlaneVerbError (client bug) without message string-matching.
 *  The message carries the configured askers + roles and the selection
 *  that matched nothing. */
export class AskSelectionError extends Error {
  override name = 'AskSelectionError';
}

/** Fan a prompt over the selected askers — the shared core behind
 *  `bro ask` and the askers plane's `ask` verb. Selection is the
 *  agents×role intersection over the config read fresh from `dir`; the
 *  empty intersection is the loud AskSelectionError, never a silent
 *  all-askers fan-out. Events are a later seam — this stays quiet. */
export async function askFanout(
  dir: string,
  opts: { prompt: string; agents?: string[]; role?: string }
): Promise<AskFanoutResult> {
  const cfg = loadConfig(dir);
  let selected: ReturnType<typeof selectAskers>;
  try {
    selected = selectAskers(cfg.ask, { agents: opts.agents, role: opts.role });
  } catch (err) {
    throw new AskSelectionError(err instanceof Error ? err.message : String(err));
  }
  const plan: AskPlan = {
    steps: selected.map(s => ({ id: s.name, asker: s.name, prompt: opts.prompt })),
  };
  const result = await runAskPlan(plan, dir);
  await publishAskEvents(dir, { selection: selected.map(s => s.name) }, result.asks);
  return result;
}

const VALUE_FLAGS = new Set(['--agents', '--role', '--plan']);

interface AskArgv {
  prompt?: string;
  agents?: string[];
  role?: string;
  plan?: string;
}

function parseAskArgv(argv: string[]): AskArgv {
  const plan = flag(argv, '--plan');
  const agentsArg = flag(argv, '--agents');
  const role = flag(argv, '--role');
  const positional = positionals(argv, VALUE_FLAGS, { strict: true });
  if (plan !== undefined && positional.length > 0) {
    throw new CommandError('error: pass a prompt or --plan, not both', EXIT.usage);
  }
  return {
    prompt: positional.length > 0 ? positional.join(' ') : undefined,
    agents: agentsArg === undefined ? undefined : agentsArg.split(',').map(a => a.trim()),
    role,
    plan,
  };
}

const USAGE = 'usage: bro ask [--agents a,b] [--role r] [--plan file] "prompt"';

export async function runAskCommand(argv: string[], plugins: readonly BroPlugin[]): Promise<void> {
  const sel = parseAskArgv(argv);
  if (sel.plan !== undefined) {
    // the shared resolve pipeline (parse → kind route → version gate →
    // planSchema) `bro run` applies — no second parser here either
    const { plugin, plan } = resolvePlanDoc(sel.plan, plugins);
    if (plugin.name !== 'ask' || !plugin.runPlan) {
      throw new Error(`${sel.plan}: expected a kind = "ask" plan, got kind = "${plugin.name}"`);
    }
    const result = await runAskPlan(plan as AskPlan);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      throw new CommandError('', passthroughExitCode(EXIT.error));
    }
    return;
  }
  if (sel.prompt === undefined || sel.prompt.trim() === '') {
    console.error(USAGE);
    process.exit(EXIT.usage);
  }
  let result: AskFanoutResult;
  try {
    result = await askFanout(process.cwd(), {
      prompt: sel.prompt,
      agents: sel.agents,
      role: sel.role,
    });
  } catch (err) {
    if (err instanceof AskSelectionError) {
      throw new CommandError(err.message, { kind: 'runtime' });
    }
    throw err;
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    throw new CommandError('', passthroughExitCode(EXIT.error));
  }
}
