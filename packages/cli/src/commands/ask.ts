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
  AskSelectionError,
  runAskPlan,
  selectAskers,
  type AskPlan,
  type AskPlanResult,
  type AskSelection,
} from '@broject/ask';
import {
  type BroPlugin,
  CommandError,
  EXIT,
  flag,
  hasHelpFlag,
  loadConfig,
  positionals,
  printUsage,
} from '@broject/core';
import { resolvePlanDoc } from './plan.ts';
import { publishAskEvents } from './ask-events.ts';

export interface AskPrompt extends AskSelection {
  prompt: string;
  timeoutSec?: number;
}

/** The plugin stamps the source after validation. It is not an authored plan key. */
export type SourcedAskPlan = AskPlan & { planSource?: string };

/** Every entry point records one run. Resolve selection, bindings and
 * event policy from the same config snapshot, even for a long fan-out. */
export async function askFanout(
  dir: string,
  request: AskPrompt | SourcedAskPlan
): Promise<AskPlanResult> {
  const config = loadConfig(dir);
  const isPlan = 'steps' in request;
  const plan = isPlan
    ? request
    : {
        steps: selectAskers(config.ask, request).map(({ name }) => ({
          id: name,
          asker: name,
          prompt: request.prompt,
        })),
      };
  const result = await runAskPlan(plan, dir, {
    config: config.ask,
    timeoutSec: isPlan ? undefined : request.timeoutSec,
  });
  const selection = [...new Set(plan.steps.map(step => step.asker))];
  const planSource = isPlan ? request.planSource : undefined;
  await publishAskEvents(dir, { selection, planSource }, result.asks, { config });
  return result;
}

const VALUE_FLAGS = new Set(['--agents', '--role', '--plan']);
const USAGE = `usage: bro ask [--agents a,b] [--role r] "prompt"
       bro ask --plan <file.toml>

Choose at least one selector; --agents and --role intersect.
Use a kind = "ask" plan for per-step prompts, without selectors.
Prints merged JSON in declaration order; any failed step exits 1.`;

function parseAskArgv(argv: string[]): AskPrompt | { plan: string } {
  const plan = flag(argv, '--plan');
  const agentsArg = flag(argv, '--agents');
  const role = flag(argv, '--role');
  const positional = positionals(argv, VALUE_FLAGS, { strict: true });
  if (plan !== undefined) {
    const promptInputs = [agentsArg, role, ...positional];
    if (promptInputs.some(value => value !== undefined)) {
      throw new CommandError('error: --plan cannot be combined with --agents, --role or a prompt', {
        kind: 'usage',
      });
    }
    return { plan };
  }
  const prompt = positional.join(' ');
  if (!prompt.trim()) printUsage(USAGE, EXIT.usage);
  return { prompt, agents: agentsArg?.split(',').map(a => a.trim()), role };
}

export async function printAsk(request: AskPrompt | SourcedAskPlan): Promise<void> {
  let result: AskPlanResult;
  try {
    result = await askFanout(process.cwd(), request);
  } catch (err) {
    if (err instanceof AskSelectionError) {
      throw new CommandError(err.message, { kind: 'config', cause: err });
    }
    throw err;
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) throw new CommandError('', { kind: 'runtime' });
}

export async function runAskCommand(argv: string[], plugins: readonly BroPlugin[]): Promise<void> {
  if (hasHelpFlag(argv)) printUsage(USAGE, EXIT.ok);
  const request = parseAskArgv(argv);
  if (!('plan' in request)) return printAsk(request);
  const { plugin, plan } = resolvePlanDoc(request.plan, plugins);
  if (plugin.name !== 'ask' || !plugin.runPlan) {
    throw new CommandError(
      `${request.plan}: expected a kind = "ask" plan, got kind = "${plugin.name}"`,
      {
        kind: 'usage',
      }
    );
  }
  await plugin.runPlan(plan);
}
