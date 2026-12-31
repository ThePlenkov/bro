/** artifact-context — shared facts and failure provenance for BRO-66
 *  artifact materialization.
 *
 *  This module is deliberately small: transport, archive extraction, and
 *  cache promotion each live behind their own seam, while every failure they
 *  raise carries the same plugin/registry/artifact provenance shape.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { RegistryGitRunner } from './registry.ts';
import type {
  RegistryArtifactLocator,
  ResolutionPlugin,
  SetupResolutionInput,
} from './resolution.ts';
import { SetupResolutionError, type SetupDiagnostic } from './setup-error.ts';

const DEFAULT_ARTIFACT_TIMEOUT_MS = 60_000;
const DEFAULT_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
const HEX_CHARS = new Set('0123456789abcdef');

export interface ArtifactFetchOptions {
  /** Operator/test override. Defaults to `~/.cache/bro/artifacts`. */
  artifactCacheRoot?: string;
  timeoutMs?: number;
  /** Bound for the compressed tarball response and for uncompressed tar
   *  bytes produced by either transport. */
  maxArtifactBytes?: number;
  /** Test seam for deterministic git transport failure injection. */
  git?: RegistryGitRunner;
  homeDir?: string;
}

export interface ArtifactMaterialization {
  artifactPath: string;
  diagnostics: SetupDiagnostic[];
}

export interface ResolutionArtifactMaterialization {
  input: SetupResolutionInput;
  diagnostics: SetupDiagnostic[];
}

export type ArtifactOptions = Required<
  Pick<ArtifactFetchOptions, 'timeoutMs' | 'maxArtifactBytes'>
> &
  Omit<ArtifactFetchOptions, 'timeoutMs' | 'maxArtifactBytes'>;

export interface ArtifactContext {
  plugin: ResolutionPlugin;
  locator: RegistryArtifactLocator;
  options: ArtifactOptions;
  cacheRoot: string;
}

export function isSha256(value: string): boolean {
  return value.length === 64 && [...value].every(ch => HEX_CHARS.has(ch));
}

function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return 'invalid-url';
  }
}

export function locatorDetails(locator: RegistryArtifactLocator): Record<string, unknown> {
  return {
    artifactType: locator.type,
    url: displayUrl(locator.url),
    ...(locator.type === 'git' ? { ref: locator.ref } : {}),
  };
}

export interface ArtifactFailureInput {
  plugin: ResolutionPlugin;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export function artifactFailure(input: ArtifactFailureInput): never {
  const { plugin, code, message } = input;
  throw new SetupResolutionError({
    code,
    severity: 'error',
    message,
    plugin: plugin.ref,
    details: {
      plugin: plugin.ref,
      version: plugin.version,
      ...(plugin.origin.type === 'registry'
        ? { registry: plugin.origin.registry, source: plugin.origin.source }
        : {}),
      ...input.details,
    },
  });
}

function positiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value)) throw new TypeError(`${label} must be an integer`);
  if (value <= 0) throw new TypeError(`${label} must be positive`);
}

export function validArtifactOptions(options: ArtifactFetchOptions): ArtifactOptions {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ARTIFACT_TIMEOUT_MS;
  const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
  positiveInteger(timeoutMs, 'artifact fetch timeout');
  positiveInteger(maxArtifactBytes, 'artifact byte bound');
  return { ...options, timeoutMs, maxArtifactBytes };
}

export function artifactCacheRoot(options: ArtifactOptions): string {
  const root =
    options.artifactCacheRoot ?? join(options.homeDir ?? homedir(), '.cache', 'bro', 'artifacts');
  if (!isAbsolute(root)) throw new TypeError('artifact cache root must be absolute');
  return root;
}

export function validatePinnedHash(ctx: ArtifactContext): void {
  const origin = ctx.plugin.origin;
  const treeHash = origin.type === 'registry' ? origin.treeHash : '';
  if (isSha256(treeHash)) return;
  artifactFailure({
    plugin: ctx.plugin,
    code: 'fetch.hash_invalid',
    message: 'registry artifact pin is not a sha256 hex digest',
    details: {
      ...locatorDetails(ctx.locator),
      treeHash,
    },
  });
}
