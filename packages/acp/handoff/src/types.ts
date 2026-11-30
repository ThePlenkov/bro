/** The seed package — everything a fresh agent session needs to continue
 *  work another agent started. Deterministic facts only: no LLM in the
 *  truth path (spec bro-5gl6g.1). */
export interface SeedPackage {
  provenance: {
    agentKey: string | null;
    sessionId: string | null;
    cwd: string | null;
    bead: string | null;
    startedAt: string | null;
    lastEventAt: string | null;
  };
  /** The first prompt row's text, verbatim — the task contract. */
  task: string | null;
  digest: {
    filesTouched: { path: string; writes: number }[];
    commands: { command: string; outcome: 'ok' | 'failed' | 'unknown' }[];
    permissions: { title: string; verdict: string }[];
    turnsCompleted: number;
    usage: { inputTokens?: number; outputTokens?: number; costUsd?: number } | null;
  };
  halt: {
    state: 'completed' | 'interrupted' | 'failed';
    detail: string | null;
    inFlight: string[];
  };
  tail: string;
  archivePath: string | null;
}

export interface TranscodeOpts {
  /** Char budget for the verbatim tail — default 4000. */
  tailBudget?: number;
  /** Bound for the commands digest — default 50 (most recent). */
  commandsBudget?: number;
  /** Bound for filesTouched — default 100 (most-written first). */
  filesBudget?: number;
  /** The journal's own path — stamped into the package so the render
   *  can point the continuation at the greppable archive. */
  archivePath?: string;
}
