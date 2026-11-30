/**
 * Command errors carry a typed exit code so the dispatcher is the only
 * place that calls process.exit (spec bro-fl5o5). Library/command code
 * throws CommandError; the CLI maps it to the correct stream + code.
 */
import { EXIT, type ExitCode } from './exits.ts';

export type CommandErrorKind = 'config' | 'usage' | 'runtime' | 'io' | 'external';
export type CommandErrorClassification = CommandErrorKind;

export interface CommandErrorOptions {
  kind: CommandErrorKind;
  code?: ExitCode;
  usage?: string;
  hint?: string;
  details?: unknown;
  cause?: unknown;
}

export class CommandError extends Error {
  readonly code: ExitCode;
  readonly kind: CommandErrorKind;
  readonly classification: CommandErrorKind;
  readonly usage?: string;
  readonly hint?: string;
  readonly cause?: unknown;
  /** structured context for machine consumers — free-form, the
   *  dispatcher prints only message/usage */
  readonly details?: unknown;

  constructor(message: string, options: CommandErrorOptions);
  /** @deprecated Use the structured options overload. Kept for staged migration. */
  constructor(
    message: string,
    code?: ExitCode,
    usage?: string,
    details?: unknown,
    classification?: CommandErrorClassification
  );
  constructor(
    message: string,
    optionsOrCode: CommandErrorOptions | ExitCode = { kind: 'runtime' },
    usage?: string,
    details?: unknown,
    classification: CommandErrorClassification = typeof optionsOrCode === 'number' &&
    optionsOrCode === EXIT.usage
      ? 'usage'
      : 'runtime'
  ) {
    const options = toCommandErrorOptions(optionsOrCode, usage, details, classification);
    const code = options.code ?? (options.kind === 'usage' ? EXIT.usage : EXIT.error);
    super(message);
    this.name = 'CommandError';
    this.code = code;
    this.kind = options.kind;
    this.classification = options.kind;
    this.usage = options.usage;
    this.hint = options.hint;
    this.details = options.details;
    this.cause = options.cause;
    // Ensure proper prototype chain for instanceof
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function toCommandErrorOptions(
  optionsOrCode: CommandErrorOptions | ExitCode,
  usage: string | undefined,
  details: unknown,
  classification: CommandErrorClassification
): CommandErrorOptions {
  return optionsOrCode !== null && typeof optionsOrCode === 'object'
    ? optionsOrCode
    : { kind: classification, code: optionsOrCode, usage, details };
}

export function isCommandError(err: unknown): err is CommandError {
  // instanceof first; the name check catches a CommandError thrown by
  // a bundled duplicate of this module (two copies of @broject/core in
  // one process carry different prototypes but the same contract)
  return (
    err instanceof CommandError ||
    (err !== null && typeof err === 'object' && (err as { name?: unknown }).name === 'CommandError')
  );
}

export function normalizeCommandError(err: unknown): CommandError {
  if (isCommandError(err)) return err;
  return new CommandError(err instanceof Error ? err.message : String(err), {
    kind: 'runtime',
    code: EXIT.error,
    cause: err,
  });
}

export type { ExitCode };
export { EXIT };
