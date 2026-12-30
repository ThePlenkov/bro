/** setup-config-trust — BRO-64 trust-on-first-use lifecycle.
 *
 *  The store is operator-local state, never repository content. Trust is a
 *  content-hash decision made before setup evaluation; this module hashes
 *  bytes and static closures only and never executes config. Project-trust-
 *  class layers are approved together because the spec deliberately reuses
 *  one repository-keyed store for an unignored local config. With one such
 *  layer the stored digest is exactly that file's BRO-64 configHash; with
 *  both project and demoted local layers present the digest is a hash of
 *  their layer-tagged config hashes, so an edit to either invalidates trust.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { withFileLock } from './filelock.ts';
import { ioReadRegularFileBytes, ioRealpath, ioWritePrivateTextAtomic } from './io.ts';
import {
  discoverSetupConfigFiles,
  setupRepoRoot,
  type SetupConfigDiscoveryOptions,
  type SetupConfigFileHit,
  type SetupConfigLayer,
} from './setup-config-load.ts';
import { hashSetupConfigFile, type VerifiedPresetResolver } from './setup-config-eval.ts';
import { SetupResolutionError } from './setup-error.ts';
import { setupConfigTrustDigest } from './setup-config-trust-digest.ts';

export const TRUST_PROJECT_CONFIG_ENV = 'BRO_TRUST_PROJECT_CONFIG';

export interface TrustedConfigEntry {
  sha256: string;
  approvedAt: string;
}

export interface TrustedConfigsStore {
  version: 1;
  entries: Record<string, TrustedConfigEntry>;
}

export interface TrustStoreLocation {
  /** test/operator home override; defaults to os.homedir(). */
  homeDir?: string;
  /** exact store-path override for tests and embedded hosts. */
  storePath?: string;
}

export function trustedConfigsStorePath(homeDir = homedir()): string {
  return join(homeDir, '.local', 'state', 'bro', 'trusted-configs.json');
}

function storePath(options: TrustStoreLocation): string {
  return options.storePath ?? trustedConfigsStorePath(options.homeDir);
}

interface StoreFailureInput {
  path: string;
  reason: string;
}

function trustStoreError(input: StoreFailureInput): never {
  throw new SetupResolutionError({
    code: 'config.trust_store_invalid',
    severity: 'error',
    message: `${input.path} is not a valid trusted-configs store: ${input.reason}`,
    details: { path: input.path, reason: input.reason },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SHA256_RE = /^[0-9a-f]{64}$/;

interface Rfc3339Fields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const RFC3339_DIGIT_POSITIONS = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];

function fixedRfc3339Fields(value: string): Rfc3339Fields | null {
  if (value.length < 20) return null;
  const separators = [4, 7, 10, 13, 16].map(index => value.charAt(index)).join('');
  const fixedDigits = RFC3339_DIGIT_POSITIONS.every(index => {
    const ch = value.charAt(index);
    return ch >= '0' && ch <= '9';
  });
  if (separators !== '--T::' || !fixedDigits) return null;
  return {
    year: Number(value.slice(0, 4)),
    month: Number(value.slice(5, 7)),
    day: Number(value.slice(8, 10)),
    hour: Number(value.slice(11, 13)),
    minute: Number(value.slice(14, 16)),
    second: Number(value.slice(17, 19)),
  };
}

interface NumericRange {
  value: number;
  minimum: number;
  maximum: number;
}

function withinRanges(ranges: NumericRange[]): boolean {
  return ranges.every(range => range.value >= range.minimum && range.value <= range.maximum);
}

function validTimezoneSuffix(value: string): boolean {
  if (value === 'Z') return true;
  const fixedDigits = [1, 2, 4, 5].every(index => {
    const ch = value.charAt(index);
    return ch >= '0' && ch <= '9';
  });
  const shape = [
    value.length === 6,
    value.charAt(0) === '+' || value.charAt(0) === '-',
    value.charAt(3) === ':',
    fixedDigits,
  ].every(Boolean);
  if (!shape) return false;
  return withinRanges([
    { value: Number(`${value.charAt(1)}${value.charAt(2)}`), minimum: 0, maximum: 23 },
    { value: Number(`${value.charAt(4)}${value.charAt(5)}`), minimum: 0, maximum: 59 },
  ]);
}

function validRfc3339DateTime(fields: Rfc3339Fields): boolean {
  const leap = fields.year % 4 === 0 && (fields.year % 100 !== 0 || fields.year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return withinRanges([
    { value: fields.month, minimum: 1, maximum: 12 },
    { value: fields.day, minimum: 1, maximum: monthDays[fields.month - 1] ?? 0 },
    { value: fields.hour, minimum: 0, maximum: 23 },
    { value: fields.minute, minimum: 0, maximum: 59 },
    { value: fields.second, minimum: 0, maximum: 60 },
  ]);
}

function validRfc3339(value: string): boolean {
  if (value.length > 40) return false;
  const fields = fixedRfc3339Fields(value);
  if (fields === null) return false;
  let suffix = value.slice(19);
  if (suffix.startsWith('.')) {
    const zoneIndex = suffix.slice(1).search(/[^0-9]/) + 1;
    if (zoneIndex <= 1) return false;
    suffix = suffix.slice(zoneIndex);
  }
  return validTimezoneSuffix(suffix) && validRfc3339DateTime(fields);
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => actual.includes(key));
}

function validEntry(value: unknown): value is TrustedConfigEntry {
  if (!isRecord(value) || !exactKeys(value, ['sha256', 'approvedAt'])) return false;
  const sha256 = Object.getOwnPropertyDescriptor(value, 'sha256')?.value;
  const approvedAt = Object.getOwnPropertyDescriptor(value, 'approvedAt')?.value;
  return (
    typeof sha256 === 'string' &&
    SHA256_RE.test(sha256) &&
    typeof approvedAt === 'string' &&
    validRfc3339(approvedAt)
  );
}

function storeShapeIssue(parsed: unknown): string | null {
  if (!isRecord(parsed)) return 'top-level value is not an object';
  if (!exactKeys(parsed, ['version', 'entries'])) {
    return 'top-level keys are not exactly version and entries';
  }
  if (Object.getOwnPropertyDescriptor(parsed, 'version')?.value !== 1) {
    return 'version is not 1';
  }
  if (!isRecord(Object.getOwnPropertyDescriptor(parsed, 'entries')?.value)) {
    return 'entries is not an object';
  }
  return null;
}

interface StoreEntriesInput {
  path: string;
  entries: Record<string, unknown>;
}

function parseStoreEntries(input: StoreEntriesInput): Record<string, TrustedConfigEntry> {
  const { path, entries } = input;
  const cleanEntries: Record<string, TrustedConfigEntry> = {};
  for (const [repo, entry] of Object.entries(entries)) {
    if (!validEntry(entry)) trustStoreError({ path, reason: `entry for ${repo} is malformed` });
    Object.defineProperty(cleanEntries, repo, { value: entry, enumerable: true });
  }
  return cleanEntries;
}

interface StoreTextInput {
  path: string;
  text: string;
}

function parseStoreText(input: StoreTextInput): TrustedConfigsStore {
  const { path, text } = input;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    trustStoreError({ path, reason: `invalid JSON — ${(err as Error).message}` });
  }
  const shapeIssue = storeShapeIssue(parsed);
  if (shapeIssue !== null) trustStoreError({ path, reason: shapeIssue });
  const record = parsed as Record<string, unknown>;
  const entries = Object.getOwnPropertyDescriptor(record, 'entries')?.value;
  return {
    version: 1,
    entries: parseStoreEntries({ path, entries: entries as Record<string, unknown> }),
  };
}

/** Read the TOFU store strictly. A missing store is an empty store; malformed
 *  content is never interpreted as either trust or absence because ambiguity
 *  at this boundary must fail loudly instead of silently rewriting state. */
function storeTextOrNull(path: string): string | null {
  try {
    return ioReadRegularFileBytes(path).bytes.toString('utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    trustStoreError({
      path,
      reason: `cannot be read as a regular no-follow file — ${(err as Error).message}`,
    });
  }
}

export function readTrustedConfigsStore(options: TrustStoreLocation = {}): TrustedConfigsStore {
  const path = storePath(options);
  const text = storeTextOrNull(path);
  if (text === null) return { version: 1, entries: {} };
  return parseStoreText({ path, text });
}

function writeTrustedConfigsStore(
  store: TrustedConfigsStore,
  options: TrustStoreLocation = {}
): void {
  ioWritePrivateTextAtomic({
    path: storePath(options),
    content: `${JSON.stringify(store, null, 2)}\n`,
  });
}

function hashTrustClassFile(
  hit: SetupConfigFileHit,
  verifiedPresets: VerifiedPresetResolver | undefined
): string {
  return hashSetupConfigFile(hit.path, {
    root: hit.root,
    restricted: hit.trustClass === 'project',
    ...(verifiedPresets === undefined ? {} : { verifiedPresets }),
  }).hash;
}

interface TrustTarget {
  repoRoot: string;
  hits: SetupConfigFileHit[];
  promptPath: string;
  digest: string;
  layerHashes: Partial<Record<SetupConfigLayer, string>>;
}

function canonicalRepoRoot(cwd: string): string {
  const root = setupRepoRoot(cwd);
  if (root === null) {
    throw new SetupResolutionError({
      code: 'config.repo_unresolved',
      severity: 'error',
      message: `${cwd} is not inside a git repository`,
      details: { path: cwd },
    });
  }
  return ioRealpath(root);
}

function projectTrustHits(hits: SetupConfigFileHit[]): SetupConfigFileHit[] {
  return hits.filter(hit => hit.exists && hit.trustClass === 'project');
}

function discoverTrustTarget(
  options: SetupConfigDiscoveryOptions & { verifiedPresets?: VerifiedPresetResolver }
): TrustTarget | null {
  const hits = discoverSetupConfigFiles({ ...options, projectTrustClassOnly: true });
  const trustedClassHits = projectTrustHits(hits);
  const repoHit = hits.find(hit => hit.layer === 'project');
  if (repoHit === undefined) return null;
  const repoRoot = ioRealpath(repoHit.root);
  if (trustedClassHits.length === 0) {
    return { repoRoot, hits: [], promptPath: repoHit.path, digest: '', layerHashes: {} };
  }
  const rows = trustedClassHits.map(hit => ({
    layer: hit.layer,
    hash: hashTrustClassFile(hit, options.verifiedPresets),
  }));
  const projectHit = trustedClassHits.find(hit => hit.layer === 'project');
  const subject = projectHit ?? trustedClassHits[0];
  return {
    repoRoot,
    hits: trustedClassHits,
    promptPath: subject.path,
    digest: setupConfigTrustDigest(rows),
    layerHashes: Object.fromEntries(rows.map(row => [row.layer, row.hash])),
  };
}

function entryFor(store: TrustedConfigsStore, repoRoot: string): TrustedConfigEntry | undefined {
  return Object.getOwnPropertyDescriptor(store.entries, repoRoot)?.value;
}

function lockedStoreMutation<T>(
  location: TrustStoreLocation,
  mutate: (store: TrustedConfigsStore) => { store: TrustedConfigsStore; result: T; write?: boolean }
): T {
  return withFileLock(
    `${storePath(location)}.lock`,
    () => {
      const mutated = mutate(readTrustedConfigsStore(location));
      if (mutated.write !== false) writeTrustedConfigsStore(mutated.store, location);
      return mutated.result;
    },
    { label: 'trusted-configs store lock' }
  );
}

function entriesWithout(
  store: TrustedConfigsStore,
  repoRoot: string
): Record<string, TrustedConfigEntry> {
  return Object.fromEntries(Object.entries(store.entries).filter(([repo]) => repo !== repoRoot));
}

function writeEntry(
  repoRoot: string,
  entry: TrustedConfigEntry,
  location: TrustStoreLocation
): void {
  lockedStoreMutation(location, store => {
    const entries = entriesWithout(store, repoRoot);
    Object.defineProperty(entries, repoRoot, { value: entry, enumerable: true });
    return { store: { version: 1, entries }, result: undefined };
  });
}

export interface ProjectTrustApproval {
  repoRoot: string;
  path: string;
  sha256: string;
  approvedAt: string;
}

export interface ApproveProjectConfigTrustOptions
  extends SetupConfigDiscoveryOptions,
    TrustStoreLocation {
  verifiedPresets?: VerifiedPresetResolver;
  now?: () => Date;
}

/** Explicit non-interactive approval used by `bro trust`. This scans and
 *  hashes only; no config module is evaluated on any path. */
export function approveProjectConfigTrust(
  options: ApproveProjectConfigTrustOptions = {}
): ProjectTrustApproval {
  const target = discoverTrustTarget(options);
  if (target === null || target.hits.length === 0) {
    const cwd = options.cwd ?? process.cwd();
    throw new SetupResolutionError({
      code: 'config.project_config_absent',
      severity: 'error',
      message: `${cwd} has no project-trust-class bro config to approve`,
      details: { path: cwd },
    });
  }
  const approvedAt = (options.now ?? (() => new Date()))().toISOString();
  const entry = { sha256: target.digest, approvedAt };
  writeEntry(target.repoRoot, entry, options);
  return {
    repoRoot: target.repoRoot,
    path: target.promptPath,
    sha256: target.digest,
    approvedAt,
  };
}

export interface ProjectTrustRevocation {
  repoRoot: string;
  revoked: boolean;
}

/** Remove one repository entry. A missing entry is a successful no-op so
 *  revocation is idempotent in pipelines and recovery scripts. */
export function revokeProjectConfigTrust(
  options: SetupConfigDiscoveryOptions & TrustStoreLocation = {}
): ProjectTrustRevocation {
  const repoRoot = canonicalRepoRoot(options.repoRoot ?? options.cwd ?? process.cwd());
  const revoked = lockedStoreMutation(options, store => {
    if (entryFor(store, repoRoot) === undefined) return { store, result: false, write: false };
    return { store: { version: 1, entries: entriesWithout(store, repoRoot) }, result: true };
  });
  return { repoRoot, revoked };
}

export type ProjectConfigTrustStatus =
  'absent' | 'ci-opt-in' | 'trusted' | 'approved' | 'refused' | 'untrusted';

export interface ProjectUntrustedWarning {
  code: 'config.project_untrusted';
  path: string;
  fix: string;
}

export interface ProjectConfigTrustResolution {
  status: ProjectConfigTrustStatus;
  trusted: boolean;
  repoRoot: string | null;
  path?: string;
  sha256?: string;
  layerHashes?: Partial<Record<SetupConfigLayer, string>>;
  ciOptIn: boolean;
  warning?: ProjectUntrustedWarning;
}

export type SetupTrustPrompt = (question: string) => string | null | Promise<string | null>;

export interface ResolveProjectConfigTrustOptions
  extends SetupConfigDiscoveryOptions,
    TrustStoreLocation {
  interactive?: boolean;
  env?: Record<string, string | undefined>;
  prompt?: SetupTrustPrompt;
  verifiedPresets?: VerifiedPresetResolver;
  now?: () => Date;
}

function absentTrust(): ProjectConfigTrustResolution {
  return { status: 'absent', trusted: false, repoRoot: null, ciOptIn: false };
}

function untrustedResolution(target: TrustTarget): ProjectConfigTrustResolution {
  return {
    status: 'untrusted',
    trusted: false,
    repoRoot: target.repoRoot,
    path: target.promptPath,
    sha256: target.digest,
    layerHashes: target.layerHashes,
    ciOptIn: false,
    warning: {
      code: 'config.project_untrusted',
      path: target.promptPath,
      fix: `bro trust ${target.repoRoot}`,
    },
  };
}

function trustedResolution(
  target: TrustTarget,
  status: ProjectConfigTrustStatus,
  ciOptIn: boolean
): ProjectConfigTrustResolution {
  return {
    status,
    trusted: true,
    repoRoot: target.repoRoot,
    path: target.promptPath,
    sha256: target.digest,
    layerHashes: target.layerHashes,
    ciOptIn,
  };
}

function trustQuestion(target: TrustTarget): string {
  return `Trust ${target.promptPath} (sha256: ${target.digest.slice(0, 8)})? [y/N]`;
}

async function promptedTrust(
  target: TrustTarget,
  options: ResolveProjectConfigTrustOptions
): Promise<ProjectConfigTrustResolution> {
  if (options.prompt === undefined) return untrustedResolution(target);
  const answer = await options.prompt(trustQuestion(target));
  if (answer !== 'y') {
    return {
      ...untrustedResolution(target),
      status: 'refused',
      warning: undefined,
    };
  }
  const approvedAt = (options.now ?? (() => new Date()))().toISOString();
  writeEntry(target.repoRoot, { sha256: target.digest, approvedAt }, options);
  return trustedResolution(target, 'approved', false);
}

/** Resolve the pre-evaluation trust decision exactly once for a setup run.
 *  The result is only a decision; callers pass `trusted` into the loader,
 *  which still owns evaluation and per-layer hashing. */
export async function resolveProjectConfigTrust(
  options: ResolveProjectConfigTrustOptions = {}
): Promise<ProjectConfigTrustResolution> {
  const target = discoverTrustTarget(options);
  if (target === null || target.hits.length === 0) return absentTrust();
  const ciOptIn =
    Object.getOwnPropertyDescriptor(options.env ?? process.env, TRUST_PROJECT_CONFIG_ENV)?.value ===
    '1';
  if (ciOptIn) return trustedResolution(target, 'ci-opt-in', true);
  const store = readTrustedConfigsStore(options);
  if (entryFor(store, target.repoRoot)?.sha256 === target.digest) {
    return trustedResolution(target, 'trusted', false);
  }
  if (options.interactive === true) return promptedTrust(target, options);
  return untrustedResolution(target);
}

/** Resolve a path for explicit trust commands. The argument names a repo or
 *  a path inside one; the store key is always the canonical repository root. */
export function canonicalTrustRepoRoot(path: string): string {
  return canonicalRepoRoot(resolve(path));
}
