/**
 * setup-config-load — BRO-64 fixed-layer discovery and setup-time loading.
 *
 * This module composes the pure layering rule with the evaluator. It does
 * not implement TOFU: the caller supplies the trust decision as
 * `projectTrusted`. That keeps this slice honest — an untrusted
 * project-trust-class file is never executed here, while the next slice can
 * decide that bit through the trust store, prompt, or CI opt-in.
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitTry } from './git.ts';
import { ioPathKind } from './io.ts';
import {
  evaluateSetupConfigFile,
  hashSetupConfigFile,
  type SetupConfigEvalOptions,
  type VerifiedPresetResolver,
} from './setup-config-eval.ts';
import { layerSetupConfigs, type BroSetupConfig } from './setup-config.ts';

export type SetupConfigLayer = 'global' | 'project' | 'local';
export type SetupConfigTrustClass = 'implicit' | 'project';

export interface SetupConfigFileHit {
  layer: SetupConfigLayer;
  path: string;
  exists: boolean;
  trustClass: SetupConfigTrustClass;
  /** hashing root and restricted-closure boundary for this layer. */
  root: string;
}

export interface SetupConfigDiscoveryOptions {
  cwd?: string;
  /** explicit repository root; otherwise git rev-parse from cwd. */
  repoRoot?: string;
  /** test/operator home override; defaults to os.homedir(). */
  homeDir?: string;
}

export interface LoadSetupConfigOptions extends SetupConfigDiscoveryOptions {
  /** The trust decision owned by BRO-64's TOFU slice. Default false:
   *  project-trust-class config is hashed/discovered but never executed. */
  projectTrusted?: boolean;
  verifiedPresets?: VerifiedPresetResolver;
}

export interface LoadedSetupConfigLayer {
  layer: SetupConfigLayer;
  path: string;
  trustClass: SetupConfigTrustClass;
  trusted: boolean;
  evaluated: boolean;
  hash: string;
  closure: string[];
  config?: BroSetupConfig;
}

export interface SetupConfigLoadResult {
  config: BroSetupConfig;
  layers: LoadedSetupConfigLayer[];
  configHashes: { global?: string; project?: string; local?: string };
  projectConfigTrusted: boolean;
}

/** Resolve the containing worktree root without inventing a non-repository
 *  project layer. Global config remains discoverable outside repositories. */
export function setupRepoRoot(cwd: string): string | null {
  const probed = gitTry(['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (probed.code !== 0) return null;
  const root = probed.out.trim();
  return root === '' ? null : root;
}

export function globalSetupConfigPath(homeDir = homedir()): string {
  return join(homeDir, '.config', 'bro', 'bro.config.ts');
}

type HitInput = Omit<SetupConfigFileHit, 'exists'>;

function hit(input: HitInput): SetupConfigFileHit {
  return { ...input, exists: ioPathKind(input.path) === 'file' };
}

function gitSucceeds(root: string, args: string[]): boolean {
  return gitTry(['-C', root, ...args]).code === 0;
}

interface TrackedEntriesInput {
  repoRoot: string;
  pathspec: string;
}

function trackedEntries(input: TrackedEntriesInput): string[] | null {
  const tracked = gitTry(['-C', input.repoRoot, 'ls-files', '--', input.pathspec]);
  if (tracked.code !== 0) return null;
  return tracked.out.split('\n').filter(entry => entry !== '');
}

function localTrustClass(repoRoot: string): SetupConfigTrustClass {
  const ignored = gitSucceeds(repoRoot, ['check-ignore', '-q', '--no-index', '--', '.bro']);
  const fileEntries = trackedEntries({ repoRoot, pathspec: ':(icase).bro/bro.local.config.ts' });
  const directoryEntries = trackedEntries({ repoRoot, pathspec: ':(icase).bro' });
  if (fileEntries === null || directoryEntries === null) return 'project';
  const fileTracked = fileEntries.length > 0;
  const directoryTracked = directoryEntries.some(entry => entry.toLowerCase() === '.bro');
  return ignored && !fileTracked && !directoryTracked ? 'implicit' : 'project';
}

/** Discover exactly BRO-64's three fixed files in precedence order
 *  global → project → local. No legacy JSON file and no extra layer is
 *  part of this facade config surface. */
export function discoverSetupConfigFiles(
  options: SetupConfigDiscoveryOptions = {}
): SetupConfigFileHit[] {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = options.repoRoot ?? setupRepoRoot(cwd);
  const globalPath = globalSetupConfigPath(options.homeDir);
  const layers = [
    hit({ layer: 'global', path: globalPath, trustClass: 'implicit', root: dirname(globalPath) }),
  ];
  if (repoRoot === null) return layers;
  const projectPath = join(repoRoot, 'bro.config.ts');
  const localPath = join(repoRoot, '.bro', 'bro.local.config.ts');
  layers.push(
    hit({ layer: 'project', path: projectPath, trustClass: 'project', root: repoRoot }),
    hit({ layer: 'local', path: localPath, trustClass: localTrustClass(repoRoot), root: repoRoot })
  );
  return layers;
}

interface LayerTrustInput {
  layer: SetupConfigFileHit;
  projectTrusted: boolean;
}

function layerTrusted(input: LayerTrustInput): boolean {
  return input.layer.trustClass === 'implicit' || input.projectTrusted;
}

interface EvalOptionsInput {
  layer: SetupConfigFileHit;
  resolver: VerifiedPresetResolver | undefined;
}

function evalOptions(input: EvalOptionsInput): SetupConfigEvalOptions {
  return {
    root: input.layer.root,
    restricted: input.layer.trustClass === 'project',
    ...(input.resolver === undefined ? {} : { verifiedPresets: input.resolver }),
  };
}

interface LoadOneLayerInput {
  layer: SetupConfigFileHit;
  trusted: boolean;
  resolver: VerifiedPresetResolver | undefined;
}

function loadOneLayer(input: LoadOneLayerInput): LoadedSetupConfigLayer {
  const options = evalOptions({ layer: input.layer, resolver: input.resolver });
  if (!input.trusted) {
    const hashed = hashSetupConfigFile(input.layer.path, options);
    return { ...layerShape({ ...input, evaluated: false }), ...hashed };
  }
  const evaluated = evaluateSetupConfigFile(input.layer.path, options);
  return {
    ...layerShape({ ...input, evaluated: true }),
    hash: evaluated.hash,
    closure: evaluated.closure,
    config: evaluated.config,
  };
}

interface LayerShapeInput {
  layer: SetupConfigFileHit;
  trusted: boolean;
  evaluated: boolean;
}

function layerShape(
  input: LayerShapeInput
): Omit<LoadedSetupConfigLayer, 'hash' | 'closure' | 'config'> {
  return {
    layer: input.layer.layer,
    path: input.layer.path,
    trustClass: input.layer.trustClass,
    trusted: input.trusted,
    evaluated: input.evaluated,
  };
}

/** Load all presently existing fixed layers. Evaluation happens only in
 *  this setup path and only for layers whose trust class permits it; the
 *  returned `config` is the exact per-slot/per-alias replacement product
 *  consumed by BRO-63's resolver. */
interface SetupConfigAccumulator {
  layers: LoadedSetupConfigLayer[];
  configs: BroSetupConfig[];
  configHashes: SetupConfigLoadResult['configHashes'];
}

function absorbLoadedLayer(loaded: LoadedSetupConfigLayer, acc: SetupConfigAccumulator): void {
  acc.layers.push(loaded);
  acc.configHashes[loaded.layer] = loaded.hash;
  if (loaded.config !== undefined) acc.configs.push(loaded.config);
}

export function loadSetupConfig(options: LoadSetupConfigOptions = {}): SetupConfigLoadResult {
  const projectTrusted = options.projectTrusted ?? false;
  const acc: SetupConfigAccumulator = { layers: [], configs: [], configHashes: {} };
  for (const layer of discoverSetupConfigFiles(options)) {
    if (!layer.exists) continue;
    absorbLoadedLayer(
      loadOneLayer({
        layer,
        trusted: layerTrusted({ layer, projectTrusted }),
        resolver: options.verifiedPresets,
      }),
      acc
    );
  }
  return {
    config: layerSetupConfigs(acc.configs),
    layers: acc.layers,
    configHashes: acc.configHashes,
    projectConfigTrusted:
      projectTrusted && acc.layers.some(layer => layer.trustClass === 'project'),
  };
}
