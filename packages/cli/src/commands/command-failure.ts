import { CommandError, EXIT, type CommandErrorKind, type ExitCode } from '@broject/core';

/** Convert a command failure into the host-owned result lifecycle. */
export function commandFailure(
  message: string,
  kind: CommandErrorKind = 'runtime',
  code: ExitCode | number = EXIT.error
): never {
  throw new CommandError(message, { kind, code: code as ExitCode });
}

/** Fail validation before the command can perform any work. */
export function usageFailure(): never {
  return commandFailure('command failed', 'usage', 2);
}

/** Fail a command after reporting its operational error. */
export function runtimeFailure(code: ExitCode | number = EXIT.error): never {
  return commandFailure('command failed', 'runtime', code);
}

/** Report a non-zero child/command result without duplicating its envelope. */
export function exitFailure(code: ExitCode | number): never {
  return commandFailure(`command failed (exit code ${code})`, 'runtime', code);
}
