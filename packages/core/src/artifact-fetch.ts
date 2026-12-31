/** artifact-fetch — BRO-66 setup-time artifact materialization.
 *
 *  Resolution proper is deterministic and synchronous, so network and archive
 *  mechanics live in this pre-pass. Every registry artifact is fetched from
 *  its immutable record, extracted into a fresh staging tree, hashed as a
 *  file tree, and only then promoted into the content-addressed cache keyed
 *  by the pinned tree hash. Mismatch, malformed archives, transport failure,
 *  and missing artifact records are all fatal structured setup errors: there
 *  is no partial-install fallback. Diagnostics redact URL query strings and
 *  userinfo because artifact URLs are the one place registry data commonly
 *  carries transport credentials.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  cachedTreeMatches,
  extractArchive,
  promoteStaging,
  verifyExtractedTree,
} from './artifact-cache.ts';
import {
  artifactCacheRoot,
  artifactFailure,
  type ArtifactContext,
  type ArtifactFetchOptions,
  type ArtifactMaterialization,
  type ResolutionArtifactMaterialization,
  validArtifactOptions,
  validatePinnedHash,
  locatorDetails,
} from './artifact-context.ts';
import { gitArchive } from './artifact-git.ts';
import { tarballArchive } from './artifact-http.ts';
import { ioEnsureDirectory, ioRemoveArtifactTree } from './io.ts';
import type {
  RegistryArtifactLocator,
  ResolutionPlugin,
  SetupResolutionInput,
} from './resolution.ts';
import { SetupResolutionError, type SetupDiagnostic } from './setup-error.ts';
import { comparePathBytes } from './tree-manifest.ts';

export type {
  ArtifactFetchOptions,
  ArtifactMaterialization,
  ResolutionArtifactMaterialization,
} from './artifact-context.ts';

interface ArchiveResult {
  bytes: Buffer;
  diagnostics: SetupDiagnostic[];
}

type ArchiveHandler = (ctx: ArtifactContext) => Promise<ArchiveResult>;

const ARCHIVE_HANDLERS = new Map<RegistryArtifactLocator['type'], ArchiveHandler>([
  ['tarball', async ctx => ({ ...(await tarballArchive(ctx)), diagnostics: [] })],
  ['git', async ctx => gitArchive(ctx)],
]);

function archiveHandler(locator: RegistryArtifactLocator): ArchiveHandler {
  const handler = ARCHIVE_HANDLERS.get(locator.type);
  if (handler === undefined) throw new TypeError(`unknown artifact locator type: ${locator.type}`);
  return handler;
}

type RegistryOrigin = Extract<ResolutionPlugin['origin'], { type: 'registry' }>;

function registryOrigin(plugin: ResolutionPlugin): RegistryOrigin {
  if (plugin.origin.type !== 'registry') {
    throw new TypeError('only registry artifacts need materialization');
  }
  return plugin.origin;
}

function artifactLocator(
  plugin: ResolutionPlugin,
  origin: RegistryOrigin
): RegistryArtifactLocator {
  if (origin.artifact !== undefined) return origin.artifact;
  artifactFailure({
    plugin,
    code: 'fetch.artifact_unspecified',
    message: 'registry artifact has no fetchable artifact record',
    details: { source: origin.source },
  });
}

interface PreparedArtifact {
  ctx: ArtifactContext;
  treeHash: string;
  canonical: string;
  staging: string;
}

function stagingPath(cacheRoot: string): string {
  return join(cacheRoot, 'staging', `${process.pid}.${randomBytes(8).toString('hex')}`);
}

function prepareArtifact(
  plugin: ResolutionPlugin,
  optionsInput: ArtifactFetchOptions
): PreparedArtifact {
  const origin = registryOrigin(plugin);
  const locator = artifactLocator(plugin, origin);
  const options = validArtifactOptions(optionsInput);
  const cacheRoot = artifactCacheRoot(options);
  const ctx: ArtifactContext = { plugin, locator, options, cacheRoot };
  validatePinnedHash(ctx);
  const treeHash = origin.treeHash;
  const canonical = join(cacheRoot, 'trees', treeHash);
  const staging = stagingPath(cacheRoot);
  try {
    ioEnsureDirectory(join(cacheRoot, 'trees'));
    ioEnsureDirectory(staging);
  } catch (err) {
    artifactFailure({
      plugin,
      code: 'fetch.artifact_cache_failed',
      message: 'artifact cache staging directories could not be prepared',
      details: {
        ...locatorDetails(locator),
        cachePath: cacheRoot,
        cause: (err as Error).message,
      },
    });
  }
  return { ctx, treeHash, canonical, staging };
}

function enforceArchiveBound(prepared: PreparedArtifact, bytes: number): void {
  if (bytes <= prepared.ctx.options.maxArtifactBytes) return;
  artifactFailure({
    plugin: prepared.ctx.plugin,
    code: 'fetch.artifact_too_large',
    message: 'artifact archive exceeds its byte bound',
    details: {
      ...locatorDetails(prepared.ctx.locator),
      maxBytes: prepared.ctx.options.maxArtifactBytes,
    },
  });
}

async function materializePrepared(prepared: PreparedArtifact): Promise<ArtifactMaterialization> {
  const archive = await archiveHandler(prepared.ctx.locator)(prepared.ctx);
  enforceArchiveBound(prepared, archive.bytes.length);
  extractArchive(prepared.ctx, archive.bytes, prepared);
  verifyExtractedTree(prepared.ctx, prepared);
  if (!cachedTreeMatches(prepared)) {
    promoteStaging(prepared.ctx, prepared);
  }
  return { artifactPath: prepared.canonical, diagnostics: archive.diagnostics };
}

type MaterializationOutcome = { result: ArtifactMaterialization } | { failure: unknown };

async function attemptMaterialization(prepared: PreparedArtifact): Promise<MaterializationOutcome> {
  try {
    return { result: await materializePrepared(prepared) };
  } catch (error) {
    return { failure: error };
  }
}

function cleanupStaging(prepared: PreparedArtifact, outcome: MaterializationOutcome): void {
  try {
    ioRemoveArtifactTree(prepared.staging);
  } catch (err) {
    // An artifact failure already carries the actionable provenance; do not
    // replace it with a secondary cleanup failure. Cleanup failure only owns
    // the diagnostic when materialization otherwise succeeded.
    if ('failure' in outcome) return;
    artifactFailure({
      plugin: prepared.ctx.plugin,
      code: 'fetch.artifact_cache_failed',
      message: 'artifact staging tree could not be cleaned',
      details: {
        ...locatorDetails(prepared.ctx.locator),
        cachePath: prepared.staging,
        cause: (err as Error).message,
      },
    });
  }
}

/** Fetch, extract, and verify one registry artifact. The returned path is
 *  content-addressed by the pin, so resolution input remains deterministic
 *  across setups even though extraction itself always uses a fresh staging
 *  tree. */
export async function materializeRegistryArtifact(
  plugin: ResolutionPlugin,
  optionsInput: ArtifactFetchOptions = {}
): Promise<ArtifactMaterialization> {
  const prepared = prepareArtifact(plugin, optionsInput);
  const outcome = await attemptMaterialization(prepared);
  cleanupStaging(prepared, outcome);
  if ('failure' in outcome) throw outcome.failure;
  return outcome.result;
}

function needsMaterialization(plugin: ResolutionPlugin): boolean {
  return plugin.origin.type === 'registry' && plugin.origin.artifactPath === undefined;
}

function withArtifactPath(plugin: ResolutionPlugin, artifactPath: string): ResolutionPlugin {
  const origin = registryOrigin(plugin);
  return { ...plugin, origin: { ...origin, artifactPath } };
}

function throwWithAccumulatedDiagnostics(err: unknown, accumulated: SetupDiagnostic[]): never {
  if (!(err instanceof SetupResolutionError) || accumulated.length === 0) throw err;
  const [primary, ...rest] = err.diagnostics;
  throw new SetupResolutionError(primary, [...accumulated, ...rest]);
}

/** Materialize every unresolved registry artifact in deterministic plugin-ref
 *  byte order. File, distilled, and core origins are already path-located and
 *  pass through unchanged; verification of every tier remains the synchronous
 *  resolution pipeline's job. */
export async function materializeResolutionArtifacts(
  input: SetupResolutionInput,
  options: ArtifactFetchOptions = {}
): Promise<ResolutionArtifactMaterialization> {
  const plugins = [...(input.plugins ?? [])].sort((left, right) =>
    comparePathBytes(left.ref, right.ref)
  );
  const diagnostics: SetupDiagnostic[] = [];
  const materialized: ResolutionPlugin[] = [];
  for (const plugin of plugins) {
    if (!needsMaterialization(plugin)) {
      materialized.push(plugin);
      continue;
    }
    try {
      const fetched = await materializeRegistryArtifact(plugin, options);
      diagnostics.push(...fetched.diagnostics);
      materialized.push(withArtifactPath(plugin, fetched.artifactPath));
    } catch (err) {
      throwWithAccumulatedDiagnostics(err, diagnostics);
    }
  }
  return { input: { ...input, plugins: materialized }, diagnostics };
}
