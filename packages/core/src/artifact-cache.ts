/** artifact-cache — extraction verification and content-addressed promotion.
 *
 *  Bytes never enter the canonical cache directly. They are extracted into a
 *  fresh staging tree, the tree manifest is recomputed and compared with the
 *  pin, and only a matching tree is renamed into its hash-addressed location.
 */
import { ArtifactTarError, extractTarTree } from './artifact-tar.ts';
import { artifactFailure, type ArtifactContext, locatorDetails } from './artifact-context.ts';
import { ioPathKind, ioRename } from './io.ts';
import { hashPluginTree, PluginTreeError } from './tree-manifest.ts';

export interface ArtifactCacheTarget {
  canonical: string;
  staging: string;
  treeHash: string;
}

export function extractArchive(
  ctx: ArtifactContext,
  archive: Buffer,
  target: ArtifactCacheTarget
): void {
  try {
    extractTarTree(archive, target.staging);
  } catch (err) {
    if (!(err instanceof ArtifactTarError)) {
      artifactFailure({
        plugin: ctx.plugin,
        code: 'fetch.artifact_cache_failed',
        message: 'artifact extraction could not write its staging tree',
        details: {
          ...locatorDetails(ctx.locator),
          cachePath: target.staging,
          cause: (err as Error).message,
        },
      });
    }
    artifactFailure({
      plugin: ctx.plugin,
      code: 'fetch.artifact_invalid',
      message: 'artifact archive is not a valid plugin tree',
      details: {
        ...locatorDetails(ctx.locator),
        cause: err.message,
        ...(err.entryPath === undefined ? {} : { entryPath: err.entryPath }),
      },
    });
  }
}

function failTreeFault(ctx: ArtifactContext, err: PluginTreeError): never {
  artifactFailure({
    plugin: ctx.plugin,
    code: err.code,
    message: 'extracted artifact tree is invalid',
    details: {
      ...locatorDetails(ctx.locator),
      cause: err.message,
      treePath: err.treePath,
    },
  });
}

function extractedTreeHash(ctx: ArtifactContext, target: ArtifactCacheTarget): string {
  try {
    return hashPluginTree(target.staging).treeHash;
  } catch (err) {
    if (err instanceof PluginTreeError) failTreeFault(ctx, err);
    throw err;
  }
}

export function verifyExtractedTree(ctx: ArtifactContext, target: ArtifactCacheTarget): void {
  const expected = target.treeHash;
  const actual = extractedTreeHash(ctx, target);
  if (actual === expected) return;
  artifactFailure({
    plugin: ctx.plugin,
    code: 'fetch.hash_mismatch',
    message: 'artifact tree hash does not match its pin',
    details: {
      ...locatorDetails(ctx.locator),
      expected,
      actual,
    },
  });
}

export function cachedTreeMatches(target: ArtifactCacheTarget): boolean {
  if (ioPathKind(target.canonical) !== 'directory') return false;
  try {
    return hashPluginTree(target.canonical).treeHash === target.treeHash;
  } catch {
    return false;
  }
}

export function promoteStaging(ctx: ArtifactContext, target: ArtifactCacheTarget): void {
  if (ioPathKind(target.canonical) !== null) {
    // A content-addressed cache never rewrites a populated address. A valid
    // concurrent winner is success; a mismatched occupant is corruption and
    // fails loudly instead of being deleted beneath another setup process.
    if (cachedTreeMatches(target)) return;
    artifactFailure({
      plugin: ctx.plugin,
      code: 'fetch.artifact_cache_failed',
      message: 'artifact cache address is occupied by a mismatched tree',
      details: {
        ...locatorDetails(ctx.locator),
        cachePath: target.canonical,
      },
    });
  }
  try {
    ioRename(target.staging, target.canonical);
  } catch (err) {
    // A concurrent setup can win the same content-addressed rename. That is
    // success when the winner left exactly the pinned tree behind; every
    // other filesystem failure remains fatal.
    if (cachedTreeMatches(target)) return;
    artifactFailure({
      plugin: ctx.plugin,
      code: 'fetch.artifact_cache_failed',
      message: 'verified artifact could not enter its cache',
      details: {
        ...locatorDetails(ctx.locator),
        cachePath: target.canonical,
        cause: (err as Error).message,
      },
    });
  }
}
