/**
 * @broject/providers — the typed provider registry's bindings (spec:
 * specs/bro-ribc.1.md). Core holds the `providers` section and the
 * ProviderEntry union; this package holds the per-kind wire clients —
 * systemone typed calls, openai-compat chat — so a repo without
 * providers configured never pays for them. Consumers pick an entry
 * by name and ask for a surface (`call`, `chat`, `spawn`); they never
 * name a vendor.
 */
export {
  acpCall,
  acpChat,
  acpChildEnv,
  acpClient,
  acpConverse,
  acpModels,
  acpOpen,
  acpPooledTurn,
  acpSessionRetain,
  acpWorkerArgv,
  promptText,
  shellWords,
  isSystemoneFamily,
} from './acp.ts';
export type { AcpPeer, AcpRetainedSession, AcpUsage, PooledTurnOpts } from './acp.ts';
export { AcpDeadLoopError, AcpDeadLoopGuard } from './acp-guard.ts';
export {
  ACP_COOLDOWN_DEFAULT_MS,
  AcpLaneCooldown,
  acpWallOf,
  armWallFromError,
} from './acp-cooldown.ts';
export { AcpCooldownError } from './acp-cooldown.ts';
export { AcpConfigError, AcpUnknownModelError } from './acp.ts';
export type {
  AcpArmedWall,
  AcpCooldownOptions,
  AcpWallCheck,
  AcpWallRefusal,
  AcpWallSignal,
} from './acp-cooldown.ts';
export type { AcpCharge, AcpDeadLoopOptions, AcpGuardCtx } from './acp-guard.ts';
export { AcpTerminals } from './acp-terminal.ts';
export type { TerminalFollow, TerminalFollower } from './acp-terminal.ts';
export { AGENT_USAGE_THROTTLE_MS, agentTurnPlane, toolPayload } from './acp-events.ts';
export type { AgentTurnPlane, AgentTurnPlaneOpts, Toolish } from './acp-events.ts';
export type { ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk/unstable';
export {
  newSpanId,
  newTraceId,
  otelEndpoint,
  otelEvent,
  otelHeader,
  otelJournal,
  otelJournalPath,
  otelParent,
  otelSpan,
  postDetached,
  setAmbient,
} from './otel.ts';
export type { OtelCtx, OtelSpan } from './otel.ts';
export { AcpWorkerError, renderAcpUpdate, runAcpWorker } from './acp-worker.ts';
export type { AcpWorkerSpec } from './acp-worker.ts';
export { runAcpSessionView } from './acp-session-view.ts';
export type { AcpSessionViewResult, AcpSessionViewSpec } from './acp-session-view.ts';
export { AcpRenderer, safe } from '@broject/acp-session';
export type {
  PermissionRequestLike,
  RenderOpts,
  SessionUpdateLike,
} from '@broject/acp-session';
export { acpProxy, runAcpProxy } from './acp-proxy.ts';
export type {
  AcpAgentOverlay,
  AcpAgentTurn,
  AcpProxyOptions,
  AcpProxyPermissionCall,
  AcpProxyPermissionVerdict,
  AcpProxySeam,
  AcpProxyToolCall,
} from './acp-proxy.ts';
export { cliChat, expandPromptFile } from './cli.ts';
export { openaiCompatChat } from './openai.ts';
export { providerClient } from './registry.ts';
export type {
  AcpClientBridge,
  AcpSeam,
  ProviderCall,
  ProviderChat,
  ProviderChatResult,
  ProviderClient,
} from './registry.ts';
export { systemoneCall } from './systemone.ts';
export type { ApiTarget, ProviderWireOpts } from './systemone.ts';
// typed-contract keyspace guards — the prose path validates its
// probabilities map against the asked criteria with the same rule
export { isLevelKey, isProbsOn } from './typed.ts';
// the shared transport — the judge package's http helpers moved here
// with the bindings that use them; consumers re-export, not reimplement
export {
  clamp01,
  isNum,
  isProbs,
  mapUsage,
  objOr,
  postJson,
  rateLimitSignal,
  remaining,
  stripTrailingSlashes,
} from './http.ts';
export type { FetchFn, HttpResult, RateLimitSignal, RetryWhen } from './http.ts';
