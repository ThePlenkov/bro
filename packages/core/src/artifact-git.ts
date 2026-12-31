/** artifact-git — pinned git artifact transport for BRO-66.
 *
 *  Artifact commits reuse the registry bare-cache machinery and are read only
 *  through `git archive`. There is no checkout, hook execution, smudge filter,
 *  or working-tree mutation in the setup path.
 */
import { join } from 'node:path';
import { artifactFailure, type ArtifactContext, locatorDetails } from './artifact-context.ts';
import { gitTryBounded } from './git-bounded.ts';
import { fetchGitArtifactCommit, type FetchedGitArtifactCommit } from './registry.ts';
import { SetupResolutionError, type SetupDiagnostic } from './setup-error.ts';

const ARCHIVE_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
} as const;

const GIT_FAILURE_CODES = new Map([
  ['registry.ref_invalid', 'fetch.artifact_invalid'],
  ['registry.source_invalid', 'fetch.artifact_invalid'],
  ['registry.cache_invalid', 'fetch.artifact_cache_failed'],
  ['registry.artifact_cache_too_large', 'fetch.artifact_too_large'],
]);

function mappedGitFailure(diagnostic: SetupDiagnostic | string): string | undefined {
  if (typeof diagnostic === 'string') return undefined;
  return GIT_FAILURE_CODES.get(String(diagnostic.code));
}

function failGitFetch(ctx: ArtifactContext, err: SetupResolutionError): never {
  const cause = err.diagnostics[0] ?? err.message;
  artifactFailure({
    plugin: ctx.plugin,
    code: mappedGitFailure(cause) ?? 'fetch.artifact_failed',
    message: 'artifact git fetch failed',
    details: {
      ...locatorDetails(ctx.locator),
      cause,
    },
  });
}

function fetchArtifactCommit(ctx: ArtifactContext): FetchedGitArtifactCommit {
  const locator = ctx.locator;
  if (locator.type !== 'git') throw new TypeError('git handler received a non-git locator');
  try {
    return fetchGitArtifactCommit(
      { name: ctx.plugin.ref, url: locator.url, ref: locator.ref },
      {
        cacheRoot: join(ctx.cacheRoot, 'git'),
        timeoutMs: ctx.options.timeoutMs,
        maxArtifactBytes: ctx.options.maxArtifactBytes,
        ...(ctx.options.git === undefined ? {} : { git: ctx.options.git }),
      }
    );
  } catch (err) {
    if (err instanceof SetupResolutionError) failGitFetch(ctx, err);
    throw err;
  }
}

interface GitArchiveProblem {
  code: 'fetch.artifact_too_large' | 'fetch.artifact_failed';
  message: string;
}

function archiveProblem(outputLimited: boolean): GitArchiveProblem {
  if (outputLimited) {
    return {
      code: 'fetch.artifact_too_large',
      message: 'artifact git archive exceeds its byte bound',
    };
  }
  return {
    code: 'fetch.artifact_failed',
    message: 'artifact git archive failed',
  };
}

function archiveFailed(archive: ReturnType<typeof gitTryBounded>): boolean {
  if (archive.outputLimited) return true;
  if (archive.code !== 0) return true;
  return archive.stdout.length === 0;
}

function archiveCause(errorText: string): string {
  if (errorText !== '') return errorText;
  return 'git archive produced no bytes';
}

function failArchive(
  ctx: ArtifactContext,
  fetched: FetchedGitArtifactCommit,
  archive: ReturnType<typeof gitTryBounded>
): never {
  const problem = archiveProblem(archive.outputLimited);
  artifactFailure({
    plugin: ctx.plugin,
    code: problem.code,
    message: problem.message,
    details: {
      ...locatorDetails(ctx.locator),
      revision: fetched.revision,
      exitCode: archive.code,
      outputLimited: archive.outputLimited,
      cause: archiveCause(archive.err),
    },
  });
}

export async function gitArchive(
  ctx: ArtifactContext
): Promise<{ bytes: Buffer; diagnostics: SetupDiagnostic[] }> {
  const fetched = fetchArtifactCommit(ctx);
  const git = ctx.options.git ?? gitTryBounded;
  const archive = git(['-C', fetched.cachePath, 'archive', '--format=tar', fetched.revision], {
    timeoutMs: ctx.options.timeoutMs,
    maxOutputBytes: ctx.options.maxArtifactBytes,
    env: ARCHIVE_GIT_ENV,
  });
  if (archiveFailed(archive)) failArchive(ctx, fetched, archive);
  return { bytes: archive.stdout, diagnostics: fetched.diagnostics };
}
