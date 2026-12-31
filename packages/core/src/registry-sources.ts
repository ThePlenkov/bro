/**
 * registry-sources — BRO-65.2 namespace ownership and multi-source config.
 *
 * Config declares an ordered list of registry sources. Order is diagnostic
 * only: every reference is namespaced, so resolution semantics must not
 * depend on which source appears first. This module validates that input,
 * derives trust from origin (never from source data), fetches every enabled
 * registry through BRO-65.1's pinned git cache, rejects namespace ownership
 * collisions, and produces the `bro-65.registries` lock projection. Plugin
 * artifact download remains BRO-66's fetch/verify slice.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ioPathKind } from './io.ts';
import {
  type FetchedRegistry,
  fetchGitRegistry,
  type GitRegistrySource,
  type RegistryFetchOptions,
} from './registry.ts';
import { gitRegistryUrlHasPassword, remoteGitRegistryUrlSpelling } from './registry-source-url.ts';
import { SetupResolutionError, type SetupDiagnostic } from './setup-error.ts';
import type { TrustTier } from './slot-contract.ts';
import { comparePathBytes } from './tree-manifest.ts';

/** The exact official registry URL pinned by bootstrap-core. Equality is
 *  deliberately exact: trust is an origin fact, not a normalization or a
 *  namespace claim. A private registry that writes `namespace: "broject"`
 *  still receives only `org` or `local`. */
export const OFFICIAL_REGISTRY_URL = 'https://github.com/broject/bro-registry';
export const REGISTRY_SOURCES_PROJECTION_KEY = 'bro-65.registries';

export interface GitRegistrySourceConfig {
  name: string;
  url: string;
  ref?: string;
}

export interface PathRegistrySourceConfig {
  name: string;
  path: string;
  ref?: string;
}

export type RegistrySourceConfig = GitRegistrySourceConfig | PathRegistrySourceConfig;

export type RegistrySourceOrigin = { type: 'git'; url: string } | { type: 'path'; path: string };

export interface LockedRegistrySource {
  name: string;
  namespace: string;
  tier: Extract<TrustTier, 'verified' | 'org' | 'local'>;
  revision: string;
  origin: RegistrySourceOrigin;
}

export interface RegistrySourcesProjection {
  version: 1;
  sources: LockedRegistrySource[];
}

export interface ResolvedRegistrySource extends LockedRegistrySource {
  cachePath: string;
  offlineCache: boolean;
}

export interface RegistrySourcesResolution {
  sources: ResolvedRegistrySource[];
  projection: RegistrySourcesProjection;
  diagnostics: SetupDiagnostic[];
}

export interface RegistrySourcesResolveOptions extends RegistryFetchOptions {
  /** Test/operator home override for `~/` path expansion. */
  homeDir?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface SourceFailureInput {
  index: number;
  issue: string;
  extra?: Record<string, unknown>;
}

function sourceFailure(input: SourceFailureInput): never {
  throw new SetupResolutionError({
    code: 'registry.source_invalid',
    severity: 'error',
    message: `invalid registry source at index ${input.index}: ${input.issue}`,
    details: { index: input.index, issue: input.issue, ...input.extra },
  });
}

interface SourceValidationInput {
  source: Record<string, unknown>;
  index: number;
}

function optionalStringEntries(source: Record<string, unknown>): [string, unknown][] {
  return [
    ['url', source.url],
    ['path', source.path],
    ['ref', source.ref],
  ];
}

function invalidOptionalStringKey(source: Record<string, unknown>): string | undefined {
  const invalid = optionalStringEntries(source).find(
    ([, value]) => value !== undefined && typeof value !== 'string'
  );
  return invalid?.[0];
}

function validateStringFields(input: SourceValidationInput): void {
  const { source, index } = input;
  if (typeof source.name !== 'string' || source.name.trim() === '') {
    sourceFailure({ index, issue: 'name must be a non-empty string' });
  }
  const invalidKey = invalidOptionalStringKey(source);
  if (invalidKey !== undefined) {
    sourceFailure({ index, issue: `${invalidKey} must be a string when present` });
  }
  if (typeof source.ref === 'string' && source.ref.trim() === '') {
    sourceFailure({ index, issue: 'ref must be non-empty when present' });
  }
}

function validateSourceKeys(input: SourceValidationInput): void {
  const { source, index } = input;
  if (Object.getOwnPropertyDescriptor(source, 'tier') !== undefined) {
    sourceFailure({ index, issue: 'source entries must never declare a trust tier' });
  }
  const known = new Set(['name', 'url', 'path', 'ref']);
  const unknown = Object.keys(source)
    .sort(comparePathBytes)
    .find(key => !known.has(key));
  if (unknown !== undefined) sourceFailure({ index, issue: `unknown key ${unknown}` });
}

function validateExactlyOneLocation(input: SourceValidationInput): void {
  const hasUrl = typeof input.source.url === 'string';
  const hasPath = typeof input.source.path === 'string';
  if (hasUrl === hasPath) {
    sourceFailure({ index: input.index, issue: 'exactly one of url or path is required' });
  }
}

function validateRemoteUrl(input: SourceValidationInput): void {
  if (typeof input.source.url !== 'string') return;
  if (gitRegistryUrlHasPassword(input.source.url)) {
    sourceFailure({
      index: input.index,
      issue: 'url passwords are forbidden; use git credential helpers or ssh keys',
    });
  }
  if (!remoteGitRegistryUrlSpelling(input.source.url)) {
    sourceFailure({
      index: input.index,
      issue:
        'url must be a remote git transport or scp-like ssh spelling; use path for local filesystem registries',
    });
  }
}

interface SourceShapeInput {
  value: unknown;
  index: number;
}

function validateSourceShape(input: SourceShapeInput): RegistrySourceConfig {
  if (!isObject(input.value)) {
    sourceFailure({ index: input.index, issue: 'source entry must be an object' });
  }
  const validation = { source: input.value, index: input.index };
  validateSourceKeys(validation);
  validateStringFields(validation);
  validateExactlyOneLocation(validation);
  validateRemoteUrl(validation);
  const base = {
    name: input.value.name as string,
    ...(input.value.ref === undefined ? {} : { ref: input.value.ref as string }),
  };
  if (typeof input.value.url === 'string') {
    return { ...base, url: input.value.url };
  }
  return { ...base, path: input.value.path as string };
}

function validateSources(input: readonly unknown[]): RegistrySourceConfig[] {
  const sources = input.map((value, index) => validateSourceShape({ value, index }));
  const seen = new Map<string, number>();
  for (const [index, source] of sources.entries()) {
    const first = seen.get(source.name);
    if (first !== undefined) {
      sourceFailure({
        index,
        issue: `duplicate source name ${source.name}`,
        extra: { firstIndex: first },
      });
    }
    seen.set(source.name, index);
  }
  return sources;
}

/** Trust is derived only from origin. The exact official URL is verified;
 *  every other operator-added git source is org, and every path source is
 *  local. A registry manifest cannot negotiate or upgrade this decision. */
export function registrySourceTrustTier(
  source: RegistrySourceConfig
): LockedRegistrySource['tier'] {
  if ('path' in source) return 'local';
  return source.url === OFFICIAL_REGISTRY_URL ? 'verified' : 'org';
}

interface HomePathInput {
  path: string;
  homeDir: string;
  index: number;
}

function expandHomePath(input: HomePathInput): string {
  if (input.path === '~') return input.homeDir;
  if (input.path.startsWith('~/')) return join(input.homeDir, input.path.slice(2));
  if (input.path.startsWith('~')) {
    sourceFailure({ index: input.index, issue: 'only ~ and ~/ home paths are supported' });
  }
  return input.path;
}

interface PathMaterializationInput {
  source: PathRegistrySourceConfig;
  index: number;
  homeDir: string;
}

function materializedPath(input: PathMaterializationInput): string {
  const expanded = expandHomePath({
    path: input.source.path,
    homeDir: input.homeDir,
    index: input.index,
  });
  if (!isAbsolute(expanded)) {
    sourceFailure({ index: input.index, issue: 'path must be absolute or home-relative' });
  }
  const kind = ioPathKind(expanded);
  if (kind !== 'directory') {
    sourceFailure({
      index: input.index,
      issue: 'path must name an existing local registry directory',
      extra: { path: expanded },
    });
  }
  return expanded;
}

interface MaterializedSource {
  git: GitRegistrySource;
  origin: RegistrySourceOrigin;
}

function refPart(source: { ref?: string }): { ref?: string } {
  return source.ref === undefined ? {} : { ref: source.ref };
}

interface SourceMaterializationInput {
  source: RegistrySourceConfig;
  index: number;
  homeDir: string;
}

function materializeSource(input: SourceMaterializationInput): MaterializedSource {
  const { source } = input;
  if ('url' in source) {
    return {
      git: { name: source.name, url: source.url, ...refPart(source) },
      origin: { type: 'git', url: source.url },
    };
  }
  const path = materializedPath({ source, index: input.index, homeDir: input.homeDir });
  return {
    git: { name: source.name, url: path, ...refPart(source) },
    origin: { type: 'path', path },
  };
}

interface CollisionRow {
  name: string;
  namespace: string;
  tier: LockedRegistrySource['tier'];
  revision: string;
}

function collisionGroups(rows: readonly CollisionRow[]): [string, CollisionRow[]][] {
  const groups = new Map<string, CollisionRow[]>();
  for (const row of rows) {
    groups.set(row.namespace, [...(groups.get(row.namespace) ?? []), row]);
  }
  return [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .sort(([left], [right]) => comparePathBytes(left, right));
}

function failNamespaceCollision(
  rows: readonly CollisionRow[],
  accumulated: readonly SetupDiagnostic[]
): void {
  const collision = collisionGroups(rows).at(0);
  if (collision === undefined) return;
  const [namespace, group] = collision;
  const sources = [...group].sort((left, right) => comparePathBytes(left.name, right.name));
  throw new SetupResolutionError(
    {
      code: 'registry.namespace_collision',
      severity: 'error',
      message: `registry namespace ${namespace} is declared by multiple enabled sources`,
      details: {
        namespace,
        sources: sources.map(source => ({ ...source })),
      },
    },
    accumulated
  );
}

function resolvedRow(
  source: RegistrySourceConfig,
  materialized: MaterializedSource,
  fetched: FetchedRegistry
): ResolvedRegistrySource {
  return {
    name: source.name,
    namespace: fetched.index.namespace,
    tier: registrySourceTrustTier(source),
    revision: fetched.revision,
    origin: materialized.origin,
    cachePath: fetched.cachePath,
    offlineCache: fetched.offlineCache,
  };
}

function projectionSources(rows: readonly ResolvedRegistrySource[]): LockedRegistrySource[] {
  return rows.map(row => ({
    name: row.name,
    namespace: row.namespace,
    tier: row.tier,
    revision: row.revision,
    origin: row.origin,
  }));
}

function rethrowWithAccumulated(error: unknown, accumulated: readonly SetupDiagnostic[]): never {
  if (!(error instanceof SetupResolutionError) || accumulated.length === 0) throw error;
  const [primary, ...existing] = error.diagnostics;
  throw new SetupResolutionError(primary, [...existing, ...accumulated]);
}

/** Resolve every enabled source in config order, then enforce namespace
 *  ownership across the whole set. Fetch order never decides meaning: a
 *  collision is diagnosed from the completed namespace table, and no source
 *  can shadow another because plugin and slot references are qualified. */
export function resolveRegistrySources(
  input: readonly RegistrySourceConfig[] = [],
  options: RegistrySourcesResolveOptions = {}
): RegistrySourcesResolution {
  const configured = validateSources(input);
  const homeDir = options.homeDir ?? homedir();
  const rows: ResolvedRegistrySource[] = [];
  const diagnostics: SetupDiagnostic[] = [];
  for (const [index, source] of configured.entries()) {
    try {
      const materialized = materializeSource({ source, index, homeDir });
      const fetched = fetchGitRegistry(materialized.git, options);
      diagnostics.push(...fetched.diagnostics);
      rows.push(resolvedRow(source, materialized, fetched));
    } catch (error) {
      rethrowWithAccumulated(error, diagnostics);
    }
  }
  failNamespaceCollision(rows, diagnostics);
  return {
    sources: rows,
    projection: { version: 1, sources: projectionSources(rows) },
    diagnostics,
  };
}
