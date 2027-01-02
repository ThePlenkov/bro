/** arena-executor-score — terminal score shaping helpers for the executor. */
import type { ArenaAdapterInvocationResult } from './arena-adapter.ts';
import { type ArenaRunScore, scoreArenaRunEvidence } from './arena-scoring.ts';

export function noncompletionScore(
  status: 'aborted' | 'infrastructure_error' | 'timeout'
): ArenaRunScore {
  return scoreArenaRunEvidence({ adapterTerminalStatus: status });
}

export function verificationFailureScore(
  issues: readonly { path: string; message: string }[]
): ArenaRunScore {
  return {
    terminalClass: 'verification_infrastructure_error',
    outcome: null,
    validRepetition: false,
    verificationGrounded: false,
    grounding: 'none',
    issues: Object.freeze([...issues]),
  };
}

function executionErrorIssues(error: unknown): { path: string; message: string }[] {
  const rows = (error as { issues?: readonly { path: string; message: string }[] }).issues;
  if (rows !== undefined && rows.length > 0) return rows.map(row => ({ ...row }));
  return [{ path: 'executor', message: (error as Error).message }];
}

export function scoreExecutionFailure(input: { aborted: boolean; error: unknown }): ArenaRunScore {
  if (input.aborted) return noncompletionScore('aborted');
  return {
    terminalClass: 'infrastructure_error',
    outcome: null,
    validRepetition: false,
    verificationGrounded: false,
    grounding: 'none',
    issues: Object.freeze(executionErrorIssues(input.error)),
  };
}

export function terminalFields(input: {
  finishedAt: string;
  score: ArenaRunScore;
  adapter?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    finishedAt: input.finishedAt,
    terminalClass: input.score.terminalClass,
    outcome: input.score.outcome,
    validRepetition: input.score.validRepetition,
    verificationGrounded: input.score.verificationGrounded,
    grounding: input.score.grounding,
    scoringIssues: input.score.issues,
    ...(input.adapter === undefined ? {} : { adapter: input.adapter }),
  };
}

export function adapterEvidence(invocation: ArenaAdapterInvocationResult): Record<string, unknown> {
  const metadataSuspect =
    invocation.secretScan.exposedNames.length > 0 || invocation.secretScan.issues.length > 0;
  return {
    exitCode: invocation.exitCode,
    timedOut: invocation.timedOut,
    externallyAborted: invocation.aborted,
    terminalStatus: invocation.inspection.result?.terminalStatus ?? null,
    // These adapter-controlled strings are exportable ledger fields. Once
    // credential scanning proves exposure — or cannot prove a clean scan —
    // they are evidence references, not safe values to propagate.
    observedModel: metadataSuspect ? null : (invocation.inspection.result?.observedModel ?? null),
    sessionId: metadataSuspect ? null : (invocation.inspection.result?.sessionId ?? null),
    adapterMetadataRedacted: metadataSuspect,
    inspectionIssues: invocation.inspection.issues,
    exposedSecretNames: invocation.secretScan.exposedNames,
  };
}

export function adapterCopyFailureIssues(error: unknown): { path: string; message: string }[] {
  return [
    {
      path: 'sidecars.adapter',
      message: `adapter evidence could not be copied intact: ${(error as Error).message}`,
    },
  ];
}

export function appendScoreIssues(
  score: ArenaRunScore,
  issues: readonly { path: string; message: string }[]
): ArenaRunScore {
  return issues.length === 0
    ? score
    : { ...score, issues: Object.freeze([...score.issues, ...issues]) };
}

export function infrastructureScore(score: ArenaRunScore): ArenaRunScore {
  if (score.terminalClass !== 'completed') return score;
  return {
    terminalClass: 'infrastructure_error',
    outcome: null,
    validRepetition: false,
    verificationGrounded: false,
    grounding: 'none',
    issues: score.issues,
  };
}
