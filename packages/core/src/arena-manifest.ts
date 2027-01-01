/** arena-manifest — BRO-70.1's frozen experiment manifest v1.
 *
 *  The manifest is the semantic identity of an experiment. It contains no
 *  timestamps and no machine-local source paths: local artifact inputs are
 *  represented only by their verified content hash, while immutable remote
 *  locators remain exact input facts. Serializing it with RFC 8785 (JCS)
 *  and hashing the UTF-8 bytes therefore gives a machine-independent
 *  experiment id.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isSha256 } from './artifact-context.ts';
import type { CommandSlotContract } from './slot-contract.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export const ARENA_EXPERIMENT_SCHEMA_VERSION = 1;
export const ARENA_AGENT_TIMEOUT_MS = 21_600_000;
export const ARENA_RANDOMIZATION_ALGORITHM = 'sha256-arm-order-v1';
export const ARENA_ARMS = Object.freeze(['bare', 'core-only', 'plugin-under-test'] as const);

/** BRO-70's single-cardinality command slot declaration. The slot is data
 *  here only; implementation resolution and invocation are BRO-70.2. */
export const arenaAgentSlot: CommandSlotContract = Object.freeze({
  id: '@broject/arena.agent',
  semver: '1.0.0',
  shape: 'command',
  supportedModes: Object.freeze(['single']) as unknown as CommandSlotContract['supportedModes'],
  timeoutMs: ARENA_AGENT_TIMEOUT_MS,
});

export type ArenaArm = (typeof ARENA_ARMS)[number];
export type ArenaNetworkMode = 'offline' | 'allowlist' | 'open';
export const ARENA_TERMINAL_CLASSES = Object.freeze([
  'completed',
  'timeout',
  'aborted',
  'infrastructure_error',
  'interrupted_infrastructure_error',
  'verification_infrastructure_error',
] as const);
export type ArenaTerminalClass = (typeof ARENA_TERMINAL_CLASSES)[number];

/** Outcome provenance classes owned by the BRO-70 repetition protocol. */
export const ARENA_SCORE_GROUNDINGS = Object.freeze([
  'verification',
  'judge',
  'protocol-timeout',
  'none',
] as const);
export type ArenaScoreGrounding = (typeof ARENA_SCORE_GROUNDINGS)[number];

const TERMINAL_GROUNDING_RULES: Readonly<
  Record<ArenaTerminalClass, { allowed: readonly ArenaScoreGrounding[]; problem: string }>
> = Object.freeze({
  completed: {
    allowed: ['verification', 'judge'],
    problem: 'completed requires verification or judge grounding',
  },
  timeout: {
    allowed: ['protocol-timeout'],
    problem: 'timeout requires protocol-timeout grounding',
  },
  aborted: {
    allowed: ['none'],
    problem: 'invalid noncompletions have no outcome grounding',
  },
  infrastructure_error: {
    allowed: ['none'],
    problem: 'invalid noncompletions have no outcome grounding',
  },
  interrupted_infrastructure_error: {
    allowed: ['none'],
    problem: 'invalid noncompletions have no outcome grounding',
  },
  verification_infrastructure_error: {
    allowed: ['none'],
    problem: 'invalid noncompletions have no outcome grounding',
  },
});

/** Validate outcome-provenance coherence independent of where the row was
 *  stored. This is the single anti-laundering rule shared by run scoring,
 *  ledger export, and per-cell summaries. */
export function arenaTerminalGroundingProblem(input: {
  terminalClass: ArenaTerminalClass;
  grounding?: ArenaScoreGrounding;
  verificationGrounded?: boolean;
}): string | null {
  if (input.grounding === undefined || input.verificationGrounded === undefined) {
    return 'terminal rows require exact grounding provenance';
  }
  if (input.verificationGrounded !== (input.grounding === 'verification')) {
    return 'verificationGrounded must be true exactly when grounding is verification';
  }
  const rule = TERMINAL_GROUNDING_RULES[input.terminalClass];
  return rule.allowed.includes(input.grounding) ? null : rule.problem;
}

export interface ArenaIssue {
  path: string;
  message: string;
}

interface Rfc3339InstantParts {
  epochMillisecond: number;
  fractionDigits: string;
}

function validRfc3339(input: { text: string }): boolean {
  return z.iso.datetime({ offset: true }).safeParse(input.text.toUpperCase()).success;
}

function rfc3339ZoneStart(input: { text: string }): number {
  const { text } = input;
  if (text.endsWith('Z')) return text.length - 1;
  const signs = [text.indexOf('+', 17), text.indexOf('-', 17)].filter(index => index >= 0);
  const zoneStart = Math.min(...signs);
  if (!Number.isFinite(zoneStart)) throw new TypeError('RFC 3339 timestamp is missing its zone');
  return zoneStart;
}

function rfc3339InstantParts(input: { text: string }): Rfc3339InstantParts {
  const text = input.text.toUpperCase();
  if (!validRfc3339(input)) throw new TypeError('invalid RFC 3339 timestamp');
  const zoneStart = rfc3339ZoneStart({ text });
  const fractionDigits = text.at(19) === '.' ? text.slice(20, zoneStart) : '';
  const secondText = text.slice(0, 19);
  const epochMillisecond = Date.parse(`${secondText}${text.slice(zoneStart)}`);
  if (!Number.isFinite(epochMillisecond)) throw new TypeError('invalid RFC 3339 instant');
  return { epochMillisecond, fractionDigits };
}

/** Compare two RFC 3339 instants without losing sub-millisecond precision.
 *  `Date.parse` alone truncates fractional seconds to milliseconds, which is
 *  lossy for verifier ledger ordering. The second-precision epoch is compared
 *  first; equal seconds compare fraction decimal strings right-padded to the
 *  same width, exactly as positive fractions of that second. */
export function compareRfc3339Instants(input: { left: string; right: string }): number {
  const leftParts = rfc3339InstantParts({ text: input.left });
  const rightParts = rfc3339InstantParts({ text: input.right });
  if (leftParts.epochMillisecond !== rightParts.epochMillisecond) {
    return leftParts.epochMillisecond < rightParts.epochMillisecond ? -1 : 1;
  }
  const width = Math.max(leftParts.fractionDigits.length, rightParts.fractionDigits.length);
  return comparePathBytes(
    leftParts.fractionDigits.padEnd(width, '0'),
    rightParts.fractionDigits.padEnd(width, '0')
  );
}

export type ArenaManifestErrorCode = 'arena.config_invalid' | 'arena.manifest_invalid';

export class ArenaManifestError extends Error {
  readonly code: ArenaManifestErrorCode;
  readonly issues: readonly ArenaIssue[];

  constructor(code: ArenaManifestErrorCode, message: string, issues: readonly ArenaIssue[]) {
    super(message);
    this.name = 'ArenaManifestError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

const LOWER = new Set('abcdefghijklmnopqrstuvwxyz');
const DIGIT = new Set('0123456789');
const HEX = new Set('0123456789abcdef');
const SLUG_REST = new Set([...LOWER, ...DIGIT, '-']);

function charsOk(value: string, alphabet: ReadonlySet<string>): boolean {
  return [...value].every(ch => alphabet.has(ch));
}

/** Lowercase dashed artifact/adapter identity — the same alphabet as the
 *  adapter-kind grammar, shared for environment and verifier path segments. */
export function isArenaSlug(value: string): boolean {
  if (value.length === 0) return false;
  const first = value.at(0) ?? '';
  return (LOWER.has(first) || DIGIT.has(first)) && charsOk(value, SLUG_REST);
}

function wellFormedNonEmpty(value: string): boolean {
  return value.length > 0 && wellFormedString(value);
}

function isFullCommitSha(value: string): boolean {
  return [40, 64].includes(value.length) && charsOk(value, HEX);
}

const textSchema = z.string().refine(wellFormedNonEmpty, 'must be a non-empty well-formed string');
const sha256Schema = z.string().refine(isSha256, 'must be lowercase sha256 hex');
const commitShaSchema = z
  .string()
  .refine(isFullCommitSha, 'must be pinned to a full lowercase commit SHA');
const slugSchema = z
  .string()
  .refine(isArenaSlug, 'must be lowercase letters, digits, and hyphens, starting alphanumeric');
const adapterKindSchema = slugSchema;

const artifactRefSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('path'), path: textSchema, sha256: sha256Schema }),
  z.strictObject({ type: z.literal('tarball'), url: textSchema, sha256: sha256Schema }),
  z.strictObject({
    type: z.literal('git'),
    url: textSchema,
    ref: commitShaSchema,
    sha256: sha256Schema,
  }),
]);

const artifactRecordSchema = z.strictObject({
  sha256: sha256Schema,
  path: textSchema,
  source: z
    .discriminatedUnion('type', [
      z.strictObject({ type: z.literal('tarball'), url: textSchema }),
      z.strictObject({ type: z.literal('git'), url: textSchema, ref: commitShaSchema }),
    ])
    .optional(),
});

const networkPolicySchema = z.strictObject({
  mode: z.enum(['offline', 'allowlist', 'open']),
  enforcement: textSchema,
  allowlist: z.array(textSchema).default([]),
});

const toolchainEntrySchema = z.strictObject({
  name: textSchema,
  version: textSchema,
  path: textSchema,
});

const processToolchainSchema = z.strictObject({
  entries: z.array(toolchainEntrySchema).min(1),
});

const randomizationSchema = z.strictObject({
  algorithm: z.literal(ARENA_RANDOMIZATION_ALGORITHM),
});

const terminalClassSchema = z.enum(ARENA_TERMINAL_CLASSES);

const retryRuleSchema = z.strictObject({
  automatic: z.boolean(),
  maxCount: z.number().int().min(0),
  retryableClasses: z.array(terminalClassSchema),
  costAttribution: z.enum(['new-attempt', 'same-attempt']),
});

const analysisPlanSchema = z.strictObject({
  primaryMetric: textSchema,
  grouping: z.array(textSchema),
  exclusions: z.array(textSchema),
  minimumValidRuns: z.number().int().min(1),
});

const agentEnvironmentSchema = z.strictObject({
  id: slugSchema,
  adapterKind: adapterKindSchema,
  adapterImplementation: textSchema,
  modelPin: textSchema,
  adapter: artifactRefSchema,
});

const treatmentSchema = z.strictObject({
  arm: z.enum(ARENA_ARMS),
  artifact: artifactRefSchema.nullable(),
});

const verifierSchema = z.strictObject({
  id: slugSchema,
  artifact: artifactRefSchema,
});

const seedSchema = z.union([textSchema, z.number().int().safe()]);

/** Operator-authored experiment config v1. Artifact `path` inputs are a
 *  setup-time materialization convenience only; they never enter the
 *  semantic manifest. Remote inputs remain exact immutable locators. */
export const arenaExperimentConfigSchema = z.strictObject({
  schemaVersion: z.literal(ARENA_EXPERIMENT_SCHEMA_VERSION),
  seed: seedSchema,
  runner: z.strictObject({ version: textSchema, artifact: artifactRefSchema }),
  corpus: z.strictObject({ id: slugSchema, artifact: artifactRefSchema }),
  agentEnvironments: z.array(agentEnvironmentSchema).min(1),
  treatments: z.array(treatmentSchema),
  verifiers: z.array(verifierSchema),
  hostImage: textSchema,
  processToolchain: processToolchainSchema,
  networkPolicy: networkPolicySchema,
  environmentClass: textSchema,
  timeoutMs: z.number().int().positive(),
  repetitionsPerCell: z.number().int().min(3),
  randomization: randomizationSchema.default(() => ({
    algorithm: ARENA_RANDOMIZATION_ALGORITHM as typeof ARENA_RANDOMIZATION_ALGORITHM,
  })),
  retryRule: retryRuleSchema.default(() => ({
    automatic: false,
    maxCount: 0,
    retryableClasses: [],
    costAttribution: 'new-attempt' as const,
  })),
  stopCondition: textSchema,
  analysisPlan: analysisPlanSchema,
});

const manifestEnvironmentSchema = z.strictObject({
  id: slugSchema,
  adapterKind: adapterKindSchema,
  adapterImplementation: textSchema,
  modelPin: textSchema,
  adapter: artifactRecordSchema,
});

const manifestTreatmentSchema = z.strictObject({
  arm: z.enum(ARENA_ARMS),
  artifact: artifactRecordSchema.nullable(),
});

const manifestVerifierSchema = z.strictObject({
  id: slugSchema,
  artifact: artifactRecordSchema,
});

/** Frozen semantic manifest v1. Every path is stable and bundle-relative;
 *  local source paths are absent by construction. */
export const arenaExperimentManifestSchema = z.strictObject({
  schemaVersion: z.literal(ARENA_EXPERIMENT_SCHEMA_VERSION),
  seed: seedSchema,
  runner: z.strictObject({
    version: textSchema,
    sha256: sha256Schema,
    path: z.literal('inputs/runner'),
    source: artifactRecordSchema.shape.source,
  }),
  corpus: z.strictObject({
    id: slugSchema,
    sha256: sha256Schema,
    path: z.literal('inputs/corpus'),
    source: artifactRecordSchema.shape.source,
  }),
  agentEnvironments: z.array(manifestEnvironmentSchema).min(1),
  treatments: z.array(manifestTreatmentSchema),
  verifiers: z.array(manifestVerifierSchema),
  modelPins: z.array(textSchema).min(1),
  adapterKinds: z.array(adapterKindSchema).min(1),
  hostImage: textSchema,
  processToolchain: processToolchainSchema,
  networkPolicy: networkPolicySchema,
  environmentClass: textSchema,
  timeoutMs: z.number().int().positive(),
  repetitionsPerCell: z.number().int().min(3),
  randomization: randomizationSchema,
  retryRule: retryRuleSchema,
  stopCondition: textSchema,
  analysisPlan: analysisPlanSchema,
});

export type ArenaArtifactRef = z.infer<typeof artifactRefSchema>;
export type ArenaArtifactRecord = z.infer<typeof artifactRecordSchema>;
export type ArenaExperimentConfig = z.output<typeof arenaExperimentConfigSchema>;
export type ArenaExperimentManifest = z.output<typeof arenaExperimentManifestSchema>;
export type ArenaNetworkPolicy = z.infer<typeof networkPolicySchema>;
export type ArenaRetryRule = z.infer<typeof retryRuleSchema>;

function issue(path: string, message: string): ArenaIssue {
  return { path, message };
}

function compareIssues(left: ArenaIssue, right: ArenaIssue): number {
  const path = comparePathBytes(left.path, right.path);
  return path !== 0 ? path : comparePathBytes(left.message, right.message);
}

function zodIssues(error: z.ZodError): ArenaIssue[] {
  return error.issues
    .map(row => issue(row.path.map(part => String(part)).join('.'), row.message))
    .sort(compareIssues);
}

function duplicateValues(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort(comparePathBytes);
}

function treatmentArmIssues(
  treatments: readonly { arm: ArenaArm; artifact: unknown }[],
  byArm: ReadonlyMap<ArenaArm, number>,
  arm: ArenaArm
): ArenaIssue[] {
  const index = byArm.get(arm);
  if (index === undefined) return [issue('treatments', `missing required arm ${arm}`)];
  const artifact = treatments.at(index)?.artifact;
  const hasArtifact = artifact !== null && artifact !== undefined;
  if (arm === 'bare' && hasArtifact) {
    return [issue(`treatments.${index}.artifact`, 'bare must use the null treatment')];
  }
  if (arm !== 'bare' && !hasArtifact) {
    return [issue(`treatments.${index}.artifact`, `${arm} requires a treatment image`)];
  }
  return [];
}

function treatmentIssues(
  treatments: readonly { arm: ArenaArm; artifact: unknown }[]
): ArenaIssue[] {
  const byArm = new Map<ArenaArm, number>();
  treatments.forEach((row, index) => {
    byArm.set(row.arm, index);
  });
  return [
    ...ARENA_ARMS.flatMap(arm => treatmentArmIssues(treatments, byArm, arm)),
    ...duplicateValues(treatments.map(row => row.arm)).map(arm =>
      issue('treatments', `duplicate arm ${arm}`)
    ),
  ];
}

function networkIssues(policy: ArenaNetworkPolicy): ArenaIssue[] {
  if (policy.mode === 'allowlist') {
    return policy.allowlist.length === 0
      ? [issue('networkPolicy.allowlist', 'allowlist mode requires at least one frozen host')]
      : [];
  }
  return policy.allowlist.length === 0
    ? []
    : [issue('networkPolicy.allowlist', 'must be empty unless mode is allowlist')];
}

function identityIssues(config: ArenaExperimentConfig): ArenaIssue[] {
  const environmentIds = duplicateValues(config.agentEnvironments.map(row => row.id));
  const verifierIds = duplicateValues(config.verifiers.map(row => row.id));
  const toolchainNames = duplicateValues(config.processToolchain.entries.map(row => row.name));
  return [
    ...environmentIds.map(id => issue('agentEnvironments', `duplicate environment id ${id}`)),
    ...verifierIds.map(id => issue('verifiers', `duplicate verifier id ${id}`)),
    ...toolchainNames.map(name =>
      issue('processToolchain.entries', `duplicate toolchain entry ${name}`)
    ),
  ];
}

function numericCrossIssues(config: ArenaExperimentConfig): ArenaIssue[] {
  const issues: ArenaIssue[] = [];
  if (config.timeoutMs >= ARENA_AGENT_TIMEOUT_MS) {
    issues.push(
      issue('timeoutMs', `must be shorter than the arena.agent ceiling ${ARENA_AGENT_TIMEOUT_MS}`)
    );
  }
  if (config.analysisPlan.minimumValidRuns > config.repetitionsPerCell) {
    issues.push(issue('analysisPlan.minimumValidRuns', 'must not exceed repetitionsPerCell'));
  }
  return issues;
}

const RETRY_RULE_CHECKS: readonly {
  applies: (rule: ArenaRetryRule) => boolean;
  path: string;
  message: string;
}[] = Object.freeze([
  {
    applies: rule => !rule.automatic && rule.maxCount !== 0,
    path: 'retryRule.maxCount',
    message: 'must be zero when automatic retry is off',
  },
  {
    applies: rule => !rule.automatic && rule.retryableClasses.length !== 0,
    path: 'retryRule.retryableClasses',
    message: 'must be empty when automatic retry is off',
  },
  {
    applies: rule => rule.automatic && rule.maxCount === 0,
    path: 'retryRule.maxCount',
    message: 'automatic retry requires a frozen positive maximum count',
  },
  {
    applies: rule => rule.automatic && rule.retryableClasses.length === 0,
    path: 'retryRule.retryableClasses',
    message: 'automatic retry requires frozen retryable classes',
  },
]);

/** A retry policy is either fully absent/off or fully frozen. Partial rows
 *  would let a runner invent retry behavior after seeing results. */
export function arenaRetryRuleIssues(rule: ArenaRetryRule): ArenaIssue[] {
  const duplicateClasses = duplicateValues(rule.retryableClasses);
  return [
    ...RETRY_RULE_CHECKS.filter(check => check.applies(rule)).map(check =>
      issue(check.path, check.message)
    ),
    ...duplicateClasses.map(value =>
      issue('retryRule.retryableClasses', `duplicate retryable class ${value}`)
    ),
  ];
}

function artifactRefs(config: ArenaExperimentConfig): { path: string; ref: ArenaArtifactRef }[] {
  return [
    { path: 'runner.artifact', ref: config.runner.artifact },
    { path: 'corpus.artifact', ref: config.corpus.artifact },
    ...config.agentEnvironments.map((row, index) => ({
      path: `agentEnvironments.${index}.adapter`,
      ref: row.adapter,
    })),
    ...config.treatments.flatMap((row, index) =>
      row.artifact === null ? [] : [{ path: `treatments.${index}.artifact`, ref: row.artifact }]
    ),
    ...config.verifiers.map((row, index) => ({
      path: `verifiers.${index}.artifact`,
      ref: row.artifact,
    })),
  ];
}

function secretLikeName(value: string): boolean {
  const lower = value.toLowerCase();
  return ['secret', 'token', 'password', 'credential'].some(part => lower.includes(part));
}

function absoluteUrlIssues(input: { urlText: string; path: string }): ArenaIssue[] {
  const { path } = input;
  try {
    const url = new URL(input.urlText);
    const credential = url.username !== '' || url.password !== '';
    const secretQuery = [...url.searchParams.keys()].some(key => secretLikeName(key));
    const remote = url.protocol === 'http:' || url.protocol === 'https:';
    return [
      ...(remote ? [] : [issue(path, 'artifact URL must be an immutable http(s) URL')]),
      ...(credential ? [issue(path, 'artifact URL must not carry userinfo credentials')] : []),
      ...(secretQuery ? [issue(path, 'artifact URL query must not carry secret-like keys')] : []),
    ];
  } catch {
    return [issue(path, 'artifact URL must parse as an absolute URL')];
  }
}

function urlIssues(ref: ArenaArtifactRef, path: string): ArenaIssue[] {
  return ref.type === 'path' ? [] : absoluteUrlIssues({ urlText: ref.url, path });
}

function transportIssues(config: ArenaExperimentConfig): ArenaIssue[] {
  return [
    ...(config.runner.artifact.type === 'path'
      ? [
          issue(
            'runner.artifact',
            'runner must be an exact immutable tarball or git artifact URL fetched through verified fetch'
          ),
        ]
      : []),
    ...artifactRefs(config).flatMap(row => urlIssues(row.ref, row.path)),
  ];
}

/** Cross-field validation that zod cannot express without hiding the law in
 *  control flow. Empty means the config is exactly frozen and internally
 *  consistent. */
export function arenaExperimentConfigIssues(config: ArenaExperimentConfig): ArenaIssue[] {
  return [
    ...treatmentIssues(config.treatments),
    ...networkIssues(config.networkPolicy),
    ...identityIssues(config),
    ...numericCrossIssues(config),
    ...arenaRetryRuleIssues(config.retryRule),
    ...transportIssues(config),
  ].sort(compareIssues);
}

function invalidConfig(issues: readonly ArenaIssue[]): never {
  const first = issues.at(0);
  throw new ArenaManifestError(
    'arena.config_invalid',
    `arena experiment config is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    issues
  );
}

/** Parse strict JSON input into the normalized config type. Unknown keys are
 *  rejected rather than carried forward as possible secret-bearing prose. */
export function parseArenaExperimentConfig(value: unknown): ArenaExperimentConfig {
  const parsed = arenaExperimentConfigSchema.safeParse(value);
  if (!parsed.success) invalidConfig(zodIssues(parsed.error));
  const issues = arenaExperimentConfigIssues(parsed.data);
  if (issues.length > 0) invalidConfig(issues);
  return parsed.data;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right.at(index));
}

function sortedRowIssues<T extends { id: string }>(rows: readonly T[], path: string): ArenaIssue[] {
  const sorted = [...rows].sort((left, right) => comparePathBytes(left.id, right.id));
  return sameStrings(
    rows.map(row => row.id),
    sorted.map(row => row.id)
  )
    ? []
    : [issue(path, 'rows must be in canonical UTF-8 byte order by id')];
}

function manifestPathIssues(manifest: ArenaExperimentManifest): ArenaIssue[] {
  return [
    ...manifest.agentEnvironments.flatMap((row, index) =>
      row.adapter.path === `inputs/adapters/${row.id}`
        ? []
        : [issue(`agentEnvironments.${index}.adapter.path`, 'must equal inputs/adapters/{id}')]
    ),
    ...manifest.treatments.flatMap((row, index) =>
      row.artifact === null || row.artifact.path === `inputs/treatments/${row.arm}`
        ? []
        : [issue(`treatments.${index}.artifact.path`, 'must equal inputs/treatments/{arm}')]
    ),
    ...manifest.verifiers.flatMap((row, index) =>
      row.artifact.path === `inputs/verifiers/${row.id}`
        ? []
        : [issue(`verifiers.${index}.artifact.path`, 'must equal inputs/verifiers/{id}')]
    ),
  ];
}

function manifestDerivedIssues(manifest: ArenaExperimentManifest): ArenaIssue[] {
  const modelPins = uniqueSorted(manifest.agentEnvironments.map(row => row.modelPin));
  const adapterKinds = uniqueSorted(manifest.agentEnvironments.map(row => row.adapterKind));
  return [
    ...(sameStrings(manifest.modelPins, modelPins)
      ? []
      : [issue('modelPins', 'must be the unique byte-sorted environment model pins')]),
    ...(sameStrings(manifest.adapterKinds, adapterKinds)
      ? []
      : [issue('adapterKinds', 'must be the unique byte-sorted environment adapter kinds')]),
    ...sortedRowIssues(manifest.agentEnvironments, 'agentEnvironments'),
    ...sortedRowIssues(manifest.verifiers, 'verifiers'),
    ...(sameStrings(
      manifest.treatments.map(row => row.arm),
      [...manifest.treatments]
        .sort((left, right) => comparePathBytes(left.arm, right.arm))
        .map(row => row.arm)
    )
      ? []
      : [issue('treatments', 'rows must be in canonical UTF-8 byte order by arm')]),
  ];
}

function manifestTransportIssues(manifest: ArenaExperimentManifest): ArenaIssue[] {
  const sources = [
    { path: 'runner.source', source: manifest.runner.source },
    { path: 'corpus.source', source: manifest.corpus.source },
    ...manifest.agentEnvironments.map((row, index) => ({
      path: `agentEnvironments.${index}.adapter.source`,
      source: row.adapter.source,
    })),
    ...manifest.treatments.flatMap((row, index) =>
      row.artifact === null
        ? []
        : [{ path: `treatments.${index}.artifact.source`, source: row.artifact.source }]
    ),
    ...manifest.verifiers.map((row, index) => ({
      path: `verifiers.${index}.artifact.source`,
      source: row.artifact.source,
    })),
  ];
  return sources.flatMap(row =>
    row.source === undefined ? [] : absoluteUrlIssues({ urlText: row.source.url, path: row.path })
  );
}

function invalidManifest(issues: readonly ArenaIssue[]): never {
  const first = issues.at(0);
  throw new ArenaManifestError(
    'arena.manifest_invalid',
    `arena experiment manifest is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    issues
  );
}

/** Parse a frozen manifest. Manifests use the same cross-field law as the
 *  operator config, plus the derived identity arrays and bundle-relative
 *  artifact records. */
export function parseArenaExperimentManifest(value: unknown): ArenaExperimentManifest {
  const parsed = arenaExperimentManifestSchema.safeParse(value);
  if (!parsed.success) invalidManifest(zodIssues(parsed.error));
  const issues = [
    ...(parsed.data.runner.source === undefined
      ? [issue('runner.source', 'runner must record its exact immutable remote artifact locator')]
      : []),
    ...treatmentIssues(parsed.data.treatments),
    ...networkIssues(parsed.data.networkPolicy),
    ...duplicateValues(parsed.data.agentEnvironments.map(row => row.id)).map(id =>
      issue('agentEnvironments', `duplicate environment id ${id}`)
    ),
    ...duplicateValues(parsed.data.verifiers.map(row => row.id)).map(id =>
      issue('verifiers', `duplicate verifier id ${id}`)
    ),
    ...duplicateValues(parsed.data.processToolchain.entries.map(row => row.name)).map(name =>
      issue('processToolchain.entries', `duplicate toolchain entry ${name}`)
    ),
    ...(parsed.data.timeoutMs >= ARENA_AGENT_TIMEOUT_MS
      ? [
          issue(
            'timeoutMs',
            `must be shorter than the arena.agent ceiling ${ARENA_AGENT_TIMEOUT_MS}`
          ),
        ]
      : []),
    ...(parsed.data.analysisPlan.minimumValidRuns > parsed.data.repetitionsPerCell
      ? [issue('analysisPlan.minimumValidRuns', 'must not exceed repetitionsPerCell')]
      : []),
    ...arenaRetryRuleIssues(parsed.data.retryRule),
    ...manifestPathIssues(parsed.data),
    ...manifestDerivedIssues(parsed.data),
    ...manifestTransportIssues(parsed.data),
  ].sort(compareIssues);
  if (issues.length > 0) invalidManifest(issues);
  return parsed.data;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(comparePathBytes);
}

function sortedById<T extends { id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => comparePathBytes(left.id, right.id));
}

function sortedTreatments<T extends { arm: ArenaArm }>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => comparePathBytes(left.arm, right.arm));
}

function artifactSource(ref: ArenaArtifactRef): ArenaArtifactRecord['source'] {
  if (ref.type === 'tarball') return { type: 'tarball', url: ref.url };
  if (ref.type === 'git') return { type: 'git', url: ref.url, ref: ref.ref };
  return undefined;
}

function artifactRecord(input: { ref: ArenaArtifactRef; path: string }): ArenaArtifactRecord {
  const source = artifactSource(input.ref);
  return {
    sha256: input.ref.sha256,
    path: input.path,
    ...(source === undefined ? {} : { source }),
  };
}

function frozenArtifactRows(config: ArenaExperimentConfig): {
  environments: ArenaExperimentManifest['agentEnvironments'];
  treatments: ArenaExperimentManifest['treatments'];
  verifiers: ArenaExperimentManifest['verifiers'];
} {
  const environments = sortedById(config.agentEnvironments).map(row => ({
    id: row.id,
    adapterKind: row.adapterKind,
    adapterImplementation: row.adapterImplementation,
    modelPin: row.modelPin,
    adapter: artifactRecord({ ref: row.adapter, path: `inputs/adapters/${row.id}` }),
  }));
  const treatments = sortedTreatments(config.treatments).map(row => ({
    arm: row.arm,
    artifact:
      row.artifact === null
        ? null
        : artifactRecord({ ref: row.artifact, path: `inputs/treatments/${row.arm}` }),
  }));
  const verifiers = sortedById(config.verifiers).map(row => ({
    id: row.id,
    artifact: artifactRecord({ ref: row.artifact, path: `inputs/verifiers/${row.id}` }),
  }));
  return { environments, treatments, verifiers };
}

/** Freeze the operator config into the semantic manifest. Set-like rows are
 *  sorted by UTF-8 byte order so input ordering cannot change identity;
 *  PATH-order toolchain entries deliberately remain ordered. */
export function createArenaExperimentManifest(
  configInput: ArenaExperimentConfig
): ArenaExperimentManifest {
  const config = parseArenaExperimentConfig(configInput);
  const { environments, treatments, verifiers } = frozenArtifactRows(config);
  return parseArenaExperimentManifest({
    schemaVersion: ARENA_EXPERIMENT_SCHEMA_VERSION,
    seed: config.seed,
    runner: {
      version: config.runner.version,
      sha256: config.runner.artifact.sha256,
      path: 'inputs/runner',
      ...(artifactSource(config.runner.artifact) === undefined
        ? {}
        : { source: artifactSource(config.runner.artifact) }),
    },
    corpus: {
      id: config.corpus.id,
      sha256: config.corpus.artifact.sha256,
      path: 'inputs/corpus',
      ...(artifactSource(config.corpus.artifact) === undefined
        ? {}
        : { source: artifactSource(config.corpus.artifact) }),
    },
    agentEnvironments: environments,
    treatments,
    verifiers,
    modelPins: uniqueSorted(config.agentEnvironments.map(row => row.modelPin)),
    adapterKinds: uniqueSorted(config.agentEnvironments.map(row => row.adapterKind)),
    hostImage: config.hostImage,
    processToolchain: config.processToolchain,
    networkPolicy: config.networkPolicy,
    environmentClass: config.environmentClass,
    timeoutMs: config.timeoutMs,
    repetitionsPerCell: config.repetitionsPerCell,
    randomization: config.randomization,
    retryRule: config.retryRule,
    stopCondition: config.stopCondition,
    analysisPlan: config.analysisPlan,
  });
}

type JsonLike = null | boolean | number | string | JsonLike[] | { [key: string]: JsonLike };

function isJsonObject(value: JsonLike): value is { [key: string]: JsonLike } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError('RFC 8785 numbers must be finite');
  return JSON.stringify(value);
}

function compareUtf16CodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function canonicalString(value: string): string {
  if (!wellFormedString(value)) {
    throw new TypeError('RFC 8785 strings must be well-formed Unicode');
  }
  return JSON.stringify(value);
}

function canonicalScalar(value: JsonLike): string | undefined {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return canonicalNumber(value);
  if (typeof value === 'string') return canonicalString(value);
  return undefined;
}

function canonicalArray(value: readonly JsonLike[]): string {
  return `[${value.map(row => canonicalRfc8785Json(row)).join(',')}]`;
}

function canonicalObject(value: { [key: string]: JsonLike }): string {
  const entries = Object.entries(value)
    .sort(([left], [right]) => compareUtf16CodeUnits(left, right))
    .map(([key, item]) => `${canonicalString(key)}:${canonicalRfc8785Json(item)}`);
  return `{${entries.join(',')}}`;
}

/** Serialize one already-validated JSON value using RFC 8785. Per RFC 8785
 *  §3.2.3 object keys order by UTF-16 code units; all other ordering in the
 *  arena implementation uses UTF-8 byte order. */
export function canonicalRfc8785Json(value: JsonLike): string {
  const scalar = canonicalScalar(value);
  if (scalar !== undefined) return scalar;
  if (Array.isArray(value)) return canonicalArray(value);
  if (!isJsonObject(value)) throw new TypeError('RFC 8785 input must be a JSON value');
  return canonicalObject(value);
}

/** `arena-` plus the first sixteen lowercase hex characters of SHA-256 over
 *  the RFC 8785 semantic manifest. The manifest schema has no timestamps or
 *  machine-local source paths, so no additional exclusion pass is needed. */
export function arenaExperimentId(manifest: ArenaExperimentManifest): string {
  const canonical = canonicalRfc8785Json(manifest as unknown as JsonLike);
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `arena-${digest.slice(0, 16)}`;
}

export function isArenaExperimentId(value: string): boolean {
  if (!value.startsWith('arena-')) return false;
  const suffix = value.slice('arena-'.length);
  return suffix.length === 16 && charsOk(suffix, HEX);
}
