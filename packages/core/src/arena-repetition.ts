/** arena-repetition — BRO-70.3's deterministic three-arm repetition protocol.
 *
 *  The planner is pure and setup-time deterministic. It does not inspect
 *  results, mutate a frozen manifest, resolve adapters, or execute processes.
 *  Its output is the record a runner must preserve: every block groups the
 *  three arm-specific cells for one arm-neutral tuple and repeat, in an order
 *  derived only from the frozen seed and semantic block/repeat identity.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ARENA_ARMS,
  ARENA_RANDOMIZATION_ALGORITHM,
  ARENA_TERMINAL_CLASSES,
  type ArenaArm,
  type ArenaExperimentManifest,
  type ArenaIssue,
  type ArenaNetworkPolicy,
  type ArenaTerminalClass,
  arenaExperimentId,
  canonicalRfc8785Json,
  isArenaExperimentId,
  isArenaSlug,
  parseArenaExperimentManifest,
} from './arena-manifest.ts';
import { isSha256 } from './artifact-context.ts';
import { comparePathBytes } from './tree-manifest.ts';
import { wellFormedString } from './well-formed.ts';

export const ARENA_REPETITION_SCHEMA_VERSION = 1;
/** Planning is intentionally materialized, so the input matrix needs one
 *  explicit resource bound. 100k attempts is far beyond v1 arena scale while
 *  still preventing an accidental cross-product from exhausting the host. */
export const ARENA_REPETITION_MAX_RUNS = 100_000;
export type ArenaRepetitionErrorCode = 'arena.repetition_invalid';

export class ArenaRepetitionError extends Error {
  readonly code: ArenaRepetitionErrorCode;
  readonly issues: readonly ArenaIssue[];

  constructor(code: ArenaRepetitionErrorCode, message: string, issues: readonly ArenaIssue[]) {
    super(message);
    this.name = 'ArenaRepetitionError';
    this.code = code;
    this.issues = Object.freeze([...issues]);
  }
}

function repetitionIssue(path: string, message: string): ArenaIssue {
  return { path, message };
}

function compareIssues(left: ArenaIssue, right: ArenaIssue): number {
  const path = comparePathBytes(left.path, right.path);
  return path !== 0 ? path : comparePathBytes(left.message, right.message);
}

function zodIssues(error: z.ZodError): ArenaIssue[] {
  return error.issues
    .map(row => repetitionIssue(row.path.map(part => String(part)).join('.'), row.message))
    .sort(compareIssues);
}

function invalidRepetition(issues: readonly ArenaIssue[]): never {
  const first = issues.at(0);
  throw new ArenaRepetitionError(
    'arena.repetition_invalid',
    `arena repetition input is invalid: ${first?.path ?? ''} ${first?.message ?? ''}`.trim(),
    issues
  );
}

function isLowerHex(char: string): boolean {
  return (char >= '0' && char <= '9') || (char >= 'a' && char <= 'f');
}

function isFullCommitSha(value: string): boolean {
  return [40, 64].includes(value.length) && [...value].every(isLowerHex);
}

const slugSchema = z
  .string()
  .refine(isArenaSlug, 'must be lowercase letters, digits, and hyphens, starting alphanumeric');
const nonEmptyTextSchema = z
  .string()
  .refine(
    value => value.length > 0 && wellFormedString(value),
    'must be a non-empty well-formed string'
  );

/** The task facts the runner can know only after reading the frozen corpus.
 *  `taskSha256` is the content hash of the byte-identical task package used
 *  in run-spec input; it is run evidence, not part of the cell tuple. BRO-20
 *  owns task-id grammar, so this protocol requires only well-formed identity. */
export const arenaRepetitionTaskSchema = z.strictObject({
  taskId: nonEmptyTextSchema,
  revision: z.string().refine(isFullCommitSha, 'must be a pinned full lowercase commit SHA'),
  taskSha256: z.string().refine(isSha256, 'must be lowercase sha256 hex'),
});

export type ArenaRepetitionTask = z.infer<typeof arenaRepetitionTaskSchema>;

const repetitionTasksSchema = z.array(arenaRepetitionTaskSchema).min(1);

/** The arm-neutral tuple whose three arm-specific cells form one block. */
export interface ArenaBlockKey {
  taskId: string;
  revision: string;
  adapterImplementation: string;
  modelPin: string;
  hostImage: string;
  networkPolicy: ArenaNetworkPolicy;
  environmentClass: string;
}

/** BRO-70's exact cell tuple: the block key plus arm. */
export interface ArenaCellKey extends ArenaBlockKey {
  arm: ArenaArm;
}

export interface ArenaPlannedCell {
  cellId: string;
  key: ArenaCellKey;
  adapterEnvironment: string;
  adapterKind: string;
  adapterArtifactSha256: string;
}

export interface ArenaPlannedRun {
  schemaVersion: typeof ARENA_REPETITION_SCHEMA_VERSION;
  runId: string;
  blockId: string;
  cellId: string;
  repeat: number;
  arm: ArenaArm;
  /** zero-based position inside the recorded randomized block order. */
  orderIndex: number;
  /** zero-based position in the deterministic sequential schedule. */
  sequenceIndex: number;
  taskId: string;
  revision: string;
  taskSha256: string;
  adapterEnvironment: string;
  adapterImplementation: string;
  adapterArtifactSha256: string;
  adapterKind: string;
  modelPin: string;
  hostImage: string;
  networkPolicy: ArenaNetworkPolicy;
  environmentClass: string;
}

export interface ArenaPlannedBlock {
  blockId: string;
  key: ArenaBlockKey;
  repeat: number;
  armOrder: ArenaArm[];
  runs: ArenaPlannedRun[];
}

export interface ArenaRepetitionPlan {
  schemaVersion: typeof ARENA_REPETITION_SCHEMA_VERSION;
  experimentId: string;
  repetitionsPerCell: number;
  randomization: ArenaExperimentManifest['randomization'];
  /** v1 has no frozen identical-resource parallel declaration, so blocks
   *  always execute sequentially. */
  execution: 'sequential';
  cells: ArenaPlannedCell[];
  blocks: ArenaPlannedBlock[];
  runs: ArenaPlannedRun[];
}

export interface ArenaRepetitionPlanInput {
  manifest: unknown;
  tasks: unknown;
  expectedExperimentId?: string;
}

type ManifestEnvironment = ArenaExperimentManifest['agentEnvironments'][number];
type CanonicalJson = Parameters<typeof canonicalRfc8785Json>[0];

function sha256Canonical(semantic: CanonicalJson): string {
  return createHash('sha256').update(canonicalRfc8785Json(semantic), 'utf8').digest('hex');
}

function contentId(prefix: string, semantic: CanonicalJson): string {
  // Experiment ids are the one externally specified truncated id. Internal
  // cell/block/run ids have no truncation license in BRO-70, so they carry
  // the full digest rather than accepting even a theoretical aliasing risk.
  return `${prefix}-${sha256Canonical(semantic)}`;
}

function canonicalBlockKey(key: ArenaBlockKey): CanonicalJson {
  return {
    shape: 'arena-block-key-v1',
    taskId: key.taskId,
    revision: key.revision,
    adapterImplementation: key.adapterImplementation,
    modelPin: key.modelPin,
    hostImage: key.hostImage,
    networkPolicy: {
      mode: key.networkPolicy.mode,
      enforcement: key.networkPolicy.enforcement,
      allowlist: [...key.networkPolicy.allowlist],
    },
    environmentClass: key.environmentClass,
  };
}

function canonicalCellKey(key: ArenaCellKey): CanonicalJson {
  return {
    shape: 'arena-cell-v1',
    block: canonicalBlockKey(key),
    arm: key.arm,
  };
}

function blockKey(
  task: ArenaRepetitionTask,
  environment: ManifestEnvironment,
  manifest: ArenaExperimentManifest
): ArenaBlockKey {
  return {
    taskId: task.taskId,
    revision: task.revision,
    adapterImplementation: environment.adapterImplementation,
    modelPin: environment.modelPin,
    hostImage: manifest.hostImage,
    networkPolicy: manifest.networkPolicy,
    environmentClass: manifest.environmentClass,
  };
}

interface BlockContext {
  task: ArenaRepetitionTask;
  environment: ManifestEnvironment;
  key: ArenaBlockKey;
  canonical: string;
}

function blockContexts(
  manifest: ArenaExperimentManifest,
  tasks: readonly ArenaRepetitionTask[]
): BlockContext[] {
  const contexts = tasks.flatMap(task =>
    manifest.agentEnvironments.map(environment => {
      const key = blockKey(task, environment, manifest);
      const canonical = canonicalRfc8785Json(canonicalBlockKey(key));
      return { task, environment, key, canonical };
    })
  );
  return contexts.sort((left, right) => comparePathBytes(left.canonical, right.canonical));
}

function duplicateStrings(values: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([value]) => value)
    .sort(comparePathBytes);
}

function duplicateCanonicalBlocks(contexts: readonly BlockContext[]): string[] {
  return duplicateStrings(contexts.map(context => context.canonical));
}

function duplicateTaskIds(tasks: readonly ArenaRepetitionTask[]): string[] {
  const keys = tasks.map(task => `${task.taskId}\0${task.revision}`);
  const displayByKey = new Map(
    tasks.map(task => [`${task.taskId}\0${task.revision}`, `${task.taskId}@${task.revision}`])
  );
  return duplicateStrings(keys)
    .map(key => displayByKey.get(key) ?? key)
    .sort(comparePathBytes);
}

function validateTaskSet(tasks: readonly ArenaRepetitionTask[]): void {
  const duplicates = duplicateTaskIds(tasks).map(id =>
    repetitionIssue('tasks', `duplicate pinned task ${id}`)
  );
  if (duplicates.length > 0) invalidRepetition(duplicates);
}

function validateBlockSet(contexts: readonly BlockContext[]): void {
  const duplicates = duplicateCanonicalBlocks(contexts).map(() =>
    repetitionIssue(
      'agentEnvironments',
      'two task/environment pairs produce the same arm-neutral tuple; cells must not be pooled'
    )
  );
  if (duplicates.length > 0) invalidRepetition(duplicates);
}

function parseTasks(value: unknown): ArenaRepetitionTask[] {
  const parsed = repetitionTasksSchema.safeParse(value);
  if (!parsed.success) invalidRepetition(zodIssues(parsed.error));
  validateTaskSet(parsed.data);
  return parsed.data;
}

function cellKeyFor(context: BlockContext, arm: ArenaArm): ArenaCellKey {
  return { ...context.key, arm };
}

function cellIdFor(context: BlockContext, arm: ArenaArm): string {
  return contentId('cell', canonicalCellKey(cellKeyFor(context, arm)));
}

/** Exact `sha256-arm-order-v1`: for every arm, hash the RFC 8785 canonical
 *  object `{shape,algorithm,seed,block,repeat,arm}` with SHA-256; sort arms by
 *  the UTF-8 bytes of that hex digest, with the fixed arm spelling as the
 *  only tie-break. The digest is an ordering key, never secret or randomness
 *  invented at inspection time. */
export function arenaRandomizedArmOrder(input: {
  seed: ArenaExperimentManifest['seed'];
  blockKey: ArenaBlockKey;
  repeat: number;
}): ArenaArm[] {
  const ranked = ARENA_ARMS.map(arm => {
    const semantic = {
      shape: 'arena-arm-order-v1',
      algorithm: ARENA_RANDOMIZATION_ALGORITHM,
      seed: input.seed,
      block: canonicalBlockKey(input.blockKey),
      repeat: input.repeat,
      arm,
    };
    return { arm, digest: sha256Canonical(semantic) };
  });
  return ranked
    .sort(
      (left, right) =>
        comparePathBytes(left.digest, right.digest) || comparePathBytes(left.arm, right.arm)
    )
    .map(row => row.arm);
}

function plannedCell(context: BlockContext, arm: ArenaArm): ArenaPlannedCell {
  return {
    cellId: cellIdFor(context, arm),
    key: cellKeyFor(context, arm),
    adapterEnvironment: context.environment.id,
    adapterKind: context.environment.adapterKind,
    adapterArtifactSha256: context.environment.adapter.sha256,
  };
}

function plannedCells(contexts: readonly BlockContext[]): ArenaPlannedCell[] {
  return contexts
    .flatMap(context => ARENA_ARMS.map(arm => plannedCell(context, arm)))
    .sort((left, right) =>
      comparePathBytes(
        canonicalRfc8785Json(canonicalCellKey(left.key)),
        canonicalRfc8785Json(canonicalCellKey(right.key))
      )
    );
}

function plannedRun(input: {
  experimentId: string;
  context: BlockContext;
  blockId: string;
  repeat: number;
  arm: ArenaArm;
  orderIndex: number;
  sequenceIndex: number;
}): ArenaPlannedRun {
  const { context } = input;
  const cellId = cellIdFor(context, input.arm);
  const runSemantic = {
    shape: 'arena-run-v1',
    experimentId: input.experimentId,
    cellId,
    repeat: input.repeat,
    taskSha256: context.task.taskSha256,
  };
  return {
    schemaVersion: ARENA_REPETITION_SCHEMA_VERSION,
    runId: contentId('run', runSemantic),
    blockId: input.blockId,
    cellId,
    repeat: input.repeat,
    arm: input.arm,
    orderIndex: input.orderIndex,
    sequenceIndex: input.sequenceIndex,
    taskId: context.task.taskId,
    revision: context.task.revision,
    taskSha256: context.task.taskSha256,
    adapterEnvironment: context.environment.id,
    adapterImplementation: context.environment.adapterImplementation,
    adapterArtifactSha256: context.environment.adapter.sha256,
    adapterKind: context.environment.adapterKind,
    modelPin: context.environment.modelPin,
    hostImage: context.key.hostImage,
    networkPolicy: context.key.networkPolicy,
    environmentClass: context.key.environmentClass,
  };
}

function validatePlannedRunCount(
  manifest: ArenaExperimentManifest,
  tasks: readonly ArenaRepetitionTask[]
): void {
  const count =
    tasks.length *
    manifest.agentEnvironments.length *
    manifest.repetitionsPerCell *
    ARENA_ARMS.length;
  if (count > ARENA_REPETITION_MAX_RUNS) {
    invalidRepetition([
      repetitionIssue(
        'tasks',
        `planned matrix has ${count} attempts, exceeding the explicit ${ARENA_REPETITION_MAX_RUNS} attempt resource bound`
      ),
    ]);
  }
}

function plannedBlock(input: {
  manifest: ArenaExperimentManifest;
  experimentId: string;
  context: BlockContext;
  repeat: number;
  sequenceOffset: number;
}): ArenaPlannedBlock {
  const blockSemantic = {
    shape: 'arena-block-v1',
    experimentId: input.experimentId,
    block: canonicalBlockKey(input.context.key),
    repeat: input.repeat,
  };
  const blockId = contentId('block', blockSemantic);
  const armOrder = arenaRandomizedArmOrder({
    seed: input.manifest.seed,
    blockKey: input.context.key,
    repeat: input.repeat,
  });
  const runs = armOrder.map((arm, orderIndex) =>
    plannedRun({
      experimentId: input.experimentId,
      context: input.context,
      blockId,
      repeat: input.repeat,
      arm,
      orderIndex,
      sequenceIndex: input.sequenceOffset + orderIndex,
    })
  );
  return { blockId, key: input.context.key, repeat: input.repeat, armOrder, runs };
}

function parsePlanManifest(value: unknown): ArenaExperimentManifest {
  try {
    return parseArenaExperimentManifest(value);
  } catch (err) {
    invalidRepetition([repetitionIssue('manifest', (err as Error).message)]);
  }
}

function experimentIdMismatch(expected: string, experimentId: string): boolean {
  return !isArenaExperimentId(expected) || expected !== experimentId;
}

function planExperimentId(manifest: ArenaExperimentManifest, expected: string | undefined): string {
  const experimentId = arenaExperimentId(manifest);
  if (expected !== undefined && experimentIdMismatch(expected, experimentId)) {
    invalidRepetition([
      repetitionIssue(
        'expectedExperimentId',
        `must equal the semantic manifest id ${experimentId}`
      ),
    ]);
  }
  return experimentId;
}

/** Construct the complete planned repetition matrix. Cross-block ordering is
 *  canonical UTF-8 byte order of each arm-neutral tuple; within each block
 *  the arm order is the recorded seeded permutation. Input row order cannot
 *  change the schedule, and recomputation never depends on inspection. */
export function planArenaRepetitions(input: ArenaRepetitionPlanInput): ArenaRepetitionPlan {
  const manifest = parsePlanManifest(input.manifest);
  const tasks = parseTasks(input.tasks);
  const experimentId = planExperimentId(manifest, input.expectedExperimentId);
  validatePlannedRunCount(manifest, tasks);
  const contexts = blockContexts(manifest, tasks);
  validateBlockSet(contexts);
  const blocks: ArenaPlannedBlock[] = [];
  let sequenceOffset = 0;
  for (const context of contexts) {
    for (let repeat = 1; repeat <= manifest.repetitionsPerCell; repeat += 1) {
      const block = plannedBlock({ manifest, experimentId, context, repeat, sequenceOffset });
      blocks.push(block);
      sequenceOffset += block.runs.length;
    }
  }
  return {
    schemaVersion: ARENA_REPETITION_SCHEMA_VERSION,
    experimentId,
    repetitionsPerCell: manifest.repetitionsPerCell,
    randomization: manifest.randomization,
    execution: 'sequential',
    cells: plannedCells(contexts),
    blocks,
    runs: blocks.flatMap(block => block.runs),
  };
}

export const arenaRunObservationSchema = z.discriminatedUnion('state', [
  z.strictObject({ runId: slugSchema, state: z.literal('absent') }),
  z.strictObject({ runId: slugSchema, state: z.literal('started') }),
  z.strictObject({
    runId: slugSchema,
    state: z.literal('terminal'),
    terminalClass: z.enum(ARENA_TERMINAL_CLASSES),
  }),
]);

export type ArenaRunObservation = z.infer<typeof arenaRunObservationSchema>;

export type ArenaReconciliationAction =
  'start' | 'retain-terminal' | 'mark-interrupted-infrastructure-error';

export interface ArenaReconciliationRow {
  run: ArenaPlannedRun;
  action: ArenaReconciliationAction;
  terminalClass?: ArenaTerminalClass;
}

export interface ArenaRepetitionReconciliation {
  rows: ArenaReconciliationRow[];
  /** observations not named by the deterministic plan are retained evidence;
   *  they are never silently deleted or folded into a cell. */
  unplannedRunIds: string[];
}

function parseObservations(value: unknown): ArenaRunObservation[] {
  const parsed = z.array(arenaRunObservationSchema).safeParse(value);
  if (!parsed.success) invalidRepetition(zodIssues(parsed.error));
  const issues = duplicateStrings(parsed.data.map(row => row.runId)).map(runId =>
    repetitionIssue('observations', `duplicate observation for ${runId}`)
  );
  if (issues.length > 0) invalidRepetition(issues);
  return parsed.data;
}

type ReconciliationHandler = (
  run: ArenaPlannedRun,
  observation: ArenaRunObservation | undefined
) => ArenaReconciliationRow;

const RECONCILIATION_HANDLERS: ReadonlyMap<ArenaRunObservation['state'], ReconciliationHandler> =
  new Map<ArenaRunObservation['state'], ReconciliationHandler>([
    ['absent', run => ({ run, action: 'start' })],
    ['started', run => ({ run, action: 'mark-interrupted-infrastructure-error' })],
    [
      'terminal',
      (run, observation) => ({
        run,
        action: 'retain-terminal',
        terminalClass: (observation as Extract<ArenaRunObservation, { state: 'terminal' }>)
          .terminalClass,
      }),
    ],
  ]);

function reconciliationHandler(state: ArenaRunObservation['state']): ReconciliationHandler {
  const handler = RECONCILIATION_HANDLERS.get(state);
  if (handler === undefined)
    throw new TypeError('arena reconciliation dispatch table is incomplete');
  return handler;
}

function reconcileOne(
  run: ArenaPlannedRun,
  observation: ArenaRunObservation | undefined
): ArenaReconciliationRow {
  return reconciliationHandler(observation?.state ?? 'absent')(run, observation);
}

/** Reconcile planned attempts with append-only run evidence. Missing evidence
 *  is the only startable state: once adapter start was ledgered, a crash is
 *  interrupted infrastructure evidence rather than a silent rerun. Terminal
 *  rows are retained exactly once, so rerunning `arena run` cannot duplicate
 *  completed attempts. This pure function grants no lease and performs no
 *  filesystem mutation: the executor must serialize its claim with the
 *  adapter-start ledger write before invoking an adapter. */
export function reconcileArenaRepetitionPlan(
  plan: ArenaRepetitionPlan,
  observationsInput: unknown
): ArenaRepetitionReconciliation {
  const observations = parseObservations(observationsInput);
  const byRunId = new Map(observations.map(row => [row.runId, row]));
  const plannedIds = new Set(plan.runs.map(row => row.runId));
  return {
    rows: plan.runs.map(run => reconcileOne(run, byRunId.get(run.runId))),
    unplannedRunIds: observations
      .map(row => row.runId)
      .filter(runId => !plannedIds.has(runId))
      .sort(comparePathBytes),
  };
}
