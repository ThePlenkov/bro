import {
  asRow,
  contentText,
  extractCommand,
  extractFiles,
  isExecuteTool,
  isWriteishTool,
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
  /** pending until a closing update arrives; then the closing status. */
  status: string;
}

/** Cut text to a char budget from the END, never mid-line: the first
 *  kept line is the first complete line inside the budget. */
export function tailWithin(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.slice(text.length - budget);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

/** Journal rows → seed package. Pure: zero IO, zero clock reads —
 *  everything derives from the rows. Malformed rows skip silently;
 *  identical input renders identical output (spec bro-5gl6g.1). */
export function transcode(rows: unknown[], opts: TranscodeOpts = {}): SeedPackage {
  const tailBudget = opts.tailBudget ?? TAIL_BUDGET;
  const commandsBudget = opts.commandsBudget ?? COMMANDS_BUDGET;
  const filesBudget = opts.filesBudget ?? FILES_BUDGET;

  let task: string | null = null;
  let agentKey: string | null = null;
  let sessionId: string | null = null;
  let bead: string | null = null;
  let cwd: string | null = null;
  let startedAt: string | null = null;
  let lastEventAt: string | null = null;

  let turnsStarted = 0;
  let turnsCompleted = 0;
  let haltDetail: string | null = null;
  let turnFailed = false;

  const tools = new Map<string, ToolRecord>();
  const toolOrder: string[] = [];
  const permissions: { title: string; verdict: string }[] = [];
  const openAsks = new Map<string, string>();
  const writeCounts = new Map<string, number>();
  const commands: { command: string; outcome: 'ok' | 'failed' | 'unknown' }[] = [];
  let usage: SeedPackage['digest']['usage'] = null;
  const streamParts: string[] = [];

  for (const u of rows) {
    const row = asRow(u);
    if (!row) continue;
    if (typeof row.ts === 'string') {
      if (!startedAt) startedAt = row.ts;
      lastEventAt = row.ts;
    }
    if (!agentKey && typeof row.key === 'string') agentKey = row.key;
    if (!agentKey && typeof row.by === 'string') agentKey = row.by;
    if (!sessionId && typeof row.session === 'string') sessionId = row.session;
    if (!bead && typeof row.bead === 'string') bead = row.bead;

    if (row.kind === 'prompt' && task === null && typeof row.text === 'string') {
      task = row.text;
    }

    if (row.kind === 'turn') {
      if (row.phase === 'start') turnsStarted++;
      else {
        turnsCompleted++;
        if (typeof row.error === 'string' && row.error) {
          turnFailed = true;
          haltDetail = row.error;
        } else if (typeof row.stopReason === 'string' && /fail|error/i.test(row.stopReason)) {
          turnFailed = true;
          haltDetail = row.stopReason;
        }
      }
    }

    if (typeof row.error === 'string' && row.error && row.kind !== 'turn') {
      haltDetail = row.error;
    }

    if (row.kind === 'usage' || row.update?.sessionUpdate === 'usage_update') {
      usage = {
        ...(typeof row.inputTokens === 'number' ? { inputTokens: row.inputTokens } : {}),
        ...(typeof row.outputTokens === 'number' ? { outputTokens: row.outputTokens } : {}),
        ...(typeof row.costUsd === 'number' ? { costUsd: row.costUsd } : {}),
      };
    }

    if (row.kind === 'permission') {
      if (row.phase === 'ask' || (!row.phase && !row.optionId)) {
        if (typeof row.toolCallId === 'string')
          openAsks.set(row.toolCallId, row.title ?? 'permission');
      } else {
        const title =
          (typeof row.toolCallId === 'string' ? openAsks.get(row.toolCallId) : undefined) ??
          row.title ??
          'permission';
        permissions.push({
          title,
          verdict: row.optionKind ?? row.optionId ?? row.verdict ?? 'answered',
        });
        if (typeof row.toolCallId === 'string') openAsks.delete(row.toolCallId);
      }
    }

    const upd = row.update;
    if (!upd) continue;

    if (upd.sessionUpdate === 'tool_call' && typeof upd.toolCallId === 'string') {
      if (!cwd && typeof upd.rawInput?.cwd === 'string') cwd = upd.rawInput.cwd;
      if (!cwd && upd.locations?.[0]?.path) cwd = upd.locations[0].path ?? null;
      if (!tools.has(upd.toolCallId)) {
        tools.set(upd.toolCallId, {
          title: upd.title ?? upd.name ?? 'tool',
          name: upd.name ?? upd.title,
          kind: upd.kind,
          rawInput: upd.rawInput,
          locations: upd.locations,
          status: upd.status ?? 'pending',
        });
        toolOrder.push(upd.toolCallId);
      }
    }

    if (upd.sessionUpdate === 'tool_call_update' && typeof upd.toolCallId === 'string') {
      const rec = tools.get(upd.toolCallId);
      if (rec) {
        if (typeof upd.status === 'string') rec.status = upd.status;
        // opencode-shaped wires carry the real input (the command, the
        // file path) in the UPDATE's rawInput, not the initial call —
        // merge missing keys so extraction sees the full picture.
        if (upd.rawInput) {
          rec.rawInput = { ...(upd.rawInput as Record<string, unknown>), ...(rec.rawInput ?? {}) };
        }
        if (!rec.locations && upd.locations) rec.locations = upd.locations;
      }
    }

    if (
      upd.sessionUpdate === 'agent_message_chunk' ||
      upd.sessionUpdate === 'agent_thought_chunk'
    ) {
      const t = contentText(upd.content) || (typeof upd.text === 'string' ? upd.text : '');
      if (t) streamParts.push(t);
    }
  }

  // Digest — files and commands ride the tool records in call order.
  const inFlight: string[] = [];
  for (const id of toolOrder) {
    const rec = tools.get(id);
    if (!rec) continue;
    const outcome: 'ok' | 'failed' | 'unknown' =
      rec.status === 'completed' ? 'ok' : /fail|error/i.test(rec.status) ? 'failed' : 'unknown';
    if (outcome === 'unknown') inFlight.push(rec.title);
    if (isWriteishTool(rec.name, rec.kind)) {
      for (const p of extractFiles(rec.rawInput, rec.locations)) {
        writeCounts.set(p, (writeCounts.get(p) ?? 0) + 1);
      }
    }
    if (isExecuteTool(rec.kind, rec.name)) {
      const cmd = extractCommand(rec.rawInput);
      if (cmd) commands.push({ command: cmd, outcome });
    }
  }

  const filesTouched = [...writeCounts.entries()]
    .map(([path, writes]) => ({ path, writes }))
    .sort((a, b) => b.writes - a.writes || a.path.localeCompare(b.path))
    .slice(0, filesBudget);

  const interrupted = turnsStarted > turnsCompleted;
  const haltState: SeedPackage['halt']['state'] = turnFailed
    ? 'failed'
    : interrupted
      ? 'interrupted'
      : 'completed';

  return {
    provenance: { agentKey, sessionId, cwd, bead, startedAt, lastEventAt },
    task,
    digest: {
      filesTouched,
      commands: commands.slice(-commandsBudget),
      permissions,
      turnsCompleted,
      usage,
    },
    halt: { state: haltState, detail: haltDetail, inFlight },
    tail: tailWithin(streamParts.join(''), tailBudget),
    archivePath: opts.archivePath ?? null,
  };
}
