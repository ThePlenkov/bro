import { type CommandError, EXIT, normalizeCommandError } from '@broject/core';

function presentCommandError(err: CommandError): void {
  const out = err.code === EXIT.ok ? console.log : console.error;
  if (err.message) out(err.message);
  if (err.hint) out(`hint: ${err.hint}`);
  if (err.usage && err.usage !== err.message) out(err.usage);
}

/** The one process boundary for command failures (spec bro-fl5o5). */
export function dispatchFatal(err: unknown): void {
  const normalized = normalizeCommandError(err);
  presentCommandError(normalized);
  process.exit(normalized.code);
}
