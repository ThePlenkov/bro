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
import { flagZone, positionals } from './args.ts';
import { runtimeFailure, usageFailure } from './command-failure.ts';

interface TrustArgs {
  path: string;
  revoke: boolean;
}

const TRUST_BOOL_FLAGS = new Set(['--ci', '--revoke']);

function parseTrustArgs(argv: string[]): TrustArgs {
  for (const arg of flagZone(argv)) {
    if (arg.startsWith('-') && !TRUST_BOOL_FLAGS.has(arg)) usageFailure();
  }
  const positional = positionals(argv, new Set(), { boolFlags: TRUST_BOOL_FLAGS, strict: true });
  if (positional.length > 1 || positional.some(path => path === '')) usageFailure();
  return {
    path: resolve(process.cwd(), positional[0] ?? '.'),
    revoke: flagZone(argv).includes('--revoke'),
  };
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
    printUsage('usage: bro trust [--ci] [--revoke] [repo-path]', 0);
  }
  const args = parseTrustArgs(argv);
  try {
    if (args.revoke) {
      revokeProjectConfigTrust({ cwd: args.path });
      return;
    }
    const approval = approveProjectConfigTrust({ cwd: args.path });
    process.stderr.write(`${approval.sha256}\n`);
  } catch (err) {
    if (err instanceof SetupResolutionError) reportSetupError(err);
    throw err;
  }
}
