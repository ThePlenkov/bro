/** BRO-63 facade-lock emission for `bro setup --facade-lock`.
 *
 *  The legacy setup command owns repo wiring; this module owns only the
 *  resolution bridge. Its filesystem access is inside core's guarded io
 *  seam (input read, artifact hashing, lock read/write) — no direct fs
 *  calls belong here.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  createDecisionPolicyProjection,
  createStaticPriorityProjection,
  DECISION_POLICY_PROJECTION_KEY,
  loadSetupConfig,
  type ProjectConfigTrustResolution,
  type ResolutionInputFile,
  readResolutionInputFile,
  resolveProjectConfigTrust,
  runBroLockSetup,
  type SetupDiagnostic,
  type SetupProjectTrustProof,
  SetupResolutionError,
  STATIC_PRIORITY_PROJECTION_KEY,
  TRUST_PROJECT_CONFIG_ENV,
} from '@broject/core';
import { materializeResolutionArtifacts } from '@broject/core/artifact-fetch';
import {
  REGISTRY_SOURCES_PROJECTION_KEY,
  resolveRegistrySources,
} from '@broject/core/registry-sources';
import { runtimeFailure } from './command-failure.ts';
import { cliVersion } from './githooks.ts';

/** Optional-value flag parse for `--facade-lock`: bare means the zero-plugin
 *  default input; a non-flag following token is the JSON input path. */
export function parseFacadeLockArg(argv: string[]): false | string {
  const index = argv.indexOf('--facade-lock');
  const value = index >= 0 ? argv[index + 1] : undefined;
  return index < 0 ? false : value !== undefined && !value.startsWith('--') ? value : '';
}

interface FacadeResolutionInput {
  input: ResolutionInputFile;
  trust: ProjectConfigTrustResolution | null;
  diagnostics: SetupDiagnostic[];
}

function promptTrustAnswer(question: string): Promise<string | null> {
  return new Promise(resolve => {
    const readline = createInterface({ input: process.stdin, output: process.stderr });
    let settled = false;
    const finish = (answer: string | null): void => {
      if (settled) return;
      settled = true;
      readline.close();
      resolve(answer);
    };
    readline.question(`${question} `, answer => {
      finish(answer);
    });
    readline.once('close', () => {
      finish(null);
    });
  });
}

function ciEnvironment(): boolean {
  const values = [
    process.env.CI,
    process.env.GITHUB_ACTIONS,
    process.env.GITLAB_CI,
    process.env.BUILDKITE,
    process.env.TF_BUILD,
    process.env.JENKINS_URL,
  ];
  return values.some(
    value => value !== undefined && value !== '' && value.toLowerCase() !== 'false'
  );
}

function projectTrustProof(
  trust: ProjectConfigTrustResolution
): SetupProjectTrustProof | undefined {
  if (!trust.trusted) return undefined;
  const { sha256, layerHashes } = trust;
  if (sha256 === undefined) return undefined;
  if (layerHashes === undefined) return undefined;
  return { sha256, layerHashes };
}

function setupResolutionSections(
  config: ReturnType<typeof loadSetupConfig>['config']
): Pick<ResolutionInputFile, 'slots' | 'aliases' | 'skills'> {
  return {
    ...(config.slots === undefined ? {} : { slots: config.slots }),
    ...(config.aliases === undefined ? {} : { aliases: config.aliases }),
    ...(config.skills === undefined ? {} : { skills: config.skills }),
  };
}

function decisionProjections(config: ReturnType<typeof loadSetupConfig>['config']) {
  return {
    [STATIC_PRIORITY_PROJECTION_KEY]: createStaticPriorityProjection(
      config.decide?.priorityTable ?? []
    ),
    [DECISION_POLICY_PROJECTION_KEY]: createDecisionPolicyProjection({
      ...(config.decide?.metaBudgetRatio === undefined
        ? {}
        : { metaBudgetRatio: config.decide.metaBudgetRatio }),
      ...(config.decide?.shadowLogMaxBytes === undefined
        ? {}
        : { shadowLogMaxBytes: config.decide.shadowLogMaxBytes }),
    }),
  };
}

function facadeInputFromSetupConfig(
  setupConfig: ReturnType<typeof loadSetupConfig>
): Pick<FacadeResolutionInput, 'input' | 'diagnostics'> {
  const registries = resolveRegistrySources(setupConfig.config.sources ?? []);
  return {
    input: {
      ...setupResolutionSections(setupConfig.config),
      configHashes: setupConfig.configHashes,
      projectConfigTrusted: setupConfig.projectConfigTrusted,
      projections: {
        [REGISTRY_SOURCES_PROJECTION_KEY]: registries.projection,
        ...decisionProjections(setupConfig.config),
      },
    },
    diagnostics: registries.diagnostics,
  };
}

async function trustedFacadeResolutionInput(): Promise<FacadeResolutionInput> {
  const interactive = process.stdin.isTTY === true && !ciEnvironment();
  const trust = await resolveProjectConfigTrust({
    cwd: process.cwd(),
    interactive,
    prompt: interactive ? promptTrustAnswer : undefined,
  });
  if (trust.warning !== undefined) console.error(JSON.stringify(trust.warning));
  if (trust.status === 'refused') runtimeFailure(2);
  const projectTrust = projectTrustProof(trust);
  const setupConfig = loadSetupConfig({
    cwd: process.cwd(),
    projectTrusted: trust.trusted,
    ...(projectTrust === undefined ? {} : { projectTrust }),
  });
  const resolved = facadeInputFromSetupConfig(setupConfig);
  return { trust, input: resolved.input, diagnostics: resolved.diagnostics };
}

async function facadeResolutionInput(inputPath: string): Promise<FacadeResolutionInput> {
  if (inputPath !== '') {
    return {
      input: readResolutionInputFile(resolve(process.cwd(), inputPath)),
      trust: null,
      diagnostics: [],
    };
  }
  return trustedFacadeResolutionInput();
}

function ciTrustLog(trust: ProjectConfigTrustResolution | null): Record<string, unknown> {
  if (trust?.status !== 'ci-opt-in') return {};
  return {
    projectConfigTrust: {
      status: trust.status,
      env: `${TRUST_PROJECT_CONFIG_ENV}=1`,
    },
  };
}

export async function runFacadeLockResolution(
  inputPath: string,
  checkOnly: boolean,
  dryRun = false
): Promise<void> {
  let inputDiagnostics: SetupDiagnostic[] = [];
  let materializedDiagnostics: SetupDiagnostic[] = [];
  try {
    const loaded = await facadeResolutionInput(inputPath);
    inputDiagnostics = loaded.diagnostics;
    const input = {
      ...loaded.input,
      coreVersion: loaded.input.coreVersion ?? cliVersion(),
    };
    const materialized = await materializeResolutionArtifacts(input);
    materializedDiagnostics = materialized.diagnostics;
    const emitted = runBroLockSetup(materialized.input, {
      check: checkOnly,
      dryRun,
      cwd: process.cwd(),
    });
    console.error(
      JSON.stringify({
        event: 'bro.setup.resolution',
        outcome: emitted.outcome,
        lockPath: emitted.lockPath,
        summary: emitted.summary,
        diagnostics: [...loaded.diagnostics, ...materialized.diagnostics, ...emitted.diagnostics],
        ...ciTrustLog(loaded.trust),
      })
    );
  } catch (err) {
    if (err instanceof SetupResolutionError) {
      console.error(
        JSON.stringify({
          event: 'bro.setup.resolution',
          diagnostics: [...inputDiagnostics, ...materializedDiagnostics, ...err.diagnostics],
        })
      );
      runtimeFailure();
    }
    throw err;
  }
}
