import { CommandError, EXIT, type CommandErrorKind, type ExitCode } from '@broject/core';

/** Convert a command failure into the host-owned result lifecycle. */
export function commandFailure(
  message: string,
  kind: CommandErrorKind = 'runtime',
  code: ExitCode | number = EXIT.error
): never {
  throw new CommandError(message, { kind, code: code as ExitCode });
}
