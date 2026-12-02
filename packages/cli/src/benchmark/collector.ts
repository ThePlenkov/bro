import { type RunLedger, runLedgerSchema } from './run-ledger.ts';

export interface PairedResultRow {
  taskId: string;
  revision: string;
  runId: string;
  variant: RunLedger['variant'];
  model: string;
  startedAt: string;
  finishedAt: string;
  timeToGreenMs: number;
  humanInterventions: number;
  controlPlaneCalls: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  duplicateWorkCount: number;
  abandonedWorkCount: number;
  mergedFindingsWithoutFollowup: number;
  costUsd: number | null;
  contextPeakTokens: number;
  toolCalls: number;
  actRounds: number;
  wallMs: number;
  repeat: number;
  outcome: RunLedger['outcome'];
  notes?: string;
}

export interface JournalEvidence {
  runId: string;
  controlPlaneCalls?: number;
  actRounds?: number;
  toolCalls?: number;
}

export interface OtelEvidence {
  runId: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  contextPeakTokens?: number;
  toolCalls?: number;
  actRounds?: number;
  costUsd?: number | null;
}

export interface GitEvidence {
  runId: string;
  duplicateWorkCount?: number;
  abandonedWorkCount?: number;
  headSha?: string;
  branch?: string;
}

export interface GithubEvidence {
  runId: string;
  prNumber?: number;
  mergedFindingsWithoutFollowup?: number;
}

export interface CollectionInput {
  ledger: RunLedger;
  journal?: JournalEvidence;
  otel?: OtelEvidence;
  git?: GitEvidence;
  github?: GithubEvidence;
}

function retain<T>(value: T | undefined, fallback: T | null): T | null {
  return value === undefined ? fallback : value;
}

function retainInteger(value: number | undefined, fallback: number | null): number | null {
  if (value === undefined) {
    return fallback;
  }
  return Number.isInteger(value) ? value : null;
}

function assertSameRun(ledger: RunLedger, evidence: { runId: string } | undefined): void {
  if (evidence !== undefined && evidence.runId !== ledger.runId) {
    throw new Error(`benchmark evidence runId mismatch: expected ${ledger.runId}`);
  }
}

function mergeTokens(ledger: RunLedger, otel: OtelEvidence | undefined): RunLedger['tokens'] {
  return {
    input: retain(otel?.input, ledger.tokens.input),
    output: retain(otel?.output, ledger.tokens.output),
    cacheRead: retain(otel?.cacheRead, ledger.tokens.cacheRead),
    cacheWrite: retain(otel?.cacheWrite, ledger.tokens.cacheWrite),
  };
}

function mergeIdentities(
  ledger: RunLedger,
  git: GitEvidence | undefined,
  github: GithubEvidence | undefined
): RunLedger['identities'] {
  return {
    ...ledger.identities,
    branch: retain(git?.branch, ledger.identities.branch),
    headSha: retain(git?.headSha, ledger.identities.headSha),
    prNumber: retain(github?.prNumber, ledger.identities.prNumber),
  };
}

function mergeJournalMetrics(
  ledger: RunLedger,
  journal: JournalEvidence | undefined,
  otel: OtelEvidence | undefined
): Pick<RunLedger, 'controlPlaneCalls' | 'actRounds' | 'toolCalls' | 'contextPeakTokens'> {
  return {
    controlPlaneCalls: retainInteger(journal?.controlPlaneCalls, ledger.controlPlaneCalls),
    actRounds: retainInteger(otel?.actRounds ?? journal?.actRounds, ledger.actRounds),
    toolCalls: retainInteger(otel?.toolCalls ?? journal?.toolCalls, ledger.toolCalls),
    contextPeakTokens: retainInteger(otel?.contextPeakTokens, ledger.contextPeakTokens),
  };
}

function mergeUsage(
  ledger: RunLedger,
  otel: OtelEvidence | undefined
): Pick<RunLedger, 'tokens' | 'costUsd'> {
  return {
    tokens: mergeTokens(ledger, otel),
    costUsd: otel?.costUsd === undefined ? ledger.costUsd : otel.costUsd,
  };
}

function mergeRepositoryMetrics(
  ledger: RunLedger,
  git: GitEvidence | undefined
): Pick<RunLedger, 'duplicateWorkCount' | 'abandonedWorkCount'> {
  return {
    duplicateWorkCount: retain(git?.duplicateWorkCount, ledger.duplicateWorkCount),
    abandonedWorkCount: retain(git?.abandonedWorkCount, ledger.abandonedWorkCount),
  };
}

function mergeGithubMetrics(
  ledger: RunLedger,
  github: GithubEvidence | undefined
): Pick<RunLedger, 'mergedFindingsWithoutFollowup'> {
  return {
    mergedFindingsWithoutFollowup: retain(
      github?.mergedFindingsWithoutFollowup,
      ledger.mergedFindingsWithoutFollowup
    ),
  };
}

function mergeEvidence(input: CollectionInput): RunLedger {
  const { ledger, journal, otel, git, github } = input;
  return {
    ...ledger,
    ...mergeJournalMetrics(ledger, journal, otel),
    ...mergeUsage(ledger, otel),
    ...mergeRepositoryMetrics(ledger, git),
    ...mergeGithubMetrics(ledger, github),
    identities: mergeIdentities(ledger, git, github),
  };
}

/** Join only on runId. Missing evidence remains null; no source is allowed
 * to turn an unavailable measurement into a zero. */
export function collectRunLedger(input: CollectionInput): RunLedger {
  const { ledger, journal, otel, git, github } = input;
  [journal, otel, git, github].forEach(evidence => assertSameRun(ledger, evidence));
  return runLedgerSchema.parse(mergeEvidence(input));
}

const requiredMetrics = [
  'timeToGreenMs',
  'humanInterventions',
  'controlPlaneCalls',
  'toolCalls',
  'actRounds',
  'contextPeakTokens',
  'duplicateWorkCount',
  'abandonedWorkCount',
  'mergedFindingsWithoutFollowup',
] as const;

function unknownMetrics(ledger: RunLedger): string[] {
  const metrics = requiredMetrics.filter(key => ledger[key] === null);
  const tokens = Object.entries(ledger.tokens)
    .filter(([, value]) => value === null)
    .map(([key]) => `tokens.${key}`);
  return [...metrics, ...tokens];
}

function assertComplete(ledger: RunLedger): void {
  const missing = unknownMetrics(ledger);
  if (missing.length > 0) {
    throw new Error(`benchmark row ${ledger.runId} has unknown metrics: ${missing.join(', ')}`);
  }
}

/** The existing --record seam accepts only measured numeric metrics. Fail
 * loudly instead of making an incomplete row look like a zero. */
export function toPairedResult(ledger: RunLedger): PairedResultRow {
  assertComplete(ledger);
  return {
    taskId: ledger.taskId,
    revision: ledger.revision,
    runId: ledger.runId,
    variant: ledger.variant,
    model: ledger.model,
    startedAt: ledger.startedAt,
    finishedAt: ledger.finishedAt,
    timeToGreenMs: ledger.timeToGreenMs as number,
    humanInterventions: ledger.humanInterventions as number,
    controlPlaneCalls: ledger.controlPlaneCalls as number,
    tokens: {
      input: ledger.tokens.input as number,
      output: ledger.tokens.output as number,
      cacheRead: ledger.tokens.cacheRead as number,
      cacheWrite: ledger.tokens.cacheWrite as number,
    },
    duplicateWorkCount: ledger.duplicateWorkCount as number,
    abandonedWorkCount: ledger.abandonedWorkCount as number,
    mergedFindingsWithoutFollowup: ledger.mergedFindingsWithoutFollowup as number,
    costUsd: ledger.costUsd,
    contextPeakTokens: ledger.contextPeakTokens as number,
    toolCalls: ledger.toolCalls as number,
    actRounds: ledger.actRounds as number,
    wallMs: ledger.elapsedMs,
    repeat: ledger.repeat,
    outcome: ledger.outcome,
    notes: ledger.notes.length === 0 ? undefined : ledger.notes.join('; '),
  };
}
