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

/** Join only on runId. Missing evidence remains null; no source is allowed
 * to turn an unavailable measurement into a zero. */
export function collectRunLedger(input: CollectionInput): RunLedger {
  const { ledger, journal, otel, git, github } = input;
  for (const evidence of [journal, otel, git, github]) {
    if (evidence !== undefined && evidence.runId !== ledger.runId) {
      throw new Error(`benchmark evidence runId mismatch: expected ${ledger.runId}`);
    }
  }
  return runLedgerSchema.parse({
    ...ledger,
    controlPlaneCalls: retain(journal?.controlPlaneCalls, ledger.controlPlaneCalls),
    actRounds: retain(otel?.actRounds ?? journal?.actRounds, ledger.actRounds),
    toolCalls: retain(otel?.toolCalls ?? journal?.toolCalls, ledger.toolCalls),
    contextPeakTokens: retain(otel?.contextPeakTokens, ledger.contextPeakTokens),
    tokens: {
      input: retain(otel?.input, ledger.tokens.input),
      output: retain(otel?.output, ledger.tokens.output),
      cacheRead: retain(otel?.cacheRead, ledger.tokens.cacheRead),
      cacheWrite: retain(otel?.cacheWrite, ledger.tokens.cacheWrite),
    },
    costUsd: otel?.costUsd === undefined ? ledger.costUsd : otel.costUsd,
    duplicateWorkCount: retain(git?.duplicateWorkCount, ledger.duplicateWorkCount),
    abandonedWorkCount: retain(git?.abandonedWorkCount, ledger.abandonedWorkCount),
    mergedFindingsWithoutFollowup: retain(
      github?.mergedFindingsWithoutFollowup,
      ledger.mergedFindingsWithoutFollowup
    ),
    identities: {
      ...ledger.identities,
      branch: retain(git?.branch, ledger.identities.branch),
      headSha: retain(git?.headSha, ledger.identities.headSha),
      prNumber: retain(github?.prNumber, ledger.identities.prNumber),
    },
  });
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

/** The existing --record seam accepts only measured numeric metrics. Fail
 * loudly instead of making an incomplete row look like a zero. */
export function toPairedResult(ledger: RunLedger): PairedResultRow {
  const missing = requiredMetrics.filter(key => ledger[key] === null);
  const tokenMissing = (Object.keys(ledger.tokens) as Array<keyof RunLedger['tokens']>).filter(
    key => ledger.tokens[key] === null
  );
  if (missing.length > 0 || tokenMissing.length > 0) {
    throw new Error(
      `benchmark row ${ledger.runId} has unknown metrics: ${[...missing, ...tokenMissing.map(k => `tokens.${k}`)].join(', ')}`
    );
  }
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
