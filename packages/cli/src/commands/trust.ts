/** `bro trust` — BRO-64 explicit TOFU approval lifecycle.
 *
 *  This bootstrap-core recovery command performs byte-level hashing and store
 *  maintenance only. It never imports, transpiles, or evaluates config.
 */
import { resolve } from 'node:path';
import {
  approveProjectConfigTrust,
  hasHelpFlag,
  printUsage,
  revokeProjectConfigTrust,
  SetupResolutionError,
} from '@broject/core';
import { runtimeFailure, usageFailure } from './command-failure.ts';

interface TrustArgs {
  path: string;
  revoke: boolean;
}

function parseTrustArgs(argv: string[]): TrustArgs {
  const positional: string[] = [];
  let revoke = false;
  for (const arg of argv) {
    if (arg === '--revoke') {
      revoke = true;
    } else if (arg === '--ci') {
      // Pipelines use the same explicit approval operation; the flag names
      // intent and never changes the command into a prompt.
    } else if (arg.startsWith('--')) {
      usageFailure();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) usageFailure();
  return { path: resolve(process.cwd(), positional[0] ?? '.'), revoke };
}

function reportSetupError(err: SetupResolutionError): never {
  console.error(JSON.stringify({ event: 'bro.trust', diagnostics: err.diagnostics }));
  runtimeFailure();
}

/** Explicitly approve or revoke the current repository's project-trust-class
 *  config digest. Approval output is exactly the full sha256 on stderr so a
 *  pipeline can capture it without parsing decoration. */
export function runTrustCommand(argv: string[]): void {
  if (hasHelpFlag(argv)) {
    printUsage('usage: bro trust [--ci] [--revoke] [<repo-path>]', 0);
  }
  const args = parseTrustArgs(argv);
  try {
    if (args.revoke) {
      revokeProjectConfigTrust({ cwd: args.path });
      return;
    }
    const approval = approveProjectConfigTrust({ cwd: args.path });
    console.error(approval.sha256);
  } catch (err) {
    if (err instanceof SetupResolutionError) reportSetupError(err);
    throw err;
  }
}
