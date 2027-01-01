/**
 * skills-lifecycle — BRO-69's registration, dormancy, and lazy-index core.
 *
 * Catalog registration is deliberately data-only: setup reads the static
 * `skills.catalog.json` descriptor of artifacts that declare
 * `implements: { slot: "skills.catalog", semver: "^1" }`. It never reads
 * instruction bodies while building the catalog. The classified projection
 * is the only runtime selection surface; runtime consumers neither rescan
 * plugin trees nor recompute requirement satisfaction.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseTree } from 'jsonc-parser';
import type { BroLock } from './bro-lock.ts';
import { ioReadDirRaw, ioReadRegularFileBytes } from './io.ts';
import type { SetupDiagnostic } from './setup-error.ts';
import { isSlotId, type SlotContract } from './slot-contract.ts';
import { comparePathBytes, isManifestRelativePath } from './tree-manifest.ts';

export const SKILL_CATALOG_SLOT = 'skills.catalog';
export const SKILL_CATALOG_SEMVER = '^1';
export const SKILL_CATALOG_PATH = 'skills.catalog.json';
export const SKILL_CATALOG_SCHEMA = 'bro.skills-catalog.v1';
export const SKILL_INDEX_PROJECTION_KEY = 'bro-69.skillIndex';
export const SKILL_INDEX_SCHEMA = 'bro.skill-index.v1';
export const SKILLS_COMMAND_SCHEMA = 'bro.skills.v1';

export interface SkillCommandDescriptor {
  name: string;
  usage: string;
  executable: string;
  args?: string[];
}

export interface SkillDescriptor {
  id: string;
  version: string;
  summary: string;
  instructions: string;
  requires: { slot: string; range: string }[];
  commands?: SkillCommandDescriptor[];
  lifecycle: {
    status: 'curated' | 'distilled' | 'grandfathered';
    evidenceRefs?: string[];
    decisionRef?: string;
  };
}

export type DormantReason =
  | { code: 'slot_unknown'; slot: string }
  | { code: 'slot_unfilled'; slot: string }
  | { code: 'slot_version_incompatible'; slot: string; range: string; actual: string }
  | { code: 'implementation_inactive'; slot: string; detail: string }
  | { code: 'artifact_quarantined'; artifactSha256: string };

export interface LockedSkillProjection {
  id: string;
  version: string;
  summary: string;
  instructions: string;
  state: 'active' | 'dormant';
  requires: { slot: string; range: string }[];
  dormantReasons: DormantReason[];
  plugin: { ref: string; version: string };
  artifactLocator: string;
  artifactTreeHash: string;
  lifecycle: SkillDescriptor['lifecycle'];
  commands?: SkillCommandDescriptor[];
}

export interface SkillIndexProjection {
  schema: typeof SKILL_INDEX_SCHEMA;
  /** Active-only lazy catalog lines, byte-wise sorted by skill id. */
  index: string[];
  /** Every cataloged skill, active and dormant, byte-wise sorted by id. */
  skills: LockedSkillProjection[];
}

export interface CatalogedSkill {
  descriptor: SkillDescriptor;
  /** Exact source text of this descriptor contribution, used only for the
   *  spec's byte-identical duplicate deduplication rule. */
  contribution: string;
  plugin: { ref: string; version: string };
  artifactLocator: string;
  artifactTreeHash: string;
}

export interface CatalogReadResult {
  skills: CatalogedSkill[];
  diagnostics: SetupDiagnostic[];
}

export class SkillDuplicateError extends Error {
  readonly code = 'skills.duplicate' as const;
  readonly skillId: string;
  readonly plugins: string[];

  constructor(skillId: string, plugins: string[]) {
    super(`skills.duplicate: duplicate skill id ${skillId}`);
    this.name = 'SkillDuplicateError';
    this.skillId = skillId;
    this.plugins = plugins;
  }
}

interface SemverApi {
  valid(version: string): string | null;
  validRange(range: string): string | null;
  satisfies(version: string, range: string): boolean;
  compare(left: string, right: string): number;
}

/* Keep the proven semver implementation out of host-adapter bundles. The
 * lifecycle module is tree-shaken from those artifacts, but a static CJS
 * import is not; this lazy boundary preserves standalone adapters while the
 * CLI/core package still uses semver's exact range semantics. */
let cachedSemver: SemverApi | undefined;
let cachedUtf8Fatal: TextDecoder | undefined;

function semver(): SemverApi {
  if (cachedSemver !== undefined) return cachedSemver;
  const requireModule = createRequire(import.meta.url);
  const load = <T>(specifier: string): T => requireModule(specifier) as T;
  cachedSemver = {
    valid: load('semver/functions/valid.js'),
    validRange: load('semver/ranges/valid.js'),
    satisfies: load('semver/functions/satisfies.js'),
    compare: load('semver/functions/compare.js'),
  };
  return cachedSemver;
}

function utf8Fatal(): TextDecoder {
  if (cachedUtf8Fatal !== undefined) return cachedUtf8Fatal;
  cachedUtf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return cachedUtf8Fatal;
}

/** Compare two descriptor versions with the same semver implementation used
 *  for activation ranges. The lazy loader keeps this out of adapter bundles
 *  *  until lifecycle/convergence evidence actually needs ordering. */
export function compareSkillVersions(left: string, right: string): number {
  return semver().compare(left, right);
}

function validVersion(version: string): boolean {
  return semver().valid(version) !== null;
}

function validVersionRange(range: string): boolean {
  return semver().validRange(range) !== null;
}

function asciiDigitsOnly(value: string): boolean {
  if (value === '') return false;
  for (const char of value) {
    if (char < '0' || char > '9') return false;
  }
  return true;
}

/** BRO-63's major comparator accepts canonical partial contract versions
 *  (`2`, `2.1`) as well as full semver. Normalize only that dotted-numeric
 *  shorthand; malformed versions simply cannot satisfy a skill range. */
function comparableContractVersion(version: string): string | null {
  const full = semver().valid(version);
  if (full !== null) return full;
  const parts = version.split('.');
  if (parts.length > 2 || !parts.every(asciiDigitsOnly)) return null;
  const suffix = parts.length === 1 ? '.0.0' : '.0';
  return semver().valid(`${version}${suffix}`);
}

function contractVersionSatisfies(version: string, range: string): boolean {
  const comparable = comparableContractVersion(version);
  return comparable !== null && semver().satisfies(comparable, range);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function byteSortedStrings(values: string[]): string[] {
  return [...values].sort(comparePathBytes);
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  const known = new Set(allowed);
  return byteSortedStrings(Object.keys(value).filter(key => !known.has(key)));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmptyString);
}

function oneLine(value: string): boolean {
  return !value.includes('\n') && !value.includes('\r');
}

/** Lone UTF-16 surrogates are not valid UTF-8. TextEncoder replaces them
 *  with U+FFFD, so a lossless round trip is the ES2022-compatible probe;
 *  genuine U+FFFD round-trips as itself. Byte-wise id ordering must never
 *  collapse two distinct catalog ids onto one replacement encoding. */
function utf8RoundTrips(value: string): boolean {
  const bytes = new TextEncoder().encode(value);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === value;
}

function validSkillId(id: string): boolean {
  if (!id.startsWith('@')) return false;
  const slash = id.indexOf('/');
  if (slash <= 1) return false;
  if (slash === id.length - 1) return false;
  if (id.includes('/', slash + 1)) return false;
  if (/\s/u.test(id)) return false;
  if (!utf8RoundTrips(id)) return false;
  return !id.includes('\0');
}

function validInstructionPath(path: string): boolean {
  return isManifestRelativePath(path) && path.toLowerCase().endsWith('.md');
}

interface ValidationFailure {
  field: string;
  error: string;
}

function failure(field: string, error: string): ValidationFailure {
  return { field, error };
}

function validateSummary(value: unknown): ValidationFailure | null {
  if (!nonEmptyString(value)) return failure('summary', 'must be a non-empty string');
  if (!oneLine(value)) return failure('summary', 'must be one line');
  if ([...value].length > 120) return failure('summary', 'must be at most 120 characters');
  return null;
}

function validateRequirementRow(row: unknown, index: number): ValidationFailure | null {
  if (!isObject(row)) return failure(`requires[${index}]`, 'must be an object');
  const unknown = unknownKeys(row, ['slot', 'range']);
  if (unknown.length > 0) {
    return failure(`requires[${index}]`, `contains unknown field ${unknown[0]}`);
  }
  const slot = own(row, 'slot');
  if (!nonEmptyString(slot)) return failure(`requires[${index}].slot`, 'must be a valid slot id');
  if (!isSlotId(slot)) return failure(`requires[${index}].slot`, 'must be a valid slot id');
  const range = own(row, 'range');
  if (!nonEmptyString(range)) {
    return failure(`requires[${index}].range`, 'must be a valid semver range');
  }
  if (!validVersionRange(range)) {
    return failure(`requires[${index}].range`, 'must be a valid semver range');
  }
  return null;
}

function validateRequires(value: unknown): ValidationFailure | null {
  if (!Array.isArray(value)) return failure('requires', 'must be an array');
  for (const [index, row] of value.entries()) {
    const invalid = validateRequirementRow(row, index);
    if (invalid !== null) return invalid;
  }
  return null;
}

function validateCommand(row: unknown, index: number): ValidationFailure | null {
  const fieldPrefix = `commands[${index}]`;
  if (!isObject(row)) return failure(fieldPrefix, 'must be an object');
  const unknown = unknownKeys(row, ['name', 'usage', 'executable', 'args']);
  if (unknown.length > 0) return failure(fieldPrefix, `contains unknown field ${unknown[0]}`);
  for (const key of ['name', 'usage', 'executable'] as const) {
    if (!nonEmptyString(own(row, key))) {
      return failure(`${fieldPrefix}.${key}`, 'must be a non-empty string');
    }
  }
  if (own(row, 'args') !== undefined && !stringArray(own(row, 'args'))) {
    return failure(`${fieldPrefix}.args`, 'must be a string array');
  }
  return null;
}

function validateCommands(value: unknown): ValidationFailure | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return failure('commands', 'must be an array');
  for (const [index, row] of value.entries()) {
    const invalid = validateCommand(row, index);
    if (invalid !== null) return invalid;
  }
  return null;
}

function lifecycleStatusFailure(value: Record<string, unknown>): ValidationFailure | null {
  const status = own(value, 'status');
  if (typeof status !== 'string') {
    return failure('lifecycle.status', 'must be curated, distilled, or grandfathered');
  }
  if (!['curated', 'distilled', 'grandfathered'].includes(status)) {
    return failure('lifecycle.status', 'must be curated, distilled, or grandfathered');
  }
  return null;
}

function evidenceRefsValid(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value.length === 0) return false;
  return nonEmptyStringArray(value);
}

function evidenceRequired(status: unknown): boolean {
  if (status === 'curated') return true;
  return status === 'distilled';
}

function lifecycleEvidenceFailure(value: Record<string, unknown>): ValidationFailure | null {
  const refs = own(value, 'evidenceRefs');
  if (evidenceRequired(own(value, 'status'))) {
    if (!evidenceRefsValid(refs)) {
      return failure('lifecycle.evidenceRefs', 'required as a non-empty string array');
    }
    return null;
  }
  if (refs === undefined) return null;
  if (!evidenceRefsValid(refs)) {
    return failure('lifecycle.evidenceRefs', 'must be a non-empty string array');
  }
  return null;
}

function lifecycleDecisionFailure(value: Record<string, unknown>): ValidationFailure | null {
  const decision = own(value, 'decisionRef');
  if (decision !== undefined && !nonEmptyString(decision)) {
    return failure('lifecycle.decisionRef', 'must be a non-empty string');
  }
  if (own(value, 'status') !== 'grandfathered') return null;
  if (nonEmptyString(decision)) return null;
  return failure('lifecycle.decisionRef', 'required for grandfathered skills');
}

function validateLifecycle(value: unknown): ValidationFailure | null {
  if (!isObject(value)) return failure('lifecycle', 'must be an object');
  const unknown = unknownKeys(value, ['status', 'evidenceRefs', 'decisionRef']);
  if (unknown.length > 0) return failure('lifecycle', `contains unknown field ${unknown[0]}`);
  const checks = [lifecycleStatusFailure, lifecycleEvidenceFailure, lifecycleDecisionFailure];
  for (const check of checks) {
    const invalid = check(value);
    if (invalid !== null) return invalid;
  }
  return null;
}

function descriptorIdFailure(value: Record<string, unknown>): ValidationFailure | null {
  const id = own(value, 'id');
  if (!nonEmptyString(id)) return failure('id', 'must be a namespaced @scope/name string');
  if (!validSkillId(id)) return failure('id', 'must be a namespaced @scope/name string');
  return null;
}

function descriptorVersionFailure(value: Record<string, unknown>): ValidationFailure | null {
  const version = own(value, 'version');
  if (!nonEmptyString(version)) return failure('version', 'must be valid semver');
  if (!validVersion(version)) return failure('version', 'must be valid semver');
  return null;
}

function descriptorSummaryFailure(value: Record<string, unknown>): ValidationFailure | null {
  return validateSummary(own(value, 'summary'));
}

function descriptorInstructionsFailure(value: Record<string, unknown>): ValidationFailure | null {
  const path = own(value, 'instructions');
  if (!nonEmptyString(path)) {
    return failure('instructions', 'must be an artifact-relative markdown path');
  }
  if (!validInstructionPath(path)) {
    return failure('instructions', 'must be an artifact-relative markdown path');
  }
  return null;
}

function validateDescriptorShape(value: Record<string, unknown>): ValidationFailure | null {
  const unknown = unknownKeys(value, [
    'id',
    'version',
    'summary',
    'instructions',
    'requires',
    'commands',
    'lifecycle',
  ]);
  if (unknown.length > 0) return failure(unknown[0], 'unknown descriptor field');
  const checks = [
    descriptorIdFailure,
    descriptorVersionFailure,
    descriptorSummaryFailure,
    descriptorInstructionsFailure,
  ];
  for (const check of checks) {
    const invalid = check(value);
    if (invalid !== null) return invalid;
  }
  return null;
}

/** Validate one static descriptor without reading its instruction body. The
 *  returned object is structured-cloned plain data after the closed-shape
 *  checks, so catalog input never carries prototype or excess-property state
 *  into the lock projection. */
export function validateSkillDescriptor(
  value: unknown
):
  | { ok: true; descriptor: SkillDescriptor }
  | { ok: false; skillId?: string; failure: ValidationFailure } {
  if (!isObject(value)) return { ok: false, failure: failure('descriptor', 'must be an object') };
  const skillId = nonEmptyString(own(value, 'id')) ? String(own(value, 'id')) : undefined;
  const shape = validateDescriptorShape(value);
  if (shape !== null)
    return { ok: false, ...(skillId === undefined ? {} : { skillId }), failure: shape };
  const nestedChecks = [
    { key: 'requires', validate: validateRequires },
    { key: 'commands', validate: validateCommands },
    { key: 'lifecycle', validate: validateLifecycle },
  ] as const;
  for (const check of nestedChecks) {
    const invalid = check.validate(own(value, check.key));
    if (invalid !== null) {
      return { ok: false, ...(skillId === undefined ? {} : { skillId }), failure: invalid };
    }
  }
  const descriptor = value as unknown as SkillDescriptor;
  return { ok: true, descriptor: structuredClone(descriptor) };
}

function invalidCatalogDiagnostic(input: {
  plugin: string;
  artifactTreeHash: string;
  skillId?: string;
  field: string;
  error: string;
}): SetupDiagnostic {
  return {
    code: 'skills.invalid_descriptor',
    severity: 'warning',
    message: `skill catalog contribution from ${input.plugin} is invalid: ${input.field} ${input.error}`,
    plugin: input.plugin,
    details: {
      artifactSha256: input.artifactTreeHash,
      ...(input.skillId === undefined ? {} : { skillId: input.skillId }),
      field: input.field,
      error: input.error,
    },
  };
}

interface CatalogRow {
  value: unknown;
  contribution: string;
  duplicateKey: string | null;
}

function decodeCatalogBytes(bytes: Buffer): string | null {
  try {
    return utf8Fatal().decode(bytes);
  } catch {
    return null;
  }
}

function parseStrictJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type JsonNode = NonNullable<ReturnType<typeof parseTree>>;

function propertyKey(property: JsonNode): string | null {
  const key = property.children?.[0]?.value;
  if (typeof key !== 'string') return null;
  return key;
}

function duplicateObjectKey(node: JsonNode): string | null {
  const seen = new Set<string>();
  for (const property of node.children ?? []) {
    const key = propertyKey(property);
    if (key === null) continue;
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return null;
}

function objectChildValues(node: JsonNode): JsonNode[] {
  const children: JsonNode[] = [];
  for (const property of node.children ?? []) {
    const value = property.children?.[1];
    if (value !== undefined) children.push(value);
  }
  return children;
}

function descendantNodes(node: JsonNode): JsonNode[] {
  if (node.type === 'array') return node.children ?? [];
  if (node.type === 'object') return objectChildValues(node);
  return [];
}

function duplicateKeyAtNode(node: JsonNode): string | null {
  if (node.type !== 'object') return null;
  return duplicateObjectKey(node);
}

function duplicateKeyInTree(root: JsonNode): string | null {
  const pending = [root];
  // Array iteration observes elements appended during traversal; the AST is
  // finite, so this is a breadth-first scan without index bookkeeping.
  for (const node of pending) {
    const duplicate = duplicateKeyAtNode(node);
    if (duplicate !== null) return duplicate;
    pending.push(...descendantNodes(node));
  }
  return null;
}

function catalogEnvelopeValid(parsed: Record<string, unknown>): boolean {
  if (unknownKeys(parsed, ['schema', 'skills']).length > 0) return false;
  return own(parsed, 'schema') === SKILL_CATALOG_SCHEMA;
}

function catalogSkillsValue(parsed: Record<string, unknown>): unknown[] | null {
  const values = own(parsed, 'skills');
  if (!Array.isArray(values)) return null;
  return values;
}

function catalogSyntaxTree(text: string): JsonNode | null {
  const tree = parseTree(text);
  if (tree === undefined) return null;
  // Envelope key duplicates make the catalog itself ambiguous. Duplicates
  // inside one skill row are handled per-row below so they cannot hide peers.
  if (duplicateObjectKey(tree) !== null) return null;
  return tree;
}

function namedObjectProperty(tree: JsonNode, name: string): JsonNode | null {
  for (const property of tree.children ?? []) {
    if (propertyKey(property) === name) return property;
  }
  return null;
}

function objectPropertyValue(property: JsonNode): JsonNode | null {
  const value = property.children?.[1];
  return value ?? null;
}

function catalogSkillsNode(tree: JsonNode): JsonNode | null {
  const property = namedObjectProperty(tree, 'skills');
  if (property === null) return null;
  const skills = objectPropertyValue(property);
  if (skills === null) return null;
  if (skills.type !== 'array') return null;
  if (skills.children === undefined) return null;
  return skills;
}

function catalogRows(text: string): CatalogRow[] | null {
  const parsed = parseStrictJson(text);
  if (!isObject(parsed)) return null;
  if (!catalogEnvelopeValid(parsed)) return null;
  const values = catalogSkillsValue(parsed);
  if (values === null) return null;
  const tree = catalogSyntaxTree(text);
  if (tree === null) return null;
  const skills = catalogSkillsNode(tree);
  if (skills === null) return null;
  return (skills.children ?? []).map((node, index) => ({
    value: values.at(index),
    contribution: text.slice(node.offset, node.offset + node.length),
    duplicateKey: duplicateKeyInTree(node),
  }));
}

function duplicateRowSkillId(row: CatalogRow): string | undefined {
  if (row.duplicateKey === 'id' || !isObject(row.value)) return undefined;
  const id = own(row.value, 'id');
  return typeof id === 'string' ? id : undefined;
}

function duplicateRowDiagnostic(
  row: CatalogRow,
  source: Omit<CatalogedSkill, 'descriptor' | 'contribution'>
): SetupDiagnostic {
  const skillId = duplicateRowSkillId(row);
  return invalidCatalogDiagnostic({
    plugin: source.plugin.ref,
    artifactTreeHash: source.artifactTreeHash,
    ...(skillId === undefined ? {} : { skillId }),
    field: row.duplicateKey ?? 'catalog',
    error: 'must not appear more than once',
  });
}

/** Parse the static catalog bytes. This pure half is intentionally exported
 *  for descriptor-validation tests; production artifact reading stays in
 *  `readSkillCatalog`. */
export function parseSkillCatalogBytes(
  bytes: Buffer,
  source: Omit<CatalogedSkill, 'descriptor' | 'contribution'>
): CatalogReadResult {
  const text = decodeCatalogBytes(bytes);
  const rows = text === null ? null : catalogRows(text);
  if (rows === null) {
    return {
      skills: [],
      diagnostics: [
        invalidCatalogDiagnostic({
          plugin: source.plugin.ref,
          artifactTreeHash: source.artifactTreeHash,
          field: 'catalog',
          error: `must be ${SKILL_CATALOG_SCHEMA} with a skills array`,
        }),
      ],
    };
  }
  const out: CatalogReadResult = { skills: [], diagnostics: [] };
  for (const row of rows) {
    if (row.duplicateKey !== null) {
      out.diagnostics.push(duplicateRowDiagnostic(row, source));
      continue;
    }
    const validated = validateSkillDescriptor(row.value);
    if (!validated.ok) {
      out.diagnostics.push(
        invalidCatalogDiagnostic({
          plugin: source.plugin.ref,
          artifactTreeHash: source.artifactTreeHash,
          ...(validated.skillId === undefined ? {} : { skillId: validated.skillId }),
          field: validated.failure.field,
          error: validated.failure.error,
        })
      );
      continue;
    }
    out.skills.push({
      ...source,
      descriptor: validated.descriptor,
      contribution: row.contribution,
    });
  }
  return out;
}

function missingCatalogResult(
  source: Omit<CatalogedSkill, 'descriptor' | 'contribution'>
): CatalogReadResult {
  return {
    skills: [],
    diagnostics: [
      invalidCatalogDiagnostic({
        plugin: source.plugin.ref,
        artifactTreeHash: source.artifactTreeHash,
        field: 'catalog',
        error: `${SKILL_CATALOG_PATH} is missing or unreadable`,
      }),
    ],
  };
}

/** Case-exact instruction existence: artifact trees are content-hashed
 *  byte-exactly, so a path that only resolves through filesystem case
 *  folding (`Act.md` vs `act.md`) is not the artifact's file. Walking
 *  directory entries keeps setup-time validation consistent with the
 *  tree verification `bro skills show` performs before writing bytes. */
function instructionFileExists(
  source: Omit<CatalogedSkill, 'descriptor' | 'contribution'>,
  path: string
): boolean {
  const segments = path.split('/').filter(segment => segment.length > 0);
  let current = source.artifactLocator;
  for (const [index, segment] of segments.entries()) {
    const wanted = Buffer.from(segment, 'utf8');
    let entries: ReturnType<typeof ioReadDirRaw>;
    try {
      entries = ioReadDirRaw(current);
    } catch {
      return false;
    }
    const hit = entries.find(entry => entry.name.equals(wanted));
    if (hit === undefined) return false;
    if (index === segments.length - 1) return hit.isFile();
    if (!hit.isDirectory()) return false;
    current = join(current, segment);
  }
  return false;
}

/** Read only the static catalog file of one artifact implementing
 *  `skills.catalog@^1`. The artifact root is a setup-resolved local tree;
 *  bytes pass through the core io seam and UTF-8 decoding is strict.
 *  Instruction paths are existence-checked through the manifest tree boundary
 *  without reading instruction bodies. */
export function readSkillCatalog(
  source: Omit<CatalogedSkill, 'descriptor' | 'contribution'>
): CatalogReadResult {
  let bytes: Buffer;
  try {
    bytes = ioReadRegularFileBytes(join(source.artifactLocator, SKILL_CATALOG_PATH)).bytes;
  } catch {
    return missingCatalogResult(source);
  }
  const parsed = parseSkillCatalogBytes(bytes, source);
  const skills: CatalogedSkill[] = [];
  const diagnostics = [...parsed.diagnostics];
  for (const skill of parsed.skills) {
    if (instructionFileExists(source, skill.descriptor.instructions)) {
      skills.push(skill);
      continue;
    }
    diagnostics.push(
      invalidCatalogDiagnostic({
        plugin: source.plugin.ref,
        artifactTreeHash: source.artifactTreeHash,
        skillId: skill.descriptor.id,
        field: 'instructions',
        error: 'must name an existing artifact file',
      })
    );
  }
  return { skills, diagnostics };
}

/** Duplicate ids are fatal except for an identical contribution of the same
 *  artifact tree. The byte-identical artifact case arises when two refs pin
 *  the same tree or one catalog repeats a descriptor verbatim. */
function identicalContribution(left: CatalogedSkill, right: CatalogedSkill): boolean {
  if (left.artifactTreeHash !== right.artifactTreeHash) return false;
  return left.contribution === right.contribution;
}

function conflictingContribution(group: CatalogedSkill[]): boolean {
  const first = group.at(0);
  if (first === undefined) return false;
  return group.some(row => !identicalContribution(first, row));
}

function duplicateFailure(group: CatalogedSkill[]): never {
  const first = group.at(0);
  const plugins = [...new Set(group.map(row => row.plugin.ref))].sort(comparePathBytes);
  throw new SkillDuplicateError(first?.descriptor.id ?? '<unknown>', plugins);
}

function groupedCatalogRows(rows: CatalogedSkill[]): CatalogedSkill[][] {
  const groups = new Map<string, CatalogedSkill[]>();
  const sorted = [...rows].sort((left, right) =>
    comparePathBytes(left.descriptor.id, right.descriptor.id)
  );
  for (const row of sorted) {
    const group = groups.get(row.descriptor.id) ?? [];
    group.push(row);
    groups.set(row.descriptor.id, group);
  }
  return [...groups.values()];
}

function byteSortedContributions(group: CatalogedSkill[]): CatalogedSkill[] {
  return [...group].sort((left, right) => comparePathBytes(left.plugin.ref, right.plugin.ref));
}

/** BRO-66 ties quarantine to install origin, not artifact bytes. When two
 *  refs contribute the identical bytes of one tree, an available origin must
 *  not become dormant merely because a distilled twin sorted first; choose
 *  the first non-quarantined ref, with byte-wise ref order as the tie-break. */
function survivingContribution(
  group: CatalogedSkill[],
  quarantinedPlugins: ReadonlySet<string>
): CatalogedSkill | undefined {
  const sorted = byteSortedContributions(group);
  const available = sorted.find(row => !quarantinedPlugins.has(row.plugin.ref));
  return available ?? sorted.at(0);
}

export function dedupeCatalogedSkills(
  rows: CatalogedSkill[],
  quarantinedPlugins: ReadonlySet<string> = new Set()
): CatalogedSkill[] {
  const deduped: CatalogedSkill[] = [];
  for (const group of groupedCatalogRows(rows)) {
    if (conflictingContribution(group)) duplicateFailure(group);
    const surviving = survivingContribution(group, quarantinedPlugins);
    if (surviving !== undefined) deduped.push(surviving);
  }
  return deduped;
}

function disabledDetail(rows: { plugin: string; code: string }[]): string {
  return rows
    .map(row => `${row.plugin}:${row.code}`)
    .sort(comparePathBytes)
    .join(',');
}

function requirementReason(
  requirement: { slot: string; range: string },
  contracts: Map<string, SlotContract>,
  slots: BroLock['slots']
): DormantReason | null {
  const contract = contracts.get(requirement.slot);
  if (contract === undefined) return { code: 'slot_unknown', slot: requirement.slot };
  if (!contractVersionSatisfies(contract.semver, requirement.range)) {
    return {
      code: 'slot_version_incompatible',
      slot: requirement.slot,
      range: requirement.range,
      actual: contract.semver,
    };
  }
  const slot = Object.getOwnPropertyDescriptor(slots, requirement.slot)?.value;
  if (slot !== undefined && slot.active.length > 0) return null;
  if (slot !== undefined && slot.disabled.length > 0) {
    return {
      code: 'implementation_inactive',
      slot: requirement.slot,
      detail: disabledDetail(slot.disabled),
    };
  }
  return { code: 'slot_unfilled', slot: requirement.slot };
}

/** Classify one already-cataloged skill against the fully resolved slot
 *  table. This function is pure and setup-only; runtime consumes its output. */
export function classifySkill(input: {
  skill: CatalogedSkill;
  contracts: Map<string, SlotContract>;
  slots: BroLock['slots'];
  quarantinedPlugins: Set<string>;
}): LockedSkillProjection {
  const { skill, contracts, slots, quarantinedPlugins } = input;
  const quarantined = quarantinedPlugins.has(skill.plugin.ref);
  const dormantReasons: DormantReason[] = [];
  if (quarantined) {
    dormantReasons.push({ code: 'artifact_quarantined', artifactSha256: skill.artifactTreeHash });
  }
  for (const requirement of skill.descriptor.requires) {
    const reason = requirementReason(requirement, contracts, slots);
    if (reason !== null) dormantReasons.push(reason);
  }
  return {
    id: skill.descriptor.id,
    version: skill.descriptor.version,
    summary: skill.descriptor.summary,
    instructions: skill.descriptor.instructions,
    state: dormantReasons.length === 0 ? 'active' : 'dormant',
    requires: structuredClone(skill.descriptor.requires),
    dormantReasons,
    plugin: structuredClone(skill.plugin),
    artifactLocator: skill.artifactLocator,
    artifactTreeHash: skill.artifactTreeHash,
    lifecycle: structuredClone(skill.descriptor.lifecycle),
    // Quarantine makes the artifact visible only as reviewable metadata.
    // Its command definitions are agent-facing operational surface and stay
    // out of the projection until exact-hash approval plus a later setup.
    ...(quarantined || skill.descriptor.commands === undefined
      ? {}
      : { commands: structuredClone(skill.descriptor.commands) }),
  };
}

export function skillIndexLine(
  skill: Pick<LockedSkillProjection, 'id' | 'version' | 'summary'>
): string {
  return `${skill.id}@${skill.version} — ${skill.summary}`;
}

/** Build the BRO-69 projection. The lazy index contains only active skills;
 *  the complete catalog projection contains no instruction-body content. */
export function buildSkillIndexProjection(skills: LockedSkillProjection[]): SkillIndexProjection {
  const sorted = [...skills].sort((left, right) => comparePathBytes(left.id, right.id));
  return {
    schema: SKILL_INDEX_SCHEMA,
    index: sorted.filter(skill => skill.state === 'active').map(skillIndexLine),
    skills: sorted,
  };
}

const dormantReasonKeysByCode = {
  slot_unknown: ['code', 'slot'],
  slot_unfilled: ['code', 'slot'],
  slot_version_incompatible: ['code', 'slot', 'range', 'actual'],
  implementation_inactive: ['code', 'slot', 'detail'],
  artifact_quarantined: ['code', 'artifactSha256'],
} as const;

function dormantReasonKeys(code: unknown): readonly string[] | null {
  if (typeof code !== 'string') return null;
  const keys = Object.getOwnPropertyDescriptor(dormantReasonKeysByCode, code)?.value;
  return keys ?? null;
}

function exactReasonKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return unknownKeys(value, keys).length === 0;
}

function validReasonSlot(value: Record<string, unknown>): boolean {
  const slot = own(value, 'slot');
  if (!nonEmptyString(slot)) return false;
  return isSlotId(slot);
}

function validSha256(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^[0-9a-f]{64}$/u.test(value);
}

function validSlotOnlyReason(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (!exactReasonKeys(value, keys)) return false;
  return validReasonSlot(value);
}

function validVersionReason(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (!validSlotOnlyReason(value, keys)) return false;
  const range = own(value, 'range');
  if (!nonEmptyString(range)) return false;
  if (!validVersionRange(range)) return false;
  const actual = own(value, 'actual');
  // `actual` is diagnostic provenance, never a runtime input to range
  // satisfaction. BRO-63 can record partial or otherwise non-semver
  // contract strings here, so full-semver validation would reject locks
  // setup itself legitimately emitted; non-emptiness is the actionable
  // shape this machine-readable reason contract requires.
  return nonEmptyString(actual);
}

function validImplementationReason(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  if (!validSlotOnlyReason(value, keys)) return false;
  return nonEmptyString(own(value, 'detail'));
}

function validQuarantineReason(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (!exactReasonKeys(value, keys)) return false;
  return validSha256(own(value, 'artifactSha256'));
}

function validDormantReasonWithKeys(
  value: Record<string, unknown>,
  code: string,
  keys: readonly string[]
): boolean {
  if (code === 'slot_unknown') return validSlotOnlyReason(value, keys);
  if (code === 'slot_unfilled') return validSlotOnlyReason(value, keys);
  if (code === 'implementation_inactive') return validImplementationReason(value, keys);
  if (code === 'artifact_quarantined') return validQuarantineReason(value, keys);
  return validVersionReason(value, keys);
}

function validDormantReason(value: unknown): value is DormantReason {
  if (!isObject(value)) return false;
  const code = own(value, 'code');
  const keys = dormantReasonKeys(code);
  if (keys === null) return false;
  if (typeof code !== 'string') return false;
  return validDormantReasonWithKeys(value, code, keys);
}

function validRequirement(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (unknownKeys(value, ['slot', 'range']).length > 0) return false;
  const slot = own(value, 'slot');
  if (!nonEmptyString(slot)) return false;
  if (!isSlotId(slot)) return false;
  const range = own(value, 'range');
  if (!nonEmptyString(range)) return false;
  return validVersionRange(range);
}

function lockedSkillKeysValid(value: Record<string, unknown>): boolean {
  return (
    unknownKeys(value, [
      'id',
      'version',
      'summary',
      'instructions',
      'state',
      'requires',
      'dormantReasons',
      'plugin',
      'artifactLocator',
      'artifactTreeHash',
      'lifecycle',
      'commands',
    ]).length === 0
  );
}

function lockedSkillIdValid(value: Record<string, unknown>): boolean {
  const id = own(value, 'id');
  if (!nonEmptyString(id)) return false;
  return validSkillId(id);
}

function lockedSkillVersionValid(value: Record<string, unknown>): boolean {
  const version = own(value, 'version');
  if (!nonEmptyString(version)) return false;
  return validVersion(version);
}

function lockedSkillInstructionsValid(value: Record<string, unknown>): boolean {
  const path = own(value, 'instructions');
  if (!nonEmptyString(path)) return false;
  return validInstructionPath(path);
}

function lockedSkillStateValid(value: Record<string, unknown>): boolean {
  if (own(value, 'state') === 'active') return true;
  return own(value, 'state') === 'dormant';
}

function lockedSkillRequiresValid(value: Record<string, unknown>): boolean {
  const requires = own(value, 'requires');
  if (!Array.isArray(requires)) return false;
  return requires.every(validRequirement);
}

function lockedSkillReasonsValid(value: Record<string, unknown>): boolean {
  const reasons = own(value, 'dormantReasons');
  if (!Array.isArray(reasons)) return false;
  return reasons.every(validDormantReason);
}

function lockedSkillPluginValid(value: Record<string, unknown>): boolean {
  const plugin = own(value, 'plugin');
  if (!isObject(plugin)) return false;
  if (unknownKeys(plugin, ['ref', 'version']).length > 0) return false;
  if (!nonEmptyString(own(plugin, 'ref'))) return false;
  return nonEmptyString(own(plugin, 'version'));
}

function lockedSkillCommandsValid(value: Record<string, unknown>): boolean {
  const commands = own(value, 'commands');
  if (commands === undefined) return true;
  if (!Array.isArray(commands)) return false;
  return commands.every((command, index) => validateCommand(command, index) === null);
}

const lockedSkillRules: readonly ((value: Record<string, unknown>) => boolean)[] = [
  lockedSkillKeysValid,
  lockedSkillIdValid,
  lockedSkillVersionValid,
  value => validateSummary(own(value, 'summary')) === null,
  lockedSkillInstructionsValid,
  lockedSkillStateValid,
  lockedSkillRequiresValid,
  lockedSkillReasonsValid,
  lockedSkillPluginValid,
  value => nonEmptyString(own(value, 'artifactLocator')),
  value => validSha256(own(value, 'artifactTreeHash')),
  value => validateLifecycle(own(value, 'lifecycle')) === null,
  lockedSkillCommandsValid,
];

function validLockedSkill(value: unknown): value is LockedSkillProjection {
  if (!isObject(value)) return false;
  return lockedSkillRules.every(rule => rule(value));
}

function pluginConsistency(skill: LockedSkillProjection, lock: BroLock): boolean {
  const plugin = Object.getOwnPropertyDescriptor(lock.plugins, skill.plugin.ref)?.value;
  if (plugin === undefined) return false;
  if (plugin.version !== skill.plugin.version) return false;
  return plugin.treeHash === skill.artifactTreeHash;
}

function projectionShapeValid(
  value: Record<string, unknown>
): { ok: true; index: string[]; skills: LockedSkillProjection[] } | { ok: false } {
  if (unknownKeys(value, ['schema', 'index', 'skills']).length > 0) return { ok: false };
  const index = own(value, 'index');
  if (!stringArray(index)) return { ok: false };
  const skills = own(value, 'skills');
  if (!Array.isArray(skills)) return { ok: false };
  if (!skills.every(validLockedSkill)) return { ok: false };
  return { ok: true, index, skills };
}

function skillIdsStrictlySorted(skills: LockedSkillProjection[]): boolean {
  let prior: LockedSkillProjection | null = null;
  for (const skill of skills) {
    if (prior !== null) {
      if (comparePathBytes(prior.id, skill.id) >= 0) return false;
    }
    prior = skill;
  }
  return true;
}

function skillStatesConsistent(skills: LockedSkillProjection[]): boolean {
  return skills.every(skill => (skill.state === 'active') === (skill.dormantReasons.length === 0));
}

function quarantinedCommandsOmitted(skills: LockedSkillProjection[]): boolean {
  return skills.every(
    skill =>
      !skill.dormantReasons.some(reason => reason.code === 'artifact_quarantined') ||
      skill.commands === undefined
  );
}

function lazyIndexMatches(index: string[], skills: LockedSkillProjection[]): boolean {
  const expected = skills.filter(skill => skill.state === 'active').map(skillIndexLine);
  if (index.length !== expected.length) return false;
  return index.every((line, at) => line === expected.at(at));
}

function projectionConsistent(
  index: string[],
  skills: LockedSkillProjection[],
  lock: BroLock
): boolean {
  if (!skillIdsStrictlySorted(skills)) return false;
  if (!skillStatesConsistent(skills)) return false;
  if (!quarantinedCommandsOmitted(skills)) return false;
  if (!skills.every(skill => pluginConsistency(skill, lock))) return false;
  return lazyIndexMatches(index, skills);
}

/** Extract and validate BRO-69's namespaced lockfile projection. A missing
 *  or malformed projection is not an empty catalog: selection has no lockfile
 *  truth to consume and must fail rather than scan anything. */
export function skillIndexProjectionFromLock(
  lock: BroLock
): { ok: true; projection: SkillIndexProjection } | { ok: false; reason: string } {
  const value = Object.getOwnPropertyDescriptor(
    lock.projections,
    SKILL_INDEX_PROJECTION_KEY
  )?.value;
  if (!isObject(value)) return { ok: false, reason: `${SKILL_INDEX_PROJECTION_KEY} is missing` };
  if (own(value, 'schema') !== SKILL_INDEX_SCHEMA) {
    return { ok: false, reason: `schema is not ${SKILL_INDEX_SCHEMA}` };
  }
  const shape = projectionShapeValid(value);
  if (!shape.ok) return { ok: false, reason: 'projection shape is invalid' };
  if (!projectionConsistent(shape.index, shape.skills, lock)) {
    return {
      ok: false,
      reason: 'projection ordering, states, plugin identity, and lazy index are inconsistent',
    };
  }
  return { ok: true, projection: value as unknown as SkillIndexProjection };
}
