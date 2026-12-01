import {
  asRow,
  contentText,
  extractCommand,
  extractFiles,
  isExecuteTool,
  isWriteishTool,
  type RowView,
} from './extract.ts';
import type { SeedPackage, TranscodeOpts } from './types.ts';

const TAIL_BUDGET = 4000;
const COMMANDS_BUDGET = 50;
const FILES_BUDGET = 100;

interface ToolRecord {
  title: string;
  name?: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
  locations?: { path?: string }[];
  status: string;
}

/** The transcode accumulator — every handler threads this one object. */
interface State {
  task: string | null;
  agentKey: string | null;
  sessionId: string | null;
  bead: string | null;
  cwd: string | null;
  startedAt: string | null;
  lastEventAt: string | null;
  turnsStarted: number;
  turnsCompleted: number;
  /** the LAST turn end's error — overwritten by every closing turn, so
   *  a recovered session ends clean (halt describes how the session
   *  ENDED, not everything that ever went wrong). */
  lastTurnError: string | null;
  lastError: string | null;
  tools: Map<string, ToolRecord>;
  toolOrder: string[];
  permissions: { title: string; verdict: string }[];
  openAsks: Map<string, string>;
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  sawUsage: boolean;
  streamParts: string[];
}

function freshState(): State {
  return {
    task: null,
    agentKey: null,
    sessionId: null,
    bead: null,
    cwd: null,
    startedAt: null,
    lastEventAt: null,
    turnsStarted: 0,
    turnsCompleted: 0,
    lastTurnError: null,
    lastError: null,
    tools: new Map(),
    toolOrder: [],
    permissions: [],
    openAsks: new Map(),
    usage: {},
    sawUsage: false,
    streamParts: [],
  };
}

function applyProvenance(s: State, row: RowView): void {
  if (typeof row.ts === 'string') {
    if (!s.startedAt) s.startedAt = row.ts;
    s.lastEventAt = row.ts;
  }
  if (!s.agentKey && typeof row.key === 'string') s.agentKey = row.key;
  if (!s.agentKey && typeof row.by === 'string') s.agentKey = row.by;
  if (!s.sessionId && typeof row.session === 'string') s.sessionId = row.session;
  if (!s.bead && typeof row.bead === 'string') s.bead = row.bead;
}

function applyTurn(s: State, row: RowView): void {
  if (row.phase === 'start') {
    s.turnsStarted++;
    return;
  }
  s.turnsCompleted++;
  if (typeof row.error === 'string' && row.error) s.lastTurnError = row.error;
  else if (typeof row.stopReason === 'string' && /fail|error/i.test(row.stopReason))
    s.lastTurnError = row.stopReason;
  else s.lastTurnError = null;
}

function applyUsage(s: State, row: RowView): void {
  s.sawUsage = true;
  // merge, never rebuild — later rows often carry only some fields
  if (typeof row.inputTokens === 'number') s.usage.inputTokens = row.inputTokens;
  if (typeof row.outputTokens === 'number') s.usage.outputTokens = row.outputTokens;
  if (typeof row.costUsd === 'number') s.usage.costUsd = row.costUsd;
}

function applyPermission(s: State, row: RowView): void {
  const isAsk = row.phase === 'ask' || (!row.phase && !row.optionId);
  if (isAsk) {
    if (typeof row.toolCallId === 'string')
      s.openAsks.set(row.toolCallId, row.title ?? 'permission');
    return;
  }
  const title =
    (typeof row.toolCallId === 'string' ? s.openAsks.get(row.toolCallId) : undefined) ??
    row.title ??
    'permission';
  s.permissions.push({
    title,
    verdict: row.optionKind ?? row.optionId ?? row.verdict ?? 'answered',
  });
  if (typeof row.toolCallId === 'string') s.openAsks.delete(row.toolCallId);
}

function applyToolCall(s: State, upd: NonNullable<RowView['update']>): void {
  if (typeof upd.toolCallId !== 'string' || s.tools.has(upd.toolCallId)) return;
  if (!s.cwd && typeof upd.rawInput?.cwd === 'string') s.cwd = upd.rawInput.cwd as string;
  s.tools.set(upd.toolCallId, {
    title: upd.title ?? upd.name ?? 'tool',
    name: upd.name ?? upd.title,
    kind: upd.kind,
    rawInput: upd.rawInput,
    locations: upd.locations,
    status: upd.status ?? 'pending',
  });
  s.toolOrder.push(upd.toolCallId);
}

function applyToolUpdate(s: State, upd: NonNullable<RowView['update']>): void {
  if (typeof upd.toolCallId !== 'string') return;
  const rec = s.tools.get(upd.toolCallId);
  if (!rec) return;
  if (typeof upd.status === 'string') rec.status = upd.status;
  // opencode-shaped wires carry the real input (the command, the file
  // path) in the UPDATE's rawInput, not the initial call — merge so
  // extraction sees the full picture.
  if (upd.rawInput) rec.rawInput = { ...rec.rawInput, ...upd.rawInput };
  if (!rec.locations && upd.locations) rec.locations = upd.locations;
}

function applyStreamChunk(s: State, upd: NonNullable<RowView['update']>): void {
  const t = contentText(upd.content) || (typeof upd.text === 'string' ? upd.text : '');
  if (t) s.streamParts.push(t);
}

/** Dispatch tables are indexed by journal-controlled strings — an
 *  inherited member ('constructor', 'toString', '__proto__') must never
 *  pass the lookup, or a hostile row invokes it as a handler. */
function ownEntry<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

const UPDATE_HANDLERS: Record<string, (s: State, upd: NonNullable<RowView['update']>) => void> = {
  tool_call: applyToolCall,
  tool_call_update: applyToolUpdate,
  usage_update: () => {},
  agent_message_chunk: applyStreamChunk,
  agent_thought_chunk: applyStreamChunk,
};

const KIND_HANDLERS: Record<string, (s: State, row: RowView) => void> = {
  turn: applyTurn,
  usage: applyUsage,
  permission: applyPermission,
};

/** Cut text to a char budget from the END, never mid-line: the first
 *  kept line is the first complete line inside the budget. */
export function tailWithin(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const start = text.length - budget;
  const cut = text.slice(start);
  // a slice beginning exactly after a newline starts on a complete line —
  // dropping it would under-collect (spec: newest-first collection)
  if (text[start - 1] === '\n') return cut;
  const nl = cut.indexOf('\n');
  return nl >= 0 ? cut.slice(nl + 1) : '';
}

function outcomeOf(status: string): 'ok' | 'failed' | 'unknown' {
  if (status === 'completed') return 'ok';
  if (/fail|error/i.test(status)) return 'failed';
  return 'unknown';
}

interface DigestAcc {
  writeCounts: Map<string, number>;
  commands: { command: string; outcome: 'ok' | 'failed' | 'unknown' }[];
  inFlight: string[];
}

function digestOneTool(acc: DigestAcc, rec: ToolRecord): void {
  const outcome = outcomeOf(rec.status);
  if (outcome === 'unknown') acc.inFlight.push(rec.title);
  if (isWriteishTool(rec.name, rec.kind)) {
    for (const p of extractFiles(rec.rawInput, rec.locations)) {
      acc.writeCounts.set(p, (acc.writeCounts.get(p) ?? 0) + 1);
    }
  }
  if (!isExecuteTool(rec.kind, rec.name)) return;
  const cmd = extractCommand(rec.rawInput);
  if (cmd) acc.commands.push({ command: cmd, outcome });
}

function digestTools(s: State, filesBudget: number, commandsBudget: number) {
  const acc: DigestAcc = { writeCounts: new Map(), commands: [], inFlight: [] };
  for (const id of s.toolOrder) {
    const rec = s.tools.get(id);
    if (rec) digestOneTool(acc, rec);
  }
  const { writeCounts, commands, inFlight } = acc;
  const filesTouched = [...writeCounts.entries()]
    .map(([path, writes]) => ({ path, writes }))
    .sort((a, b) => b.writes - a.writes || a.path.localeCompare(b.path))
    .slice(0, filesBudget);
  return { filesTouched, commands: commands.slice(-commandsBudget), inFlight };
}
function applyRow(s: State, row: RowView): void {
  applyProvenance(s, row);
  if (row.kind === 'prompt' && s.task === null && typeof row.text === 'string') s.task = row.text;
  const kindHandler = row.kind ? ownEntry(KIND_HANDLERS, row.kind) : undefined;
  if (kindHandler) kindHandler(s, row);
  if (typeof row.error === 'string' && row.error && row.kind !== 'turn') s.lastError = row.error;
  const upd = row.update;
  if (upd?.sessionUpdate) {
    const updHandler = ownEntry(UPDATE_HANDLERS, upd.sessionUpdate);
    if (updHandler) updHandler(s, upd);
  }
}

function haltOf(s: State): SeedPackage['halt']['state'] {
  if (s.lastTurnError !== null) return 'failed';
  if (s.turnsStarted > s.turnsCompleted) return 'interrupted';
  return 'completed';
}

function packageOf(
  s: State,
  digest: ReturnType<typeof digestTools>,
  opts: TranscodeOpts
): SeedPackage {
  return {
    provenance: {
      agentKey: s.agentKey,
      sessionId: s.sessionId,
      cwd: s.cwd,
      bead: s.bead,
      startedAt: s.startedAt,
      lastEventAt: s.lastEventAt,
    },
    task: s.task,
    digest: {
      filesTouched: digest.filesTouched,
      commands: digest.commands,
      permissions: s.permissions,
      turnsCompleted: s.turnsCompleted,
      usage: s.sawUsage ? s.usage : null,
    },
    halt: { state: haltOf(s), detail: s.lastTurnError ?? s.lastError, inFlight: digest.inFlight },
    tail: tailWithin(s.streamParts.join(''), opts.tailBudget ?? TAIL_BUDGET),
    archivePath: opts.archivePath ?? null,
  };
}

/** Journal rows → seed package. Pure: zero IO, zero clock reads —
 *  everything derives from the rows. Malformed rows skip silently;
 *  identical input renders identical output (spec bro-5gl6g.1). */
export function transcode(rows: unknown[], opts: TranscodeOpts = {}): SeedPackage {
  const s = freshState();
  for (const u of rows) {
    const row = asRow(u);
    if (row) applyRow(s, row);
  }
  return packageOf(
    s,
    digestTools(s, opts.filesBudget ?? FILES_BUDGET, opts.commandsBudget ?? COMMANDS_BUDGET),
    opts
  );
}
