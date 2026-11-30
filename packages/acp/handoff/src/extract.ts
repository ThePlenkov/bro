/** Narrowing + extraction helpers. The wire never standardises tool
 *  input shapes, so every rule here is a heuristic over wire shapes —
 *  never a provider switch (spec bro-5gl6g.1). Unknown tools contribute
 *  nothing: absence is honest, a guessed fact is a wrong fact. */

export interface RowView {
  kind?: string;
  ts?: string;
  by?: string;
  key?: string;
  bead?: string;
  session?: string;
  phase?: string;
  text?: string;
  error?: string;
  stopReason?: string;
  title?: string;
  verdict?: string;
  toolCallId?: string;
  optionId?: string;
  optionKind?: string;
  options?: { optionId: string; name: string; kind: string }[];
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  update?: {
    sessionUpdate?: string;
    toolCallId?: string;
    title?: string;
    name?: string;
    kind?: string;
    status?: string;
    locations?: { path?: string }[];
    rawInput?: Record<string, unknown>;
    content?: unknown;
    rawOutput?: unknown;
    text?: string;
  };
}

/** Narrow an unknown journal line to the row view. Anything that is not
 *  a plain object parses through as null — the caller skips it. */
export function asRow(u: unknown): RowView | null {
  if (typeof u !== 'object' || u === null || Array.isArray(u)) return null;
  return u as RowView;
}

const FILE_KEYS = ['path', 'file', 'filePath', 'file_path', 'target_file', 'absolute_path'];
const COMMAND_KEYS = ['command', 'cmd', 'input', 'code', 'script', 'cmdline'];
const WRITEISH = /write|edit|patch|create/i;

/** A file is "touched" only by write-ish tools — reads are navigation. */
export function isWriteishTool(name: string | undefined, kind: string | undefined): boolean {
  if (kind === 'edit' || kind === 'write') return true;
  return typeof name === 'string' && WRITEISH.test(name);
}

export function isExecuteTool(kind: string | undefined, name: string | undefined): boolean {
  if (kind === 'execute') return true;
  return typeof name === 'string' && /shell|bash|exec|terminal|run/i.test(name);
}

/** File paths out of a tool call's rawInput (file-ish keys) and the
 *  row's own locations. Deduped, order of first appearance. */
export function extractFiles(
  rawInput: Record<string, unknown> | undefined,
  locations: { path?: string }[] | undefined
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: unknown) => {
    if (typeof p === 'string' && p.length > 0 && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  if (rawInput) for (const k of FILE_KEYS) push(rawInput[k]);
  if (locations) for (const loc of locations) push(loc?.path);
  return out;
}

/** The command string out of an execute tool's rawInput — first
 *  command-ish key that carries a non-empty string. */
export function extractCommand(rawInput: Record<string, unknown> | undefined): string | null {
  if (!rawInput) return null;
  for (const k of COMMAND_KEYS) {
    const v = rawInput[k];
    if (typeof v === 'string' && v.trim().length > 0) return v;
  }
  return null;
}

/** Text out of a streamed content payload — the wire carries either a
 *  bare string or a `{type:'text',text}` block. Anything else is
 *  silence, not a guess. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
    const t = (content as { text?: unknown }).text;
    if (typeof t === 'string') return t;
  }
  if (Array.isArray(content)) {
    return content.map(contentText).join('');
  }
  return '';
}
