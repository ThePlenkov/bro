/** askers plane — the configured advisor registry behind `bro ask` and
 *  the `kind = "ask"` plan. One wired verb — `ask` — fans a prompt over
 *  the agents×role intersection through the same askFanout core the
 *  CLI command runs, so MCP bro_askers_ask, REST POST
 *  /planes/askers/ask, and `bro ask` serve one contract. The registry
 *  read exposes askers + roles; config is read fresh on every call —
 *  a config change between calls is visible without re-creating the
 *  plane. */
import { AskSelectionError } from '@broject/ask';
import {
  js,
  loadConfig,
  PlaneVerbError,
  validateSchemaValue,
  verbsNotWired,
  type PlaneCtx,
  type PlaneDescriptor,
  type PlaneRow,
} from '@broject/core';
import { dispatchRead } from './helpers.ts';
import { askFanout, type AskPrompt } from '../commands/ask.ts';

const VERBS = ['ask'];
const ASK = 'ask';
const MAX_FANOUT_SEC = 120;

/** The advertised MCP schema is also the gate for direct and REST calls. */
const ASK_ARGS = js.obj(
  {
    prompt: { ...js.str, description: 'the question to fan out over the askers' },
    agents: {
      ...js.strList,
      minItems: 1,
      description: 'asker names to ask — intersected with role',
    },
    role: { ...js.str, description: 'ask every asker holding this role — intersected with agents' },
    timeoutSec: {
      type: 'number',
      exclusiveMinimum: 0,
      maximum: MAX_FANOUT_SEC,
      description: `Whole fan-out deadline in seconds (default and maximum ${MAX_FANOUT_SEC}); shorter asker limits still apply`,
    },
  },
  { anyOf: [{ required: ['prompt'] }] }
);

function askArgs(args: Record<string, unknown>): AskPrompt {
  const issue = validateSchemaValue(args, ASK_ARGS, ASK).at(0);
  if (issue) throw new PlaneVerbError('askers', ASK, `${issue.path} ${issue.message}`);
  return {
    prompt: args.prompt as string,
    agents: args.agents as string[] | undefined,
    role: args.role as string | undefined,
    timeoutSec: (args.timeoutSec as number | undefined) ?? MAX_FANOUT_SEC,
  };
}

const askerRow = (id: string, entry: { role: string; transport: string }): AskerRow => ({
  id,
  role: entry.role,
  transport: entry.transport,
});

/** askers — one configured advisor. */
export interface AskerRow extends PlaneRow {
  role: string;
  transport: string;
}

export function askersPlane(ctx: PlaneCtx): PlaneDescriptor {
  const dir = ctx.dir;
  // fresh per call — the config can change between calls
  const rows = (): AskerRow[] =>
    Object.entries(loadConfig(dir).ask.askers).map(([id, entry]) => askerRow(id, entry));
  const reads: Record<string, (a?: Record<string, unknown>) => unknown> = {
    /** the advisor registry — asker names + roles + transports */
    registry: async () => ({ askers: rows() }),
  };
  return {
    name: 'askers',
    reads: Object.keys(reads),
    verbs: VERBS,
    mcpVerbs: [ASK],
    restVerbs: [ASK],
    /** CLI twins — the `ask` verb and the registry read both mirror
     *  `bro ask` (spec: askers design). */
    cli: { [ASK]: 'ask', registry: 'ask' },
    readArgs: {
      list: { type: 'object', properties: {} },
      registry: { type: 'object', properties: {} },
    },
    verbArgs: { [ASK]: ASK_ARGS },
    /** read is config-backed (always answerable); `ask` is capable when
     *  at least one asker is configured — an empty registry hides the
     *  tool instead of serving all-error rows. */
    capabilities: async () => ({ read: true, ask: rows().length > 0 }),
    list: async () => rows(),
    get: async ref => rows().find(r => r.id === ref),
    read: (name, args) => dispatchRead('askers', reads, name, args),
    exec: async (verb, args) => {
      if (verb !== ASK) {
        return verbsNotWired('askers', VERBS)(verb, args);
      }
      try {
        const sel = askArgs(args);
        return await askFanout(dir, sel);
      } catch (err) {
        // the empty-selection refusal is caller input (a bad selector),
        // not a broken backend — the same client-bug verdict as a
        // mistyped arg; anything else propagates verbatim
        if (err instanceof AskSelectionError) {
          throw new PlaneVerbError('askers', ASK, err.message);
        }
        throw err;
      }
    },
  };
}
