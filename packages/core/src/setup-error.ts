/** Shared setup diagnostic fault. Kept dependency-free so config loading,
 *  artifact resolution, and thin host adapters can carry the same error
 *  contract without pulling the whole resolution pipeline into a bundle. */
export interface SetupDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  plugin?: string;
  slot?: string;
  details?: Record<string, unknown>;
}

export class SetupResolutionError extends Error {
  readonly diagnostics: SetupDiagnostic[];
  constructor(diagnostic: SetupDiagnostic, additional: readonly SetupDiagnostic[] = []) {
    super(`${diagnostic.code}: ${diagnostic.message}`);
    this.diagnostics = [diagnostic, ...additional];
  }
}
