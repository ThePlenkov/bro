import { z } from 'zod';

export const RUN_LEDGER_VERSION = 1;

const nonNegative = z.number().int().min(0);
const nullableNonNegative = nonNegative.nullable();

const runIdentity = {
  schemaVersion: z.literal(RUN_LEDGER_VERSION),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  revision: z.string().min(1),
  variant: z.enum(['bare', 'bro', 'native']),
  repeat: z.number().int().min(1),
  model: z.string().min(1),
  toolVersion: z.string().min(1),
  checkout: z.object({ path: z.string().min(1), revision: z.string().min(1) }),
  startedAt: z.string().datetime({ offset: true }),
  finishedAt: z.string().datetime({ offset: true }),
};

const runMetrics = {
  elapsedMs: nonNegative,
  timeToGreenMs: nullableNonNegative,
  humanInterventions: nullableNonNegative,
  controlPlaneCalls: nullableNonNegative,
  tokens: z.object({
    input: nullableNonNegative,
    output: nullableNonNegative,
    cacheRead: nullableNonNegative,
    cacheWrite: nullableNonNegative,
  }),
  toolCalls: nullableNonNegative,
  actRounds: nullableNonNegative,
  contextPeakTokens: nullableNonNegative,
  duplicateWorkCount: nullableNonNegative,
  abandonedWorkCount: nullableNonNegative,
  mergedFindingsWithoutFollowup: nullableNonNegative,
  costUsd: z.number().min(0).finite().nullable(),
};

const runEvents = {
  outcome: z.enum(['pass', 'fail', 'partial']),
  commands: z.array(
    z.object({
      name: z.string().min(1),
      startedAt: z.string().datetime({ offset: true }),
      finishedAt: z.string().datetime({ offset: true }),
      exitCode: z.number().int().nullable(),
    })
  ),
  interventions: z.array(
    z.object({
      at: z.string().datetime({ offset: true }),
      reason: z.string().min(1),
    })
  ),
  identities: z.object({
    sessionId: z.string().min(1).nullable(),
    beadId: z.string().min(1).nullable(),
    branch: z.string().min(1).nullable(),
    prNumber: z.number().int().positive().nullable(),
    headSha: z.string().min(1).nullable(),
  }),
  notes: z.array(z.string()),
};

export const runLedgerSchema = z.object({
  ...runIdentity,
  ...runMetrics,
  ...runEvents,
});

export type RunLedger = z.infer<typeof runLedgerSchema>;
export type NullableMetrics = Pick<
  RunLedger,
  | 'timeToGreenMs'
  | 'humanInterventions'
  | 'controlPlaneCalls'
  | 'toolCalls'
  | 'actRounds'
  | 'contextPeakTokens'
  | 'duplicateWorkCount'
  | 'abandonedWorkCount'
  | 'mergedFindingsWithoutFollowup'
  | 'costUsd'
>;

export function parseRunLedger(value: unknown): RunLedger {
  return runLedgerSchema.parse(value);
}
