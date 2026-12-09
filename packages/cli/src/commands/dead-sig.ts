/** The dead-loop signature — one canonical identity for "the same call
 *  again", shared by the journal writer (hooks.ts stamps it onto every
 *  trace entry) and the gate (deadloop.ts compares it against armed
 *  markers). Living in its own leaf module keeps hooks.ts free of the
 *  deadloop machinery while guaranteeing both sides hash with the same
 *  function — a drifted pair would silently disarm the gate. */

import { createHash } from 'node:crypto';

/** tool + sha256 digest of the canonical tool_input. A loop repeats the
 *  call EXACTLY — same command bytes, same edit content — so the digest
 *  is the honest identity: no truncation window to collide inside, no
 *  whitespace normalization to erase shell-significant bytes (a quoted
 *  `'a b'` and `'a  b'` differ), and two edits sharing only their
 *  file_path never fold into one signature because the content rides
 *  the hash. */
export function deadSignature(input: { tool_name?: unknown; tool_input?: unknown }): string {
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  const ti = (input.tool_input ?? {}) as Record<string, unknown>;
  const hash = createHash('sha256').update(canonical(ti)).digest('hex').slice(0, 16);
  return `${tool}:${hash}`;
}

/** Canonical serialization — object keys sort recursively so key order
 *  never mints a distinct signature for the same call. */
function canonical(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  // Object.entries over key-indexing — a runtime-keyed `obj[k]` read
  // trips object-injection scanners; the entries walk never indexes.
  // code-unit order, not localeCompare: locale collation can return 0
  // for DISTINCT keys (é vs e\u0301), and then order depends on
  // insertion — the same object would hash differently by key order,
  // exactly what canonicalization exists to prevent (cubic, PR #1719)
  const entries = Object.entries(v as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, val]) => `${JSON.stringify(k)}:${canonical(val)}`);
  return `{${entries.join(',')}}`;
}
