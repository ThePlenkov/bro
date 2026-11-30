import { type CommandError, EXIT, normalizeCommandError, usageWriter } from '@broject/core';

function presentCommandError(err: CommandError): void {
  const fd = err.code === EXIT.ok ? 1 : 2;
  const lines = [
    err.message,
    err.hint ? `hint: ${err.hint}` : undefined,
    err.usage && err.usage !== err.message ? err.usage : undefined,
  ];
  for (const line of lines) {
    if (line) usageWriter.write(fd, `${line}\n`);
  }
}

/** The one process boundary for command failures (spec bro-fl5o5). */
export function dispatchFatal(err: unknown): void {
  const normalized = normalizeCommandError(err);
  presentCommandError(normalized);
  process.exit(normalized.code);
}
