export type { ExitGate, PrActState, PrCheck } from './types.ts';
export type { ReopenedThread } from './reopened.ts';
export { detectReopenedThreads } from './reopened.ts';
export type { ResolveEvent, ResolveLedger } from './resolve-log.ts';
export { fileResolveLog, resolveLedger, resolveLogPath } from './resolve-log.ts';
export { fetchPrActState } from './state.ts';
export {
  applyBotPatterns,
  compileConfiguredPattern,
  noteReferencesHead,
  scopeReviewNotes,
  summarizeWatchedNotes,
} from './notes.ts';
export type {
  NoteReviewerState,
  ReviewNoteScope,
  ScopedReviewNotes,
  WatchedNotesSummary,
} from './notes.ts';
export { staleStatus } from './stale-status.ts';
export { failingCiChecks, gatedCiChecks, isSast, liveSastChecks } from './state.ts';
export type { FetchPrActStateOpts } from './state.ts';
export {
  ACT_STATE_LOCK_WAIT_MS,
  ACT_STATE_TTL_MS,
  prStateCache,
} from './state-cache.ts';
export type { PrStateCache } from './state-cache.ts';
export { terminalCoverage } from './coverage.ts';
export type { TerminalCoverage } from './coverage.ts';
export { clearHandoff, listHandoffs, readHandoff, writeHandoff } from './handoff.ts';
export type { HandoffRecord } from './handoff.ts';
export { readCachedTerminalState } from './state-cache.ts';
export { evaluateExitGate } from './exit-gate.ts';
export { docsOnly, effectiveMaxRounds, isDocsPath } from './docs.ts';
export { gatePending, waitForGate } from './wait.ts';
export type { GateWaitResult, GateWake, WaitOptions } from './wait.ts';
export {
  ACT_ACTIONS,
  parseActPlan,
  PLAN_KIND as ACT_PLAN_KIND,
  PLAN_VERSION as ACT_PLAN_VERSION,
} from './plan.ts';
export type { ActAction, ActPlan, ActThreadVerdict } from './plan.ts';
export {
  acquireMergeSlot,
  mergeSlotHolder,
  parseAcquire,
  parseCheck,
  releaseMergeSlot,
  slotOwnerProcess,
} from './merge-slot.ts';
export type { MergeSlot, SlotOwnerProcess } from './merge-slot.ts';
export { actConnector } from './connector.ts';
export {
  deadWatchPlan,
  deadWatchPlanAsync,
  hasLiveWatch,
  hasLiveWatchAsync,
  hasRecentBlockedVerdict,
  listWatches,
  listWatchesAsync,
  rearmWatches,
  watchBegin,
  watchEnd,
  watchHeartbeat,
  watchMarkerKind,
  watchRefresh,
  watchRetire,
  watchVerdict,
} from './pending-watch.ts';
export type { ListedWatch, PendingWatch, RearmPlan, RearmResult } from './pending-watch.ts';
export { checkHistory, checkHistoryPath, fileCheckHistory } from './check-history.ts';
export type { CheckHistory, CheckObservation } from './check-history.ts';
export { bareUrl } from './wait.ts';
export {
  digestGatedFetcher,
  type DigestFetchResult,
  type DigestGatedFetcher,
  type DigestProbe,
} from './digest-fetch.ts';
