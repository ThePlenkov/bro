/**
 * resolution — BRO-63 setup-time resolution steps 1–7.
 *
 * The pipeline is deliberately pure-ish: artifact bytes and the approval
 * store enter through the guarded io seam (indirectly through
 * tree-manifest/bro-lock), while config trust evaluation, registry fetch,
 * and facade discovery stay outside this module. Callers pass resolved
 * install records and facade contracts as data; the same data produces a
 * byte-identical lock modulo generatedAt.
 */
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type BroLock,
  canonicalLockJson,
  createEmptyLock,
  readBroLock,
  writeBroLockAtomic,
} from './bro-lock.ts';
import { gitTry } from './git.ts';
import { DECISION_ROLE_SLOT_CONTRACTS } from './decision-roles.ts';
import {
  createDecisionPolicyProjection,
  DECISION_POLICY_PROJECTION_KEY,
  parseDecisionPolicyProjection,
} from './decision-policy.ts';
import { TASK_SLOT_CONTRACTS } from './task-facade.ts';
import { PROJECT_SLOT_CONTRACTS } from './project-facade.ts';
import { COORDINATE_SLOT_CONTRACTS } from './coordinate-facade.ts';
import { WORKFLOW_SLOT_CONTRACTS } from './workflow-facade.ts';
import { MEMORY_SLOT_CONTRACTS } from './memory-facade.ts';
import { AUDIT_SLOT_CONTRACTS } from './audit-facade.ts';
import { CORE_HOOK_EVENT_CONTRACTS, CORE_HOOK_EVENT_IDS } from './hook-catalog.ts';
import { ioReadText } from './io.ts';
import { broStateDir } from './modes.ts';
import {
  createStaticPriorityProjection,
  parseStaticPriorityProjection,
  STATIC_PRIORITY_PROJECTION_KEY,
} from './priority-table.ts';
import { isRegistryNamespace, isRegistryPluginName } from './registry-names.ts';
import { type SetupDiagnostic, SetupResolutionError } from './setup-error.ts';
import { SKILL_INDEX_PROJECTION_KEY } from './skills-lifecycle.ts';
import { resolveSkillLifecycle } from './skills-resolution.ts';
import type { EventSlotContract, SlotContract, SlotMode, TrustTier } from './slot-contract.ts';
import { isSlotId, validateSlotContract } from './slot-contract.ts';
import {
  comparePathBytes,
  hashPluginTree,
  type ManifestEntry,
  PluginTreeError,
} from './tree-manifest.ts';

export type EventPhase = 'validate' | 'transform' | 'observe';

export interface PluginImplementationFact {
  /** fully-namespaced slot id. */
  slot: string;
  /** caret-major declaration, exactly `^N` for v1 resolution. */
  semver: string;
  /** event bindings declare the phases they implement. */
  phases?: EventPhase[];
}

/** Network/materialization facts copied from the registry artifact record.
 *  The pin itself remains `treeHash` on the origin; this object only says
 *  which immutable transport object must produce that tree. */
export type RegistryArtifactLocator =
  { type: 'tarball'; url: string } | { type: 'git'; url: string; ref: string };

export type PluginArtifactOrigin =
  // `core` artifacts ship inside bro itself: there is no external pin to
  // compare against and no operator-supplied hash field at all — setup
  // measures the tree and records the measurement in the lock (BRO-66).
  | { type: 'core'; path: string }
  | { type: 'file'; path: string; treeHash: string; untrusted?: boolean }
  | {
      type: 'registry';
      registry: 'official' | 'private' | 'wild';
      source: string;
      treeHash: string;
      /** Registry artifact transport facts. BRO-66 materializes these into
       *  `artifactPath` before the synchronous verification pipeline runs. */
      artifact?: RegistryArtifactLocator;
      /** Already-fetched tree. Absent means BRO-66 artifact materialization
       *  must run before verification. */
      artifactPath?: string;
      signature?: string;
      untrusted?: boolean;
    }
  | { type: 'distilled'; path: string; treeHash: string };

export interface ResolutionPlugin {
  /** fully-namespaced plugin ref, `@<ns>/<name>`. */
  ref: string;
  version: string;
  origin: PluginArtifactOrigin;
  implements: PluginImplementationFact[];
  /** host-adapter hook surfaces this artifact registers, when any. */
  hostAdapterHooks?: string[];
}

export interface HookOrderHints {
  before?: Record<string, string[]>;
  after?: Record<string, string[]>;
}

export interface SlotResolutionConfig {
  mode: SlotMode;
  active: string | string[];
  exclusiveWith?: Record<string, string[]>;
  order?: Record<string, HookOrderHints | undefined>;
}

export interface VerifiedSignaturePayload {
  pluginRef: string;
  version: string;
  treeHash: string;
  signature: string | undefined;
}

export type VerifiedSignatureResult = { ok: true } | { ok: false; reason: string };

/** BRO-66's Ed25519 verification seam. The cryptographic implementation
 *  is intentionally outside this slice; deployments inject it here. */
export interface VerifiedSignatureVerifier {
  verifyVerifiedSignature(payload: VerifiedSignaturePayload): VerifiedSignatureResult;
}

export interface SkillsResolutionConfig {
  /** Operator law: skills that must be present and active after resolution. */
  required?: string[];
}

export interface SetupResolutionInput {
  coreVersion: string;
  generatedAt?: string;
  contracts?: SlotContract[];
  plugins?: ResolutionPlugin[];
  slots?: Record<string, SlotResolutionConfig>;
  aliases?: Record<string, string>;
  skills?: SkillsResolutionConfig;
  configHashes?: BroLock['configHashes'];
  projectConfigTrusted?: boolean;
  projections?: Record<string, unknown>;
}

export type { SetupDiagnostic } from './setup-error.ts';
export { SetupResolutionError } from './setup-error.ts';

export interface ResolutionSummary {
  pluginsResolved: number;
  slotsFilled: number;
  slotsUnfilled: number;
  implementationsDisabled: { slot: string; plugin: string; code: string; reason: string }[];
}

export interface SetupResolutionResult {
  lock: BroLock;
  diagnostics: SetupDiagnostic[];
  summary: ResolutionSummary;
}

interface VerifiedArtifact {
  input: ResolutionPlugin;
  ref: string;
  version: string;
  originLabel: string;
  artifactPath: string;
  treeHash: string;
  manifest: ManifestEntry[];
}

interface VerifiedPlugin extends VerifiedArtifact {
  trustTier: TrustTier;
}

interface Candidate {
  plugin: VerifiedPlugin;
  fact: PluginImplementationFact;
}

interface SlotWork {
  id: string;
  contract: SlotContract;
  config: SlotResolutionConfig;
  configuredActive: string[];
  active: string[];
  disabled: { plugin: string; code: string; reason: string }[];
}

const EVENT_PHASES: readonly EventPhase[] = ['validate', 'transform', 'observe'];

type FatalDiagnostic = Omit<SetupDiagnostic, 'severity'>;

function resolutionError(diagnostic: FatalDiagnostic): SetupResolutionError {
  return new SetupResolutionError({ ...diagnostic, severity: 'error' });
}

function fatal(diagnostic: FatalDiagnostic): never {
  throw resolutionError(diagnostic);
}

const diagnostic = (
  code: string,
  message: string,
  extra: Partial<SetupDiagnostic> = {}
): FatalDiagnostic => ({ code, message, ...extra });

const byBytes = <T>(rows: T[], key: (row: T) => string): T[] =>
  [...rows].sort((a, b) => comparePathBytes(key(a), key(b)));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Plugin references are namespaced in v1; expansion of operator aliases
 *  happens before they reach lock emission. The namespace/name grammar is
 *  BRO-65's lowercase registry grammar. */
function isQualifiedPluginRef(ref: string): boolean {
  if (!ref.startsWith('@')) return false;
  const slash = ref.indexOf('/');
  const malformedShape = [slash <= 1, slash === ref.length - 1, ref.includes('/', slash + 1)];
  if (malformedShape.some(Boolean)) return false;
  const grammar = [
    isRegistryNamespace(ref.slice(1, slash)),
    isRegistryPluginName(ref.slice(slash + 1)),
  ];
  return grammar.every(Boolean);
}

const DIGITS = new Set('0123456789');

function isDigits(value: string): boolean {
  return value.length > 0 && [...value].every(ch => DIGITS.has(ch));
}

function majorOf(version: string): number | null {
  const end = version.indexOf('.');
  const head = end < 0 ? version : version.slice(0, end);
  return isDigits(head) ? Number.parseInt(head, 10) : null;
}

function caretMajor(semver: string): number | null {
  if (!semver.startsWith('^')) return null;
  const major = semver.slice(1);
  return isDigits(major) ? Number.parseInt(major, 10) : null;
}

function validateContracts(contracts: SlotContract[]): SlotContract[] {
  const sorted = byBytes(contracts, c => c.id);
  const seen = new Set<string>();
  for (const contract of sorted) {
    const issues = validateSlotContract(contract);
    if (issues.length > 0 || majorOf(contract.semver) === null) {
      fatal(
        diagnostic('contract.invalid', `slot contract ${contract.id} is invalid`, {
          slot: contract.id,
          details: { issues: issues.map(i => `${i.path}: ${i.message}`) },
        })
      );
    }
    if (seen.has(contract.id)) {
      fatal(
        diagnostic('contract.duplicate_slot', `two facades declare slot ${contract.id}`, {
          slot: contract.id,
        })
      );
    }
    seen.add(contract.id);
  }
  return sorted;
}

function samePlainData(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right);
}

/** The core catalog is part of bootstrap-core resolution input whether or
 *  not the host repeated it. An exact duplicate is the legitimate core
 *  facade declaration and dedupes; any different declaration of a core id is
 *  an attempted redefinition of catalog law and fails as a duplicate slot. */
const CORE_SLOT_CONTRACTS: ReadonlyMap<string, SlotContract> = new Map([
  ...CORE_HOOK_EVENT_CONTRACTS.entries(),
  ...DECISION_ROLE_SLOT_CONTRACTS.map(
    contract => [contract.id, contract] as [string, SlotContract]
  ),
  ...TASK_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
  ...PROJECT_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
  ...COORDINATE_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
  ...WORKFLOW_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
  ...MEMORY_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
  ...AUDIT_SLOT_CONTRACTS.map(contract => [contract.id, contract] as [string, SlotContract]),
]);

function withCoreSlotContracts(contracts: SlotContract[]): SlotContract[] {
  const coreContracts = CORE_SLOT_CONTRACTS;
  const merged: SlotContract[] = [...coreContracts.values()];
  for (const contract of contracts) {
    const core = coreContracts.get(contract.id);
    if (core === undefined) {
      merged.push(contract);
    } else if (!samePlainData(contract, core)) {
      fatal(
        diagnostic('contract.duplicate_slot', `core slot ${contract.id} cannot be redeclared`, {
          slot: contract.id,
        })
      );
    }
  }
  return merged;
}

function withCoreHookTables(hooks: BroLock['hooks']): BroLock['hooks'] {
  const tables = new Map(Object.entries(hooks));
  for (const id of CORE_HOOK_EVENT_IDS) {
    if (!tables.has(id)) tables.set(id, { validate: [], transform: [], observe: [] });
  }
  return Object.fromEntries(tables);
}

const LEGISLATIVE_KEYS = [
  'mode',
  'before',
  'after',
  'priority',
  'position',
  'order',
  'exclusiveWith',
  'remove',
] as const;

function validatePluginFacts(plugin: ResolutionPlugin): void {
  if (!isQualifiedPluginRef(plugin.ref)) {
    fatal(
      diagnostic(
        'registry.unqualified_reference',
        `plugin reference ${plugin.ref} is unqualified`,
        {
          plugin: plugin.ref,
        }
      )
    );
  }
  const legislative: string[] = LEGISLATIVE_KEYS.filter(key => key in plugin);
  for (const fact of plugin.implements) {
    legislative.push(
      ...LEGISLATIVE_KEYS.filter(key => key in fact).map(key => `implements.${key}`)
    );
  }
  if (legislative.length > 0) {
    fatal(
      diagnostic('plugin.legislative_fact', `${plugin.ref} declares ordering or policy facts`, {
        plugin: plugin.ref,
        details: { fields: legislative },
      })
    );
  }
}

/** Origins whose artifact locator is a direct filesystem path, as opposed
 *  to a registry record whose `artifactPath` is the already-fetched tree. */
const PATH_LOCATED_ORIGINS: ReadonlySet<PluginArtifactOrigin['type']> = new Set([
  'file',
  'distilled',
  'core',
]);

function artifactPath(origin: PluginArtifactOrigin): string | null {
  const path = origin.type === 'registry' ? origin.artifactPath : origin.path;
  // Runtime consumers must not reinterpret a setup-time relative locator in
  // whatever cwd a later command happens to run from. Anchor once here so
  // verification and every projected artifact locator use the same absolute path.
  return path === undefined ? null : resolve(path);
}

const REGISTRY_KIND_TIERS = ['official', 'private', 'wild'] as const;

function validateOrigin(plugin: ResolutionPlugin): void {
  const origin = plugin.origin;
  const knownType = PATH_LOCATED_ORIGINS.has(origin.type) || origin.type === 'registry';
  const knownRegistry = origin.type !== 'registry' || REGISTRY_KIND_TIERS.includes(origin.registry);
  if (knownType && knownRegistry) return;
  fatal(
    diagnostic('trust.origin_unmapped', `${plugin.ref} has an origin that maps to no trust tier`, {
      plugin: plugin.ref,
      details: { origin },
    })
  );
}

function verifyOneArtifact(
  plugin: ResolutionPlugin,
  verifier: VerifiedSignatureVerifier | undefined
): VerifiedArtifact {
  const path = artifactPath(plugin.origin);
  if (path === null) {
    fatal(
      diagnostic(
        'fetch.artifact_unfetched',
        `${plugin.ref} registry artifact has not been materialized by BRO-66 fetch`,
        {
          plugin: plugin.ref,
          details: { source: plugin.origin.type === 'registry' ? plugin.origin.source : '' },
        }
      )
    );
  }
  validateOrigin(plugin);
  const tree = hashPinnedArtifact(plugin, path);
  verifySignatureIfRequired(plugin, tree.treeHash, verifier);
  return {
    input: plugin,
    ref: plugin.ref,
    version: plugin.version,
    originLabel: plugin.origin.type === 'registry' ? plugin.origin.source : path,
    artifactPath: path,
    treeHash: tree.treeHash,
    manifest: tree.entries,
  };
}

function hashPinnedArtifact(
  plugin: ResolutionPlugin,
  path: string
): ReturnType<typeof hashPluginTree> {
  try {
    const tree = hashPluginTree(path);
    // `core` artifacts carry no input pin: BRO-66 exempts them from
    // fetch/verify because they ship inside bro itself. Setup measures
    // the tree and the measurement is what the lockfile records.
    if (plugin.origin.type === 'core') return tree;
    if (tree.treeHash === plugin.origin.treeHash) return tree;
    fatal(
      diagnostic('fetch.hash_mismatch', `${plugin.ref} artifact tree hash does not match its pin`, {
        plugin: plugin.ref,
        details: { expected: plugin.origin.treeHash, actual: tree.treeHash },
      })
    );
  } catch (err) {
    if (err instanceof PluginTreeError) {
      fatal(
        diagnostic(err.code, `${plugin.ref} artifact tree is invalid: ${err.message}`, {
          plugin: plugin.ref,
          details: { treePath: err.treePath },
        })
      );
    }
    throw err;
  }
}

type RegistryArtifactOrigin = Extract<PluginArtifactOrigin, { type: 'registry' }>;

function isOfficialRegistryArtifact(
  origin: PluginArtifactOrigin
): origin is RegistryArtifactOrigin {
  return origin.type === 'registry' && origin.registry === 'official';
}

function requiresVerifiedSignature(origin: PluginArtifactOrigin): origin is RegistryArtifactOrigin {
  if (!isOfficialRegistryArtifact(origin)) return false;
  return origin.untrusted !== true;
}

function verifySignatureIfRequired(
  plugin: ResolutionPlugin,
  treeHash: string,
  verifier: VerifiedSignatureVerifier | undefined
): void {
  const origin = plugin.origin;
  if (!requiresVerifiedSignature(origin)) {
    return;
  }
  if (verifier === undefined) {
    fatal(
      diagnostic(
        'fetch.signature_unimplemented',
        `${plugin.ref} is verified-tier but no BRO-66 signature verifier is installed`,
        { plugin: plugin.ref, details: { notImplemented: 'verified-signature-ed25519' } }
      )
    );
  }
  const result = verifier.verifyVerifiedSignature({
    pluginRef: plugin.ref,
    version: plugin.version,
    treeHash,
    signature: origin.signature,
  });
  if (!result.ok) {
    fatal(
      diagnostic('fetch.signature_invalid', `${plugin.ref} verified-tier signature is invalid`, {
        plugin: plugin.ref,
        details: { reason: result.reason },
      })
    );
  }
}

/** BRO-66 step 2 — tier is a fact about origin alone. The dispatch is
 *  total over every resolvable origin and data-driven so that no manifest
 *  field, signature claim, or content coincidence can negotiate or
 *  escalate a tier: an explicit `--untrusted` install is untrusted even
 *  when the same bytes exist in the official registry, and no origin a
 *  plugin can declare ever resolves to `core`. */
function assignTier(plugin: ResolutionPlugin): TrustTier {
  const origin = plugin.origin;
  // conflicting facts degrade downward, never upward: an explicit
  // `--untrusted` flag wins over every other origin fact, so no type
  // confusion can ever launder a flagged install into a passing tier.
  if ('untrusted' in origin && origin.untrusted === true) return 'untrusted';
  if (origin.type === 'core') return 'core';
  if (origin.type === 'distilled') return 'distilled';
  if (origin.type === 'file') return 'local';
  const tiers = { official: 'verified', private: 'org', wild: 'untrusted' } as const;
  return tiers[origin.registry];
}

function verifyAndTierPlugins(
  plugins: ResolutionPlugin[],
  verifier: VerifiedSignatureVerifier | undefined
): VerifiedPlugin[] {
  const sorted = byBytes(plugins, p => p.ref);
  const refs = new Set<string>();
  return sorted.map(plugin => {
    validatePluginFacts(plugin);
    if (refs.has(plugin.ref)) {
      fatal(
        diagnostic('plugin.duplicate_ref', `duplicate plugin reference ${plugin.ref}`, {
          plugin: plugin.ref,
        })
      );
    }
    refs.add(plugin.ref);
    const verified = verifyOneArtifact(plugin, verifier);
    return { ...verified, trustTier: assignTier(plugin) };
  });
}

interface ApprovalStore {
  approved: Set<string>;
  malformed: boolean;
}

type TimestampLayoutPart = { at: number; digits: number } | { at: number; char: string };

function fixedDigits(value: string, start: number, count: number): boolean {
  const part = value.slice(start, start + count);
  return part.length === count && isDigits(part);
}

function matchesLayout(value: string, layout: readonly TimestampLayoutPart[]): boolean {
  return layout.every(part =>
    'digits' in part ? fixedDigits(value, part.at, part.digits) : value[part.at] === part.char
  );
}

function numericInRange(value: string, min: number, max: number): boolean {
  const parsed = Number.parseInt(value, 10);
  return parsed >= min && parsed <= max;
}

const RFC3339_LOCAL_LAYOUT: readonly TimestampLayoutPart[] = [
  { at: 0, digits: 4 },
  { at: 4, char: '-' },
  { at: 5, digits: 2 },
  { at: 7, char: '-' },
  { at: 8, digits: 2 },
  { at: 10, char: 'T' },
  { at: 11, digits: 2 },
  { at: 13, char: ':' },
  { at: 14, digits: 2 },
  { at: 16, char: ':' },
  { at: 17, digits: 2 },
];

const RFC3339_OFFSET_LAYOUT: readonly TimestampLayoutPart[] = [
  { at: 1, digits: 2 },
  { at: 3, char: ':' },
  { at: 4, digits: 2 },
];

function validRfc3339Offset(offset: string): boolean {
  if (offset === 'Z') return true;
  if (offset.length !== 6 || !['+', '-'].includes(offset[0])) return false;
  return (
    matchesLayout(offset, RFC3339_OFFSET_LAYOUT) &&
    numericInRange(offset.slice(1, 3), 0, 23) &&
    numericInRange(offset.slice(4, 6), 0, 59)
  );
}

function validFraction(fraction: string): boolean {
  if (fraction === '') return true;
  const digits = fraction.slice(1);
  return fraction[0] === '.' && digits.length >= 1 && isDigits(digits);
}

function rfc3339Parts(value: string): { local: string; offset: string } | null {
  if (value.length < 20) return null;
  const offsetStart = value.endsWith('Z') ? value.length - 1 : value.length - 6;
  if (offsetStart < 19) return null;
  return { local: value.slice(0, offsetStart), offset: value.slice(offsetStart) };
}

function validRfc3339Local(local: string): boolean {
  return matchesLayout(local, RFC3339_LOCAL_LAYOUT) && validFraction(local.slice(19));
}

function validRfc3339Ranges(value: string): boolean {
  const ranges: [string, number, number][] = [
    [value.slice(5, 7), 1, 12],
    [value.slice(8, 10), 1, 31],
    [value.slice(11, 13), 0, 23],
    [value.slice(14, 16), 0, 59],
    [value.slice(17, 19), 0, 59],
  ];
  return ranges.every(row => numericInRange(...row));
}

function validRfc3339Day(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return Number(value.slice(8, 10)) <= (monthDays[month - 1] ?? 0);
}

function validRfc3339(value: string): boolean {
  const normalized = value.toUpperCase();
  const parts = rfc3339Parts(normalized);
  return (
    parts !== null &&
    validRfc3339Offset(parts.offset) &&
    validRfc3339Local(parts.local) &&
    validRfc3339Ranges(normalized) &&
    validRfc3339Day(normalized)
  );
}

function validApprovalRecord(value: unknown): boolean {
  if (!isObject(value)) return false;
  const approvedAt = Object.getOwnPropertyDescriptor(value, 'approvedAt')?.value;
  if (typeof approvedAt !== 'string' || !validRfc3339(approvedAt)) return false;
  return ['approvedBy', 'source'].every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    return typeof field === 'string' && field !== '';
  });
}

function validApprovalStore(value: unknown): value is { approvals: Record<string, unknown> } {
  if (!isObject(value)) return false;
  if (value.schema !== 'bro.approved-distilled.v1') return false;
  if (!isObject(value.approvals)) return false;
  return Object.values(value.approvals).every(validApprovalRecord);
}

function readApprovalStore(path: string): ApprovalStore {
  let text: string;
  try {
    text = ioReadText(path);
  } catch {
    return { approved: new Set(), malformed: false };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!validApprovalStore(parsed)) return { approved: new Set(), malformed: true };
    return { approved: new Set(Object.keys(parsed.approvals)), malformed: false };
  } catch {
    return { approved: new Set(), malformed: true };
  }
}

function defaultApprovalStorePath(): string {
  const state = broStateDir();
  return join(
    state ?? join(process.env.HOME ?? '', '.local', 'state', 'bro'),
    'approved-distilled.json'
  );
}

function applyTierGate(
  plugins: VerifiedPlugin[],
  contracts: Map<string, SlotContract>,
  approvalStorePath: string | undefined,
  warnings: SetupDiagnostic[]
): Set<string> {
  for (const plugin of plugins) {
    denyUntrustedPlugin(plugin, contracts);
  }
  const store = readApprovalStore(approvalStorePath ?? defaultApprovalStorePath());
  if (store.malformed) {
    warnings.push({
      code: 'trust.approval_store_invalid',
      severity: 'warning',
      message:
        'approved-distilled.json is malformed; treating every distilled artifact as unapproved',
    });
  }
  const quarantined = new Set<string>();
  for (const plugin of plugins.filter(
    p => p.trustTier === 'distilled' && !store.approved.has(p.treeHash)
  )) {
    quarantined.add(plugin.ref);
    warnings.push({
      code: 'trust.distilled_quarantined',
      severity: 'warning',
      message: `${plugin.ref} is quarantined pending review — run bro distill review ${plugin.treeHash}`,
      plugin: plugin.ref,
      details: {
        treeHash: plugin.treeHash,
        reviewCommand: `bro distill review ${plugin.treeHash}`,
      },
    });
  }
  return quarantined;
}

function denyUntrustedPlugin(plugin: VerifiedPlugin, contracts: Map<string, SlotContract>): void {
  if (plugin.trustTier !== 'untrusted') return;
  const event = plugin.input.implements.find(fact => contracts.get(fact.slot)?.shape === 'event');
  if (event !== undefined) {
    fatal(
      diagnostic(
        'trust.tier_denied',
        `${plugin.ref} is untrusted and cannot fill event slot ${event.slot}`,
        {
          plugin: plugin.ref,
          slot: event.slot,
          details: { requiredTier: 'local', actualTier: 'untrusted' },
        }
      )
    );
  }
  if ((plugin.input.hostAdapterHooks ?? []).length > 0) {
    fatal(
      diagnostic(
        'trust.tier_denied',
        `${plugin.ref} is untrusted and cannot register host-adapter hooks`,
        {
          plugin: plugin.ref,
          details: {
            requiredTier: 'local',
            actualTier: 'untrusted',
            hooks: plugin.input.hostAdapterHooks,
          },
        }
      )
    );
  }
}

type AliasMap = ReadonlyMap<string, string>;

function expandRef(ref: string, aliases: AliasMap): string {
  if (ref.startsWith('@')) return ref;
  const target = aliases.get(ref);
  if (target === undefined) {
    fatal(
      diagnostic(
        'registry.unqualified_reference',
        `${ref} does not expand to a qualified reference`,
        {
          details: { reference: ref },
        }
      )
    );
  }
  return target;
}

/** exclusivity and hint entries naming absent plugins are inert or earn
 *  their own hook diagnostic — they must not die early as unqualified
 *  references before the policy/step-6 check that owns them runs. */
function expandRefIfAliased(ref: string, aliases: AliasMap): string {
  return ref.startsWith('@') ? ref : (aliases.get(ref) ?? ref);
}

interface AliasEntry {
  key: string;
  target: string;
}

function aliasEntries(aliases: Record<string, string>): AliasEntry[] {
  const entries = Object.entries(aliases).map(([key, target]) => ({ key, target }));
  return byBytes(entries, entry => entry.key);
}

/** Alias targets are either a fully-qualified plugin ref or a
 *  fully-qualified slot id. The target grammar is narrower than "starts
 *  with @": malformed fragments would otherwise be written into the lock
 *  as if setup had resolved them. */
function isQualifiedAliasTarget(entry: AliasEntry): boolean {
  const slotTarget = entry.target.startsWith('@') ? isSlotId(entry.target) : false;
  if (slotTarget) return true;
  return isQualifiedPluginRef(entry.target);
}

function validateAliasKey(entry: AliasEntry): void {
  if (!entry.key.startsWith('@')) return;
  fatal(
    diagnostic(
      'registry.alias_collision',
      `alias key ${entry.key} is a qualified reference and cannot be rebound`,
      {
        details: { alias: entry.key },
      }
    )
  );
}

function validateAliases(aliases: Record<string, string>): AliasMap {
  const entries = aliasEntries(aliases);
  for (const entry of entries) {
    validateAliasKey(entry);
    if (!isQualifiedAliasTarget(entry)) {
      fatal(
        diagnostic(
          'registry.alias_dangling',
          `alias ${entry.key} does not target a fully qualified reference`,
          {
            details: { alias: entry.key, target: entry.target },
          }
        )
      );
    }
  }
  return new Map(entries.map(entry => [entry.key, entry.target] as const));
}

function normalizeActive(active: string | string[]): string[] {
  const list = typeof active === 'string' ? [active] : active;
  return [...new Set(list)];
}

function mergeExclusiveWith(
  exclusiveWith: Record<string, string[]> | undefined,
  aliases: AliasMap
): Record<string, string[]> {
  const merged = new Map<string, string[]>();
  for (const [plugin, others] of Object.entries(exclusiveWith ?? {})) {
    const key = expandRefIfAliased(plugin, aliases);
    const expanded = others.map(other => expandRefIfAliased(other, aliases));
    merged.set(key, [...new Set([...(merged.get(key) ?? []), ...expanded])].sort(comparePathBytes));
  }
  return Object.fromEntries(byBytes([...merged.entries()], ([key]) => key));
}

function buildSlotWork(
  slots: Record<string, SlotResolutionConfig>,
  contracts: Map<string, SlotContract>,
  aliases: AliasMap
): SlotWork[] {
  const configured = byBytes(Object.entries(slots), ([id]) => id).map(([rawId, config]) => {
    const id =
      rawId.startsWith('@') || CORE_SLOT_CONTRACTS.has(rawId) ? rawId : expandRef(rawId, aliases);
    const contract = contracts.get(id);
    if (contract === undefined) {
      fatal(
        diagnostic('config.unknown_slot', `configured slot ${id} has no facade contract`, {
          slot: id,
        })
      );
    }
    const configuredActive = normalizeActive(
      normalizeActive(config.active).map(ref => expandRef(ref, aliases))
    );
    const exclusiveWith = mergeExclusiveWith(config.exclusiveWith, aliases);
    const normalized = { ...config, active: configuredActive, exclusiveWith };
    return { id, contract, config: normalized, configuredActive, active: [], disabled: [] };
  });
  const ids = new Set<string>();
  for (const work of configured) {
    if (ids.has(work.id)) {
      fatal(
        diagnostic('config.duplicate_slot', `slot ${work.id} is configured more than once`, {
          slot: work.id,
        })
      );
    }
    ids.add(work.id);
  }
  return configured;
}

function findBinding(plugin: VerifiedPlugin, slot: string): PluginImplementationFact | undefined {
  return plugin.input.implements.find(fact => fact.slot === slot);
}

function compatible(fact: PluginImplementationFact, contract: SlotContract): boolean {
  const declared = caretMajor(fact.semver);
  const current = majorOf(contract.semver);
  if (declared === null || current === null) return false;
  return declared === current || (contract.shimMajors ?? []).includes(declared);
}

function disable(work: SlotWork, plugin: string, code: string, reason: string): void {
  if (!work.disabled.some(row => row.plugin === plugin && row.code === code)) {
    work.disabled.push({ plugin, code, reason });
  }
}

function excludeCandidates(
  work: SlotWork,
  pluginMap: Map<string, VerifiedPlugin>,
  quarantined: Set<string>
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const ref of work.configuredActive) {
    const plugin = pluginMap.get(ref);
    if (plugin === undefined) {
      fatal(
        diagnostic(
          'config.unresolved_plugin',
          `active plugin ${ref} is not in the resolved plugin set`,
          {
            plugin: ref,
            slot: work.id,
          }
        )
      );
    }
    if (quarantined.has(ref)) {
      disable(
        work,
        ref,
        'trust.distilled_quarantined',
        'artifact is absent from approved-distilled.json'
      );
      continue;
    }
    const fact = findBinding(plugin, work.id);
    if (fact === undefined) {
      disable(work, ref, 'resolve.not_implemented', `plugin does not implement ${work.id}`);
      continue;
    }
    if (!compatible(fact, work.contract)) {
      const current = majorOf(work.contract.semver);
      disable(
        work,
        ref,
        'resolve.semver_disabled',
        `declares ${fact.semver}; facade contract major is ${current} with shims ${(work.contract.shimMajors ?? []).join(',') || 'none'}`
      );
      continue;
    }
    candidates.push({ plugin, fact });
  }
  return candidates;
}

function checkPolicies(work: SlotWork): void {
  if (!work.contract.supportedModes.includes(work.config.mode)) {
    fatal(
      diagnostic(
        'config.mode_unsupported',
        `slot ${work.id} does not support mode ${work.config.mode}`,
        {
          slot: work.id,
          details: {
            supportedModes: work.contract.supportedModes,
            configuredMode: work.config.mode,
          },
        }
      )
    );
  }
  if (work.config.mode === 'single' && work.active.length > 1) {
    fatal(
      diagnostic(
        'config.single_violation',
        `slot ${work.id} is single-mode but has multiple active implementations`,
        {
          slot: work.id,
          details: { active: work.active },
        }
      )
    );
  }
  checkExclusivity(work);
}

function checkExclusivity(work: SlotWork): void {
  const active = new Set(work.active);
  for (const [plugin, others] of byBytes(
    Object.entries(work.config.exclusiveWith ?? {}),
    ([p]) => p
  )) {
    if (!active.has(plugin)) continue;
    const hit = byBytes(others, x => x).find(other => active.has(other));
    if (hit !== undefined) {
      fatal(
        diagnostic(
          'config.exclusivity_violation',
          `${plugin} and ${hit} are mutually exclusive in slot ${work.id}`,
          {
            plugin,
            slot: work.id,
            details: { other: hit },
          }
        )
      );
    }
  }
}

function implementsPhase(fact: PluginImplementationFact, phase: EventPhase): boolean {
  return (fact.phases ?? []).includes(phase);
}

function validateEventFacts(work: SlotWork, candidates: Candidate[]): void {
  if (work.contract.shape !== 'event') return;
  const contract: EventSlotContract = work.contract;
  for (const candidate of candidates) {
    const phases = candidate.fact.phases ?? [];
    const invalid = phases.filter(
      phase => !EVENT_PHASES.includes(phase) || !contract.phases.includes(phase)
    );
    if (phases.length === 0 || invalid.length > 0) {
      fatal(
        diagnostic(
          'plugin.invalid_fact',
          `${candidate.plugin.ref} declares invalid phases for ${work.id}`,
          {
            plugin: candidate.plugin.ref,
            slot: work.id,
            details: { phases, invalid },
          }
        )
      );
    }
  }
}

function orderHints(config: SlotResolutionConfig): HookOrderHints {
  const order = config.order ?? {};
  const unknown = byBytes(Object.keys(order), x => x).filter(key => key !== 'transform');
  if (unknown.length > 0) {
    fatal(
      diagnostic(
        'hook.order_unknown_phase',
        `ordering hints exist for unsupported phase ${unknown[0]}`,
        {
          details: { phases: unknown },
        }
      )
    );
  }
  return order.transform ?? {};
}

interface Edge {
  from: string;
  to: string;
}

function mappedHintEdges(
  entries: [string, string[]][],
  edgeFor: (left: string, right: string) => Edge
): Edge[] {
  return entries.flatMap(([left, rights]) =>
    byBytes(rights, x => x).map(right => edgeFor(left, right))
  );
}

function hintEdges(hints: HookOrderHints): Edge[] {
  const before = byBytes(Object.entries(hints.before ?? {}), ([x]) => x);
  const after = byBytes(Object.entries(hints.after ?? {}), ([x]) => x);
  return [
    ...mappedHintEdges(before, (from, to) => ({ from, to })),
    ...mappedHintEdges(after, (to, from) => ({ from, to })),
  ];
}

function validateHintPlugin(
  work: SlotWork,
  ref: string,
  activeFacts: Map<string, PluginImplementationFact>
): void {
  if (!work.active.includes(ref)) {
    fatal(
      diagnostic(
        'hook.order_unknown_plugin',
        `ordering hint names ${ref}, which is not active in ${work.id}`,
        {
          plugin: ref,
          slot: work.id,
        }
      )
    );
  }
  const fact = activeFacts.get(ref);
  if (fact === undefined || !implementsPhase(fact, 'transform')) {
    fatal(
      diagnostic(
        'hook.order_phase_not_implemented',
        `${ref} does not implement transform for ${work.id}`,
        {
          plugin: ref,
          slot: work.id,
        }
      )
    );
  }
}

function hintNames(hints: HookOrderHints): string[] {
  const before = Object.entries(hints.before ?? {}).flatMap(([key, targets]) => [key, ...targets]);
  const after = Object.entries(hints.after ?? {}).flatMap(([key, targets]) => [key, ...targets]);
  return [...new Set([...before, ...after])].sort(comparePathBytes);
}

function validateHintNames(
  work: SlotWork,
  hints: HookOrderHints,
  activeFacts: Map<string, PluginImplementationFact>,
  aliases: AliasMap
): void {
  for (const name of hintNames(hints)) {
    validateHintPlugin(work, expandRefIfAliased(name, aliases), activeFacts);
  }
}

function validateHintEdges(
  work: SlotWork,
  edges: Edge[],
  activeFacts: Map<string, PluginImplementationFact>,
  aliases: AliasMap
): Edge[] {
  return edges.map(edge => {
    const from = expandRefIfAliased(edge.from, aliases);
    const to = expandRefIfAliased(edge.to, aliases);
    validateHintPlugin(work, from, activeFacts);
    validateHintPlugin(work, to, activeFacts);
    return { from, to };
  });
}

function topoSortTransform(vertices: string[], edges: Edge[], slot: string): string[] {
  const position = new Map(vertices.map((ref, index) => [ref, index]));
  const compareActive = (a: string, b: string): number =>
    (position.get(a) ?? 0) - (position.get(b) ?? 0);
  const outgoing = new Map<string, string[]>();
  const indegree = new Map(vertices.map(ref => [ref, 0]));
  for (const edge of [...new Map(edges.map(e => [JSON.stringify([e.from, e.to]), e])).values()]) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }
  const frontier = vertices.filter(ref => indegree.get(ref) === 0).sort(compareActive);
  const result: string[] = [];
  while (frontier.length > 0) {
    const ref = frontier.shift() ?? '';
    result.push(ref);
    for (const next of (outgoing.get(ref) ?? []).sort(compareActive)) {
      indegree.set(next, (indegree.get(next) ?? 0) - 1);
      if (indegree.get(next) === 0) {
        frontier.push(next);
        frontier.sort(compareActive);
      }
    }
  }
  if (result.length !== vertices.length) {
    const remaining = vertices.filter(ref => !result.includes(ref)).sort(compareActive);
    fatal(
      diagnostic('hook.order_cycle', `transform ordering for ${slot} contains a cycle`, {
        slot,
        details: { remaining, cycle: extractCycle(remaining, edges) },
      })
    );
  }
  return result;
}

interface CycleSearch {
  outgoing: Map<string, string[]>;
  visiting: Set<string>;
  path: string[];
}

function extractCycle(remaining: string[], edges: Edge[]): string[] {
  const nodes = new Set(remaining);
  const local = edges.filter(edge => nodes.has(edge.from) && nodes.has(edge.to));
  const outgoing = new Map<string, string[]>();
  for (const edge of local) {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  }
  for (const start of remaining) {
    const search = { outgoing, visiting: new Set<string>(), path: [] };
    const cycle = findCycleFrom(start, search);
    if (cycle.length > 0) return cycle;
  }
  return remaining;
}

function findCycleFrom(node: string, search: CycleSearch): string[] {
  if (search.visiting.has(node)) {
    const at = search.path.indexOf(node);
    return at < 0 ? [] : [...search.path.slice(at), node];
  }
  search.visiting.add(node);
  search.path.push(node);
  for (const next of search.outgoing.get(node) ?? []) {
    const found = findCycleFrom(next, search);
    if (found.length > 0) return found;
  }
  search.path.pop();
  search.visiting.delete(node);
  return [];
}

function hookOrdering(
  work: SlotWork,
  candidates: Candidate[],
  aliases: AliasMap
): { validate: string[]; transform: string[]; observe: string[] } {
  const activeFacts = new Map(candidates.map(c => [c.plugin.ref, c.fact]));
  const phaseOrder = (phase: EventPhase): string[] =>
    work.active.filter(ref => {
      const fact = activeFacts.get(ref);
      return fact !== undefined && implementsPhase(fact, phase);
    });
  const empty = {
    validate: phaseOrder('validate'),
    transform: phaseOrder('transform'),
    observe: phaseOrder('observe'),
  };
  if (work.contract.shape !== 'event') return empty;
  const hints = orderHints(work.config);
  validateHintNames(work, hints, activeFacts, aliases);
  const edges = validateHintEdges(work, hintEdges(hints), activeFacts, aliases);
  return { ...empty, transform: topoSortTransform(empty.transform, edges, work.id) };
}

function validateAliasTargets(
  aliases: AliasMap,
  contracts: Map<string, SlotContract>,
  plugins: Map<string, VerifiedPlugin>
): void {
  for (const [alias, target] of byBytes([...aliases.entries()], ([key]) => key)) {
    if (contracts.has(target) || plugins.has(target)) continue;
    fatal(
      diagnostic('registry.alias_dangling', `alias ${alias} targets unknown ref ${target}`, {
        details: { alias, target },
      })
    );
  }
}

interface ConfiguredSlotResolution {
  slots: BroLock['slots'];
  hooks: BroLock['hooks'];
  implementationsDisabled: ResolutionSummary['implementationsDisabled'];
}

function resolveConfiguredSlots(
  works: SlotWork[],
  pluginMap: Map<string, VerifiedPlugin>,
  quarantined: Set<string>,
  aliases: AliasMap
): ConfiguredSlotResolution {
  const hooks: BroLock['hooks'] = {};
  const slots: BroLock['slots'] = {};
  const implementationsDisabled: ResolutionSummary['implementationsDisabled'] = [];
  for (const work of works) {
    const candidates = excludeCandidates(work, pluginMap, quarantined);
    validateEventFacts(work, candidates);
    work.active = candidates.map(c => c.plugin.ref);
    checkPolicies(work);
    slots[work.id] = { mode: work.config.mode, active: work.active, disabled: work.disabled };
    if (work.contract.shape === 'event') {
      hooks[work.id] = hookOrdering(work, candidates, aliases);
    }
    implementationsDisabled.push(...work.disabled.map(row => ({ slot: work.id, ...row })));
  }
  return { slots, hooks, implementationsDisabled };
}

function lockedPluginRows(verified: VerifiedPlugin[]): BroLock['plugins'] {
  return Object.fromEntries(
    verified.map(p => [
      p.ref,
      {
        version: p.version,
        origin: p.originLabel,
        trustTier: p.trustTier,
        treeHash: p.treeHash,
        manifest: p.manifest,
      },
    ])
  );
}

function resolutionSummary(
  verified: VerifiedPlugin[],
  works: SlotWork[],
  resolvedSlots: ConfiguredSlotResolution
): SetupResolutionResult['summary'] {
  return {
    pluginsResolved: verified.length,
    slotsFilled: works.filter(w => w.active.length > 0).length,
    slotsUnfilled: works.filter(w => w.active.length === 0).length,
    implementationsDisabled: resolvedSlots.implementationsDisabled,
  };
}

interface ResolvedLockParts {
  input: SetupResolutionInput;
  verified: VerifiedPlugin[];
  resolvedSlots: ReturnType<typeof resolveConfiguredSlots>;
  aliases: AliasMap;
  skills: ReturnType<typeof resolveSkillLifecycle>;
}

function populateResolvedLock(parts: ResolvedLockParts): BroLock {
  const { input, verified, resolvedSlots, aliases, skills } = parts;
  const lock = createEmptyLock(input.coreVersion, input.generatedAt);
  lock.plugins = lockedPluginRows(verified);
  lock.slots = resolvedSlots.slots;
  lock.hooks = withCoreHookTables(resolvedSlots.hooks);
  lock.aliases = Object.fromEntries(aliases);
  lock.configHashes = input.configHashes ?? {};
  lock.projectConfigTrusted = input.projectConfigTrusted ?? false;
  const inheritedProjections = input.projections ?? {};
  lock.projections = {
    ...inheritedProjections,
    [SKILL_INDEX_PROJECTION_KEY]: skills.projection,
    [STATIC_PRIORITY_PROJECTION_KEY]: staticPriorityProjectionOutput(inheritedProjections),
    [DECISION_POLICY_PROJECTION_KEY]: decisionPolicyProjectionOutput(inheritedProjections),
  };
  return lock;
}

export function resolveBroLock(
  input: SetupResolutionInput,
  env: {
    approvalStorePath?: string;
    signatureVerifier?: VerifiedSignatureVerifier;
  } = {}
): SetupResolutionResult {
  const contracts = validateContracts(
    withCoreSlotContracts(validateContracts(input.contracts ?? []))
  );
  const plugins = input.plugins ?? [];
  const contractMap = new Map(contracts.map(c => [c.id, c]));
  const aliases = validateAliases(input.aliases ?? {});
  const verified = verifyAndTierPlugins(plugins, env.signatureVerifier);
  const pluginMap = new Map(verified.map(p => [p.ref, p]));
  validateAliasTargets(aliases, contractMap, pluginMap);
  const warnings: SetupDiagnostic[] = [];
  const quarantined = applyTierGate(verified, contractMap, env.approvalStorePath, warnings);
  const works = buildSlotWork(input.slots ?? {}, contractMap, aliases);
  const resolvedSlots = resolveConfiguredSlots(works, pluginMap, quarantined, aliases);
  const skills = resolveSkillLifecycle({
    plugins: verified,
    contracts: contractMap,
    slots: resolvedSlots.slots,
    quarantined,
    required: input.skills?.required,
  });
  warnings.push(...skills.diagnostics);
  const lock = populateResolvedLock({ input, verified, resolvedSlots, aliases, skills });
  return {
    lock,
    diagnostics: warnings,
    summary: resolutionSummary(verified, works, resolvedSlots),
  };
}

function decisionPolicyProjectionOutput(projections: Record<string, unknown>): unknown {
  const projection = Object.getOwnPropertyDescriptor(
    projections,
    DECISION_POLICY_PROJECTION_KEY
  )?.value;
  if (projection === undefined) return createDecisionPolicyProjection();
  return parseDecisionPolicyProjection(projection);
}

function staticPriorityProjectionOutput(projections: Record<string, unknown>): unknown {
  const priorityProjection = Object.getOwnPropertyDescriptor(
    projections,
    STATIC_PRIORITY_PROJECTION_KEY
  )?.value;
  if (priorityProjection === undefined) return createStaticPriorityProjection([]);
  return parseStaticPriorityProjection(priorityProjection);
}

/** Resolve the lock path BRO-63 owns: `<repo>/.bro/bro.lock` in a
 *  worktree, otherwise the machine state lock outside repositories. */
function currentWorktreeRoot(cwd: string): string | null {
  const probed = gitTry(['-C', cwd, 'rev-parse', '--show-toplevel']);
  if (probed.code !== 0) return null;
  const root = probed.out.trim();
  return root === '' ? null : root;
}

export function defaultBroLockPath(cwd = process.cwd()): string {
  const repo = currentWorktreeRoot(cwd);
  if (repo !== null) return join(repo, '.bro', 'bro.lock');
  const state = broStateDir();
  if (state === null) {
    fatal(
      diagnostic(
        'lockfile.path_unavailable',
        'neither a repository nor a machine state dir is available'
      )
    );
  }
  return join(state, 'bro.lock');
}

export interface EmittedResolution extends SetupResolutionResult {
  lockPath: string;
  outcome: 'written' | 'check-ok' | 'planned';
}

/** Step 7's filesystem half: write atomically, or compare canonical
 *  content excluding generatedAt in --check mode. Failed resolution never
 *  reaches this function, so the previous lockfile stays untouched. */
export function emitBroLockResolution(
  result: SetupResolutionResult,
  lockPath: string,
  options: { check?: boolean; dryRun?: boolean } = {}
): EmittedResolution {
  if (options.check === true) {
    const existing = readBroLock(lockPath);
    if (existing === null) {
      fatal(
        diagnostic('lockfile.missing', `${lockPath} does not contain a readable bro.lock`, {
          details: { lockPath },
        })
      );
    }
    if (canonicalLockJson(existing) !== canonicalLockJson(result.lock)) {
      fatal(
        diagnostic('lockfile.check_failed', `${lockPath} differs from a fresh resolution`, {
          details: { lockPath },
        })
      );
    }
    return { ...result, lockPath, outcome: 'check-ok' };
  }
  if (options.dryRun === true) {
    return { ...result, lockPath, outcome: 'planned' };
  }
  writeBroLockAtomic(lockPath, result.lock);
  return { ...result, lockPath, outcome: 'written' };
}

/** Convenience composition used by the CLI and tests: resolve steps 1–6,
 *  then atomically emit or check step 7. */
export function runBroLockSetup(
  input: SetupResolutionInput,
  env: {
    approvalStorePath?: string;
    signatureVerifier?: VerifiedSignatureVerifier;
    lockPath?: string;
    check?: boolean;
    dryRun?: boolean;
    cwd?: string;
  } = {}
): EmittedResolution {
  const result = resolveBroLock(input, env);
  const lockPath = env.lockPath ?? defaultBroLockPath(env.cwd ?? process.cwd());
  // Read the previous lock even for dry-run: BRO-63's preservation rule
  // means those unknown projections are part of the write being planned.
  const previous = readBroLock(lockPath);
  if (previous !== null) {
    // Unknown projection keys are preserved verbatim across setups; the
    // owning child spec's fresh output, when present, replaces its own key.
    result.lock.projections = { ...previous.projections, ...result.lock.projections };
  }
  return emitBroLockResolution(result, lockPath, { check: env.check, dryRun: env.dryRun });
}
