import { pathToFileURL } from 'node:url';
import type {
  ActiveTurn,
  ChatState,
  ConfirmationOption,
  ConfirmationOptionKind,
  MarkdownResponsePart,
  MessageKind,
  ReasoningResponsePart,
  ResponsePart,
  ResponsePartKind,
  SessionStatus,
  SystemNotificationResponsePart,
  ToolCallConfirmationReason,
  ToolCallCancellationReason,
  ToolCallState,
  ToolCallStatus,
  ToolResultContent,
  ToolResultContentType,
  Turn,
  TurnState,
  UsageInfo,
} from '@microsoft/agent-host-protocol';
import {
  AHP_DOCUMENT_VERSION,
  type AhpChatDocument,
  assertBroExtensions,
  type SessionJournalInput,
  type SessionJournalRow,
  type SessionUpdateLike,
} from '@broject/session-store';
import { SessionStoreMappingError } from './errors.ts';
import { compactRecord } from './sparse.ts';

const MESSAGE_USER = 'user' as MessageKind.User;
const PART_MARKDOWN = 'markdown' as ResponsePartKind.Markdown;
const PART_REASONING = 'reasoning' as ResponsePartKind.Reasoning;
const PART_TOOL = 'toolCall' as ResponsePartKind.ToolCall;
const PART_SYSTEM = 'systemNotification' as ResponsePartKind.SystemNotification;
const PART_ERROR = 'error' as ResponsePartKind.Error;
const TURN_COMPLETE = 'complete' as TurnState.Complete;
const TURN_CANCELLED = 'cancelled' as TurnState.Cancelled;
const TURN_ERROR = 'error' as TurnState.Error;
const SESSION_IDLE = 1 as SessionStatus.Idle;
const SESSION_ERROR = 2 as SessionStatus.Error;
const SESSION_IN_PROGRESS = 8 as SessionStatus.InProgress;
const SESSION_INPUT_NEEDED = 24 as SessionStatus.InputNeeded;
const TOOL_STREAMING = 'streaming' as ToolCallStatus.Streaming;
const TOOL_PENDING = 'pending-confirmation' as ToolCallStatus.PendingConfirmation;
const TOOL_RUNNING = 'running' as ToolCallStatus.Running;
const TOOL_COMPLETED = 'completed' as ToolCallStatus.Completed;
const TOOL_CANCELLED = 'cancelled' as ToolCallStatus.Cancelled;
const CONFIRMED_NOT_NEEDED = 'not-needed' as ToolCallConfirmationReason.NotNeeded;
const CONFIRMED_USER = 'user-action' as ToolCallConfirmationReason.UserAction;
const CANCEL_DENIED = 'denied' as ToolCallCancellationReason.Denied;
const CANCEL_SKIPPED = 'skipped' as ToolCallCancellationReason.Skipped;
const OPTION_APPROVE = 'approve' as ConfirmationOptionKind.Approve;
const OPTION_DENY = 'deny' as ConfirmationOptionKind.Deny;
const CONTENT_TEXT = 'text' as ToolResultContentType.Text;
const CONTENT_FILE_EDIT = 'fileEdit' as ToolResultContentType.FileEdit;
const CONTENT_TERMINAL = 'terminal' as ToolResultContentType.Terminal;
const CONTENT_SUBAGENT = 'subagent' as ToolResultContentType.Subagent;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]';

const failMap = (message: string): never => {
  throw new SessionStoreMappingError(message);
};

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value === '') return undefined;
  return value;
}

function asNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined;
  if (!Number.isInteger(value)) return undefined;
  if (value < 0) return undefined;
  return value;
}

const encodeResource = (value: string): string => encodeURIComponent(value);

const dataRef = (text: string): { uri: string; sizeHint: number; contentType: string } => {
  const data = Buffer.from(text, 'utf8').toString('base64');
  return {
    uri: `data:text/plain;base64,${data}`,
    sizeHint: Buffer.byteLength(text),
    contentType: 'text/plain',
  };
};

const pathUri = (path: string): string => {
  try {
    return pathToFileURL(path).href;
  } catch {
    return `file:///${encodeResource(path)}`;
  }
};

function hasUriScheme(value: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  return value.startsWith('data:');
}

const uriOrPath = (value: string): string => (hasUriScheme(value) ? value : pathUri(value));

/** Stable JSON for producer input — object keys sort recursively so the
 *  same semantic tool input cannot serialize differently by insertion
 *  order. Undefined members are omitted exactly as JSON.stringify does. */
/** Canonical key order for stableJson — code-point order, NOT locale order:
 *  this comparison is serialization semantics, so it must be identical on
 *  every host regardless of the runner locale. */
function compareKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    const body = Object.entries(value)
      .sort(([left], [right]) => compareKeys(left, right))
      .filter(([, member]) => member !== undefined)
      .map(([key, member]) => `${JSON.stringify(key)}:${stableJson(member)}`)
      .join(',');
    return `{${body}}`;
  }
  // JSON.stringify(undefined) really returns undefined at runtime even
  // though the lib type says string; arrays use this hole as JSON null.
  const serialized = JSON.stringify(value) as string | undefined;
  return serialized ?? 'null';
}

interface PermissionRecord {
  ts?: string;
  phase?: string;
  title?: string;
  verdict?: string;
  optionId?: string;
  optionKind?: string;
  options?: unknown;
}

interface ToolBuilder {
  id: string;
  title?: string;
  name?: string;
  toolKind?: string;
  wireStatus?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: unknown;
  content?: unknown[];
  permissions: PermissionRecord[];
  extraContent: ToolResultContent[];
}

type StreamEntry = { kind: 'part'; part: ResponsePart } | { kind: 'tool'; toolId: string };

interface TurnBuilder {
  id: string;
  explicitStart: boolean;
  inputText: string;
  startedAt?: string;
  stoppedAt?: string;
  state?: Turn['state'];
  entries: StreamEntry[];
  tools: Map<string, ToolBuilder>;
  usage?: UsageInfo;
  markdownCount: number;
  reasoningCount: number;
  systemCount: number;
}

interface MappingState {
  turns: TurnBuilder[];
  active?: TurnBuilder;
  title?: string;
}

const newTurn = (index: number): TurnBuilder => ({
  id: `turn-${index}`,
  explicitStart: false,
  inputText: '',
  entries: [],
  tools: new Map(),
  markdownCount: 0,
  reasoningCount: 0,
  systemCount: 0,
});

function ensureTurn(state: MappingState): TurnBuilder {
  if (state.active !== undefined) return state.active;
  const turn = newTurn(state.turns.length + 1);
  state.turns.push(turn);
  state.active = turn;
  return turn;
}

function applyPrompt(state: MappingState, row: SessionJournalRow): void {
  const text = row.text;
  if (typeof text !== 'string')
    throw new SessionStoreMappingError('prompt row requires a string text field');
  const turn = state.active ?? newTurn(state.turns.length + 1);
  if (state.active === undefined) {
    state.turns.push(turn);
    state.active = turn;
  }
  turn.inputText = turn.inputText === '' ? text : `${turn.inputText}\n${text}`;
  turn.startedAt ??= row.ts;
}

const rowError = (row: SessionJournalRow): string | undefined =>
  typeof row.error === 'string' && row.error !== '' ? row.error : undefined;

function applyTurnStart(state: MappingState, row: SessionJournalRow): void {
  if (state.active?.explicitStart === true) {
    failMap(`overlapping turn start at ${row.ts ?? 'unknown timestamp'}`);
  }
  const turn = ensureTurn(state);
  turn.explicitStart = true;
  turn.startedAt = row.ts ?? turn.startedAt;
}

function applyTurnStop(state: MappingState, row: SessionJournalRow): void {
  const turn = state.active;
  if (turn === undefined) throw new SessionStoreMappingError('turn stop without a turn start');
  turn.stoppedAt = row.ts;
  const error = rowError(row);
  if (error !== undefined) appendError(turn, error, row);
  turn.state = turnState(row);
  state.active = undefined;
}

const TURN_BOUNDARIES = new Map<string, (state: MappingState, row: SessionJournalRow) => void>([
  ['start', applyTurnStart],
  ['stop', applyTurnStop],
]);

function applyTurnBoundary(state: MappingState, row: SessionJournalRow): void {
  const apply = TURN_BOUNDARIES.get(row.phase ?? '');
  if (apply === undefined) {
    throw new SessionStoreMappingError(
      `turn row phase must be "start" or "stop", got ${JSON.stringify(row.phase)}`
    );
  }
  apply(state, row);
}

function turnState(row: SessionJournalRow): Turn['state'] {
  if (rowError(row) !== undefined) return TURN_ERROR;
  const reason = row.stopReason ?? '';
  if (/cancel/i.test(reason)) return TURN_CANCELLED;
  if (/error|fail/i.test(reason)) return TURN_ERROR;
  return TURN_COMPLETE;
}

const textChunk = (update: SessionUpdateLike, variant: string): string => {
  const content = update.content;
  const invalid = (): SessionStoreMappingError =>
    new SessionStoreMappingError(`${variant} requires content.type "text" with string text`);
  if (!isRecord(content)) throw invalid();
  if (content.type !== 'text') throw invalid();
  if (typeof content.text !== 'string') throw invalid();
  return content.text as string;
};

function markdownPartAtEnd(turn: TurnBuilder): MarkdownResponsePart | undefined {
  const last = turn.entries.at(-1);
  if (last?.kind !== 'part') return undefined;
  if (last.part.kind !== PART_MARKDOWN) return undefined;
  return last.part as MarkdownResponsePart;
}

function appendMarkdown(turn: TurnBuilder, text: string): void {
  const last = markdownPartAtEnd(turn);
  if (last !== undefined) {
    last.content += text;
    return;
  }
  turn.markdownCount++;
  turn.entries.push({
    kind: 'part',
    part: {
      kind: PART_MARKDOWN,
      id: `${turn.id}-md-${turn.markdownCount}`,
      content: text,
    },
  });
}

function reasoningTiming(
  row: SessionJournalRow,
  update: SessionUpdateLike
): {
  startedAt?: string;
  duration?: number;
} {
  const startedAt = asString(update.startedAt) ?? row.ts;
  const duration = asNonNegativeInteger(update.duration);
  return compactRecord({ startedAt, duration }) as { startedAt?: string; duration?: number };
}

function unfinishedReasoningAtEnd(turn: TurnBuilder): ReasoningResponsePart | undefined {
  const last = turn.entries.at(-1);
  if (last?.kind !== 'part') return undefined;
  if (last.part.kind !== PART_REASONING) return undefined;
  const part = last.part as ReasoningResponsePart;
  if (part.duration !== undefined) return undefined;
  return part;
}

function appendReasoning(
  turn: TurnBuilder,
  text: string,
  row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  const timing = reasoningTiming(row, update);
  const last = timing.duration === undefined ? unfinishedReasoningAtEnd(turn) : undefined;
  if (last !== undefined) {
    last.content += text;
    return;
  }
  turn.reasoningCount++;
  turn.entries.push({
    kind: 'part',
    part: {
      kind: PART_REASONING,
      id: `${turn.id}-reasoning-${turn.reasoningCount}`,
      content: text,
      ...timing,
    },
  });
}

function appendSystem(turn: TurnBuilder, label: string, update: SessionUpdateLike): void {
  turn.systemCount++;
  const part: SystemNotificationResponsePart = {
    kind: PART_SYSTEM,
    content: { markdown: `**${label}**` },
    _meta: { 'x-bro-update': update },
  };
  turn.entries.push({ kind: 'part', part });
}

function appendError(turn: TurnBuilder, message: string, row: SessionJournalRow): void {
  turn.systemCount++;
  turn.entries.push({
    kind: 'part',
    part: {
      kind: PART_ERROR,
      error: {
        errorType: 'bro-journal-error',
        message,
        _meta: { 'x-bro-row': row },
      },
      resumable: false,
    },
  });
}

function ensureTool(turn: TurnBuilder, update: SessionUpdateLike): ToolBuilder {
  const id = asString(update.toolCallId);
  if (id === undefined) {
    throw new SessionStoreMappingError(`${update.sessionUpdate} requires a non-empty toolCallId`);
  }
  const existing = turn.tools.get(id);
  if (existing !== undefined) return existing;
  const tool: ToolBuilder = { id, permissions: [], extraContent: [] };
  turn.tools.set(id, tool);
  turn.entries.push({ kind: 'tool', toolId: id });
  return tool;
}

function mergeToolIdentity(tool: ToolBuilder, update: SessionUpdateLike): void {
  const title = asString(update.title);
  const name = asString(update.name);
  const kind = asString(update.kind);
  const status = asString(update.status);
  if (title !== undefined) tool.title = title;
  if (name !== undefined) tool.name = name;
  if (kind !== undefined) tool.toolKind = kind;
  if (status !== undefined) tool.wireStatus = status;
}

function mergeToolPayload(tool: ToolBuilder, update: SessionUpdateLike): void {
  if (update.rawInput !== undefined) tool.rawInput = mergeInput(tool.rawInput, update.rawInput);
  if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;
  if (update.locations !== undefined) tool.locations = update.locations;
  if (Array.isArray(update.content)) tool.content = update.content;
}

function mergeToolUpdate(tool: ToolBuilder, update: SessionUpdateLike): void {
  mergeToolIdentity(tool, update);
  mergeToolPayload(tool, update);
}

function mergeInput(before: unknown, next: unknown): unknown {
  if (isRecord(before) && isRecord(next)) return { ...before, ...next };
  return next;
}

function permissionRecord(row: SessionJournalRow): PermissionRecord {
  return compactRecord({
    ts: row.ts,
    phase: row.phase,
    title: row.title,
    verdict: row.verdict,
    optionId: row.optionId,
    optionKind: row.optionKind,
    options: row.options,
  }) as PermissionRecord;
}

function appendRowSystem(turn: TurnBuilder, label: string, row: SessionJournalRow): void {
  turn.systemCount++;
  const part: SystemNotificationResponsePart = {
    kind: PART_SYSTEM,
    content: { markdown: `**${label}**` },
    _meta: { 'x-bro-row': row },
  };
  turn.entries.push({ kind: 'part', part });
}

function applyPermission(state: MappingState, row: SessionJournalRow): void {
  const turn = ensureTurn(state);
  const id = asString(row.toolCallId);
  // Headless policy decisions predate the correlation id. They are still
  // transcript evidence, so preserve the row verbatim as a notification
  // rather than inventing a tool reference the producer never made.
  if (id === undefined) {
    appendRowSystem(turn, 'permission decision', row);
    return;
  }
  const existing = turn.tools.get(id);
  const tool = existing ?? ensureTool(turn, { sessionUpdate: 'tool_call', toolCallId: id });
  if (row.title !== undefined) tool.title ??= row.title;
  tool.permissions.push(permissionRecord(row));
}

function applyUsageValues(
  turn: TurnBuilder,
  values: {
    inputTokens?: number;
    outputTokens?: number;
    model?: string;
    meta: Record<string, unknown>;
  }
): void {
  const usage: UsageInfo = {
    ...turn.usage,
    ...(values.inputTokens === undefined ? {} : { inputTokens: values.inputTokens }),
    ...(values.outputTokens === undefined ? {} : { outputTokens: values.outputTokens }),
    ...(values.model === undefined ? {} : { model: values.model }),
    _meta: { ...turn.usage?._meta, ...values.meta },
  };
  turn.usage = usage;
}

function applyUsageRow(state: MappingState, row: SessionJournalRow): void {
  const turn = ensureTurn(state);
  const meta: Record<string, unknown> = {};
  if (row.tokens !== undefined) meta['x-bro-tokens'] = row.tokens;
  if (row.costUsd !== undefined) meta['x-bro-cost-usd'] = row.costUsd;
  if (row.provider !== undefined) meta['x-bro-provider'] = row.provider;
  if (row.usage !== undefined) meta['x-bro-raw'] = row.usage;
  applyUsageValues(turn, {
    ...(row.inputTokens === undefined ? {} : { inputTokens: row.inputTokens }),
    ...(row.outputTokens === undefined ? {} : { outputTokens: row.outputTokens }),
    ...(row.model === undefined ? {} : { model: row.model }),
    meta,
  });
}

function usdCost(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  if (value.currency !== 'USD') return undefined;
  if (typeof value.amount !== 'number') return undefined;
  return value.amount;
}

function applyUsageUpdate(state: MappingState, update: SessionUpdateLike): void {
  const turn = ensureTurn(state);
  const meta: Record<string, unknown> = { 'x-bro-raw': update };
  const used = asNonNegativeInteger(update.used);
  if (used !== undefined) meta['x-bro-tokens'] = used;
  const cost = usdCost(update.cost);
  if (cost !== undefined) meta['x-bro-cost-usd'] = cost;
  applyUsageValues(turn, {
    ...(asNonNegativeInteger(update.inputTokens) === undefined
      ? {}
      : { inputTokens: asNonNegativeInteger(update.inputTokens) }),
    ...(asNonNegativeInteger(update.outputTokens) === undefined
      ? {}
      : { outputTokens: asNonNegativeInteger(update.outputTokens) }),
    ...(asString(update.model) === undefined ? {} : { model: asString(update.model) }),
    meta,
  });
}

function applySubagent(turn: TurnBuilder, update: SessionUpdateLike): void {
  const title = asString(update.title) ?? asString(update.sessionId) ?? 'subagent';
  const session = asString(update.sessionId);
  if (session !== undefined) {
    const toolId = asString(update.toolCallId);
    const tool = toolId === undefined ? undefined : turn.tools.get(toolId);
    if (tool !== undefined) {
      tool.extraContent.push({
        type: CONTENT_SUBAGENT,
        resource: `ahp-chat:/${encodeResource(session)}`,
        title,
        ...(asString(update.description) === undefined
          ? {}
          : { description: asString(update.description) }),
      });
      return;
    }
  }
  appendSystem(turn, `subagent ${title}`, update);
}

function applyKnownSystemUpdate(
  state: MappingState,
  turn: TurnBuilder,
  update: SessionUpdateLike
): void {
  if (update.sessionUpdate === 'session_info_update') {
    const title = asString(update.title);
    if (title !== undefined) state.title = title;
  }
  appendSystem(turn, update.sessionUpdate.replaceAll('_', ' '), update);
}

type UpdateHandler = (
  state: MappingState,
  row: SessionJournalRow,
  update: SessionUpdateLike
) => void;

function handleAgentMessage(
  state: MappingState,
  _row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  appendMarkdown(ensureTurn(state), textChunk(update, 'agent_message_chunk'));
}

function handleAgentThought(
  state: MappingState,
  row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  appendReasoning(ensureTurn(state), textChunk(update, 'agent_thought_chunk'), row, update);
}

function handleUserMessage(
  state: MappingState,
  _row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  const turn = ensureTurn(state);
  if (turn.inputText === '') {
    turn.inputText = textChunk(update, 'user_message_chunk');
    return;
  }
  appendSystem(turn, 'user message chunk', update);
}

function handleTool(state: MappingState, _row: SessionJournalRow, update: SessionUpdateLike): void {
  mergeToolUpdate(ensureTool(ensureTurn(state), update), update);
}

function handleUsageUpdate(
  state: MappingState,
  _row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  applyUsageUpdate(state, update);
}

function handleSubagent(
  state: MappingState,
  _row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  applySubagent(ensureTurn(state), update);
}

function handleSystemUpdate(
  state: MappingState,
  _row: SessionJournalRow,
  update: SessionUpdateLike
): void {
  applyKnownSystemUpdate(state, ensureTurn(state), update);
}

const UPDATE_HANDLERS = new Map<string, UpdateHandler>([
  ['agent_message_chunk', handleAgentMessage],
  ['agent_thought_chunk', handleAgentThought],
  ['user_message_chunk', handleUserMessage],
  ['tool_call', handleTool],
  ['tool_call_update', handleTool],
  ['usage_update', handleUsageUpdate],
  ['subagent_update', handleSubagent],
  ['plan', handleSystemUpdate],
  ['config_option_update', handleSystemUpdate],
  ['current_mode_update', handleSystemUpdate],
  ['available_commands_update', handleSystemUpdate],
  ['session_info_update', handleSystemUpdate],
]);

function journalUpdate(row: SessionJournalRow): SessionUpdateLike {
  const raw = row.update;
  if (!isRecord(raw)) {
    throw new SessionStoreMappingError(
      'update row requires update.sessionUpdate as a non-empty string'
    );
  }
  if (typeof raw.sessionUpdate !== 'string' || raw.sessionUpdate === '') {
    throw new SessionStoreMappingError(
      'update row requires update.sessionUpdate as a non-empty string'
    );
  }
  return raw as SessionUpdateLike;
}

function applyUpdate(state: MappingState, row: SessionJournalRow): void {
  const update = journalUpdate(row);
  const handler = UPDATE_HANDLERS.get(update.sessionUpdate);
  if (handler === undefined) {
    throw new SessionStoreMappingError(`unmapped sessionUpdate variant "${update.sessionUpdate}"`);
  }
  handler(state, row, update);
}

function applyErrorOrMigration(state: MappingState, row: SessionJournalRow): void {
  const turn = ensureTurn(state);
  if (row.kind === 'error') {
    appendError(turn, row.error ?? 'unknown journal error', row);
    return;
  }
  appendRowSystem(turn, 'lane migration', row);
}

type RowHandler = (state: MappingState, row: SessionJournalRow) => void;

const ROW_HANDLERS = new Map<string, RowHandler>([
  ['prompt', applyPrompt],
  ['turn', applyTurnBoundary],
  ['update', applyUpdate],
  ['permission', applyPermission],
  ['usage', applyUsageRow],
  ['error', applyErrorOrMigration],
  ['migration', applyErrorOrMigration],
]);

function rowKind(row: SessionJournalRow, index: number): string {
  if (typeof row.kind !== 'string' || row.kind === '') {
    throw new SessionStoreMappingError(`journal row ${index} requires a non-empty kind`);
  }
  return row.kind;
}

function applyRow(state: MappingState, row: SessionJournalRow, index: number): void {
  const kind = rowKind(row, index);
  const handler = ROW_HANDLERS.get(kind);
  if (handler === undefined) {
    throw new SessionStoreMappingError(`unmapped journal row kind "${kind}" at row ${index}`);
  }
  handler(state, row);
}

const lastPermission = (
  tool: ToolBuilder,
  matches: (permission: PermissionRecord) => boolean
): PermissionRecord | undefined => {
  for (const permission of [...tool.permissions].reverse()) {
    if (matches(permission)) return permission;
  }
  return undefined;
};

const isPermissionAnswer = (permission: PermissionRecord): boolean => {
  if (permission.phase === 'answer') return true;
  return permission.verdict !== undefined;
};

const isPermissionAsk = (permission: PermissionRecord): boolean => {
  if (permission.phase === 'ask') return true;
  return permission.options !== undefined;
};

const permissionAnswer = (tool: ToolBuilder): PermissionRecord | undefined =>
  lastPermission(tool, isPermissionAnswer);

const permissionAsk = (tool: ToolBuilder): PermissionRecord | undefined =>
  lastPermission(tool, isPermissionAsk);

const optionKind = (kind: string | undefined): ConfirmationOptionKind =>
  kind?.startsWith('reject') === true ? OPTION_DENY : OPTION_APPROVE;

function requireOptionString(value: unknown): string {
  const text = asString(value);
  if (text === undefined) {
    throw new SessionStoreMappingError(
      'permission option requires non-empty optionId, name, and kind'
    );
  }
  return text;
}

function mapOneOption(value: unknown): ConfirmationOption {
  if (!isRecord(value)) throw new SessionStoreMappingError('permission options must be objects');
  return {
    id: requireOptionString(value.optionId),
    label: requireOptionString(value.name),
    kind: optionKind(requireOptionString(value.kind)),
  };
}

function mapOptions(raw: unknown): ConfirmationOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options = raw.map(mapOneOption);
  if (options.length === 0) return undefined;
  return options;
}

function selectedOption(tool: ToolBuilder): ConfirmationOption | undefined {
  const answer = permissionAnswer(tool);
  if (answer?.optionId === undefined) return undefined;
  const offered = mapOptions(permissionAsk(tool)?.options);
  return (
    offered?.find(option => option.id === answer.optionId) ?? {
      id: answer.optionId,
      label: answer.optionId,
      kind: optionKind(answer.optionKind),
    }
  );
}

function toolMeta(tool: ToolBuilder): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  if (tool.toolKind !== undefined) meta['x-bro-kind'] = tool.toolKind;
  if (tool.wireStatus !== undefined) meta['x-bro-status'] = tool.wireStatus;
  if (tool.locations !== undefined) meta['x-bro-locations'] = tool.locations;
  if (tool.rawOutput !== undefined) meta['x-bro-raw-output'] = tool.rawOutput;
  if (tool.permissions.length > 0) meta['x-bro-permissions'] = tool.permissions;
  return meta;
}

function toolBase(tool: ToolBuilder) {
  const title = tool.title ?? tool.name ?? tool.id;
  return {
    toolCallId: tool.id,
    toolName: tool.name ?? title,
    displayName: title,
    invocationMessage: title,
    ...(tool.rawInput === undefined
      ? {}
      : {
          toolInput: typeof tool.rawInput === 'string' ? tool.rawInput : stableJson(tool.rawInput),
        }),
    _meta: toolMeta(tool),
  };
}

const diffSide = (
  path: string,
  text: string
): { uri: string; content: ReturnType<typeof dataRef> } => ({
  uri: pathUri(path),
  content: dataRef(text),
});

function stringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value;
}

function optionalDiffSide(
  path: string,
  text: string | undefined
): { uri: string; content: ReturnType<typeof dataRef> } | undefined {
  if (text === undefined) return undefined;
  return diffSide(path, text);
}

function requireDiffEvidence(
  path: string,
  before: string | undefined,
  after: string | undefined
): void {
  if (before !== undefined) return;
  if (after !== undefined) return;
  failMap(`diff tool content for ${path} carries neither oldText nor newText`);
}

function mapDiff(item: Record<string, unknown>): ToolResultContent {
  const path = asString(item.path);
  if (path === undefined) throw new SessionStoreMappingError('diff tool content requires a path');
  const before = stringValue(item.oldText);
  const after = stringValue(item.newText);
  requireDiffEvidence(path, before, after);
  const sides = compactRecord({
    before: optionalDiffSide(path, before),
    after: optionalDiffSide(path, after),
  });
  return { type: CONTENT_FILE_EDIT, ...sides } as ToolResultContent;
}

function mapTextContent(item: Record<string, unknown>): ToolResultContent {
  const content = item.content;
  if (!isRecord(content))
    throw new SessionStoreMappingError('only text content blocks are mapped in v1');
  if (content.type !== 'text')
    throw new SessionStoreMappingError('only text content blocks are mapped in v1');
  if (typeof content.text !== 'string') {
    throw new SessionStoreMappingError('only text content blocks are mapped in v1');
  }
  return { type: CONTENT_TEXT, text: content.text };
}

function mapTerminalContent(item: Record<string, unknown>): ToolResultContent {
  const id = asString(item.terminalId);
  if (id === undefined)
    throw new SessionStoreMappingError('terminal tool content requires terminalId');
  return {
    type: CONTENT_TERMINAL,
    resource: `ahp-terminal:/${encodeResource(id)}`,
    title: `terminal ${id}`,
  };
}

const TOOL_CONTENT_MAPPERS = new Map<string, (item: Record<string, unknown>) => ToolResultContent>([
  ['content', mapTextContent],
  ['diff', mapDiff],
  ['terminal', mapTerminalContent],
]);

function mapOneToolContent(value: unknown): ToolResultContent {
  if (!isRecord(value)) throw new SessionStoreMappingError('tool content entries must be objects');
  const mapper = TOOL_CONTENT_MAPPERS.get(asString(value.type) ?? '');
  if (mapper === undefined) {
    throw new SessionStoreMappingError(`unmapped tool content type ${JSON.stringify(value.type)}`);
  }
  return mapper(value);
}

function mapToolContent(tool: ToolBuilder): ToolResultContent[] | undefined {
  const mapped = (tool.content ?? []).map(mapOneToolContent);
  const all = [...mapped, ...tool.extraContent];
  return all.length === 0 ? undefined : all;
}

function terminalToolState(tool: ToolBuilder, success: boolean): ToolCallState {
  const answer = permissionAnswer(tool);
  return {
    ...toolBase(tool),
    status: TOOL_COMPLETED,
    confirmed: answer?.verdict === 'approved' ? CONFIRMED_USER : CONFIRMED_NOT_NEEDED,
    ...(selectedOption(tool) === undefined ? {} : { selectedOption: selectedOption(tool) }),
    success,
    pastTenseMessage: tool.title ?? tool.name ?? tool.id,
    ...(mapToolContent(tool) === undefined ? {} : { content: mapToolContent(tool) }),
    ...(success
      ? {}
      : { error: { message: `producer marked the tool call ${tool.wireStatus ?? 'failed'}` } }),
  };
}

function cancelledToolState(tool: ToolBuilder): ToolCallState {
  const answer = permissionAnswer(tool);
  const denied = answer?.verdict === 'denied';
  return {
    ...toolBase(tool),
    status: TOOL_CANCELLED,
    reason: denied ? CANCEL_DENIED : CANCEL_SKIPPED,
    ...(answer?.verdict === undefined ? {} : { reasonMessage: `permission ${answer.verdict}` }),
    ...(selectedOption(tool) === undefined ? {} : { selectedOption: selectedOption(tool) }),
  };
}

function pendingToolState(tool: ToolBuilder): ToolCallState {
  const ask = permissionAsk(tool);
  return {
    ...toolBase(tool),
    status: TOOL_PENDING,
    ...(tool.title === undefined ? {} : { confirmationTitle: tool.title }),
    ...(mapOptions(ask?.options) === undefined ? {} : { options: mapOptions(ask?.options) }),
  };
}

function streamingToolState(tool: ToolBuilder): ToolCallState {
  const title = tool.title ?? tool.name ?? tool.id;
  return {
    toolCallId: tool.id,
    toolName: tool.name ?? title,
    displayName: title,
    invocationMessage: title,
    status: TOOL_STREAMING,
    ...(tool.rawInput === undefined
      ? {}
      : {
          partialInput:
            typeof tool.rawInput === 'string' ? tool.rawInput : stableJson(tool.rawInput),
        }),
    _meta: toolMeta(tool),
  };
}

function runningToolState(tool: ToolBuilder): ToolCallState {
  const answer = permissionAnswer(tool);
  return {
    ...toolBase(tool),
    status: TOOL_RUNNING,
    confirmed: answer?.verdict === 'approved' ? CONFIRMED_USER : CONFIRMED_NOT_NEEDED,
    ...(selectedOption(tool) === undefined ? {} : { selectedOption: selectedOption(tool) }),
    ...(mapToolContent(tool) === undefined ? {} : { content: mapToolContent(tool) }),
  };
}

type ToolFamily = 'completed' | 'failed' | 'cancelled' | 'pending' | 'streaming' | 'running';

function permissionToolFamily(tool: ToolBuilder): ToolFamily | undefined {
  const answer = permissionAnswer(tool);
  if (answer?.verdict === 'denied') return 'cancelled';
  if (answer?.verdict === 'cancelled') return 'cancelled';
  const ask = permissionAsk(tool);
  if (ask === undefined) return undefined;
  if (answer !== undefined) return undefined;
  return 'pending';
}

function wireToolFamily(tool: ToolBuilder): ToolFamily {
  if (tool.wireStatus === 'completed') return 'completed';
  if (tool.wireStatus !== undefined) {
    if (/fail|error/i.test(tool.wireStatus)) return 'failed';
  }
  // ACP `pending` means the call exists but execution has not started; unlike
  // AHP `pending-confirmation` it carries no evidence that input is needed.
  // Its input is often still partial, so streaming is the truthful pre-run state.
  if (tool.wireStatus === undefined) return 'streaming';
  if (tool.wireStatus === 'pending') return 'streaming';
  if (tool.wireStatus === 'in_progress') return 'running';
  return failMap(`unmapped tool status ${JSON.stringify(tool.wireStatus)}`);
}

function toolFamily(tool: ToolBuilder): ToolFamily {
  const permission = permissionToolFamily(tool);
  if (permission !== undefined) return permission;
  return wireToolFamily(tool);
}

const TOOL_FAMILY_MAPPERS = new Map<ToolFamily, (tool: ToolBuilder) => ToolCallState>([
  ['completed', tool => terminalToolState(tool, true)],
  ['failed', tool => terminalToolState(tool, false)],
  ['cancelled', cancelledToolState],
  ['pending', pendingToolState],
  ['streaming', streamingToolState],
  ['running', runningToolState],
]);

function mapTool(tool: ToolBuilder): ToolCallState {
  const mapper = TOOL_FAMILY_MAPPERS.get(toolFamily(tool));
  if (mapper === undefined) throw new SessionStoreMappingError('internal unmapped tool family');
  return mapper(tool);
}

function responseParts(turn: TurnBuilder): ResponsePart[] {
  return turn.entries.map(entry => {
    if (entry.kind === 'part') return entry.part;
    const tool = turn.tools.get(entry.toolId);
    if (tool === undefined) {
      throw new SessionStoreMappingError(`internal tool ordering missing ${entry.toolId}`);
    }
    return { kind: PART_TOOL, toolCall: mapTool(tool) };
  });
}

const millis = (iso: string): number | undefined => {
  const value = Date.parse(iso);
  return Number.isNaN(value) ? undefined : value;
};

function duration(
  startedAt: string | undefined,
  stoppedAt: string | undefined
): number | undefined {
  if (startedAt === undefined || stoppedAt === undefined) return undefined;
  const start = millis(startedAt);
  const stop = millis(stoppedAt);
  if (start === undefined) return undefined;
  if (stop === undefined) return undefined;
  if (stop < start) return undefined;
  return stop - start;
}

function finishTurn(turn: TurnBuilder): Turn {
  return {
    id: turn.id,
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
    ...(duration(turn.startedAt, turn.stoppedAt) === undefined
      ? {}
      : { duration: duration(turn.startedAt, turn.stoppedAt) }),
    message: { text: turn.inputText, origin: { kind: MESSAGE_USER } },
    responseParts: responseParts(turn),
    usage: turn.usage,
    state: turn.state ?? TURN_ERROR,
  };
}

function activeTurn(turn: TurnBuilder, modifiedAt: string): ActiveTurn {
  return {
    id: turn.id,
    startedAt: turn.startedAt ?? modifiedAt,
    message: { text: turn.inputText, origin: { kind: MESSAGE_USER } },
    responseParts: responseParts(turn),
    usage: turn.usage,
  };
}

const newestTimestamp = (rows: readonly SessionJournalRow[]): string | undefined => {
  for (const row of [...rows].reverse()) {
    if (row.ts !== undefined) return row.ts;
  }
  return undefined;
};

function firstPromptTitle(rows: readonly SessionJournalRow[]): string | undefined {
  const text = rows.find(row => row.kind === 'prompt' && typeof row.text === 'string')?.text;
  if (text === undefined) return undefined;
  const line = text
    .split('\n')
    .find(value => value.trim() !== '')
    ?.trim();
  if (line === undefined || line === '') return undefined;
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

const rowStrings = (rows: readonly SessionJournalRow[], key: 'key' | 'bead'): string[] => {
  const values: string[] = [];
  for (const row of rows) {
    const value = key === 'key' ? row.key : row.bead;
    if (typeof value === 'string' && value !== '' && !values.includes(value)) values.push(value);
  }
  return values;
};

/** Best-effort worktree binding carried by real archives: tool updates
 *  report the command cwd. Explicit input always wins; derivation only
 *  fills the otherwise-missing binding. Touched-file locations are not a
 *  working-directory proof, so they never become one here. */
function rawInputCwd(update: unknown): string | undefined {
  if (!isRecord(update)) return undefined;
  const rawInput = update.rawInput;
  if (!isRecord(rawInput)) return undefined;
  return asString(rawInput.cwd);
}

function deriveWorktree(rows: readonly SessionJournalRow[]): string | undefined {
  for (const row of rows) {
    const cwd = rawInputCwd(row.update);
    if (cwd !== undefined) return cwd;
  }
  return undefined;
}

function buildExtensions(
  input: SessionJournalInput,
  agentId: string | undefined,
  worktree: string | undefined,
  beads: readonly string[] | undefined
): Record<string, unknown> {
  const extensions: Record<string, unknown> = { ...input.extensions };
  if (agentId !== undefined) extensions['x-bro-agent-id'] = agentId;
  if (worktree !== undefined) extensions['x-bro-worktree'] = worktree;
  if (beads !== undefined && beads.length > 0) extensions['x-bro-beads'] = [...beads];
  assertBroExtensions(extensions);
  return extensions;
}

function chatStatus(completed: Turn[], active: ActiveTurn | undefined): ChatState['status'] {
  if (active !== undefined) {
    const waiting = active.responseParts.some(
      part => part.kind === PART_TOOL && part.toolCall.status === TOOL_PENDING
    );
    return waiting ? SESSION_INPUT_NEEDED : SESSION_IN_PROGRESS;
  }
  return completed.at(-1)?.state === TURN_ERROR ? SESSION_ERROR : SESSION_IDLE;
}

interface FinishedTurns {
  completed: Turn[];
  active?: ActiveTurn;
}

function mapJournalRows(rows: readonly SessionJournalRow[]): MappingState {
  const state: MappingState = { turns: [] };
  rows.forEach((row, index) => {
    applyRow(state, row, index);
  });
  return state;
}

function finishTurns(state: MappingState, modifiedAt: string): FinishedTurns {
  const completed = state.turns.filter(turn => turn !== state.active).map(finishTurn);
  if (state.active === undefined) return { completed };
  return { completed, active: activeTurn(state.active, modifiedAt) };
}

interface JournalLineage {
  agentId?: string;
  worktree?: string;
  beads?: readonly string[];
}

function journalLineage(input: SessionJournalInput): JournalLineage {
  return compactRecord({
    agentId: input.agentId ?? rowStrings(input.rows, 'key')[0],
    worktree: input.worktree ?? deriveWorktree(input.rows),
    beads: input.beads ?? rowStrings(input.rows, 'bead'),
  }) as JournalLineage;
}

function journalWorkingDirectories(
  input: SessionJournalInput,
  worktree: string | undefined
): readonly string[] | undefined {
  if (input.workingDirectories !== undefined) return input.workingDirectories;
  if (worktree === undefined) return undefined;
  return [worktree];
}

function chatTitle(input: SessionJournalInput, state: MappingState): string {
  return input.title ?? state.title ?? firstPromptTitle(input.rows) ?? input.sessionId;
}

function modifiedTimestamp(input: SessionJournalInput): string {
  return input.modifiedAt ?? newestTimestamp(input.rows) ?? new Date(0).toISOString();
}

function requireSessionId(input: SessionJournalInput): string {
  if (typeof input.sessionId !== 'string') failMap('sessionId must be a non-empty string');
  if (input.sessionId.trim() === '') failMap('sessionId must be a non-empty string');
  return input.sessionId;
}

/** Serialize one bro session journal into one versioned AHP chat document.
 *  Pure apart from the caller-supplied modifiedAt fallback: no filesystem,
 *  no hidden clock when the journal or input carries a timestamp. */
export function serializeJournal(input: SessionJournalInput): AhpChatDocument {
  const sessionId = requireSessionId(input);
  const state = mapJournalRows(input.rows);
  const modifiedAt = modifiedTimestamp(input);
  const turns = finishTurns(state, modifiedAt);
  const lineage = journalLineage(input);
  const extensions = buildExtensions(input, lineage.agentId, lineage.worktree, lineage.beads);
  const workingDirectories = journalWorkingDirectories(input, lineage.worktree);
  const chatState: ChatState = {
    resource: `ahp-chat:/${encodeResource(sessionId)}`,
    title: chatTitle(input, state),
    status: chatStatus(turns.completed, turns.active),
    modifiedAt,
    ...compactRecord({
      origin: input.origin,
      workingDirectories: workingDirectories?.map(uriOrPath),
      activeTurn: turns.active,
      _meta: Object.keys(extensions).length === 0 ? undefined : extensions,
    }),
    turns: turns.completed,
  };
  return { ahpVersion: AHP_DOCUMENT_VERSION, chatState };
}
