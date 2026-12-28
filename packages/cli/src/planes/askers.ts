/** askers plane — the configured advisor registry behind `bro ask` and
 *  the `kind = "ask"` plan. One wired verb — `ask` — fans a prompt over
 *  the agents×role intersection through the same askFanout core the
 *  CLI command runs, so MCP bro_askers_ask, REST POST
 *  /planes/askers/ask, and `bro ask` serve one contract. The registry
 *  read exposes askers + roles; config is read fresh on every call —
 *  a config change between calls is visible without re-creating the
 *  plane. */
import {
  loadConfig,
  PlaneVerbError,
  verbsNotWired,
  type PlaneCtx,
  type PlaneDescriptor,
  type PlaneRow,
} from '@broject/core';
import { dispatchRead } from './helpers.ts';
import { askFanout, AskSelectionError } from '../commands/ask.ts';

const VERBS = ['ask'];
const ASK = 'ask';

/** The exec arg surface — types are checked here so a mistyped field
 *  is a client bug, not a silent cast. `agents` is an array of asker
 *  names; `timeoutSec` is declared for schema parity but v1 honors
 *  each asker's configured `timeoutSec` (the shared askFanout core
 *  owns fan-out timing). */
const ASK_ARG_TYPES: Record<string, 'string' | 'number' | 'boolean'> = {
  prompt: 'string',
  role: 'string',
};

interface AskVerbArgs {
  prompt: string;
  agents?: string[];
  role?: string;
  timeoutSec?: number;
}

/** exec args → the askFanout selection — PlaneVerbError on a mistyped
 *  field (client bug), the loud AskSelectionError on an empty
 *  intersection (mapped to PlaneVerbError at the exec boundary). */
function askArgs(args: Record<string, unknown>): AskVerbArgs {
  for (const [k, kind] of Object.entries(ASK_ARG_TYPES)) {
    // eslint-disable-next-line security/detect-object-injection -- keys iterate the fixed ASK_ARG_TYPES allowlist over client args
    const v = args[k];
    if (v !== undefined && (typeof v !== kind || v === '')) {
      throw new PlaneVerbError('askers', ASK, `${k} must be a non-empty ${kind}`);
    }
  }
  if (args['prompt'] === undefined) {
    throw new PlaneVerbError('askers', ASK, 'prompt must be a non-empty string');
  }
  const agents = args['agents'];
  if (
    agents !== undefined &&
    (!Array.isArray(agents) || agents.some(a => typeof a !== 'string' || a === ''))
  ) {
    throw new PlaneVerbError('askers', ASK, 'agents must be an array of non-empty strings');
  }
  const timeoutSec = args['timeoutSec'];
  if (
    timeoutSec !== undefined &&
    (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutSec) || timeoutSec <= 0)
  ) {
    throw new PlaneVerbError('askers', ASK, 'timeoutSec must be a positive number');
  }
  return {
    prompt: args['prompt'] as string,
    agents: agents as string[] | undefined,
    role: args['role'] as string | undefined,
    timeoutSec: timeoutSec as number | undefined,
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
    verbArgs: {
      [ASK]: {
        type: 'object',
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', description: 'the question to fan out over the askers' },
          agents: {
            type: 'array',
            items: { type: 'string' },
            description: 'asker names to ask — intersected with role',
          },
          role: {
            type: 'string',
            description: 'ask every asker holding this role — intersected with agents',
          },
          timeoutSec: {
            type: 'number',
            description: "fan-out bound — reserved; v1 uses each asker's configured timeout",
          },
        },
        anyOf: [{ required: ['prompt'] }],
      },
    },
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
