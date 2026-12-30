import { definePlugin } from '@broject/core';
import { runTrustCommand } from './trust.ts';

/** `bro trust` — BRO-64 explicit TOFU approval lifecycle. Lives outside
 *  the registry file because that file is a CodeScene hotspot on
 *  declaration count — a new command belongs in its own module, the
 *  array only collects. */
export const trustPlugin = definePlugin({
  name: 'trust',
  summary: 'Approve or revoke project config trust-on-first-use content hashes',
  run: runTrustCommand,
  contract: {
    flags: {
      '--ci': 'pipeline spelling of explicit approval (never prompts)',
      '--revoke': 'delete this repository approval instead of recording it',
    },
    exits: {
      0: 'approval hash printed, revocation completed, or no approval existed to revoke',
      1: 'project config absent, store corrupt, or config unscannable/forbidden',
      2: 'usage — unknown flag or multiple paths',
    },
  },
});
