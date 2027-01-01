import { type CliSubContract, definePlugin } from '@broject/core';
import { runArenaCommand } from './arena.ts';

const SETUP_CONTRACT: CliSubContract = {
  flags: {
    '<experiment-config>': 'strict JSON frozen experiment config',
    '--root <dir>': 'experiments root — default ~/.local/state/bro/arena/experiments',
    '--json': 'machine-readable materialization result',
  },
  exits: {
    0: 'bundle materialized or verified existing',
    1: 'input/integrity failure',
    2: 'usage',
  },
};

const RUN_CONTRACT: CliSubContract = {
  flags: {
    '<experimentId>': 'the frozen experiment id',
    '--root <dir>': 'experiments root',
  },
  exits: {
    1: 'verified bundle, but execution refused until BRO-70.2/.3 implement the isolated runner',
    2: 'usage',
  },
};

const EXPORT_CONTRACT: CliSubContract = {
  flags: {
    '<experimentId> <jsonl>': 'frozen experiment id and output JSONL path',
    '--root <dir>': 'experiments root',
    '--json': 'machine-readable export result',
  },
  exits: {
    0: 'canonical rows and sidecars written',
    1: 'invalid run ledger/integrity failure',
    2: 'usage',
  },
};

const ABORT_CONTRACT: CliSubContract = {
  flags: {
    '<runId>': 'globally unique run id',
    '--reason <text>': 'REQUIRED — the operator reason recorded in the append-only marker',
    '--root <dir>': 'experiments root',
    '--json': 'machine-readable abort result',
  },
  exits: { 0: 'abort marker present', 1: 'unknown/ambiguous/terminal run', 2: 'usage' },
};

/** `bro arena` — BRO-70's frozen repeated-measurement control surface.
 *  Lives outside the registry file because that file is a CodeScene
 *  hotspot on declaration count — a new command belongs in its own
 *  module, the array only collects. */
export const arenaPlugin = definePlugin({
  // No `skill` yet: arena execution requires the BRO-70.2/.3 slices;
  // this command already owns the frozen setup/export/abort surface.
  name: 'arena',
  group: 'self',
  summary: 'Frozen repeated-measurement arena — setup|run|export|abort',
  run: runArenaCommand,
  contract: {
    subs: {
      setup: SETUP_CONTRACT,
      run: RUN_CONTRACT,
      export: EXPORT_CONTRACT,
      abort: ABORT_CONTRACT,
    },
  },
});
