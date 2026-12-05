/**
 * Production wiring for the `bro ship` intent path (bead bro-l42lx.2):
 * the embedded ship formula, the production EngineMap (pipeline-engines.ts,
 * which binds every ship stage), the bd task store, and the customer /
 * signing-key resolution `bro pipeline run` and `delegate` use.
 */
import { bdActor, taskStore } from '@broject/core';
import { pipelineKey } from '@broject/pipeline';
import { engines } from '../pipeline-engines.ts';
import { embeddedFormula, SHIP_FORMULA } from '../ship-drive.ts';
import type { ShipArgs } from './ship-args.ts';
import type { ShipIntentDeps } from './ship-intent.ts';

/** `--customer` → `$BRO_CUSTOMER` → the bd actor (resolveRunCustomer's
 *  precedence); nobody to accept the run is a loud usage failure. */
export function resolveShipCustomer(
  dir: string,
  flag: string | undefined,
  env = process.env
): string {
  const pick = [flag, env.BRO_CUSTOMER, bdActor(dir)].map(v => v?.trim() ?? '').find(v => v !== '');
  if (pick === undefined) {
    throw new Error('ship: cannot resolve the run customer — pass --customer or set BRO_CUSTOMER');
  }
  return pick;
}

/** A bead-shaped target names a bead only when the store has it; a
 *  store outage propagates (fail loud, never "free text"). */
export function beadExists(id: string): boolean {
  return taskStore(process.cwd()).get(id) !== undefined;
}

export function intentDeps(args: ShipArgs, dir = process.cwd()): ShipIntentDeps {
  return {
    dir,
    formula: embeddedFormula(SHIP_FORMULA),
    engines: f =>
      engines(dir, {
        formula: f.name,
        formulaSha: f.sha,
        admitIntents: ['spawn'],
        ...(args.maxSlices !== undefined ? { maxSlices: args.maxSlices } : {}),
      }),
    tasks: taskStore(dir),
    customer: flag => resolveShipCustomer(dir, flag),
    key: () => pipelineKey(),
    interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
    out: line => process.stdout.write(`${line}\n`),
    log: line => process.stderr.write(`${line}\n`),
  };
}
