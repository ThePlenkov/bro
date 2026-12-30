/** BRO-63 facade-lock emission for `bro setup --facade-lock`.
 *
 *  The legacy setup command owns repo wiring; this module owns only the
 *  resolution bridge. Its filesystem access is inside core's guarded io
 *  seam (input read, artifact hashing, lock read/write) — no direct fs
 *  calls belong here.
 */
import { resolve } from 'node:path';
import {
  loadSetupConfig,
  readResolutionInputFile,
  type ResolutionInputFile,
  runBroLockSetup,
  SetupResolutionError,
} from '@broject/core';
import { runtimeFailure } from './command-failure.ts';
import { cliVersion } from './githooks.ts';

/** Optional-value flag parse for `--facade-lock`: bare means the zero-plugin
 *  default input; a non-flag following token is the JSON input path. */
export function parseFacadeLockArg(argv: string[]): false | string {
  const index = argv.indexOf('--facade-lock');
  const value = index >= 0 ? argv[index + 1] : undefined;
  return index < 0 ? false : value !== undefined && !value.startsWith('--') ? value : '';
}

function facadeResolutionInput(inputPath: string): ResolutionInputFile {
  if (inputPath !== '') return readResolutionInputFile(resolve(process.cwd(), inputPath));
  const setupConfig = loadSetupConfig({ cwd: process.cwd() });
  return {
    ...(setupConfig.config.slots === undefined ? {} : { slots: setupConfig.config.slots }),
    ...(setupConfig.config.aliases === undefined ? {} : { aliases: setupConfig.config.aliases }),
    configHashes: setupConfig.configHashes,
    projectConfigTrusted: setupConfig.projectConfigTrusted,
  };
}

export function runFacadeLockResolution(
  inputPath: string,
  checkOnly: boolean,
  dryRun = false
): void {
  try {
    const loaded = facadeResolutionInput(inputPath);
    const input = {
      ...loaded,
      coreVersion: loaded.coreVersion ?? cliVersion(),
    };
    const emitted = runBroLockSetup(input, { check: checkOnly, dryRun, cwd: process.cwd() });
    console.error(
      JSON.stringify({
        event: 'bro.setup.resolution',
        outcome: emitted.outcome,
        lockPath: emitted.lockPath,
        summary: emitted.summary,
        diagnostics: emitted.diagnostics,
      })
    );
  } catch (err) {
    if (err instanceof SetupResolutionError) {
      console.error(
        JSON.stringify({ event: 'bro.setup.resolution', diagnostics: err.diagnostics })
      );
      runtimeFailure();
    }
    throw err;
  }
}
