/**
 * Async config discovery — the probe-path twin of config.ts's layer
 * scan (bro-olc46). The sync scan can block the event loop for the
 * whole git probe budget on a cold cache (hookCacheDir → spawnSync git
 * rev-parse, execFileSync for .ts fallbacks); inside a parallel probe
 * sweep that stall freezes unrelated probes. Every IO here rides async
 * edges: gitCommonDirAsync, fs/promises for stats/reads/writes, and
 * dynamic import() for .ts config evaluation (the sync path's
 * createRequire + execFileSync fallback exists only because require()
 * cannot load ESM-syntax .ts on Node ≤24 — import() has no such
 * constraint). Every pure decision — record validation, candidate
 * absorption, the merge tail — is shared with the sync path through
 * config.ts's exported helpers, so both paths answer identically.
 *
 * This module is deliberately the IO seam: paths and layer names are
 * the contract here, while config.ts keeps the domain logic.
 */
import {
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDirAsync } from './git.ts';
import {
  type FileProbe,
  hookCacheDirAsync,
  probesHoldAsync,
  readCacheFileAsync,
  statProbeAsync,
  writeCacheFileAsync,
} from './hook-cache.ts';
import {
  absorbLayerRaw,
  decodeConfigText,
  type BroConfig,
  buildLayerRecord,
  CONFIG_LAYER_FILES,
  CONFIG_LAYERS,
  configFromLayers,
  type ConfigLayerHit,
  type ConfigLayerName,
  type ConfigLayersResult,
  type ConfigSection,
  gitfilePinsCommon,
  globalConfigDir,
  layerRecordFile,
  layerRecordKey,
  layerRecordShape,
  unwrapDefault,
  warnConfigLoadFailure,
} from './config.ts';

/** Async `readConfigFile` — the probe-path twin (bro-olc46): JSON reads
 *  ride fs/promises and .ts configs evaluate through dynamic import(),
 *  so no spawnSync/execFileSync ever runs on the async probe path. The
 *  decode is the SHARED helper (bro-2dc review wave) — the async path
 *  accepts exactly the JSONC the sync path accepts, `__proto__`
 *  handling included. */
async function readConfigFileAsync(name: string, path: string): Promise<unknown> {
  try {
    if (name.endsWith('.ts')) {
      return await loadTsConfigAsync(name, path);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path joins the scan's own layer dir with a fixed CONFIG_LAYER_FILES name
    return decodeConfigText(await readFileAsync(path, 'utf8'));
  } catch (err) {
    warnConfigLoadFailure(name, err);
    return undefined;
  }
}

/** Async .ts config evaluation. The sync path needs createRequire +
 *  an execFileSync subprocess fallback because require() cannot load
 *  ESM-syntax .ts on Node ≤24 — the async path has no such constraint:
 *  dynamic import() honors the same type-stripping format detection for
 *  both ESM- and CJS-flavored configs, and unwrapDefault normalizes the
 *  namespace shape either way. */
async function loadTsConfigAsync(name: string, path: string): Promise<unknown> {
  if (!(process.features as { typescript?: unknown }).typescript) {
    console.error(
      `warning: ${name} needs Node >=22.18 (native type stripping) — using jsonl-only stores`
    );
    return undefined;
  }
  const abs = resolve(path);
  // eslint-disable-next-line -- no-unsanitized/method false positive: abs is resolve() of a fixed CONFIG_LAYER_FILES candidate inside the scan's own layer dirs; the imported value stays unknown until absorbLayerRaw validates it
  return unwrapDefault(await import(pathToFileURL(abs).href));
}

/** Async `mainWorktreeRoot` — the probe-path twin (bro-olc46): the git
 *  probe rides gitCommonDirAsync and the sibling scan overlaps on
 *  fs/promises, so config discovery inside a parallel sweep never runs
 *  spawnSync on the event loop. */
async function mainWorktreeRootAsync(cwd: string): Promise<string | null> {
  const common = await gitCommonDirAsync(cwd, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return null;
  }
  if (basename(common) === '.git') {
    return dirname(common);
  }
  const parent = dirname(common);
  let names: string[] = [];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- parent is the git-common-derived sibling root, never caller input
    names = await readdirAsync(parent);
  } catch {
    return null;
  }
  const matches = await Promise.all(
    names.map(async name => {
      const dir = join(parent, name);
      const gitfile = join(dir, '.git');
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- gitfile is the sibling-dir .git marker the scan itself constructed
        if (!(await statAsync(gitfile)).isFile()) {
          return undefined;
        }
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- same sibling-marker read as the stat above
        return gitfilePinsCommon(await readFileAsync(gitfile, 'utf8'), dir, common)
          ? dir
          : undefined;
      } catch {
        return undefined; // unreadable sibling — skip
      }
    })
  );
  return matches.find((dir): dir is string => dir !== undefined) ?? null;
}

/** Async `readLayerRecord` — the probe-fingerprint stats overlap. */
async function readLayerRecordAsync(
  cacheDir: string | null,
  base: string,
  layer: ConfigLayerName
): Promise<{ hit: ConfigLayerHit | null; broken: string[] } | undefined> {
  if (cacheDir === null) {
    return undefined;
  }
  try {
    const file = layerRecordFile(cacheDir, layerRecordKey(base, layer), layer);
    const rec = await readCacheFileAsync(file);
    if (rec === undefined) {
      return undefined;
    }
    const shape = layerRecordShape(rec, base, layer);
    if (shape === undefined || !(await probesHoldAsync(shape.probes))) {
      return undefined;
    }
    return { hit: shape.hit, broken: shape.broken };
  } catch {
    return undefined; // any cache failure → live scan (fail-open)
  }
}

/** Async `writeLayerRecord` — fire-and-forget safe: the write twin
 *  never throws, so the scan need not await persistence. */
interface LayerScanResult {
  probes: FileProbe[];
  hit: ConfigLayerHit | null;
  broken: string[];
}

async function writeLayerRecordAsync(
  cacheDir: string | null,
  base: string,
  layer: ConfigLayerName,
  result: LayerScanResult
): Promise<void> {
  if (cacheDir === null) {
    return;
  }
  const record = buildLayerRecord(base, layer, result.probes, result.hit, result.broken);
  if (record === undefined) {
    return;
  }
  await writeCacheFileAsync(
    layerRecordFile(cacheDir, layerRecordKey(base, layer), layer),
    record,
    'config-layer-'
  );
}

/** The mutable scan state threaded through one layer scan — grouping
 *  it keeps the scan drivers inside the argument-count budget instead
 *  of passing three parallel arrays positionally. */
interface LayerScanSink {
  layers: ConfigLayerHit[];
  broken: string[];
  probes?: FileProbe[];
}

/** Async `probeLayerCandidate` — stat and read ride fs/promises. */
async function probeLayerCandidateAsync(
  layer: ConfigLayerName,
  dir: string,
  name: string,
  sink: LayerScanSink
): Promise<'missing' | 'broken' | 'loaded'> {
  const path = join(dir, name);
  const probe = await statProbeAsync(path);
  sink.probes?.push(probe);
  if (!probe.exists) {
    return 'missing';
  }
  return absorbLayerRaw(
    layer,
    dir,
    name,
    path,
    await readConfigFileAsync(name, path),
    sink.layers,
    sink.broken
  );
}

/** Async `scanConfigLayerDir` — same first-existing-file-wins semantics;
 *  the candidate order is a precedence contract, so names stay serial. */
async function scanConfigLayerDirAsync(
  layer: ConfigLayerName,
  dir: string,
  sink: LayerScanSink
): Promise<boolean> {
  // eslint-disable-next-line security/detect-object-injection -- layer is the ConfigLayerName union, a compile-time-fixed key set
  for (const name of CONFIG_LAYER_FILES[layer]) {
    const verdict = await probeLayerCandidateAsync(layer, dir, name, sink);
    if (verdict !== 'missing') {
      return verdict === 'loaded';
    }
  }
  return false;
}

async function scanConfigLayerAsync(
  layer: ConfigLayerName,
  dirs: string[],
  sink: LayerScanSink
): Promise<void> {
  // The async IO boundaries below already convert stat/read failures to
  // values; this top-level guard keeps the empty-scan exit explicit.
  if (dirs.length === 0) return;
  for (const dir of dirs) {
    if (await scanConfigLayerDirAsync(layer, dir, sink)) {
      return;
    }
  }
}

/** Async `loadConfig` — the probe-path twin (bro-olc46). The sync twin's
 *  layer scan can block the event loop for the whole git probe budget on
 *  a cold cache (hookCacheDir → spawnSync git rev-parse, execFileSync
 *  for .ts fallbacks); inside a parallel probe sweep that stall freezes
 *  unrelated probes. Every IO here rides the async twins: git probes,
 *  cache reads/writes, fingerprint stats, config file reads, and .ts
 *  evaluation through dynamic import() instead of the subprocess
 *  fallback. The merge itself is the shared pure configFromLayers, so
 *  both paths answer identically. */
export async function loadConfigAsync(
  cwd: string = process.cwd(),
  sections: Record<string, ConfigSection<unknown>> = {},
  only?: readonly ConfigLayerName[]
): Promise<BroConfig & Record<string, unknown>> {
  return configFromLayers(await loadConfigLayersAsync(cwd, only), sections);
}

/** Async `loadConfigLayers` — see loadConfigAsync for why this twin
 *  exists. Same layer order, same per-layer record cache contract; the
 *  three layers scan serially because the record write keys on the
 *  scan's own probe list. */
export async function loadConfigLayersAsync(
  cwd: string = process.cwd(),
  only?: readonly ConfigLayerName[]
): Promise<ConfigLayersResult> {
  const base = resolve(cwd);
  const cacheDir = await hookCacheDirAsync(base);
  let projectDirs: string[] | null = null;
  const dirs = async (): Promise<string[]> => {
    if (projectDirs !== null) {
      return projectDirs;
    }
    const mainRoot = await mainWorktreeRootAsync(base);
    projectDirs = [
      ...new Set([base, mainRoot].filter((d): d is string => d !== null && d.trim() !== '')),
    ];
    return projectDirs;
  };
  const layers: ConfigLayerHit[] = [];
  const broken: string[] = [];
  const want = (layer: ConfigLayerName): boolean => only === undefined || only.includes(layer);
  for (const layer of CONFIG_LAYERS) {
    if (!want(layer)) {
      continue;
    }
    const record = await readLayerRecordAsync(cacheDir, base, layer);
    if (record !== undefined) {
      if (record.hit !== null) {
        layers.push(record.hit);
      }
      broken.push(...record.broken);
      continue;
    }
    const sink: LayerScanSink = { layers: [], broken: [], probes: [] };
    await scanConfigLayerAsync(
      layer,
      layer === 'global' ? [globalConfigDir()] : await dirs(),
      sink
    );
    layers.push(...sink.layers);
    broken.push(...sink.broken);
    await writeLayerRecordAsync(cacheDir, base, layer, {
      probes: sink.probes ?? [],
      hit: sink.layers[0] ?? null,
      broken: sink.broken,
    });
  }
  return { layers, broken };
}
