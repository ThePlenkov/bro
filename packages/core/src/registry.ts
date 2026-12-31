/**
 * registry — BRO-65.1 marketplace registry index and git fetch.
 *
 * A registry is a git repository whose root contains strict JSON
 * `marketplace.json`, schema version 1. This module owns that manifest's
 * closed shape and the setup-time git cache mechanics. Namespace ownership,
 * multi-source config, aliases, and plugin artifact download are later
 * BRO-65 slices; resolution still receives already-materialized artifact
 * trees through BRO-63's input pipeline.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { type Node as JsonNode, parseTree } from 'jsonc-parser';
import { z } from 'zod';
import {
  type GitTryBoundedOptions,
  type GitTryBoundedResult,
  gitTryBounded,
} from './git-bounded.ts';
import { ioPathKind } from './io.ts';
import { isSlotId } from './slot-contract.ts';
import { SetupResolutionError, type SetupDiagnostic } from './setup-error.ts';

export const REGISTRY_INDEX_FILE = 'marketplace.json';
export const REGISTRY_INDEX_MAX_BYTES = 1024 * 1024;

const DEFAULT_REGISTRY_FETCH_TIMEOUT_MS = 60_000;
const GIT_TEXT_OUTPUT_MAX_BYTES = 64 * 1024;
const ISSUE_LIMIT = 20;
let registryIndexDecoder: TextDecoder | undefined;

const SCHEME_FIRST_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
const DIGITS = new Set('0123456789');
const LOWER_ALNUM = new Set('abcdefghijklmnopqrstuvwxyz0123456789');
const NAMESPACE_CHARS = new Set('abcdefghijklmnopqrstuvwxyz0123456789-');
const LOWER_HEX_CHARS = new Set('0123456789abcdef');
const SEMVER_IDENTIFIER_CHARS = new Set(
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-'
);
const SCHEME_CHARS = new Set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-.');

function allIn(value: string, alphabet: ReadonlySet<string>): boolean {
  return [...value].every(ch => alphabet.has(ch));
}

/** BRO-65's namespace grammar, `[a-z0-9][a-z0-9-]*`, spelled without a
 *  branchy regular expression so validation stays scanner-auditable. */
export function isRegistryNamespace(value: string): boolean {
  if (value.length === 0) return false;
  if (!LOWER_ALNUM.has(value.charAt(0))) return false;
  return allIn(value, NAMESPACE_CHARS);
}

/** Plugin names use the same lowercase hyphenated token grammar as the
 *  namespace half; this keeps `@<namespace>/<name>` unambiguous in config,
 *  CLI, diagnostics, and byte-order sorting. */
export function isRegistryPluginName(value: string): boolean {
  return isRegistryNamespace(value);
}

function isLowerHex(value: string, lengths: readonly number[]): boolean {
  return lengths.includes(value.length) && allIn(value, LOWER_HEX_CHARS);
}

function isFullHexSha256(value: string): boolean {
  return isLowerHex(value, [64]);
}

function isFullCommitSha(value: string): boolean {
  return isLowerHex(value, [40, 64]);
}

function isCaretMajor(value: string): boolean {
  if (!value.startsWith('^')) return false;
  const major = value.slice(1);
  if (major.length === 0) return false;
  if (major.length > 1 && major.startsWith('0')) return false;
  return allIn(major, DIGITS);
}

function validVersionCoreParts(parts: readonly string[]): boolean {
  if (parts.length !== 3) return false;
  for (const part of parts) {
    if (part.length === 0 || !allIn(part, DIGITS)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
  }
  return true;
}

function validPrereleaseParts(parts: readonly string[]): boolean {
  for (const part of parts) {
    if (part.length === 0 || !allIn(part, SEMVER_IDENTIFIER_CHARS)) return false;
    if (!allIn(part, DIGITS)) continue;
    if (part.length > 1 && part.startsWith('0')) return false;
  }
  return true;
}

function validBuildParts(parts: readonly string[]): boolean {
  for (const part of parts) {
    if (part.length === 0 || !allIn(part, SEMVER_IDENTIFIER_CHARS)) return false;
  }
  return true;
}

/** Strict semver 2.0 core/prerelease/build grammar. The implementation is
 *  intentionally compositional rather than one large regex: registry input
 *  is attacker-controlled and the regex analyzer cannot reason about nested
 *  quantified branches. Parsing splits once at the boundary; the helpers
 *  then validate token arrays rather than re-parsing primitive text. */
export function isSemverVersion(value: string): boolean {
  const buildParts = value.split('+');
  if (buildParts.length > 2) return false;
  const versionAndPrerelease = buildParts[0] ?? '';
  const prereleaseMark = versionAndPrerelease.indexOf('-');
  const core =
    prereleaseMark < 0 ? versionAndPrerelease : versionAndPrerelease.slice(0, prereleaseMark);
  const prerelease = prereleaseMark < 0 ? null : versionAndPrerelease.slice(prereleaseMark + 1);
  const coreValid = validVersionCoreParts(core.split('.'));
  const prereleaseValid = prerelease === null || validPrereleaseParts(prerelease.split('.'));
  const buildValid = buildParts.length === 1 || validBuildParts((buildParts[1] ?? '').split('.'));
  if (!coreValid) return false;
  if (!prereleaseValid) return false;
  return buildValid;
}

/** Facade slot ids in registry facts are fully namespaced,
 *  `@namespace/dotted.slot`. Unqualified slot references are never
 *  registry data; aliases are a later setup-time expansion layer. */
export function isQualifiedRegistrySlotId(value: string): boolean {
  return value.startsWith('@') && isSlotId(value);
}

const sha256Schema = z
  .string()
  .refine(isFullHexSha256, 'must be exactly 64 lowercase hexadecimal characters');
const nonEmptyString = z.string().min(1);
const semverSchema = z.string().refine(isSemverVersion, 'must be strict semver 2.0');

const implementationSchema = z.strictObject({
  slot: z
    .string()
    .refine(isQualifiedRegistrySlotId, 'must be a fully qualified @namespace/dotted.slot id'),
  semver: z.string().refine(isCaretMajor, 'must be a caret-major range exactly like ^1'),
});

const artifactShared = {
  url: nonEmptyString,
  sha256: sha256Schema,
  signature: z.string().min(1).optional(),
};

const tarballArtifactSchema = z.strictObject({
  type: z.literal('tarball'),
  ...artifactShared,
});

const gitArtifactSchema = z.strictObject({
  type: z.literal('git'),
  ...artifactShared,
  ref: z.string().refine(isFullCommitSha, 'must be pinned to a full lowercase commit SHA'),
});

const artifactSchema = z.discriminatedUnion('type', [tarballArtifactSchema, gitArtifactSchema]);

const versionSchema = z.strictObject({
  version: semverSchema,
  artifact: artifactSchema,
  implements: z.array(implementationSchema).min(1),
  minCore: semverSchema,
});

const pluginSchema = z.strictObject({
  name: z.string().refine(isRegistryPluginName, 'must be lowercase [a-z0-9][a-z0-9-]*'),
  description: z.string().min(1),
  versions: z.array(versionSchema).min(1),
});

function firstDuplicate(values: readonly string[]): number {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (seen.has(value)) return index;
    seen.add(value);
  }
  return -1;
}

/** The strict, closed marketplace index shape. `signature` is the only
 *  optional field in the version artifact; `minCore` is required because
 *  the BRO-65 example marks only the signature as optional. Unknown keys
 *  are errors at every level rather than forward-compatible silent data. */
export const registryIndexSchema = z
  .strictObject({
    version: z.literal(1),
    namespace: z.string().refine(isRegistryNamespace, 'must be lowercase [a-z0-9][a-z0-9-]*'),
    plugins: z.array(pluginSchema),
  })
  .superRefine((index, ctx) => {
    const duplicatePlugin = firstDuplicate(index.plugins.map(plugin => plugin.name));
    if (duplicatePlugin >= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['plugins', duplicatePlugin, 'name'],
        message: 'plugin names must be unique within one registry namespace',
      });
    }
    for (const [pluginIndex, plugin] of index.plugins.entries()) {
      const duplicateVersion = firstDuplicate(plugin.versions.map(version => version.version));
      if (duplicateVersion >= 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['plugins', pluginIndex, 'versions', duplicateVersion, 'version'],
          message: 'version numbers must be unique within one plugin entry',
        });
      }
    }
  });

export type RegistryIndex = z.infer<typeof registryIndexSchema>;
export type RegistryPluginEntry = RegistryIndex['plugins'][number];
export type RegistryPluginVersion = RegistryPluginEntry['versions'][number];
export type RegistryArtifact = RegistryPluginVersion['artifact'];
export type RegistryImplementationFact = RegistryPluginVersion['implements'][number];

export interface RegistryProvenance {
  source?: string;
  url?: string;
  ref?: string;
  revision?: string;
  cachePath?: string;
}

function provenanceDetails(provenance: RegistryProvenance): Record<string, unknown> {
  return {
    ...(provenance.source === undefined ? {} : { source: provenance.source }),
    ...(provenance.url === undefined ? {} : { url: provenance.url }),
    ...(provenance.ref === undefined ? {} : { ref: provenance.ref }),
    ...(provenance.revision === undefined ? {} : { revision: provenance.revision }),
    ...(provenance.cachePath === undefined ? {} : { cachePath: provenance.cachePath }),
  };
}

interface RegistryFailureInput {
  code: string;
  message: string;
  provenance: RegistryProvenance;
  extra?: Record<string, unknown>;
}

function registryFailure(input: RegistryFailureInput): never {
  throw new SetupResolutionError({
    code: input.code,
    severity: 'error',
    message: input.message,
    details: { ...provenanceDetails(input.provenance), ...input.extra },
  });
}

interface ValidationIssueLike {
  path: readonly PropertyKey[];
  message: string;
}

function childNodes(node: JsonNode): JsonNode[] {
  return node.children ?? [];
}

interface DuplicateWalkFrame {
  node: JsonNode;
  path: readonly PropertyKey[];
}

type DuplicateWalkStack = DuplicateWalkFrame[];

function objectProperty(node: JsonNode): { key: string; value: JsonNode } | null {
  const children = childNodes(node);
  if (children.length < 2) return null;
  const [keyNode, valueNode] = children;
  if (typeof keyNode.value !== 'string') return null;
  return { key: keyNode.value, value: valueNode };
}

function walkArrayFrame(frame: DuplicateWalkFrame, stack: DuplicateWalkStack): void {
  for (const [index, child] of childNodes(frame.node).entries()) {
    stack.push({ node: child, path: [...frame.path, index] });
  }
}

interface DuplicateWalkState {
  issues: ValidationIssueLike[];
  stack: DuplicateWalkStack;
}

function walkObjectProperty(
  frame: DuplicateWalkFrame,
  property: JsonNode,
  seen: Set<string>,
  state: DuplicateWalkState
): void {
  const parsed = objectProperty(property);
  if (parsed === null) return;
  if (seen.has(parsed.key)) {
    state.issues.push({ path: [...frame.path, parsed.key], message: 'duplicate object key' });
  }
  seen.add(parsed.key);
  state.stack.push({ node: parsed.value, path: [...frame.path, parsed.key] });
}

function walkObjectFrame(
  frame: DuplicateWalkFrame,
  issues: ValidationIssueLike[],
  stack: DuplicateWalkStack
): void {
  const seen = new Set<string>();
  for (const property of childNodes(frame.node)) {
    walkObjectProperty(frame, property, seen, { issues, stack });
  }
}

function walkDuplicateKeys(root: JsonNode, issues: ValidationIssueLike[]): void {
  const stack: DuplicateWalkStack = [{ node: root, path: [] }];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    if (frame.node.type === 'array') walkArrayFrame(frame, stack);
    if (frame.node.type === 'object') walkObjectFrame(frame, issues, stack);
  }
}

/** Strict JSON duplicate-key detection. JSON.parse keeps only the last
 *  duplicate, which would let one registry entry mean two different things
 *  to two parsers; the closed marketplace format rejects the ambiguity. */
function duplicateKeyIssues(text: string): ValidationIssueLike[] {
  const tree = parseTree(text);
  const issues: ValidationIssueLike[] = [];
  if (tree !== undefined) walkDuplicateKeys(tree, issues);
  return issues;
}

function formatIssue(issue: ValidationIssueLike): string {
  const path = issue.path.map(String).join('.');
  return `${path === '' ? '(root)' : path}: ${issue.message}`;
}

function validationFailure(
  issues: readonly ValidationIssueLike[],
  provenance: RegistryProvenance
): never {
  const rendered = issues.slice(0, ISSUE_LIMIT).map(formatIssue);
  const suffix = rendered.length === 0 ? '' : `: ${rendered.join('; ')}`;
  registryFailure({
    code: 'registry.index_invalid',
    message: `marketplace registry index is invalid${suffix}`,
    provenance,
    extra: {
      issues: rendered,
      ...(issues.length > ISSUE_LIMIT ? { issuesTruncated: issues.length - ISSUE_LIMIT } : {}),
    },
  });
}

/** Validate already-parsed JSON data against the closed schema. Throws
 *  SetupResolutionError with `registry.index_invalid`; callers receive all
 *  provenance in the diagnostic details instead of a bare schema dump. */
export function validateRegistryIndex(
  value: unknown,
  provenance: RegistryProvenance = {}
): RegistryIndex {
  const result = registryIndexSchema.safeParse(value);
  if (result.success) return result.data;
  validationFailure(result.error.issues, provenance);
}

/** Parse strict JSON `marketplace.json` text. The input is byte-bounded at
 *  the same limit enforced for git-object reads; JSONC, comments, trailing
 *  commas, and unknown keys are all invalid by design. */
export function parseRegistryIndex(
  text: string,
  provenance: RegistryProvenance = {}
): RegistryIndex {
  if (Buffer.byteLength(text, 'utf8') > REGISTRY_INDEX_MAX_BYTES) {
    registryFailure({
      code: 'registry.index_too_large',
      message: 'marketplace registry index exceeds its byte bound',
      provenance,
      extra: { maxBytes: REGISTRY_INDEX_MAX_BYTES },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    validationFailure(
      [
        {
          path: [],
          message: `strict JSON parse failed: ${(err as Error).message}`,
        },
      ],
      provenance
    );
  }
  const duplicates = duplicateKeyIssues(text);
  if (duplicates.length > 0) validationFailure(duplicates, provenance);
  return validateRegistryIndex(parsed, provenance);
}

/** One git-backed registry source. `ref` may name a branch, tag, exact
 *  `refs/...` ref, or full commit SHA. Floating spellings are never checked
 *  out: every fetch resolves them to a commit SHA and reads the index from
 *  that immutable revision. */
export interface GitRegistrySource {
  name: string;
  url: string;
  ref?: string;
}

export type RegistryGitRunner = (
  args: string[],
  options: GitTryBoundedOptions
) => GitTryBoundedResult;

export interface RegistryFetchOptions {
  /** Absolute test/operator override. Defaults to `~/.cache/bro/registries`. */
  cacheRoot?: string;
  timeoutMs?: number;
  maxIndexBytes?: number;
  /** Test seam for deterministic transport-failure injection. Production
   *  callers use the bounded git runner. */
  git?: RegistryGitRunner;
}

export interface FetchedRegistry {
  source: GitRegistrySource;
  cachePath: string;
  /** Full commit SHA whose tree supplied marketplace.json. */
  revision: string;
  index: RegistryIndex;
  offlineCache: boolean;
  /** Structured warnings for the setup caller to render once on stderr. */
  diagnostics: SetupDiagnostic[];
}

export function registryCacheRoot(homeDir = homedir()): string {
  return join(homeDir, '.cache', 'bro', 'registries');
}

export interface RegistryCacheLocation {
  url: string;
  cacheRoot?: string;
}

/** Derive the cache directory for one exact source URL. The object input
 *  keeps the two stringly boundaries — source identity and operator cache
 *  root — named at every call site. */
export function registryCachePath(location: RegistryCacheLocation): string {
  const cacheRoot = location.cacheRoot ?? registryCacheRoot();
  const key = createHash('sha256').update(location.url, 'utf8').digest('hex');
  return join(cacheRoot, key);
}

interface FetchContext {
  source: GitRegistrySource;
  cachePath: string;
  timeoutMs: number;
  maxIndexBytes: number;
  git: RegistryGitRunner;
  missingPinPolicy: 'fetch' | 'cache-only';
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function httpSpelled(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function displayUrl(url: string): string {
  const parsed = parseUrl(url);
  if (parsed === null) return httpSpelled(url) ? 'invalid-http-url' : url;
  parsed.username = '';
  parsed.password = '';
  return parsed.toString();
}

function hasHttpUserInfo(url: string): boolean {
  const parsed = parseUrl(url);
  if (parsed === null || !['http:', 'https:'].includes(parsed.protocol)) return false;
  return parsed.username !== '' || parsed.password !== '';
}

/** Git's `<transport>::<address>` spelling can invoke an arbitrary
 *  `git-remote-<transport>` helper. Detect only that leading scheme-shaped
 *  indirection — IPv6 literals such as `ssh://[2001:db8::1]/x` legitimately
 *  contain `::` later in the URL and are not transport helpers. */
function hasTransportHelperIndirection(url: string): boolean {
  const separator = url.indexOf('::');
  if (separator <= 0) return false;
  const scheme = url.slice(0, separator);
  return SCHEME_FIRST_CHARS.has(scheme.charAt(0)) && allIn(scheme, SCHEME_CHARS);
}

function sourceDetails(source: GitRegistrySource): RegistryProvenance {
  return {
    source: source.name,
    url: displayUrl(source.url),
    ...(source.ref === undefined ? {} : { ref: source.ref }),
  };
}

interface SourceRule {
  issue: string;
  invalid: (source: GitRegistrySource) => boolean;
}

function invalidSource(source: GitRegistrySource, rule: SourceRule): never {
  registryFailure({
    code: 'registry.source_invalid',
    message: `invalid registry source: ${rule.issue}`,
    provenance: sourceDetails(source),
    extra: { issue: rule.issue },
  });
}

const SOURCE_RULES: readonly SourceRule[] = [
  { issue: 'name must be non-empty', invalid: source => source.name.trim() === '' },
  { issue: 'url must be non-empty', invalid: source => source.url.trim() === '' },
  {
    issue: 'url must not look like a git option',
    invalid: source => source.url.startsWith('-'),
  },
  {
    issue: 'URL must not use a git transport-helper indirection',
    invalid: source => hasTransportHelperIndirection(source.url),
  },
  {
    issue: 'ref must be non-empty when present',
    invalid: source => source.ref?.trim() === '',
  },
  {
    issue: 'HTTP URL must parse as a URL',
    invalid: source => httpSpelled(source.url) && parseUrl(source.url) === null,
  },
  {
    issue: 'HTTP URLs must not carry userinfo credentials',
    invalid: source => hasHttpUserInfo(source.url),
  },
];

function validateSource(source: GitRegistrySource): void {
  for (const rule of SOURCE_RULES) {
    if (rule.invalid(source)) invalidSource(source, rule);
  }
}

function invokeGit(
  ctx: FetchContext,
  args: string[],
  maxOutputBytes = GIT_TEXT_OUTPUT_MAX_BYTES
): GitTryBoundedResult {
  return ctx.git(args, { timeoutMs: ctx.timeoutMs, maxOutputBytes });
}

function transportFailed(result: GitTryBoundedResult): boolean {
  return result.code !== 0 || result.outputLimited;
}

function resultCause(result: GitTryBoundedResult, source: GitRegistrySource): string {
  const raw = result.err || result.out;
  const cause = raw.split(source.url).join(displayUrl(source.url)).trim();
  return cause === '' ? `git exited ${result.code}` : cause;
}

interface RegistryTransportFailure {
  operation: 'clone' | 'fetch';
  result: GitTryBoundedResult;
}

function fetchFailure(ctx: FetchContext, failure: RegistryTransportFailure): never {
  registryFailure({
    code: 'registry.fetch_failed',
    message: `registry ${ctx.source.name} ${failure.operation} failed`,
    provenance: { ...sourceDetails(ctx.source), cachePath: ctx.cachePath },
    extra: {
      operation: failure.operation,
      exitCode: failure.result.code,
      outputLimited: failure.result.outputLimited,
      cause: resultCause(failure.result, ctx.source),
    },
  });
}

function inspectCache(ctx: FetchContext): 'absent' | 'valid' {
  const kind = ioPathKind(ctx.cachePath);
  if (kind === null) return 'absent';
  if (kind !== 'directory') {
    registryFailure({
      code: 'registry.cache_invalid',
      message: 'registry cache path exists but is not a directory',
      provenance: { ...sourceDetails(ctx.source), cachePath: ctx.cachePath },
    });
  }
  const probe = invokeGit(ctx, ['-C', ctx.cachePath, 'rev-parse', '--is-bare-repository']);
  const bareProbeFacts = [probe.code === 0, !probe.outputLimited, probe.out.trim() === 'true'];
  if (bareProbeFacts.includes(false)) {
    registryFailure({
      code: 'registry.cache_invalid',
      message: 'registry cache path is not the expected bare git repository',
      provenance: { ...sourceDetails(ctx.source), cachePath: ctx.cachePath },
    });
  }
  return 'valid';
}

function cloneCache(ctx: FetchContext): void {
  const clone = invokeGit(ctx, ['clone', '--bare', '--quiet', '--', ctx.source.url, ctx.cachePath]);
  if (transportFailed(clone)) fetchFailure(ctx, { operation: 'clone', result: clone });
}

function refreshCache(ctx: FetchContext): GitTryBoundedResult {
  return invokeGit(ctx, [
    '-C',
    ctx.cachePath,
    'fetch',
    '--force',
    '--prune',
    '--quiet',
    'origin',
    '+refs/heads/*:refs/heads/*',
    '+refs/tags/*:refs/tags/*',
  ]);
}

function exactCustomRef(source: GitRegistrySource): boolean {
  const ref = source.ref;
  if (ref === undefined) return false;
  if (!ref.startsWith('refs/')) return false;
  if (ref.startsWith('refs/heads/')) return false;
  return !ref.startsWith('refs/tags/');
}

/** The baseline refspecs cover branches and tags. Exact operator refs
 *  outside those namespaces (for example refs/registries/stable) need one
 *  explicit symmetric fetch; the ref is check-ref-format validated first,
 *  so the refspec cannot smuggle a colon, whitespace, or pattern. */
function refreshExactCustomRef(ctx: FetchContext): GitTryBoundedResult | null {
  const ref = ctx.source.ref;
  if (ref === undefined) return null;
  if (!exactCustomRef(ctx.source)) return null;
  if (!validSourceRefName(ctx)) return null;
  return invokeGit(ctx, [
    '-C',
    ctx.cachePath,
    'fetch',
    '--force',
    '--quiet',
    'origin',
    `+${ref}:${ref}`,
  ]);
}

function revisionFailure(
  ctx: FetchContext,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): never {
  registryFailure({
    code,
    message,
    provenance: { ...sourceDetails(ctx.source), cachePath: ctx.cachePath },
    extra,
  });
}

function validRefName(ctx: FetchContext, ref: string): boolean {
  const full = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
  const probe = invokeGit(ctx, ['check-ref-format', full], 1024);
  return probe.code === 0 && !probe.outputLimited;
}

function validSourceRefName(ctx: FetchContext): boolean {
  const ref = ctx.source.ref;
  if (ref === undefined) return false;
  return validRefName(ctx, ref);
}

function peelCommit(ctx: FetchContext, objectName: string): string {
  const peeled = invokeGit(
    ctx,
    ['-C', ctx.cachePath, 'rev-parse', '--verify', '--end-of-options', `${objectName}^{commit}`],
    4096
  );
  const revision = peeled.out.trim();
  if (peeled.code !== 0 || peeled.outputLimited) {
    revisionFailure(
      ctx,
      'registry.revision_not_found',
      'registry ref does not resolve to a cached commit',
      {
        objectName,
        cause: resultCause(peeled, ctx.source),
      }
    );
  }
  if (!isFullCommitSha(revision)) {
    revisionFailure(
      ctx,
      'registry.revision_invalid',
      'git returned a non-canonical commit revision',
      {
        objectName,
        revision,
      }
    );
  }
  return revision;
}

interface RefCandidate {
  kind: 'branch' | 'tag' | 'ref';
  name: string;
}

function exactRefObject(ctx: FetchContext, candidate: RefCandidate): string | null {
  const shown = invokeGit(
    ctx,
    ['-C', ctx.cachePath, 'rev-parse', '--verify', '--quiet', '--end-of-options', candidate.name],
    4096
  );
  if (shown.code === 1) return null;
  if (shown.code !== 0 || shown.outputLimited) {
    revisionFailure(ctx, 'registry.cache_invalid', 'registry cache ref scan failed', {
      refName: candidate.name,
      cause: resultCause(shown, ctx.source),
    });
  }
  const objectName = shown.out.trim();
  if (!isFullCommitSha(objectName)) {
    revisionFailure(ctx, 'registry.revision_invalid', 'git returned a non-canonical object id', {
      refName: candidate.name,
      objectName,
    });
  }
  return objectName;
}

function refCandidates(source: GitRegistrySource): RefCandidate[] {
  const ref = source.ref ?? '';
  if (ref.startsWith('refs/')) return [{ kind: 'ref', name: ref }];
  return [
    { kind: 'branch', name: `refs/heads/${ref}` },
    { kind: 'tag', name: `refs/tags/${ref}` },
  ];
}

interface RegistryObjectName {
  objectName: string;
}

function cachedCommitExists(ctx: FetchContext, object: RegistryObjectName): boolean {
  const probe = invokeGit(
    ctx,
    [
      '-C',
      ctx.cachePath,
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${object.objectName}^{commit}`,
    ],
    4096
  );
  if (probe.code === 1) return false;
  if (probe.code !== 0 || probe.outputLimited) {
    revisionFailure(ctx, 'registry.cache_invalid', 'registry cache commit scan failed', {
      objectName: object.objectName,
      cause: resultCause(probe, ctx.source),
    });
  }
  return true;
}

function fetchPinnedCommit(ctx: FetchContext, object: RegistryObjectName): void {
  const fetched = invokeGit(ctx, [
    '-C',
    ctx.cachePath,
    'fetch',
    '--force',
    '--quiet',
    'origin',
    object.objectName,
  ]);
  if (transportFailed(fetched)) {
    fetchFailure(ctx, { operation: 'fetch', result: fetched });
  }
}

function resolvePinnedCommit(ctx: FetchContext, object: RegistryObjectName): string {
  if (!cachedCommitExists(ctx, object)) fetchPinnedCommit(ctx, object);
  return peelCommit(ctx, object.objectName);
}

interface RegistrySourceRef {
  ref: string;
}

function requiredSourceRef(ctx: FetchContext): RegistrySourceRef {
  const ref = ctx.source.ref;
  if (ref === undefined) {
    revisionFailure(ctx, 'registry.ref_invalid', 'registry source has no explicit ref');
  }
  return { ref };
}

function resolveShaRef(ctx: FetchContext, object: RegistryObjectName): string {
  if (ctx.missingPinPolicy === 'cache-only') return peelCommit(ctx, object.objectName);
  return resolvePinnedCommit(ctx, object);
}

type ResolvedRefCandidate = RefCandidate & { objectName: string | null };

function findRefCandidates(ctx: FetchContext): ResolvedRefCandidate[] {
  return refCandidates(ctx.source)
    .map(candidate => ({ ...candidate, objectName: exactRefObject(ctx, candidate) }))
    .filter(candidate => candidate.objectName !== null);
}

function peelFoundCandidate(
  ctx: FetchContext,
  found: ResolvedRefCandidate[],
  sourceRef: RegistrySourceRef
): string {
  if (found.length === 0) {
    revisionFailure(
      ctx,
      'registry.revision_not_found',
      'registry ref is absent from the fetched repository',
      { ref: sourceRef.ref }
    );
  }
  if (found.length > 1) {
    revisionFailure(ctx, 'registry.ambiguous_ref', 'registry ref names both a branch and a tag', {
      ref: sourceRef.ref,
      matches: found.map(candidate => candidate.kind),
    });
  }
  const [candidate] = found;
  if (candidate === undefined) {
    revisionFailure(ctx, 'registry.cache_invalid', 'registry ref resolution lost its candidate', {
      ref: sourceRef.ref,
    });
  }
  if (candidate.objectName === null) {
    revisionFailure(
      ctx,
      'registry.cache_invalid',
      'registry ref resolution lost its cached object id',
      { ref: sourceRef.ref }
    );
  }
  return peelCommit(ctx, candidate.objectName);
}

function resolveNamedRef(ctx: FetchContext, sourceRef: RegistrySourceRef): string {
  if (!validSourceRefName(ctx)) {
    revisionFailure(ctx, 'registry.ref_invalid', 'registry ref is not a valid git ref name', {
      ref: sourceRef.ref,
    });
  }
  return peelFoundCandidate(ctx, findRefCandidates(ctx), sourceRef);
}

function resolveExplicitRef(ctx: FetchContext): string {
  const sourceRef = requiredSourceRef(ctx);
  if (isFullCommitSha(sourceRef.ref)) return resolveShaRef(ctx, { objectName: sourceRef.ref });
  return resolveNamedRef(ctx, sourceRef);
}

const REMOTE_HEAD_SYMREF_PREFIX = 'ref: refs/heads/';

function isRemoteHeadSymref(fields: string[]): boolean {
  if (fields.length !== 2) return false;
  if (fields[1] !== 'HEAD') return false;
  return fields[0].startsWith(REMOTE_HEAD_SYMREF_PREFIX);
}

function parseRemoteHeadTarget(output: string): string | null {
  const row = output
    .split('\n')
    .map(line => line.split('\t'))
    .find(isRemoteHeadSymref);
  return row?.[0]?.slice('ref: '.length) ?? null;
}

function resolveDefaultRef(ctx: FetchContext): string {
  const remote = invokeGit(ctx, ['ls-remote', '--symref', ctx.source.url, 'HEAD']);
  if (transportFailed(remote)) {
    revisionFailure(
      ctx,
      'registry.revision_unresolved',
      'default registry branch could not be resolved',
      {
        cause: resultCause(remote, ctx.source),
      }
    );
  }
  const headRef = parseRemoteHeadTarget(remote.out);
  if (headRef === null) {
    revisionFailure(
      ctx,
      'registry.revision_unresolved',
      'default registry branch did not produce a branch ref'
    );
  }
  if (!validRefName(ctx, headRef)) {
    revisionFailure(
      ctx,
      'registry.revision_unresolved',
      'default registry branch produced an invalid branch ref'
    );
  }
  const objectName = exactRefObject(ctx, { kind: 'ref', name: headRef });
  if (objectName === null) {
    revisionFailure(
      ctx,
      'registry.revision_not_found',
      'default registry branch is absent from the fetched repository',
      { ref: headRef }
    );
  }
  return peelCommit(ctx, objectName);
}

function resolveRevision(ctx: FetchContext): string {
  return ctx.source.ref === undefined ? resolveDefaultRef(ctx) : resolveExplicitRef(ctx);
}

function decodeRegistryIndexBytes(bytes: Buffer): string {
  registryIndexDecoder ??= new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
  return registryIndexDecoder.decode(bytes);
}

function readIndexAtRevision(ctx: FetchContext, revision: string) {
  const objectName = `${revision}:${REGISTRY_INDEX_FILE}`;
  const blob = invokeGit(
    ctx,
    ['-C', ctx.cachePath, 'cat-file', 'blob', objectName],
    ctx.maxIndexBytes
  );
  if (blob.outputLimited || blob.stdout.length > ctx.maxIndexBytes) {
    registryFailure({
      code: 'registry.index_too_large',
      message: 'marketplace registry index exceeds its byte bound',
      provenance: { ...sourceDetails(ctx.source), revision, cachePath: ctx.cachePath },
      extra: { maxBytes: ctx.maxIndexBytes },
    });
  }
  if (blob.code !== 0) {
    registryFailure({
      code: 'registry.index_missing',
      message: 'fetched registry revision does not contain a readable marketplace.json',
      provenance: { ...sourceDetails(ctx.source), revision, cachePath: ctx.cachePath },
      extra: { cause: resultCause(blob, ctx.source) },
    });
  }
  const provenance = { ...sourceDetails(ctx.source), revision, cachePath: ctx.cachePath };
  let text: string;
  try {
    text = decodeRegistryIndexBytes(blob.stdout);
  } catch {
    validationFailure([{ path: [], message: 'marketplace.json is not valid UTF-8' }], provenance);
  }
  return parseRegistryIndex(text, provenance);
}

const NETWORK_FAILURE_MARKERS = [
  'could not resolve host',
  'temporary failure in name resolution',
  'network is unreachable',
  'no route to host',
  'connection timed out',
  'operation timed out',
] as const;

function isNetworkFailure(cause: string): boolean {
  const lower = cause.toLowerCase();
  return NETWORK_FAILURE_MARKERS.some(marker => lower.includes(marker));
}

function tryResolveCachedRef(ctx: FetchContext): string | null {
  if (ctx.source.ref === undefined) return null;
  try {
    return resolveExplicitRef({ ...ctx, missingPinPolicy: 'cache-only' });
  } catch (err) {
    if (err instanceof SetupResolutionError) return null;
    throw err;
  }
}

function offlineCacheResult(ctx: FetchContext, cause: string): FetchedRegistry | null {
  if (!isNetworkFailure(cause)) return null;
  const revision = tryResolveCachedRef(ctx);
  if (revision === null) return null;
  const index = readIndexAtRevision(ctx, revision);
  const warning: SetupDiagnostic = {
    code: 'registry.offline_cache',
    severity: 'warning',
    message: `registry ${ctx.source.name} is using its cached pinned revision because the network is unreachable`,
    details: {
      ...provenanceDetails({
        ...sourceDetails(ctx.source),
        revision,
        cachePath: ctx.cachePath,
      }),
      cause,
    },
  };
  return {
    source: ctx.source,
    cachePath: ctx.cachePath,
    revision,
    index,
    offlineCache: true,
    diagnostics: [warning],
  };
}

function fetchContext(source: GitRegistrySource, options: RegistryFetchOptions): FetchContext {
  const cacheRoot = options.cacheRoot ?? registryCacheRoot();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REGISTRY_FETCH_TIMEOUT_MS;
  const maxIndexBytes = options.maxIndexBytes ?? REGISTRY_INDEX_MAX_BYTES;
  const timeoutValid = Number.isInteger(timeoutMs) && timeoutMs > 0;
  const maxIndexValid = Number.isInteger(maxIndexBytes) && maxIndexBytes > 0;
  if (!timeoutValid || !maxIndexValid) {
    registryFailure({
      code: 'registry.fetch_options_invalid',
      message: 'registry fetch bounds must be positive integers',
      provenance: { source: source.name },
    });
  }
  if (!isAbsolute(cacheRoot)) {
    registryFailure({
      code: 'registry.fetch_options_invalid',
      message: 'registry cache root must be absolute',
      provenance: { source: source.name },
    });
  }
  return {
    source,
    cachePath: registryCachePath({ url: source.url, cacheRoot }),
    timeoutMs,
    maxIndexBytes,
    git: options.git ?? gitTryBounded,
    missingPinPolicy: 'fetch',
  };
}

function synchronizeRegistryCache(ctx: FetchContext): FetchedRegistry | null {
  if (inspectCache(ctx) === 'absent') {
    cloneCache(ctx);
    return null;
  }
  const refresh = refreshCache(ctx);
  if (!transportFailed(refresh)) return null;
  const cause = resultCause(refresh, ctx.source);
  const cached = offlineCacheResult(ctx, cause);
  if (cached !== null) return cached;
  fetchFailure(ctx, { operation: 'fetch', result: refresh });
}

function refreshCustomRefOrOffline(ctx: FetchContext): FetchedRegistry | null {
  const customRefresh = refreshExactCustomRef(ctx);
  if (customRefresh === null) return null;
  if (!transportFailed(customRefresh)) return null;
  const cause = resultCause(customRefresh, ctx.source);
  const cached = offlineCacheResult(ctx, cause);
  if (cached !== null) return cached;
  fetchFailure(ctx, { operation: 'fetch', result: customRefresh });
}

/** Fetch and parse one git-backed registry. The repository cache is bare:
 *  setup never checks out registry content, never executes hooks or smudge
 *  filters, and reads `marketplace.json` directly as a blob at the resolved
 *  commit. Refresh failure is fatal except for the spec's one offline path:
 *  an explicit ref that already resolves in cache plus a network-shaped
 *  transport error, which returns the cached index and one structured
 *  `registry.offline_cache` warning for setup to render on stderr. */
export function fetchGitRegistry(
  sourceInput: GitRegistrySource,
  options: RegistryFetchOptions = {}
): FetchedRegistry {
  validateSource(sourceInput);
  const source = { ...sourceInput };
  const ctx = fetchContext(source, options);
  const offlineCache = synchronizeRegistryCache(ctx);
  if (offlineCache !== null) return offlineCache;
  const offlineCustomRef = refreshCustomRefOrOffline(ctx);
  if (offlineCustomRef !== null) return offlineCustomRef;
  const revision = resolveRevision(ctx);
  const index = readIndexAtRevision(ctx, revision);
  return {
    source,
    cachePath: ctx.cachePath,
    revision,
    index,
    offlineCache: false,
    diagnostics: [],
  };
}
