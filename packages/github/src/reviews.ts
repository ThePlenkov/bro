/**
 * GitHub ReviewFacade — the review-host capability implemented over the
 * `gh` CLI. Ported from act/github.ts and debt/github.ts — same calls,
 * same semantics, normalized onto the domain types in @broject/core/review.
 */
import {
  bodyMeta,
  gh,
  ghAsync,
  ghHost,
  ghJson,
  ghJsonAsync,
  ghTry,
  ghTryAsync,
  isDevinGhQuotaError,
  isDevinGhQuotaText,
  pooled,
  prLink,
  resolveRepo,
  resolveRepoAsync,
  stripMeta,
  withMeta,
} from '@broject/core';
import { githubRefIdentity } from '@broject/core';
import { checkAnnotations } from './annotations.ts';
import { checkAnnotationsAsync } from './annotations-async.ts';
import { splitRepo as parts } from './repo.ts';
import type {
  ApprovalProbeOpts,
  ApprovalVerdict,
  CheckInfo,
  CreatePrInput,
  CreatedPr,
  MergeOpts,
  MergeRoute,
  MergedPr,
  MergedPrInfo,
  MergedPrQuery,
  MergedPrScan,
  PrLabelOp,
  PrMeta,
  PrTarget,
  ReviewComment,
  ReviewFacade,
  ReviewNote,
  ReactionKind,
  ReactionResult,
  RequiredCheckSpec,
  RequiredCheckSnapshot,
  ReviewThread,
  ReviewThreadMutation,
  ReviewThreadMutationOutcome,
  ScanOpts,
  StackMembership,
  VetoReview,
} from '@broject/core';

// --- PR state -----------------------------------------------------------------

/** Current github.com exposes merge routing and the gate evidence this
 *  metadata probe batches on the PR object. GHES schemas may not, so the
 *  essential metadata query keeps those fields only on github.com; other
 *  hosts keep the older probe fallbacks. */
function includeCurrentGithubPrFields(): boolean {
  return ghHost() === 'github.com';
}

function inlineGateEvidenceFields(enabled = true): string {
  if (!enabled || !includeCurrentGithubPrFields()) return '';
  // The rollup field shapes come from a live-validated github.com probe.
  // Like upstream `gh pr checks`, this query reads them through the head
  // commit rather than the PR convenience field; first-page incompleteness
  // still falls back to `gh pr checks`, which owns pagination semantics.
  return (
    ' reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved isOutdated comments(first:100){nodes{author{login __typename} path line body createdAt}}}}' +
    ' files(first:100){pageInfo{hasNextPage} nodes{path changeType}}' +
    ' commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename' +
    ' ... on CheckRun{name status conclusion startedAt isRequired(pullRequestNumber:$pr) checkSuite{app{databaseId} workflowRun{event workflow{name}}}}' +
    ' ... on StatusContext{context state isRequired(pullRequestNumber:$pr)}}}}}}}'
  );
}

function prMetaQuery(includeInlineEvidence = true): string {
  const mergeRouteFields = includeCurrentGithubPrFields()
    ? ' isMergeQueueEnabled stack{number}'
    : '';
  // Keep the three document-level closers out of the evidence interpolation
  // suffix: a brace directly after `${inlineGateEvidenceFields()` is the
  // template substitution terminator, not GraphQL output.
  const closeDocument = '}}}';
  return `query($o:String!,$r:String!,$pr:Int!){viewer{login} repository(owner:$o,name:$r){pullRequest(number:$pr){headRefOid headRefName baseRefName mergeable mergeStateStatus state url isDraft reviewDecision mergedBy{login} mergeCommit{oid}${mergeRouteFields} reviews(first:100){pageInfo{hasNextPage} nodes{commit{oid}}} labels(first:100){pageInfo{hasNextPage} nodes{name}}${inlineGateEvidenceFields(includeInlineEvidence)}${closeDocument}`;
}

function mergeRouteOf(pr: {
  baseRefName: string;
  isMergeQueueEnabled?: boolean | null;
  stack?: { number?: number | null } | null;
}): MergeRoute | undefined {
  if (!includeCurrentGithubPrFields()) return undefined;
  return {
    base: pr.baseRefName === '' ? undefined : pr.baseRefName,
    stacked: pr.stack !== undefined && pr.stack !== null,
    queued: typeof pr.isMergeQueueEnabled === 'boolean' ? pr.isMergeQueueEnabled : undefined,
  };
}

interface GraphqlCommentNode {
  author?: { login?: string; __typename?: string } | null;
  path?: string;
  line?: number | null;
  body?: string;
  createdAt?: string;
}

interface GraphqlThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  comments: {
    nodes: GraphqlCommentNode[];
  };
}

interface GraphqlCheckRunNode {
  __typename: 'CheckRun';
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  isRequired: boolean;
  checkSuite: {
    app: { databaseId?: number | string | null } | null;
    workflowRun: {
      event: string | null;
      workflow: { name: string | null } | null;
    } | null;
  };
}

interface GraphqlStatusContextNode {
  __typename: 'StatusContext';
  context: string;
  state: string;
  isRequired: boolean;
}

type PrMetaNode = {
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  state: string;
  url: string;
  isDraft: boolean;
  reviewDecision?: string | null;
  mergedBy?: { login?: string | null } | null;
  mergeCommit?: { oid?: string | null } | null;
  isMergeQueueEnabled?: boolean | null;
  stack?: { number?: number | null } | null;
  reviews?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: Array<{ commit?: { oid?: string | null } | null } | null> | null;
  } | null;
  labels?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: Array<{ name?: string | null } | null> | null;
  } | null;
  reviewThreads?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: Array<unknown> | null;
  } | null;
  files?: {
    pageInfo?: { hasNextPage?: boolean | null } | null;
    nodes?: Array<unknown> | null;
  } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: { hasNextPage?: boolean | null } | null;
            nodes?: Array<unknown> | null;
          } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
};

type PrMetaResponse = {
  data?: {
    viewer?: { login?: string | null } | null;
    repository?: { pullRequest?: PrMetaNode };
  };
  errors?: unknown;
};

function prMetaArgs(t: PrTarget, includeInlineEvidence = true): string[] {
  const { owner, name } = parts(t.repo);
  return [
    'api',
    'graphql',
    '-f',
    `query=${prMetaQuery(includeInlineEvidence)}`,
    '-f',
    `o=${owner}`,
    '-f',
    `r=${name}`,
    '-F',
    `pr=${t.pr}`,
  ];
}

type PagedNodes<T> = {
  pageInfo?: { hasNextPage?: boolean | null } | null;
  nodes?: Array<T | null> | null;
} | null;

function recordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Nodes of an explicitly closed first page — undefined for every
 *  incomplete or malformed shape. A missing connection, missing pageInfo,
 *  a truncated page, an absent nodes array, or a null node must never
 *  masquerade as complete empty evidence. */
function firstPageNodeValues(page: unknown): unknown[] | undefined {
  if (!recordValue(page)) return undefined;
  const pageInfo = page.pageInfo;
  if (!recordValue(pageInfo) || pageInfo.hasNextPage !== false) return undefined;
  const nodes = page.nodes;
  if (!Array.isArray(nodes)) return undefined;
  if (nodes.some(node => node === null)) return undefined;
  return nodes;
}

function nonemptyString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return value !== '';
}

function pagedStringValues<T>(
  page: PagedNodes<T> | undefined,
  select: (node: T) => string | null | undefined
): string[] | undefined {
  const nodes = firstPageNodeValues(page);
  if (nodes === undefined) {
    return undefined;
  }
  const values: string[] = [];
  for (const node of nodes) {
    const value = select(node as T);
    if (!nonemptyString(value)) {
      return undefined;
    }
    values.push(value);
  }
  // reviewedShas consumes this as round evidence: one head reviewed ten
  // times is still one round. Dedupe here so the metadata projection has
  // the same shape as the REST probe; duplicate labels are harmless.
  return [...new Set(values)];
}

function inlineThreadNode(value: unknown): value is GraphqlThreadNode {
  if (!recordValue(value)) return false;
  if (!nonemptyString(value.id)) return false;
  if (typeof value.isResolved !== 'boolean' || typeof value.isOutdated !== 'boolean') {
    return false;
  }
  const comments = value.comments;
  if (!recordValue(comments) || !Array.isArray(comments.nodes)) return false;
  return comments.nodes.every(recordValue);
}

/** Thread evidence inlined in prMeta — only a complete well-formed first
 *  page. Conversion deliberately delegates to the paginated probe's own
 *  mapper so inline and fallback threads cannot diverge semantically. */
function inlineReviewThreads(page: unknown): ReviewThread[] | undefined {
  const nodes = firstPageNodeValues(page);
  if (nodes === undefined) return undefined;
  const valid: GraphqlThreadNode[] = [];
  for (const node of nodes) {
    if (!inlineThreadNode(node)) return undefined;
    valid.push(node);
  }
  return toReviewThreads(valid);
}

/** Changed paths inlined in prMeta. GraphQL file rows expose only the
 *  current path: unlike REST they carry no previous_filename, so a
 *  RENAMED row makes this evidence incomplete even when the page is
 *  otherwise well-formed. Returning undefined sends the caller to the
 *  REST probe, which reports both the old and the new path. */
function inlineFiles(page: unknown): string[] | undefined {
  const nodes = firstPageNodeValues(page);
  if (nodes === undefined) return undefined;
  const files: string[] = [];
  for (const node of nodes) {
    if (!recordValue(node)) return undefined;
    if (!nonemptyString(node.path) || typeof node.changeType !== 'string') return undefined;
    if (node.changeType === 'RENAMED') return undefined;
    files.push(node.path);
  }
  return files;
}

type NullableStringField = 'conclusion' | 'startedAt' | 'event' | 'name';

function nullableStringField(obj: Record<string, unknown>, key: NullableStringField): boolean {
  if (!Object.hasOwn(obj, key)) return false;
  let value: unknown;
  switch (key) {
    case 'conclusion':
      value = obj.conclusion;
      break;
    case 'startedAt':
      value = obj.startedAt;
      break;
    case 'event':
      value = obj.event;
      break;
    case 'name':
      value = obj.name;
      break;
  }
  return value === null || typeof value === 'string';
}

function validDatabaseId(app: Record<string, unknown>): boolean {
  if (!Object.hasOwn(app, 'databaseId')) return false;
  const id = app.databaseId;
  return id === null || typeof id === 'number' || typeof id === 'string';
}

function validWorkflow(value: unknown): boolean {
  if (value === null) return true;
  return recordValue(value) && nullableStringField(value, 'name');
}

function validWorkflowRun(value: unknown): boolean {
  if (value === null) return true;
  if (!recordValue(value)) return false;
  if (!nullableStringField(value, 'event')) return false;
  if (!Object.hasOwn(value, 'workflow')) return false;
  return validWorkflow(value.workflow);
}

function validCheckSuiteApp(app: unknown): boolean {
  if (app === null) return true;
  return recordValue(app) && validDatabaseId(app);
}

function validCheckSuite(value: unknown): boolean {
  if (!recordValue(value)) return false;
  if (!Object.hasOwn(value, 'app') || !Object.hasOwn(value, 'workflowRun')) return false;
  return validCheckSuiteApp(value.app) && validWorkflowRun(value.workflowRun);
}

function inlineCheckRunNode(value: unknown): value is GraphqlCheckRunNode {
  if (!recordValue(value)) return false;
  return (
    value.__typename === 'CheckRun' &&
    nonemptyString(value.name) &&
    typeof value.status === 'string' &&
    nullableStringField(value, 'conclusion') &&
    nullableStringField(value, 'startedAt') &&
    typeof value.isRequired === 'boolean' &&
    validCheckSuite(value.checkSuite)
  );
}

function inlineStatusContextNode(value: unknown): value is GraphqlStatusContextNode {
  if (!recordValue(value)) return false;
  return (
    value.__typename === 'StatusContext' &&
    nonemptyString(value.context) &&
    typeof value.state === 'string' &&
    typeof value.isRequired === 'boolean'
  );
}

/** The rollup bucket mapping `gh pr checks` applies. Unlike bro's older
 *  commit-evidence mapper, NEUTRAL is skipping and every queued/expected/
 *  in-progress shape is pending; keep this small mapping aligned with
 *  upstream gh rather than reusing the post-merge evidence mapping. */
const GH_PR_ROLLUP_BUCKET = new Map<string, string>([
  ['SUCCESS', 'pass'],
  ['SKIPPED', 'skipping'],
  ['NEUTRAL', 'skipping'],
  ['ERROR', 'fail'],
  ['FAILURE', 'fail'],
  ['TIMED_OUT', 'fail'],
  ['ACTION_REQUIRED', 'fail'],
  ['CANCELLED', 'cancel'],
]);

function ghRollupBucket(verdict: string): string {
  return GH_PR_ROLLUP_BUCKET.get(verdict) ?? 'pending';
}

interface InlineRollupRow {
  key: string;
  startedMs: number;
  required: boolean;
  info: CheckInfo;
}

function startedMs(value: string | null): number {
  if (value === null) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function checkRunRollupRow(node: GraphqlCheckRunNode): InlineRollupRow {
  const status = node.status.toUpperCase();
  const verdict = (status === 'COMPLETED' ? (node.conclusion ?? '') : status).toUpperCase();
  const info: CheckInfo = {
    name: node.name,
    state: verdict,
    bucket: ghRollupBucket(verdict),
  };
  const databaseId = node.checkSuite.app?.databaseId;
  if (databaseId !== null && databaseId !== undefined) {
    info.app = String(databaseId);
  }
  const workflowRun = node.checkSuite.workflowRun;
  return {
    // gh dedupes a check run by name + workflow identity + event. Encode
    // the tuple as JSON so slashes inside any component cannot collide.
    key: JSON.stringify([
      'check-run',
      node.name,
      workflowRun?.workflow?.name ?? '',
      workflowRun?.event ?? '',
    ]),
    startedMs: startedMs(node.startedAt),
    required: node.isRequired,
    info,
  };
}

function statusContextRollupRow(node: GraphqlStatusContextNode): InlineRollupRow {
  const state = node.state.toUpperCase();
  return {
    key: JSON.stringify(['status-context', node.context]),
    // StatusContext has no startedAt in the gh rollup shape; the host's
    // first-page order is the tie-breaker, preserved by Array.sort's
    // stability at this zero timestamp.
    startedMs: 0,
    required: node.isRequired,
    info: {
      name: node.context,
      state,
      bucket: ghRollupBucket(state),
    },
  };
}

function inlineRollupRow(value: unknown): InlineRollupRow | undefined {
  if (inlineCheckRunNode(value)) return checkRunRollupRow(value);
  if (inlineStatusContextNode(value)) return statusContextRollupRow(value);
  return undefined;
}

/** Upstream gh sorts newest first and keeps one row per status context or
 *  per check-run name/workflow/event identity. Do the same inside the
 *  complete first page; when the page itself is incomplete the caller
 *  never gets here and `gh pr checks` retains its exact pagination. */
function dedupeRollupRows(rows: InlineRollupRow[]): InlineRollupRow[] {
  const sorted = [...rows].sort((a, b) => b.startedMs - a.startedMs);
  const seen = new Set<string>();
  const out: InlineRollupRow[] = [];
  for (const row of sorted) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    out.push(row);
  }
  return out;
}

/** The single head commit's rollup, or undefined when the commit wrapper
 *  itself is malformed. `last:1` has no paginated-evidence contract of its
 *  own; anything other than one well-formed node is not safe to interpret
 *  as check evidence. A present null rollup is preserved as null because
 *  that is the host's complete no-rollup answer. */
function rollupFromHeadCommit(commits: unknown): unknown {
  if (!recordValue(commits) || !Array.isArray(commits.nodes)) return undefined;
  if (commits.nodes.length !== 1) return undefined;
  const node = commits.nodes[0];
  if (!recordValue(node)) return undefined;
  const commit = node.commit;
  if (!recordValue(commit) || !Object.hasOwn(commit, 'statusCheckRollup')) return undefined;
  return commit.statusCheckRollup;
}

/** Check and required-check evidence from one complete rollup page.
 *  A null statusCheckRollup is complete empty evidence: the existing
 *  digest probe explicitly reads that host answer as no contexts and
 *  zero pending checks. A missing field is malformed metadata, and a
 *  present rollup with a missing/malformed/truncated contexts connection
 *  stays absent too, so `gh pr checks` answers instead. */
function inlineCheckEvidence(
  rollup: unknown
): { checks: CheckInfo[]; requiredChecks: CheckInfo[] } | undefined {
  if (rollup === null) {
    return { checks: [], requiredChecks: [] };
  }
  if (rollup === undefined) return undefined;
  if (!recordValue(rollup)) return undefined;
  const nodes = firstPageNodeValues(rollup.contexts);
  if (nodes === undefined) return undefined;
  const rows: InlineRollupRow[] = [];
  for (const node of nodes) {
    const row = inlineRollupRow(node);
    if (row === undefined) return undefined;
    rows.push(row);
  }
  const deduped = dedupeRollupRows(rows);
  const checks = deduped.map(row => row.info);
  const requiredChecks = deduped.filter(row => row.required).map(row => row.info);
  return { checks, requiredChecks };
}

function upperOrUnknown(value: string | undefined): string {
  return (value || 'UNKNOWN').toUpperCase();
}

function optionalValue<T>(value: T | null): T | undefined {
  return value ?? undefined;
}

function loginOf(value: { login?: string | null } | null | undefined): string | undefined {
  return value?.login ?? undefined;
}

function oidOf(value: { oid?: string | null } | null | undefined): string | undefined {
  return value?.oid ?? undefined;
}

function projectLifecycleMeta(pr: PrMetaNode) {
  return {
    state: upperOrUnknown(pr.state),
    isDraft: pr.isDraft,
    url: pr.url,
    headSha: pr.headRefOid,
    headRef: pr.headRefName,
    baseRef: pr.baseRefName,
    mergeable: upperOrUnknown(pr.mergeable),
    mergeState: upperOrUnknown(pr.mergeStateStatus),
  };
}

function projectReviewerMeta(raw: PrMetaResponse, pr: PrMetaNode) {
  return {
    viewerLogin: loginOf(raw.data?.viewer),
    reviewedShas: pagedStringValues(pr.reviews, node => oidOf(node.commit)),
    labels: pagedStringValues(pr.labels, node => node.name),
    mergeRoute: mergeRouteOf(pr),
  };
}

function projectInlineMeta(pr: PrMetaNode) {
  const checkEvidence = includeCurrentGithubPrFields()
    ? inlineCheckEvidence(rollupFromHeadCommit(pr.commits))
    : undefined;
  return {
    threads: inlineReviewThreads(pr.reviewThreads),
    files: inlineFiles(pr.files),
    checks: checkEvidence?.checks,
    requiredChecks: checkEvidence?.requiredChecks,
  };
}

function projectOutcomeMeta(pr: PrMetaNode) {
  return {
    reviewDecision: optionalValue(pr.reviewDecision),
    mergedBy: loginOf(pr.mergedBy),
    mergeSha: oidOf(pr.mergeCommit),
  };
}

function projectPrMeta(raw: PrMetaResponse, prNumber: number): PrMeta {
  const pr = raw.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`pull request #${prNumber} not found`);
  }
  return {
    ...projectLifecycleMeta(pr),
    ...projectReviewerMeta(raw, pr),
    ...projectInlineMeta(pr),
    ...projectOutcomeMeta(pr),
  };
}

function usablePrMetaResponse(raw: PrMetaResponse): boolean {
  return raw.data?.repository?.pullRequest != null;
}

function graphqlResponseErrored(raw: PrMetaResponse): boolean {
  return Array.isArray(raw.errors) ? raw.errors.length > 0 : raw.errors !== undefined;
}

const METADATA_PERMISSION_MARKERS = [
  'resource not accessible',
  'not been granted',
  'insufficient permission',
  'permission',
  'forbidden',
  'unauthorized',
] as const;

function metadataPermissionFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return METADATA_PERMISSION_MARKERS.some(marker => lower.includes(marker));
}

function erroredWithoutPr(raw: PrMetaResponse): boolean {
  return !usablePrMetaResponse(raw) && graphqlResponseErrored(raw);
}

/** The batched metadata query optimizes the common permission set, but its
 *  optional gate fields must not make lifecycle metadata unavailable to a
 *  token that can read the PR itself. A partial pullRequest payload is
 *  already usable (missing optional evidence falls back per-field); only a
 *  failed or PR-less errored document retries with the essential query. */
function responseNeedsEssentialRetry(raw: PrMetaResponse): boolean {
  return erroredWithoutPr(raw) && metadataPermissionFailure(JSON.stringify(raw.errors));
}

function errorNeedsEssentialRetry(err: unknown): boolean {
  return err instanceof Error && metadataPermissionFailure(err.message);
}

function prMetaResponse(t: PrTarget): PrMetaResponse {
  try {
    const full = ghJson<PrMetaResponse>(prMetaArgs(t));
    if (!responseNeedsEssentialRetry(full)) return full;
  } catch (err) {
    if (isDevinGhQuotaError(err) || !errorNeedsEssentialRetry(err)) throw err;
  }
  return ghJson<PrMetaResponse>(prMetaArgs(t, false));
}

function prMeta(t: PrTarget): PrMeta {
  return projectPrMeta(prMetaResponse(t), t.pr);
}

function checks(t: PrTarget, requiredOnly = false): CheckInfo[] {
  const args = ['pr', 'checks', String(t.pr), '--repo', t.repo, '--json', 'name,state,bucket'];
  if (requiredOnly) {
    args.push('--required');
  }
  // `gh pr checks` exits 1 when any check is pending/failing — the JSON is
  // still on stdout, so a throwing call would lose exactly the data we need.
  const res = ghTry(args);
  if (res.out.trim().startsWith('[')) {
    return JSON.parse(res.out) as CheckInfo[];
  }
  if (res.code !== 0 && /no (checks|required checks)/i.test(res.err)) {
    return [];
  }
  if (res.code !== 0) {
    throw new Error(`gh pr checks failed: ${res.err}`);
  }
  return [];
}

/** Check-run conclusion → rollup bucket, the mapping `gh pr checks`
 *  applies. Unlisted conclusions fall to `fail`: an unreadable outcome
 *  is never a pass. */
const RUN_CONCLUSION_BUCKET = new Map<string, string>([
  ['success', 'pass'],
  ['neutral', 'pass'],
  ['skipped', 'skipping'],
  ['cancelled', 'cancel'],
]);

/** Commit-status state → rollup bucket; unlisted states read fail. */
const STATUS_STATE_BUCKET = new Map<string, string>([
  ['success', 'pass'],
  ['pending', 'pending'],
]);

interface CommitCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  app?: { id?: number | string } | null;
}

interface CommitStatus {
  context?: string;
  state?: string;
}

const runInfo = (r: CommitCheckRun): CheckInfo => {
  const done = r.status === 'completed';
  const conclusion = r.conclusion ?? '';
  const info: CheckInfo = {
    name: r.name ?? '',
    state: done ? conclusion.toUpperCase() : (r.status ?? 'queued').toUpperCase(),
    bucket: done ? (RUN_CONCLUSION_BUCKET.get(conclusion) ?? 'fail') : 'pending',
  };
  // The reporting app's integration id — the scoping key tree-identical
  // evidence inheritance matches against the ruleset's pin (bro-3ski8).
  if (r.app?.id !== undefined) info.app = String(r.app.id);
  return info;
};

const statusInfo = (st: CommitStatus): CheckInfo => ({
  name: st.context ?? '',
  state: (st.state ?? '').toUpperCase(),
  bucket: STATUS_STATE_BUCKET.get(st.state ?? '') ?? 'fail',
});

/** Every check reported on one commit (BRO-21 evidence) — the commit's
 *  latest check-runs plus its legacy commit statuses, as CheckInfo rows.
 *  A failed host read throws: the evidence engine reads that as
 *  unverifiable, never as "no checks". */
function commitChecks(repo: string, sha: string): CheckInfo[] {
  const base = `repos/${repo}/commits/${sha}`;
  const runs = ghPaged<{ check_runs?: CommitCheckRun[] }, CommitCheckRun>(
    `${base}/check-runs`,
    res => res.check_runs
  );
  const statuses = ghPaged<{ statuses?: CommitStatus[] }, CommitStatus>(
    `${base}/status`,
    res => res.statuses
  );
  return [...runs.map(runInfo), ...statuses.map(statusInfo)].filter(c => c.name !== '');
}

/** The git tree sha a commit carries — the content address BRO-21
 *  evidence compares before inheriting PR-scoped check results. */
function commitTree(repo: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error('commitTree: invalid commit sha');
  const commit = ghJson<{ tree?: { sha?: string } }>(['api', `repos/${repo}/git/commits/${sha}`]);
  return commit.tree?.sha;
}

/** Every page of a 100-per-page endpoint, read until a short page. */
function ghPaged<R, T>(path: string, items: (res: R) => T[] | undefined): T[] {
  const out: T[] = [];
  for (let page = 1; ; page += 1) {
    const batch = items(ghJson<R>(['api', `${path}?per_page=100&page=${page}`])) ?? [];
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

type RulesetRule = {
  type?: string;
  parameters?: {
    required_status_checks?: Array<{
      context?: string;
      integration_id?: number | string | null;
    }>;
  };
};

type Ruleset = {
  id?: number;
  enforcement?: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: RulesetRule[];
};

/** Match the limited glob syntax used by ruleset ref conditions without
 * compiling operator-provided text as a regular expression. */
const refMatches = (pattern: string, ref: string): boolean => {
  let patternIndex = 0;
  let refIndex = 0;
  let starIndex = -1;
  let starRefIndex = -1;
  while (refIndex < ref.length) {
    const token = pattern.charAt(patternIndex);
    if (token === '?' || token === ref.charAt(refIndex)) {
      patternIndex += 1;
      refIndex += 1;
      continue;
    }
    const isStar = token === '*'; // NOSONAR — ref glob character, not a credential
    if (isStar) {
      starIndex = patternIndex++;
      starRefIndex = refIndex;
      continue;
    }
    if (starIndex < 0) {
      return false;
    }
    patternIndex = starIndex + 1;
    refIndex = ++starRefIndex;
  }
  while (pattern.charAt(patternIndex) === '*') {
    patternIndex += 1;
  }
  return patternIndex === pattern.length;
};

/** Branch conditions are written against fully-qualified refs; the PR's
 *  base is the short branch name. Match both spellings so a live ruleset
 *  targeting `refs/heads/main` is neither skipped nor guessed. */
const refNames = (baseRef: string): string[] => [baseRef, `refs/heads/${baseRef}`];

const anyRefMatches = (patterns: readonly string[], baseRef: string): boolean =>
  patterns.some(pattern => refNames(baseRef).some(ref => refMatches(pattern, ref)));

interface RefCondition {
  include: string[];
  exclude: string[];
}

/** `~ALL` is the one metadata token the ruleset API documents as
 *  universal; the local glob matcher spells it `*`. */
const normalizeRefPattern = (ref: string): string => (ref === '~ALL' ? '*' : ref);

const normalizeRefPatterns = (
  patterns: readonly string[] | undefined,
  fallback: string[]
): string[] => (patterns === undefined ? fallback : patterns.map(normalizeRefPattern));

/** Normalize the ruleset's optional ref condition into an explicit
 *  include/exclude policy. An absent include list means all refs. */
const refConditionOf = (ruleset: Ruleset): RefCondition => {
  const condition = ruleset.conditions?.ref_name;
  if (condition === undefined) return { include: ['*'], exclude: [] };
  return {
    include: normalizeRefPatterns(condition.include, ['*']),
    exclude: normalizeRefPatterns(condition.exclude, []),
  };
};

/** Ruleset ref applicability: includes admit, excludes always win. */
const appliesToRef = (ruleset: Ruleset, baseRef: string): boolean => {
  const condition = refConditionOf(ruleset);
  return anyRefMatches(condition.include, baseRef) && !anyRefMatches(condition.exclude, baseRef);
};

/** Every required-check declaration in already-applicable rules, in
 *  declaration order. */
const requiredRuleDeclarations = (
  rules: readonly RulesetRule[]
): Array<{ context?: string; integration_id?: number | string | null }> =>
  rules
    .filter(rule => rule.type === 'required_status_checks')
    .flatMap(rule => rule.parameters?.required_status_checks ?? []);

/** Every required-check declaration of the applicable live rulesets,
 *  in declaration order. */
const requiredDeclarations = (
  rulesets: Ruleset[],
  baseRef: string
): Array<{ context?: string; integration_id?: number | string | null }> =>
  requiredRuleDeclarations(
    rulesets
      .filter(r => r.enforcement !== 'disabled')
      .filter(r => appliesToRef(r, baseRef))
      .flatMap(r => r.rules ?? [])
  );

const contextsFromDeclarations = (
  declarations: readonly { context?: string; integration_id?: number | string | null }[]
): string[] => [
  ...new Set(declarations.flatMap(check => (check.context === undefined ? [] : [check.context]))),
];

const requiredContexts = (rulesets: Ruleset[], baseRef: string): string[] =>
  contextsFromDeclarations(requiredDeclarations(rulesets, baseRef));

/** The required checks with their integration pins (bro-3ski8) —
 *  deduped by context, pinned over unpinned. A pin is strictly more
 *  specific information, so merging duplicate declarations across
 *  rulesets never loses it: an unpinned first declaration upgrades
 *  when a later ruleset pins the same context. A context declared
 *  without integration_id — or with the API's explicit null — accepts
 *  a report from any source, so its spec carries no app. */
/** The integration pin one declaration carries — undefined when the
 *  API answers no id OR an explicit null: String(null) must never
 *  become the literal pin 'null'. */
const pinOf = (check: { integration_id?: number | string | null }): string | undefined => {
  if (check.integration_id == null) return undefined;
  return String(check.integration_id);
};

/** Whether the incoming declaration replaces the spec the merge holds:
 *  a missing spec always yields; a pin is strictly more specific than
 *  no pin, so an unpinned spec upgrades — a pinned one never does. */
const specUpgrades = (
  existing: RequiredCheckSpec | undefined,
  pin: string | undefined
): boolean => {
  if (existing === undefined) return true;
  if (pin === undefined) return false;
  return existing.app === undefined;
};

const specsFromDeclarations = (
  declarations: readonly { context?: string; integration_id?: number | string | null }[]
): RequiredCheckSpec[] => {
  const byName = new Map<string, RequiredCheckSpec>();
  for (const check of declarations) {
    if (check.context === undefined) continue;
    const pin = pinOf(check);
    if (!specUpgrades(byName.get(check.context), pin)) continue;
    const spec: RequiredCheckSpec = { name: check.context };
    if (pin !== undefined) spec.app = pin;
    byName.set(check.context, spec);
  }
  return [...byName.values()];
};

const requiredSpecs = (rulesets: Ruleset[], baseRef: string): RequiredCheckSpec[] =>
  specsFromDeclarations(requiredDeclarations(rulesets, baseRef));

function listedRulesets(raw: unknown): Ruleset[] {
  const pages = Array.isArray(raw) ? raw : [];
  return pages
    .flatMap(page => (Array.isArray(page) ? page : [page]))
    .filter((item): item is Ruleset => typeof item === 'object' && item !== null);
}

function validRequiredStatusCheck(check: unknown): boolean {
  if (typeof check !== 'object' || check === null) return false;
  const declaration = check as { context?: unknown; integration_id?: unknown };
  const integration = declaration.integration_id;
  return (
    typeof declaration.context === 'string' &&
    declaration.context !== '' &&
    (integration == null || typeof integration === 'string' || typeof integration === 'number')
  );
}

function validRequiredStatusParameters(parameters: unknown): boolean {
  if (typeof parameters !== 'object' || parameters === null) return false;
  const checks = (parameters as { required_status_checks?: unknown }).required_status_checks;
  return Array.isArray(checks) && checks.every(validRequiredStatusCheck);
}

function validBranchRule(rule: unknown): rule is RulesetRule {
  if (typeof rule !== 'object' || rule === null) return false;
  const candidate = rule as RulesetRule;
  if (candidate.type !== 'required_status_checks') return true;
  return validRequiredStatusParameters((rule as { parameters?: unknown }).parameters);
}

function branchRules(raw: unknown): RulesetRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  // `--slurp` preserves one array per REST page; a single-page fixture or
  // GHES response can also be the bare rule array. Flattening that shape is
  // not truncation: the CLI owns cursor traversal before JSON reaches us.
  const rows = raw.flatMap(page => (Array.isArray(page) ? page : [page]));
  if (!rows.every(validBranchRule)) return undefined;
  return rows;
}

function snapshotFromBranchRules(rules: readonly RulesetRule[]): RequiredCheckSnapshot {
  const declarations = requiredRuleDeclarations(rules);
  return {
    contexts: contextsFromDeclarations(declarations),
    specs: specsFromDeclarations(declarations),
  };
}

function branchRulesPath(repo: string, baseRef: string): string {
  return `repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`;
}

/** The branch-rules endpoint answers the already-effective rules for the
 *  exact base branch in one call, including `~DEFAULT_BRANCH` rulesets.
 *  Older/unsupported hosts fall back to the ruleset list+detail reads;
 *  wrapper quota is deterministic backpressure and never falls back. */
function branchRuleSnapshot(
  repo: string,
  baseRef: string,
  read: (path: string) => unknown
): RequiredCheckSnapshot | undefined {
  let raw: unknown;
  try {
    raw = read(branchRulesPath(repo, baseRef));
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return undefined;
  }
  const rules = branchRules(raw);
  return rules === undefined ? undefined : snapshotFromBranchRules(rules);
}

async function branchRuleSnapshotAsync(
  repo: string,
  baseRef: string
): Promise<RequiredCheckSnapshot | undefined> {
  let raw: unknown;
  try {
    raw = await ghJsonAsync<unknown>([
      'api',
      '--paginate',
      '--slurp',
      `${branchRulesPath(repo, baseRef)}?per_page=100`,
    ]);
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return undefined;
  }
  const rules = branchRules(raw);
  return rules === undefined ? undefined : snapshotFromBranchRules(rules);
}

const rulesetId = (ruleset: Ruleset): number => {
  if (!Number.isInteger(ruleset.id) || (ruleset.id ?? 0) <= 0) {
    throw new Error(
      `ruleset summary carries no positive numeric id: ${JSON.stringify(ruleset.id)}`
    );
  }
  return ruleset.id as number;
};

/** The list endpoint is summary-only: it deliberately omits `rules`.
 *  Required contexts come ONLY from each non-disabled ruleset's detail
 *  document — never from treating every commit check as required. */
function detailedRulesets(
  repo: string,
  raw: unknown,
  detail: (path: string) => Ruleset
): Ruleset[] {
  return listedRulesets(raw)
    .filter(r => r.enforcement !== 'disabled')
    .map(r => detail(`repos/${repo}/rulesets/${rulesetId(r)}`));
}

/** The PR base's applicable live rulesets, detail documents only. */
function applicableRulesets(
  t: PrTarget,
  knownBaseRef?: string
): { rulesets: Ruleset[]; baseRef: string } {
  const { baseRef } = knownBaseRef === undefined ? prMeta(t) : { baseRef: knownBaseRef };
  const raw = ghJson<unknown>([
    'api',
    '--paginate',
    '--slurp',
    `repos/${t.repo}/rulesets?includes_parents=true&per_page=100`,
  ]);
  const rulesets = detailedRulesets(t.repo, raw, path => ghJson<Ruleset>(['api', path]));
  return { rulesets, baseRef };
}

/** Both ruleset reads from ONE applicable-rulesets resolution — the
 *  contexts and their app pins derive from the same snapshot, so one
 *  evidence poll pays one ruleset fetch and the two answers can never
 *  observe different PR bases (bro-3ski8). */
function requiredCheckSnapshot(t: PrTarget, knownBaseRef?: string): RequiredCheckSnapshot {
  const { baseRef } = knownBaseRef === undefined ? prMeta(t) : { baseRef: knownBaseRef };
  const branch = branchRuleSnapshot(t.repo, baseRef, path =>
    ghJson<unknown>(['api', '--paginate', '--slurp', `${path}?per_page=100`])
  );
  if (branch !== undefined) return branch;
  const { rulesets } = applicableRulesets(t, baseRef);
  return { contexts: requiredContexts(rulesets, baseRef), specs: requiredSpecs(rulesets, baseRef) };
}

function requiredStatusChecks(t: PrTarget, knownBaseRef?: string): string[] {
  return requiredCheckSnapshot(t, knownBaseRef).contexts;
}

function requiredStatusCheckSpecs(t: PrTarget): RequiredCheckSpec[] {
  return requiredCheckSnapshot(t).specs;
}

/** Submitted reviews — each carries the head SHA it reviewed; distinct
 *  SHAs ≈ pushes that entered the review loop. `gh --paginate` owns the
 *  REST cursor traversal inside one CLI invocation; `--slurp` keeps every
 *  page distinguishable so malformed output cannot masquerade as a short
 *  final page. */
function reviewedShasArgs(t: PrTarget): string[] {
  return ['api', '--paginate', '--slurp', `repos/${t.repo}/pulls/${t.pr}/reviews?per_page=100`];
}

function reviewedShaPages(raw: unknown): unknown[][] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length === 0) return undefined;
  for (const page of raw) {
    if (!Array.isArray(page)) return undefined;
  }
  return raw as unknown[][];
}

function reviewedCommitId(review: unknown): string | undefined {
  if (typeof review !== 'object') return undefined;
  if (review === null) return undefined;
  const commit = (review as { commit_id?: unknown }).commit_id;
  if (!nonemptyString(commit)) return undefined;
  return commit;
}

function parseReviewedShasPages(raw: unknown, t: PrTarget): string[] {
  const pages = reviewedShaPages(raw);
  if (pages === undefined) {
    throw new Error(`pull request #${t.pr}: reviewed-sha history unreadable`);
  }
  const shas = new Set<string>();
  for (const page of pages) {
    for (const review of page) {
      const commit = reviewedCommitId(review);
      if (commit === undefined) {
        throw new Error(`pull request #${t.pr}: reviewed-sha history incomplete`);
      }
      shas.add(commit);
    }
  }
  return [...shas];
}

function reviewedShas(t: PrTarget): string[] {
  return parseReviewedShasPages(ghJson<unknown>(reviewedShasArgs(t)), t);
}

// --- review threads -----------------------------------------------------------

interface ThreadPage {
  nodes: GraphqlThreadNode[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

function reviewThreadsQuery(afterClause: string): string {
  return `
    query($o: String!, $r: String!, $pr: Int!, $n: Int!) {
      repository(owner: $o, name: $r) {
        pullRequest(number: $pr) {
          reviewThreads(first: $n${afterClause}) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              isOutdated
              comments(first: 100) {
                nodes { author { login __typename } path line body createdAt }
              }
            }
          }
        }
      }
    }`;
}

function parsePullRequestGraphql<T>(raw: string, t: PrTarget): T {
  const parsed = JSON.parse(raw) as {
    data?: { repository?: { pullRequest?: T } };
    errors?: unknown;
  };
  if (parsed.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
  }
  const pullRequest = parsed.data?.repository?.pullRequest;
  if (!pullRequest) {
    throw new Error(`pull request ${prLink(t.repo, t.pr)} not found`);
  }
  return pullRequest;
}

function requiredPullRequestPage<T>(page: T | undefined, t: PrTarget): T {
  if (page === undefined) {
    throw new Error(`pull request ${prLink(t.repo, t.pr)} not found`);
  }
  return page;
}

function parseThreadPage(raw: string, t: PrTarget): ThreadPage {
  const pullRequest = parsePullRequestGraphql<{ reviewThreads?: ThreadPage }>(raw, t);
  return requiredPullRequestPage(pullRequest.reviewThreads, t);
}

/** GraphQL thread nodes → domain threads — shared by the paginated
 *  per-PR fetch and the bulk scan's inlined first page. */
/** One GraphQL comment node → the facade's shape. */
function toComment(x: ThreadPage['nodes'][number]['comments']['nodes'][number]): ReviewComment {
  return {
    author: x.author?.login ?? 'unknown',
    bot: x.author?.__typename === 'Bot',
    path: x.path ?? null,
    line: x.line ?? null,
    body: x.body ?? '',
    createdAt: x.createdAt ?? '',
  };
}

function toReviewThreads(nodes: ThreadPage['nodes']): ReviewThread[] {
  return nodes.map(n => {
    const comments = n.comments.nodes.map(toComment);
    return {
      id: n.id,
      resolved: n.isResolved,
      outdated: n.isOutdated,
      comment: comments[0] ?? null,
      comments,
    };
  });
}

async function reviewThreads(t: PrTarget): Promise<ReviewThread[]> {
  const { owner, name } = parts(t.repo);
  const nodes: ReviewThread[] = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const raw = await ghAsync([
      'api',
      'graphql',
      '-f',
      `query=${reviewThreadsQuery(afterClause)}`,
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-F',
      `pr=${t.pr}`,
      '-F',
      'n=100',
    ]);
    const page = parseThreadPage(raw, t);
    nodes.push(...toReviewThreads(page.nodes));
    if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) {
      break;
    }
    cursor = page.pageInfo.endCursor;
  }
  return nodes;
}

// --- top-level notes: issue comments ------------------------------------------

interface GraphqlNoteNode {
  id?: string;
  author?: { login?: string; __typename?: string } | null;
  body?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
}

interface NotePage {
  nodes: GraphqlNoteNode[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

function reviewNotesQuery(afterClause: string): string {
  return `
    query($o: String!, $r: String!, $pr: Int!, $n: Int!) {
      repository(owner: $o, name: $r) {
        pullRequest(number: $pr) {
          comments(first: $n${afterClause}) {
            pageInfo { hasNextPage endCursor }
            nodes { id author { login __typename } body createdAt updatedAt url }
          }
        }
      }
    }`;
}

function parseNotePage(raw: string, t: PrTarget): NotePage {
  const pullRequest = parsePullRequestGraphql<{ comments?: NotePage }>(raw, t);
  return requiredPullRequestPage(pullRequest.comments, t);
}

function toNote(node: GraphqlNoteNode): ReviewNote {
  return {
    id: node.id ?? 'unknown',
    author: node.author?.login ?? 'unknown',
    bot: node.author?.__typename === 'Bot',
    body: node.body ?? '',
    createdAt: node.createdAt ?? '',
    ...(node.updatedAt === undefined ? {} : { updatedAt: node.updatedAt }),
    ...(node.url === undefined ? {} : { url: node.url }),
  };
}

/** Pull-request issue comments — the top-level channel advisory bots use.
 *  This is deliberately separate from reviewThreads: no resolvable-thread
 *  semantics are inferred or changed here. */
async function reviewNotes(t: PrTarget): Promise<ReviewNote[]> {
  const { owner, name } = parts(t.repo);
  const out: ReviewNote[] = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const raw = await ghAsync([
      'api',
      'graphql',
      '-f',
      `query=${reviewNotesQuery(afterClause)}`,
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-F',
      `pr=${t.pr}`,
      '-F',
      'n=100',
    ]);
    const page = parseNotePage(raw, t);
    out.push(...page.nodes.map(toNote));
    if (!page.pageInfo.hasNextPage) {
      break;
    }
    if (!page.pageInfo.endCursor) {
      throw new Error('pull request comments page truncated — no next cursor');
    }
    if (page.pageInfo.endCursor === cursor) {
      throw new Error('pull request comments pagination did not advance');
    }
    cursor = page.pageInfo.endCursor;
  }
  return out;
}

interface CommitTimeRow {
  commit?: {
    committer?: { date?: string } | null;
    author?: { date?: string } | null;
  };
}

function commitTime(repo: string, sha: string): string | undefined {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error('commitTime: invalid commit sha');
  const row = ghJson<CommitTimeRow>(['api', `repos/${repo}/commits/${sha}`]);
  return row.commit?.committer?.date ?? row.commit?.author?.date;
}

async function commitTimeAsync(repo: string, sha: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error('commitTime: invalid commit sha');
  const row = await ghJsonAsync<CommitTimeRow>(['api', `repos/${repo}/commits/${sha}`]);
  return row.commit?.committer?.date ?? row.commit?.author?.date;
}

// --- merged PRs ---------------------------------------------------------------

function mergedPrInfo(t: PrTarget, mergeSha?: string): MergedPrInfo {
  const viewed = ghJson<{
    title: string;
    url: string;
    mergedAt: string | null;
    mergeCommit?: { oid: string };
    state: string;
    closedAt?: string | null;
  }>([
    'pr',
    'view',
    String(t.pr),
    '--repo',
    t.repo,
    '--json',
    'title,url,mergedAt,mergeCommit,state,closedAt',
  ]);

  if (viewed.state !== 'MERGED' && viewed.state !== 'CLOSED') {
    throw new Error(`PR ${prLink(t.repo, t.pr)} is not merged or closed (state=${viewed.state})`);
  }
  if (viewed.state === 'MERGED' && !viewed.mergedAt) {
    throw new Error(`PR ${prLink(t.repo, t.pr)} is MERGED but reports no mergedAt`);
  }
  // A CLOSED-unmerged PR may carry no timestamp at all — still
  // harvestable; mergedAt just falls back to ''.
  return {
    title: viewed.title,
    url: viewed.url,
    mergedAt: viewed.mergedAt ?? viewed.closedAt ?? '',
    mergeSha: mergeSha || viewed.mergeCommit?.oid || '',
    state: viewed.state,
    closedAt: viewed.closedAt ?? null,
  };
}

interface MergedPrRow {
  number: number;
  mergedAt: string | null;
  updatedAt: string | null;
  state?: string;
  author?: { login?: string };
  labels?: Array<{ name: string }>;
  headRefName?: string;
  headRefOid?: string;
  closedAt?: string | null;
}

const toMergedPr = (row: MergedPrRow): MergedPr => ({
  number: row.number,
  mergedAt: row.mergedAt ?? row.closedAt ?? null,
  updatedAt: row.updatedAt,
  author: row.author?.login ?? 'unknown',
  labels: (row.labels ?? []).map(l => l.name),
  headRef: row.headRefName ?? '',
  headSha: row.headRefOid ?? '',
  state: row.state,
  closedAt: row.closedAt ?? null,
});

function listMergedPrs(repo: string, q: MergedPrQuery): MergedPr[] {
  const state = q.state ?? 'merged';
  const args = [
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    state,
    '--limit',
    String(q.limit ?? 100),
    '--json',
    'number,mergedAt,updatedAt,author,labels,headRefName,headRefOid,state,closedAt',
  ];
  if (q.author) {
    args.push('--author', q.author);
  }
  if (q.label) {
    args.push('--label', q.label);
  }
  const search: string[] = [];
  if (q.mergedSince && state === 'merged') {
    // server-side cutoff — the list caps by recency, so a mergedAt
    // filter applied after the cap would lose eligible PRs. The
    // merged: qualifier takes a YYYY-MM-DD date — slice the ISO stamp;
    // the over-inclusive day edge is fine, callers filter exactly.
    search.push(`merged:>=${q.mergedSince.slice(0, 10)}`);
  } else if (q.mergedSince) {
    // 'closed'/'all': closedAt covers closed-unmerged and merged rows
    // alike — `merged:` would exclude the closed half of 'all'
    search.push(`closed:>=${q.mergedSince.slice(0, 10)}`);
  }
  // `--state closed` returns merged rows and `--state all` returns open
  // rows — both eat the listing cap before the client filter below
  // drops them, so merged/open history can crowd the whole window out.
  // The search qualifier moves the drop server-side, where the limit
  // counts only rows the caller keeps.
  if (state === 'closed') {
    search.push('is:unmerged');
  } else if (state === 'all') {
    search.push('is:closed');
  }
  if (search.length > 0) {
    args.push('--search', search.join(' '));
  }
  const rows = ghJson<MergedPrRow[]>(args);
  if (state === 'merged') {
    return rows
      .filter((row): row is MergedPrRow & { mergedAt: string } => row.mergedAt !== null)
      .map(toMergedPr);
  }
  // `--state closed` also returns merged PRs (a merged PR is closed) —
  // the debt harvest wants closed-unmerged only.
  if (state === 'closed') {
    return rows.filter(row => row.state !== 'MERGED').map(toMergedPr);
  }
  // 'all' adds open PRs to the host response — harvest only reads
  // terminal states, so drop them here rather than in every caller.
  return rows.filter(row => row.state !== 'OPEN').map(toMergedPr);
}

/** One named-id fetch → MergedPr | null (warned skips). `acceptClosed`
 *  widens the accepted terminal states to include closed-unmerged. */
function explicitMergedPr(repo: string, number: number, acceptClosed: boolean): MergedPr | null {
  const link = prLink(repo, number);
  const viewed = ghJson<MergedPrRow>([
    'pr',
    'view',
    String(number),
    '--repo',
    repo,
    '--json',
    'number,mergedAt,updatedAt,author,labels,state,headRefName,headRefOid,closedAt',
  ]);
  if (viewed.state === 'MERGED') {
    if (!viewed.mergedAt) {
      console.error(`warning: PR ${link} is merged but missing mergedAt — skipped`);
      return null;
    }
    return toMergedPr({ ...viewed, mergedAt: viewed.mergedAt });
  }
  if (viewed.state === 'CLOSED' && acceptClosed) {
    // closed-unmerged — harvestable for debt
    return toMergedPr(viewed);
  }
  console.error(`warning: PR ${link} is not merged — skipped`);
  return null;
}

function explicitMergedPrs(
  repo: string,
  ids: number[],
  state?: MergedPrQuery['state']
): MergedPr[] {
  const out: MergedPr[] = [];
  const failures: unknown[] = [];
  // ids are the selection — `state` only widens which terminal states
  // are accepted: 'closed'/'all' also admit closed-unmerged PRs while
  // the default keeps the merged-only contract for callers that mean
  // "merged" (judge replay, cleanup).
  const acceptClosed = state === 'closed' || state === 'all';
  // Dedup at the facade — the old pipeline's `parseCsvInts` deduplicated
  // upstream, and duplicate ids would produce duplicate rows that
  // double-count in consumer aggregations.
  const unique = [...new Set(ids)];
  for (const number of unique) {
    try {
      const row = explicitMergedPr(repo, number, acceptClosed);
      if (row !== null) {
        out.push(row);
      }
    } catch (err) {
      if (isDevinGhQuotaError(err)) {
        throw err;
      }
      failures.push(err);
      console.error(
        `warning: PR ${prLink(repo, number)} fetch failed — ${err instanceof Error ? err.message : err}`
      );
    }
  }
  // Every fetch failing is one outage (auth, network, repo gone, no gh on
  // PATH), not N unmerged PRs — an empty return would read as "all ids
  // unmerged" and silently empty the caller's selection.
  if (failures.length > 0 && failures.length === unique.length) {
    const first = failures[0];
    throw new Error(
      `all ${unique.length} PR fetch(es) failed: ` +
        (first instanceof Error ? first.message : String(first))
    );
  }
  return out;
}

function mergedPrs(repo: string, q: MergedPrQuery = {}): MergedPr[] {
  // `ids` present — even empty — is an explicit selection; only its
  // absence means "list merged PRs with the filters".
  if (q.ids !== undefined) {
    return explicitMergedPrs(repo, q.ids, q.state);
  }
  return listMergedPrs(repo, q);
}

// --- labels -------------------------------------------------------------------

function labels(t: PrTarget): string[] {
  const viewed = ghJson<{ labels?: Array<{ name: string }> }>([
    'pr',
    'view',
    String(t.pr),
    '--repo',
    t.repo,
    '--json',
    'labels',
  ]);
  return (viewed.labels ?? []).map(l => l.name);
}

/** Paths the PR's diff touches — one entry per file, paginated like the
 *  reviews fetch. */
function prFiles(t: PrTarget): string[] {
  const files: string[] = [];
  for (let page = 1; ; page += 1) {
    // the endpoint truncates at 3,000 files — a 30th full page means the
    // list is silently incomplete, so throw: callers must treat an
    // unknown file scope as "not docs-only", not guess from a prefix
    if (page > 30) {
      throw new Error(`prFiles: ${prLink(t.repo, t.pr)} exceeds the 3,000-file API limit`);
    }
    const rows = ghJson<Array<{ filename?: string; previous_filename?: string }> | undefined>([
      'api',
      `repos/${t.repo}/pulls/${t.pr}/files?per_page=100&page=${page}`,
    ]);
    for (const f of rows ?? []) {
      // a rename reports BOTH paths — a code→docs rename still counts as
      // touching code
      if (f.filename) {
        files.push(f.filename);
      }
      if (f.previous_filename) {
        files.push(f.previous_filename);
      }
    }
    if ((rows?.length ?? 0) < 100) {
      break;
    }
  }
  return files;
}

function prUpdatedAt(t: PrTarget): string | null {
  const viewed = ghJson<{ updatedAt?: string }>([
    'pr',
    'view',
    String(t.pr),
    '--repo',
    t.repo,
    '--json',
    'updatedAt',
  ]);
  return viewed.updatedAt ?? null;
}

// --- async twins — the hook-probe read path -------------------------------------
//
// fetchPrActState awaits these inside a parallel connector sweep; the sync
// twins stay for command paths where one awaited call is the whole job.
// Same bodies, ghJsonAsync/ghTryAsync in place of the spawnSync forms —
// semantics identical, only the event loop notices.

/** One decision review — the approval probe needs the head sha it was
 *  submitted against, who authored it (User vs Bot), and when, for the
 *  latest-per-reviewer fold; the veto probe additionally needs the
 *  node `id` — the dismissal handle. Exported for tests — the verdict
 *  is pure. */
export interface PrReviewNode {
  /** The review's GraphQL node id (PRR_…) — the dismiss handle. */
  id?: string;
  state?: string;
  submittedAt?: string;
  commit?: { oid?: string } | null;
  /** The review body — free text that can carry an objection no
   *  thread anchors (the veto staleness rule can't see it; dismissal
   *  surfaces it for the human decision instead). */
  body?: string;
  author?: { __typename?: string; login?: string } | null;
}

/** 'a trusted human APPROVED the current head' — the verdict behind
 *  act.requireApproval (bro-3vy93 round 2, principal audit). Each
 *  reviewer's newest APPROVED | CHANGES_REQUESTED | DISMISSED is their
 *  standing verdict — a dismissal is a revocation, so when it is a
 *  reviewer's latest review the reviewer's older approvals are
 *  suppressed rather than resurfacing (comment reviews never enter the
 *  set). An approval counts only when it names `headSha` (a pre-push
 *  approval is stale, not a sign-off), its author is a `User` (bots
 *  never satisfy the gate), and — when `approvers` is non-empty — the
 *  login is trusted. A standing CHANGES_REQUESTED vetoes no matter
 *  which head it reviewed: an unanswered objection survives pushes. */
export function headApprovalVerdict(
  reviews: readonly PrReviewNode[],
  headSha: string,
  approvers: readonly string[] = []
): ApprovalVerdict {
  const latest = new Map<
    string,
    { login: string; human: boolean; state: string; sha?: string; at: string; i: number }
  >();
  reviews.forEach((r, i) => {
    const login = r.author?.login;
    const state = r.state;
    // an unattributable author (deleted account) neither approves nor
    // vetoes — it cannot be proven human either way. DISMISSED enters
    // the fold: a dismissed review is a revocation action on that
    // reviewer's standing, so as the latest entry it means "no standing
    // decision" — not "the previous approval still counts"
    if (
      !login ||
      (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED')
    ) {
      return;
    }
    const key = login.toLowerCase();
    const at = r.submittedAt ?? '';
    const prev = latest.get(key);
    // later submittedAt wins; a same-stamp tie falls to list order —
    // the host emits reviews oldest-first
    if (prev === undefined || at > prev.at || (at === prev.at && i > prev.i)) {
      latest.set(key, {
        login,
        human: r.author?.__typename === 'User',
        state,
        sha: r.commit?.oid ?? undefined,
        at,
        i,
      });
    }
  });
  const requesters = [...latest.values()]
    .filter(v => v.state === 'CHANGES_REQUESTED')
    .map(v => v.login);
  if (requesters.length > 0) {
    return { approved: false, reason: `changes requested by ${requesters.join(', ')}` };
  }
  const headApprovals = [...latest.values()].filter(
    v => v.state === 'APPROVED' && v.sha === headSha
  );
  const trusted = new Set(approvers.map(a => a.trim().toLowerCase()).filter(a => a !== ''));
  const counts = (v: { login: string; human: boolean }): boolean =>
    v.human && (trusted.size === 0 || trusted.has(v.login.toLowerCase()));
  if (headApprovals.some(counts)) {
    return { approved: true };
  }
  // name the refusal in the order a user would act on it — a stale
  // TRUSTED human approval is the "but it WAS approved" case, so it
  // leads; an untrusted one falls through to the allowlist reason
  // (re-approval from an untrusted login fixes nothing)
  const stale = [...latest.values()].find(
    v => v.state === 'APPROVED' && v.sha !== headSha && counts(v)
  );
  if (stale !== undefined) {
    return {
      approved: false,
      reason: `approval by ${stale.login} predates the current head — re-approve after the latest push`,
    };
  }
  if (trusted.size > 0 && [...latest.values()].some(v => v.state === 'APPROVED' && v.human)) {
    return {
      approved: false,
      reason: 'approvals only from logins outside act.approvers',
    };
  }
  if (headApprovals.length > 0) {
    return { approved: false, reason: 'only bot approvals on the current head' };
  }
  return { approved: false, reason: 'no approving reviews' };
}

function reviewsQuery(afterClause: string): string {
  return `query($o:String!,$r:String!,$pr:Int!){repository(owner:$o,name:$r){pullRequest(number:$pr){headRefOid reviews(first:100,states:[APPROVED,CHANGES_REQUESTED,DISMISSED]${afterClause}){pageInfo{hasNextPage endCursor} nodes{id state submittedAt commit{oid} body author{__typename login}}}}}}`;
}

/** `, after: "…"` — the cursor is host data interpolated into a GraphQL
 *  string; JSON.stringify does the escaping (quotes, backslashes, and
 *  the control chars a two-step regex would miss). */
const gqlAfter = (cursor: string): string => `, after: ${JSON.stringify(cursor)}`;

type ReviewsPullRequest = {
  headRefOid?: string;
  reviews?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    nodes?: PrReviewNode[];
  };
};

type ReviewsPage = {
  data?: { repository?: { pullRequest?: ReviewsPullRequest } };
};

/** One page of the reviews connection folded into the probe — shared by
 *  the sync and async loops so they cannot diverge. FAIL CLOSED: a page
 *  missing reviews/nodes/pageInfo, or a next cursor that is empty or
 *  equal to the one just consumed, throws — a truncated or stuck
 *  history is "unanswerable" (fetchState maps a thrown probe to
 *  undefined), never "complete" with an unread CHANGES_REQUESTED. */
function reviewsPageStep(
  pr: number,
  cursor: string,
  page: ReviewsPullRequest | undefined
): { headSha?: string; nodes: PrReviewNode[]; next: string | null } {
  if (page === undefined) {
    throw new Error(`pull request #${pr} not found`);
  }
  const reviews = page.reviews;
  if (reviews?.nodes === undefined || reviews.pageInfo === undefined) {
    throw new Error(`pull request #${pr}: reviews page incomplete — approval unanswerable`);
  }
  if (reviews.pageInfo.hasNextPage !== true) {
    return { headSha: page.headRefOid, nodes: reviews.nodes, next: null };
  }
  const next = reviews.pageInfo.endCursor;
  if (next === undefined || next === null || next === '' || next === cursor) {
    throw new Error(`pull request #${pr}: reviews pagination did not advance`);
  }
  return { headSha: page.headRefOid, nodes: reviews.nodes, next };
}

function humanApproved(t: PrTarget, opts?: ApprovalProbeOpts): ApprovalVerdict {
  const { owner, name } = parts(t.repo);
  let headSha = '';
  const nodes: PrReviewNode[] = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const page = ghJson<ReviewsPage>([
      'api',
      'graphql',
      '-f',
      `query=${reviewsQuery(afterClause)}`,
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-F',
      `pr=${t.pr}`,
    ]).data?.repository?.pullRequest;
    const step = reviewsPageStep(t.pr, cursor, page);
    // bind to the FRESHEST head seen — a push mid-pagination turns old
    // approvals stale (fail-closed); binding to page 1's head would
    // under-bind the verdict to a head that is already gone
    headSha = step.headSha ?? headSha;
    nodes.push(...step.nodes);
    if (step.next === null) {
      break;
    }
    cursor = step.next;
  }
  // the bound head rides the verdict so the caller can prove the
  // approval was evaluated against the head it is about to merge —
  // a mid-probe push is a refusal, not a pass
  return { ...headApprovalVerdict(nodes, headSha, opts?.approvers ?? []), headSha };
}

async function humanApprovedAsync(t: PrTarget, opts?: ApprovalProbeOpts): Promise<ApprovalVerdict> {
  const { owner, name } = parts(t.repo);
  let headSha = '';
  const nodes: PrReviewNode[] = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const page = (
      await ghJsonAsync<ReviewsPage>([
        'api',
        'graphql',
        '-f',
        `query=${reviewsQuery(afterClause)}`,
        '-f',
        `o=${owner}`,
        '-f',
        `r=${name}`,
        '-F',
        `pr=${t.pr}`,
      ])
    ).data?.repository?.pullRequest;
    const step = reviewsPageStep(t.pr, cursor, page);
    // bind to the FRESHEST head seen — a push mid-pagination turns old
    // approvals stale (fail-closed); binding to page 1's head would
    // under-bind the verdict to a head that is already gone
    headSha = step.headSha ?? headSha;
    nodes.push(...step.nodes);
    if (step.next === null) {
      break;
    }
    cursor = step.next;
  }
  return { ...headApprovalVerdict(nodes, headSha, opts?.approvers ?? []), headSha };
}

// --- standing veto reviews (bro-n1foa) -----------------------------------------
//
// reviewDecision=CHANGES_REQUESTED is a host veto the thread axis can't
// see — the gate blocks on it, and this probe answers WHICH review(s)
// stand and whether each is stale (≥1 referenced thread, ALL resolved +
// outdated → dismissible via dismissPullRequestReview; zero refs reads
// LIVE — a body-only veto's objection may have no thread anchor).

/** The standing CHANGES_REQUESTED reviews — the latest decision review
 *  per reviewer folded exactly like headApprovalVerdict (later
 *  submittedAt wins; a same-stamp tie falls to list order — the host
 *  emits oldest-first; DISMISSED enters the fold as a revocation).
 *  Differences from the approval fold, both deliberate: unattributable
 *  authors key on the review id so each stands alone (the veto axis
 *  doesn't need proven-human — a deleted account's objection still
 *  blocks the host merge), and bots count (kody-ai's verdict was the
 *  motivating case). A review with no node id can't be dismissed — it
 *  drops out of the result rather than poisoning the list. Exported
 *  for tests — the fold is pure. */
export function standingVetoes(
  nodes: readonly PrReviewNode[]
): Array<PrReviewNode & { id: string }> {
  const latest = new Map<string, { node: PrReviewNode; at: string; i: number }>();
  nodes.forEach((n, i) => {
    const state = n.state;
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') {
      return;
    }
    const login = n.author?.login;
    const key = login !== undefined && login !== '' ? login.toLowerCase() : `id:${n.id ?? i}`;
    const at = n.submittedAt ?? '';
    const prev = latest.get(key);
    if (prev === undefined || at > prev.at || (at === prev.at && i > prev.i)) {
      latest.set(key, { node: n, at, i });
    }
  });
  return [...latest.values()]
    .map(v => v.node)
    .filter(
      (n): n is PrReviewNode & { id: string } =>
        n.state === 'CHANGES_REQUESTED' && n.id !== undefined
    );
}

/** One reviewThreads page for the veto probe — slimmer than
 *  ThreadPage: only the resolved/outdated flags and each comment's
 *  review attribution are read. `id` is the thread's node id — the
 *  handle for the comments-rest pagination a >100-comment thread
 *  needs. */
interface VetoThreadPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<{
    id?: string;
    isResolved: boolean;
    isOutdated: boolean;
    comments?: {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      nodes?: Array<{ pullRequestReview?: { id?: string } | null }>;
    };
  }>;
}

/** The unvalidated wire shape of one reviewThreads page. Presence and
 *  scalar types are proven before the narrower page type is trusted. */
type RawVetoThreadPage = {
  pageInfo?: { hasNextPage?: unknown; endCursor?: string | null };
  nodes?: VetoThreadPage['nodes'];
};

function vetoThreadsQuery(afterClause: string): string {
  return `
    query($o: String!, $r: String!, $pr: Int!, $n: Int!) {
      repository(owner: $o, name: $r) {
        pullRequest(number: $pr) {
          reviewThreads(first: $n${afterClause}) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              isOutdated
              comments(first: 100) {
                pageInfo { hasNextPage endCursor }
                nodes { pullRequestReview { id } }
              }
            }
          }
        }
      }
    }`;
}

/** The comments-rest read for one thread whose first:100 page reported
 *  hasNextPage — addressed by node id so only the overflowing thread
 *  pays the extra pages. */
function vetoThreadCommentsQuery(afterClause: string): string {
  return `
    query($id: ID!, $n: Int!) {
      node(id: $id) {
        ... on PullRequestReviewThread {
          comments(first: $n${afterClause}) {
            pageInfo { hasNextPage endCursor }
            nodes { pullRequestReview { id } }
          }
        }
      }
    }`;
}

interface VetoCommentsPage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: Array<{ pullRequestReview?: { id?: string } | null }>;
}

/** The unvalidated wire shape of one comments page. */
type RawVetoCommentsPage = {
  pageInfo?: { hasNextPage?: unknown; endCursor?: string | null };
  nodes?: VetoCommentsPage['nodes'];
};

function parseVetoCommentsPage(raw: string, threadId: string): VetoCommentsPage {
  const parsed = JSON.parse(raw) as {
    data?: { node?: { comments?: RawVetoCommentsPage | null } | null };
    errors?: unknown;
  };
  if (parsed.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
  }
  const comments = parsed.data?.node?.comments;
  if (comments === undefined || comments === null) {
    throw new Error(
      `review thread ${threadId}: comments page unreadable — veto staleness unanswerable`
    );
  }
  if (
    comments.pageInfo === undefined ||
    typeof comments.pageInfo.hasNextPage !== 'boolean' ||
    comments.nodes === undefined
  ) {
    throw new Error(
      `review thread ${threadId}: comments page incomplete — veto staleness unanswerable`
    );
  }
  return comments as VetoCommentsPage;
}

function parseVetoThreadPage(raw: string, pr: number): VetoThreadPage {
  const parsed = JSON.parse(raw) as {
    data?: { repository?: { pullRequest?: { reviewThreads?: RawVetoThreadPage } } };
    errors?: unknown;
  };
  if (parsed.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
  }
  const threads = parsed.data?.repository?.pullRequest?.reviewThreads;
  if (!threads) {
    throw new Error(`pull request #${pr} not found`);
  }
  // fail closed like reviewsPageStep — a page missing its pagination
  // or nodes is "unanswerable", never "complete with zero threads"
  if (
    threads.pageInfo === undefined ||
    typeof threads.pageInfo.hasNextPage !== 'boolean' ||
    threads.nodes === undefined
  ) {
    throw new Error(
      `pull request #${pr}: reviewThreads page incomplete — veto staleness unanswerable`
    );
  }
  return threads as VetoThreadPage;
}

/** The review ids on the comments pages AFTER the first — a thread
 *  with >100 comments would otherwise hide the veto's only attributed
 *  comment and read as unreferenced (codeant-ai on PR #1020). Same
 *  advance-or-throw cursor rule as every other connection here. */
async function vetoThreadCommentsRest(
  threadId: string,
  firstCursor: string,
  into: Set<string>
): Promise<void> {
  let cursor = firstCursor;
  for (;;) {
    const afterClause = gqlAfter(cursor);
    const raw = await ghAsync([
      'api',
      'graphql',
      '-f',
      `query=${vetoThreadCommentsQuery(afterClause)}`,
      '-f',
      `id=${threadId}`,
      '-F',
      'n=100',
    ]);
    const page = parseVetoCommentsPage(raw, threadId);
    for (const c of page.nodes) {
      const id = c.pullRequestReview?.id;
      if (id !== undefined) {
        into.add(id);
      }
    }
    if (page.pageInfo.hasNextPage !== true) {
      return;
    }
    const next = page.pageInfo.endCursor;
    if (!next || next === cursor) {
      throw new Error(`review thread ${threadId}: comments pagination did not advance`);
    }
    cursor = next;
  }
}

/** Every review thread with the set of review ids its comments were
 *  submitted under — the veto→thread attribution. Comments that aren't
 *  part of a submitted review answer null and attribute to nothing.
 *  A thread whose comments connection overflows first:100 is followed
 *  to its last page — attribution is never read off a truncated
 *  window (a missed ref would mark a live veto stale). */
async function vetoThreads(
  t: PrTarget
): Promise<Array<{ resolved: boolean; outdated: boolean; reviewIds: Set<string> }>> {
  const { owner, name } = parts(t.repo);
  const out: Array<{ resolved: boolean; outdated: boolean; reviewIds: Set<string> }> = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const raw = await ghAsync([
      'api',
      'graphql',
      '-f',
      `query=${vetoThreadsQuery(afterClause)}`,
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-F',
      `pr=${t.pr}`,
      '-F',
      'n=100',
    ]);
    const page = parseVetoThreadPage(raw, t.pr);
    for (const n of page.nodes) {
      // the comments connection carries its own pagination — a node
      // missing it can't prove its attribution window is complete
      const comments = n.comments;
      const cp = comments?.pageInfo;
      if (
        comments === undefined ||
        comments.nodes === undefined ||
        cp === undefined ||
        typeof cp.hasNextPage !== 'boolean'
      ) {
        throw new Error(
          `pull request #${t.pr}: review thread comments page incomplete — veto staleness unanswerable`
        );
      }
      const reviewIds = new Set<string>();
      for (const c of comments.nodes) {
        const id = c.pullRequestReview?.id;
        if (id !== undefined) {
          reviewIds.add(id);
        }
      }
      // the comments connection itself can overflow first:100 — follow
      // it before trusting the attribution set
      if (cp.hasNextPage === true) {
        if (n.id === undefined || cp.endCursor === null || cp.endCursor === undefined) {
          throw new Error(
            `pull request #${t.pr}: truncated comments page without a cursor — veto staleness unanswerable`
          );
        }
        await vetoThreadCommentsRest(n.id, cp.endCursor, reviewIds);
      }
      out.push({ resolved: n.isResolved, outdated: n.isOutdated, reviewIds });
    }
    // same advance-or-throw rule as reviewsPageStep: hasNextPage with
    // a missing/repeating cursor is a stuck host, not a last page —
    // and a truncated thread list would wrongly mark a live veto stale
    if (page.pageInfo.hasNextPage !== true) {
      break;
    }
    const next = page.pageInfo.endCursor;
    if (!next || next === cursor) {
      throw new Error(`pull request #${t.pr}: reviewThreads pagination did not advance`);
    }
    cursor = next;
  }
  return out;
}

/** The standing CHANGES_REQUESTED reviews with staleness — the
 *  `vetoReviews` facade read. Reviews and attributed threads are two
 *  paginated connections (they can't share one query), both fail
 *  closed through the same page-step discipline as the approval probe:
 *  a truncated page throws, and the caller degrades the whole answer
 *  rather than reporting a partial veto list. */
async function vetoReviews(t: PrTarget): Promise<VetoReview[]> {
  const { owner, name } = parts(t.repo);
  const nodes: PrReviewNode[] = [];
  let cursor = '';
  for (;;) {
    const afterClause = cursor ? gqlAfter(cursor) : '';
    const page = (
      await ghJsonAsync<ReviewsPage>([
        'api',
        'graphql',
        '-f',
        `query=${reviewsQuery(afterClause)}`,
        '-f',
        `o=${owner}`,
        '-f',
        `r=${name}`,
        '-F',
        `pr=${t.pr}`,
      ])
    ).data?.repository?.pullRequest;
    const step = reviewsPageStep(t.pr, cursor, page);
    nodes.push(...step.nodes);
    if (step.next === null) {
      break;
    }
    cursor = step.next;
  }
  const vetoes = standingVetoes(nodes);
  if (vetoes.length === 0) {
    return [];
  }
  const threads = await vetoThreads(t);
  return vetoes.map(v => {
    const refs = threads.filter(th => th.reviewIds.has(v.id));
    return {
      id: v.id,
      author: v.author?.login ?? 'unknown',
      submittedAt: v.submittedAt ?? '',
      commitSha: v.commit?.oid ?? '',
      threads: refs.length,
      // the body rides along verbatim — thread refs can't see a
      // body-level objection, so the dismissal decision gets the whole
      // text to read (codeant/coderabbit on PR #1020)
      body: v.body ?? '',
      // staleness needs POSITIVE evidence — ≥1 referenced thread, all
      // resolved+outdated. Zero refs is NOT stale: a body-only veto's
      // objection can live in the review body with no thread anchor,
      // and absence of evidence is never evidence of staleness
      // (codeant-ai on PR #1020 — dismissal is destructive-leaning,
      // so every uncertainty resolves toward LIVE).
      stale: refs.length > 0 && refs.every(th => th.resolved && th.outdated),
    };
  });
}

async function prMetaResponseAsync(t: PrTarget): Promise<PrMetaResponse> {
  try {
    const full = await ghJsonAsync<PrMetaResponse>(prMetaArgs(t));
    if (!responseNeedsEssentialRetry(full)) return full;
  } catch (err) {
    if (isDevinGhQuotaError(err) || !errorNeedsEssentialRetry(err)) throw err;
  }
  return ghJsonAsync<PrMetaResponse>(prMetaArgs(t, false));
}

async function prMetaAsync(t: PrTarget): Promise<PrMeta> {
  return projectPrMeta(await prMetaResponseAsync(t), t.pr);
}

async function checksAsync(t: PrTarget, requiredOnly = false): Promise<CheckInfo[]> {
  const args = ['pr', 'checks', String(t.pr), '--repo', t.repo, '--json', 'name,state,bucket'];
  if (requiredOnly) {
    args.push('--required');
  }
  const res = await ghTryAsync(args);
  if (res.out.trim().startsWith('[')) {
    return JSON.parse(res.out) as CheckInfo[];
  }
  if (res.code !== 0 && /no (checks|required checks)/i.test(res.err)) {
    return [];
  }
  if (res.code !== 0) {
    throw new Error(`gh pr checks failed: ${res.err}`);
  }
  return [];
}

async function requiredStatusChecksAsync(t: PrTarget, knownBaseRef?: string): Promise<string[]> {
  const { baseRef } = knownBaseRef === undefined ? await prMetaAsync(t) : { baseRef: knownBaseRef };
  const branch = await branchRuleSnapshotAsync(t.repo, baseRef);
  if (branch !== undefined) return branch.contexts;
  const raw = await ghJsonAsync<unknown>([
    'api',
    '--paginate',
    '--slurp',
    `repos/${t.repo}/rulesets?includes_parents=true&per_page=100`,
  ]);
  const summaries = listedRulesets(raw).filter(r => r.enforcement !== 'disabled');
  const rulesets: Ruleset[] = [];
  for (const summary of summaries) {
    rulesets.push(
      await ghJsonAsync<Ruleset>(['api', `repos/${t.repo}/rulesets/${rulesetId(summary)}`])
    );
  }
  return requiredContexts(rulesets, baseRef);
}

async function reviewedShasAsync(t: PrTarget): Promise<string[]> {
  return parseReviewedShasPages(await ghJsonAsync<unknown>(reviewedShasArgs(t)), t);
}

async function prFilesAsync(t: PrTarget): Promise<string[]> {
  const files: string[] = [];
  for (let page = 1; ; page += 1) {
    if (page > 30) {
      throw new Error(`prFiles: ${prLink(t.repo, t.pr)} exceeds the 3,000-file API limit`);
    }
    const rows = await ghJsonAsync<
      Array<{ filename?: string; previous_filename?: string }> | undefined
    >(['api', `repos/${t.repo}/pulls/${t.pr}/files?per_page=100&page=${page}`]);
    for (const f of rows ?? []) {
      if (f.filename) {
        files.push(f.filename);
      }
      if (f.previous_filename) {
        files.push(f.previous_filename);
      }
    }
    if ((rows?.length ?? 0) < 100) {
      break;
    }
  }
  return files;
}

// --- bulk probes ---------------------------------------------------------------
//
// `debt collect` pays several gh round-trips per merged PR when driven
// through the per-PR methods (~5-7 spawnSync each — a 100-PR scan reads
// as hung). Aliased GraphQL fields fold a whole chunk of PRs into one
// call; a small pool overlaps the chunks.

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

// --- stacked PRs: the asynchronous merge endpoint -------------------------------
//
// GitHub refuses both merge paths a stack member can take: the GraphQL
// `mergePullRequest` mutation (which `gh pr merge` is a client for) and
// the synchronous `PUT /pulls/{n}/merge` — "must be merged using the
// asynchronous merge REST API". The async endpoint is the only way in:
// PUT answers a uuid, GET reports the result until it settles.

export interface StackProbe {
  /** Stack membership — absent on a PR that isn't in one. */
  stacked: boolean;
  /** Base branch — undefined when the read failed; the merge action's
   *  queue decision needs it. */
  base?: string;
}

/** The `stack` object `GET /pulls/{n}` carries for members —
 *  `{number, position, size}` while stacked, absent/null otherwise.
 *  Shared by the cascade probe and the publish pre-flight; every read
 *  failure (older API version, auth, network) surfaces as undefined —
 *  a probe never blocks the caller's fallback. */
function readPrStack(t: PrTarget): {
  stack?: { number?: number; position?: number; size?: number } | null;
  base?: { ref?: string };
} {
  const res = ghTry(['api', `repos/${t.repo}/pulls/${t.pr}`]);
  if (res.code !== 0) {
    if (isDevinGhQuotaText(res.err)) {
      throw new Error(res.err);
    }
    return {};
  }
  try {
    return JSON.parse(res.out) as {
      stack?: { number?: number; position?: number; size?: number } | null;
      base?: { ref?: string };
    };
  } catch {
    return {};
  }
}

/** Does this PR sit in a stack, and onto what? `GET /pulls/{n}` carries
 *  the `stack` object for members (base, size, position, number).
 *  Every failure — no field on an older API version, an auth or network
 *  error — reads as "not a stack": a probe must never block a merge the
 *  sync path can still do, and the reactive net in `mergePr` catches a
 *  stack the probe missed. Exported for the stacks facade — cascade
 *  ownership is the same probe. */
export function stackProbe(t: PrTarget): StackProbe {
  const body = readPrStack(t);
  return {
    stacked: body.stack !== undefined && body.stack !== null,
    base: body.base?.ref,
  };
}

/** Which stack this PR sits in — the same `.stack` read as stackProbe,
 *  surfaced as the membership the stacks facade publishes. Null when
 *  unstacked or unreadable; `number` is the host's stack id (the
 *  `gh stack link <id>` grow arg). */
export function stackMembership(t: PrTarget): StackMembership | null {
  const stack = readPrStack(t).stack;
  return stack?.number === undefined
    ? null
    : { id: stack.number, position: stack.position, size: stack.size };
}

/** Does the base branch require a merge queue? GraphQL is the only
 *  surface that answers it (REST exposes no merge-queue state), so one
 *  `{mergeQueue(branch:){id}}` query. Any failure — GHES without the
 *  field, a permissions gap — reads as "no queue": the direct path
 *  keeps the caller's requested merge method, and a wrong guess fails
 *  loudly at the endpoint instead of silently picking a strategy. */
function queueRequired(repo: string, base: string): boolean {
  try {
    const { owner, name } = parts(repo);
    const res = ghJson<{ data?: { repository?: { mergeQueue?: { id?: number } | null } } }>([
      'api',
      'graphql',
      '-f',
      'query=query($o:String!,$r:String!,$b:String!){repository(owner:$o,name:$r){mergeQueue(branch:$b){id}}}',
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-f',
      `b=${base}`,
    ]);
    return res.data?.repository?.mergeQueue != null;
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return false;
  }
}

interface MergeProbe extends StackProbe {
  /** Base-scoped queue verdict when the probe could read one. */
  queued?: boolean;
}

/** Probe the merge route in one GraphQL read on current GitHub: stack
 *  membership, PR base, and the base-ref merge-queue verdict all live on
 *  the pull request object. Older GHES schemas may not carry these fields,
 *  so any failure falls back to the older REST+branch-queue pair rather
 *  than blocking a merge the direct path can still attempt. */
type MergeProbeResponse = {
  data?: {
    repository?: {
      pullRequest?: {
        baseRefName?: string;
        isMergeQueueEnabled?: boolean;
        stack?: { number?: number } | null;
      } | null;
    };
  };
};

function projectMergeProbe(res: MergeProbeResponse): MergeProbe {
  const pr = res.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error('merge probe returned no pull request');
  }
  return {
    stacked: pr.stack !== undefined && pr.stack !== null,
    base: pr.baseRefName === '' ? undefined : pr.baseRefName,
    queued: typeof pr.isMergeQueueEnabled === 'boolean' ? pr.isMergeQueueEnabled : undefined,
  };
}

function mergeProbeArgs(t: PrTarget): string[] {
  const { owner, name } = parts(t.repo);
  return [
    'api',
    'graphql',
    '-f',
    'query=query($o:String!,$r:String!,$pr:Int!){repository(owner:$o,name:$r){pullRequest(number:$pr){baseRefName isMergeQueueEnabled stack{number}}}}',
    '-f',
    `o=${owner}`,
    '-f',
    `r=${name}`,
    '-F',
    `pr=${t.pr}`,
  ];
}

function mergeProbeFallback(t: PrTarget): MergeProbe {
  const probe = stackProbe(t);
  return {
    ...probe,
    queued: probe.base !== undefined && queueRequired(t.repo, probe.base),
  };
}

function mergeProbe(t: PrTarget): MergeProbe {
  try {
    return projectMergeProbe(ghJson<MergeProbeResponse>(mergeProbeArgs(t)));
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return mergeProbeFallback(t);
  }
}

interface AsyncMergeResult {
  status?: 'pending' | 'merged' | 'enqueued' | 'failed';
  uuid?: string;
  message?: string;
}

/** The merge-async body, read from whichever stream `gh api` used — it
 *  prints the JSON on stdout for a 2xx *and* for a 4xx (the `gh: … (HTTP
 *  4xx)` line goes to stderr, verified against gh 2.102), and the 409
 *  that means "a request for this PR is already pending" carries the
 *  uuid worth resuming — a re-run must not double-request the merge.
 *  Unparseable input reads as "no status", which the caller treats as
 *  unobservable rather than as a verdict. */
function parseAsyncMergeText(text: string): AsyncMergeResult | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  try {
    const body = JSON.parse(text.slice(start)) as {
      status: AsyncMergeResult['status'];
      message?: string;
      details?: { uuid?: string; message?: string };
    };
    return {
      status: body.status,
      uuid: body.details?.uuid,
      message: body.details?.message ?? body.message,
    };
  } catch {
    // not the merge body (gh's error prefix, a partial line)
    return undefined;
  }
}

function throwOnQuotaInfrastructure(text: string): void {
  if (isDevinGhQuotaText(text)) {
    throw new Error(text);
  }
}

function firstAsyncMergeBody(texts: readonly string[]): AsyncMergeResult | undefined {
  for (const text of texts) {
    const parsed = parseAsyncMergeText(text);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function readAsyncMerge(res: { out: string; err: string }): AsyncMergeResult {
  throwOnQuotaInfrastructure(res.err);
  throwOnQuotaInfrastructure(res.out);
  return firstAsyncMergeBody([res.out, res.err]) ?? {};
}

export interface AsyncMergePoll {
  /** Gap between result reads while the request is pending. */
  intervalMs?: number;
  /** Give up watching after this long — the merge keeps running on
   *  GitHub's side; re-running `bro act merge` resumes polling the same
   *  uuid. */
  deadlineMs?: number;
  /** Injectable so the poll loop is testable without wall-clock waits. */
  sleep?: (ms: number) => void;
}

/** Sync nap — the merge path is a command, not a hook probe, and
 *  `mergePr` is a sync facade method that cannot await a poll. Same
 *  primitive filelock uses to block on a lock. */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** merge-async argv — the same pin --match-head-commit gives the sync
 *  path: a head that moved since the gate evaluated it fails closed
 *  instead of landing a commit the gate never saw. The queue owns the
 *  strategy — merge_method is rejected with it. */
function mergeAsyncArgs(t: PrTarget, opts: MergeOpts, queued: boolean): string[] {
  const args = [
    'api',
    '-X',
    'PUT',
    `repos/${t.repo}/pulls/${t.pr}/merge-async`,
    '-f',
    `sha=${opts.expectedHeadSha}`,
  ];
  if (queued) {
    args.push('-f', 'merge_action=merge_queue');
  } else {
    args.push('-f', 'merge_action=direct_merge', '-f', `merge_method=${opts.method}`);
  }
  if (opts.admin) {
    args.push('-F', 'bypass_rules=true');
  }
  return args;
}

/** Poll the uuid while `pending`. Throws on a uuid-less pending, and on
 *  the watch deadline: the request keeps running on GitHub's side —
 *  re-running resumes polling the same uuid. The nap is clamped to the
 *  budget left so a gap can't carry the loop past the deadline (the
 *  remainder is positive — the guard threw on anything else). */
function pollAsyncMerge(
  t: PrTarget,
  result: AsyncMergeResult,
  intervalMs: number,
  deadlineMs: number,
  sleep: (ms: number) => void
): AsyncMergeResult {
  const started = Date.now();
  while (result.status === 'pending') {
    const uuid = result.uuid;
    if (uuid === undefined) {
      throw new Error(
        `async merge of ${prLink(t.repo, t.pr)} reports pending with no uuid — nothing to poll`
      );
    }
    const elapsed = Date.now() - started;
    if (elapsed >= deadlineMs) {
      throw new Error(
        `async merge ${uuid} of ${prLink(t.repo, t.pr)} still pending after ` +
          `${Math.round(elapsed / 1000)}s — the request keeps running on GitHub; ` +
          're-run to resume polling it'
      );
    }
    sleep(Math.min(intervalMs, deadlineMs - elapsed));
    result = readAsyncMerge(ghTry(['api', `repos/${t.repo}/pulls/${t.pr}/merge-async/${uuid}`]));
  }
  return result;
}

/** How mergePr routed the call to the async endpoint. `base` feeds the
 *  queue probe when `queued` isn't precomputed; `stacked` and a
 *  precomputed `queued` are what the caller already knows — re-asking
 *  GitHub would pay a second probe for the same answer. */
export interface AsyncMergeRoute {
  /** The PR's base branch — decides the merge action when `queued`
   *  isn't given (the reactive fallback after a failed probe read
   *  passes no base, which means "assume no queue"). */
  base?: string;
  /** The PR sits in a stack — log line only; the endpoint call is the
   *  same either way. */
  stacked?: boolean;
  /** Precomputed queue verdict — a caller that already probed doesn't
   *  pay the GraphQL round-trip twice. */
  queued?: boolean;
}

/** `PUT /pulls/{n}/merge-async`, then poll its uuid until the request
 *  settles. `route.queued` decides the merge action; unset, it probes
 *  `route.base`. Throws on `failed`, on an unobservable status, and on
 *  a watch timeout: an unsettled merge is never reported as a landed
 *  one. */
export function mergeAsync(
  t: PrTarget,
  opts: MergeOpts,
  route: AsyncMergeRoute = {},
  poll: AsyncMergePoll = {}
): void {
  const queued = route.queued ?? (route.base !== undefined && queueRequired(t.repo, route.base));
  const why =
    route.stacked === true
      ? 'stack member'
      : queued
        ? 'base branch requires the merge queue'
        : 'async path';
  console.log(
    `merge: ${why} — ${prLink(t.repo, t.pr)} via merge-async ` +
      `(${queued ? 'merge queue' : opts.method}, head branch kept: ` +
      `${route.stacked === true ? 'a layer above may be based on it' : 'deleting it mid-queue closes the PR'})`
  );
  const result = pollAsyncMerge(
    t,
    readAsyncMerge(ghTry(mergeAsyncArgs(t, opts, queued))),
    poll.intervalMs ?? 2_000,
    poll.deadlineMs ?? 10 * 60_000,
    poll.sleep ?? sleepSync
  );

  if (result.status === 'failed') {
    throw new Error(
      `async merge of ${prLink(t.repo, t.pr)} failed — ${result.message ?? 'no reason reported'}`
    );
  }
  if (result.status === 'enqueued') {
    // final for the request, NOT for the PR: the queue merges later. The
    // caller's post-merge re-read reports the real state.
    console.log('merge: async merge accepted into the merge queue — not merged yet');
    return;
  }
  if (result.status !== 'merged') {
    throw new Error(
      `async merge of ${prLink(t.repo, t.pr)} reported no observable status` +
        `${result.uuid === undefined ? '' : ` (uuid ${result.uuid})`}` +
        `${result.message === undefined ? '' : ` — ${result.message}`} — ` +
        'check the PR state; GitHub may have discarded the request'
    );
  }
}

/** pullRequest(number:N) under an alias — the building block for bulk
 *  probes and post-write updatedAt re-queries. */
function aliasedPrQuery(targets: PrTarget[], alias: string, fields: string): string {
  const body = targets
    .map((t, i) => `${alias}${i}: pullRequest(number: ${t.pr}) { ${fields} }`)
    .join('\n');
  return `query($o:String!,$r:String!){ repository(owner:$o,name:$r){ ${body} } }`;
}

interface ScanNode {
  title?: string;
  url?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  updatedAt?: string | null;
  mergeCommit?: { oid?: string };
  labels?: { nodes?: Array<{ name?: string }> };
  state?: string;
  reviewThreads?: {
    pageInfo?: { hasNextPage?: boolean };
    nodes?: ThreadPage['nodes'];
  };
}

function parseAliasedPrs<T extends object>(
  raw: string,
  targets: PrTarget[],
  alias: string
): Array<T | null> {
  const parsed = JSON.parse(raw) as {
    data?: { repository?: Record<string, T | null> };
    errors?: unknown;
  };
  if (parsed.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
  }
  const repo = parsed.data?.repository;
  if (!repo) {
    throw new Error('bulk scan: no repository in response');
  }
  return targets.map((_, i) => repo[`${alias}${i}`] ?? null);
}

const SCAN_PR_FIELDS = `
  title url mergedAt closedAt updatedAt state
  mergeCommit { oid }
  labels(first: 50) { nodes { name } }
  reviewThreads(first: 100) {
    pageInfo { hasNextPage }
    nodes { id isResolved isOutdated comments(first: 100) { nodes { author { login __typename } path line body createdAt } } }
  }`;

/** One chunk-row → MergedPrScan | null. Non-terminal PRs stay out —
 *  merged rows carry mergedAt, closed-unmerged rows carry state=CLOSED
 *  + a closedAt stamp (an undated close would poison downstream date
 *  sorting); the caller's serial path decides anything else. */
async function scanPrNode(t: PrTarget, node: ScanNode | null): Promise<MergedPrScan | null> {
  if (!node) {
    return null;
  }
  const state = node.state?.toUpperCase();
  const mergedAt = node.mergedAt ?? null;
  const closedAt = node.closedAt ?? null;
  if (!mergedAt && !(state === 'CLOSED' && closedAt)) {
    return null;
  }
  const threads = await scanThreads(t, node);
  if (threads === null) return null;
  return {
    info: {
      title: node.title ?? '',
      url: node.url ?? `https://github.com/${t.repo}/pull/${t.pr}`,
      mergedAt: mergedAt ?? closedAt ?? '',
      mergeSha: node.mergeCommit?.oid ?? '',
      state: node.state,
      closedAt: closedAt ?? null,
    },
    threads,
    labels: (node.labels?.nodes ?? []).map(l => l.name ?? ''),
    updatedAt: node.updatedAt ?? null,
  };
}

async function scanThreads(t: PrTarget, node: ScanNode): Promise<ReviewThread[] | null> {
  if (!node.reviewThreads?.pageInfo?.hasNextPage) {
    return toReviewThreads(node.reviewThreads?.nodes ?? []);
  }
  try {
    return await reviewThreads(t); // NOSONAR — rare per-PR fallback inside the chunk loop
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    return null;
  }
}

/** One malformed or failed scan row is a miss, not a chunk failure: the
 *  harvest caller serially probes misses. Wrapper quota still propagates
 *  because a serial fallback deterministically hits the same blocked gh. */
function scanPrNodeFailure(err: unknown): null {
  if (isDevinGhQuotaError(err)) {
    throw err;
  }
  console.error('warning: merged PR scan evidence failed — serial probe will retry');
  return null;
}

async function scanRowsForChunk(
  owner: string,
  name: string,
  chunk: PrTarget[]
): Promise<Array<ScanNode | null> | undefined> {
  try {
    return parseAliasedPrs<ScanNode>(
      await ghAsync([
        'api',
        'graphql',
        '-f',
        `query=${aliasedPrQuery(chunk, 's', SCAN_PR_FIELDS)}`,
        '-f',
        `o=${owner}`,
        '-f',
        `r=${name}`,
      ]),
      chunk,
      's'
    );
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    console.error(
      `warning: bulk scan chunk (${chunk.length} PR(s)) failed — ` +
        `${err instanceof Error ? err.message : err}`
    );
    return undefined;
  }
}

async function collectScanChunk(
  chunk: PrTarget[],
  rows: Array<ScanNode | null>,
  out: Map<number, MergedPrScan>
): Promise<void> {
  try {
    for (const [i, t] of chunk.entries()) {
      const scan = await scanPrNode(t, rows.at(i) ?? null).catch(scanPrNodeFailure); // NOSONAR — serial within a chunk; chunks overlap
      if (scan !== null) {
        out.set(t.pr, scan);
      }
    }
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    console.error('warning: bulk scan chunk processing failed — serial probes will retry');
  }
}

/** Aliased-GraphQL probe: one `gh api graphql` call per ~15 PRs covers
 *  meta + threads + labels + updatedAt; chunks overlap under a small
 *  concurrency cap. Misses stay out of the map — the caller's serial
 *  per-PR path reports them properly. */
async function scanMergedPrs(
  targets: PrTarget[],
  opts?: ScanOpts
): Promise<Map<number, MergedPrScan>> {
  const out = new Map<number, MergedPrScan>();
  if (targets.length === 0) {
    return out;
  }
  const [first] = targets;
  const { owner, name } = parts(first.repo);
  let done = 0;
  await pooled(chunks(targets, 15), opts?.concurrency ?? 4, async chunk => {
    const rows = await scanRowsForChunk(owner, name, chunk);
    if (rows === undefined) return;
    await collectScanChunk(chunk, rows, out);
    done += chunk.length;
    opts?.onProgress?.(done, targets.length);
  });
  return out;
}

/** Post-write `updatedAt` for a set of PRs — one chunked aliased query,
 *  not a serial `pr view` per PR. Missing keys stay absent. */
async function updatedAtFor(targets: PrTarget[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (targets.length === 0) {
    return out;
  }
  const [first] = targets;
  const { owner, name } = parts(first.repo);
  await pooled(chunks(targets, 50), 4, async chunk => {
    let rows: Array<{ updatedAt?: string | null } | null>;
    try {
      rows = parseAliasedPrs(
        await ghAsync([
          'api',
          'graphql',
          '-f',
          `query=${aliasedPrQuery(chunk, 'u', 'updatedAt')}`,
          '-f',
          `o=${owner}`,
          '-f',
          `r=${name}`,
        ]),
        chunk,
        'u'
      );
    } catch (err) {
      if (isDevinGhQuotaError(err)) {
        throw err;
      }
      return;
    }
    for (const [i, t] of chunk.entries()) {
      const at = rows.at(i)?.updatedAt;
      if (at) {
        out.set(t.pr, at);
      }
    }
  });
  return out;
}

function labelEditArgs(op: PrLabelOp): string[] {
  const args = ['pr', 'edit', String(op.t.pr), '--repo', op.t.repo];
  if (op.add.length > 0) {
    args.push('--add-label', op.add.join(','));
  }
  if (op.remove.length > 0) {
    args.push('--remove-label', op.remove.join(','));
  }
  return args;
}

function noLabelWrite(op: PrLabelOp): boolean {
  return op.add.length === 0 && op.remove.length === 0;
}

async function writeLabelOp(op: PrLabelOp): Promise<boolean> {
  try {
    await ghAsync(labelEditArgs(op));
    return true;
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    // A failed write leaves the PR unlabeled — next collect rescans it.
    console.error(
      `warning: label write on ${prLink(op.t.repo, op.t.pr)} failed — ` +
        `${err instanceof Error ? err.message : err}`
    );
    return false;
  }
}

/** `gh pr edit` per PR overlapped under the pool — one call does the
 *  add + the removals; then a single chunked re-query hands the caller
 *  post-write updatedAt cursors without a serial `pr view` per PR. */
async function labelPrs(
  ops: PrLabelOp[],
  opts?: { concurrency?: number }
): Promise<Map<number, string | null>> {
  const applied: PrTarget[] = [];
  await pooled(ops, opts?.concurrency ?? 4, async op => {
    if (noLabelWrite(op) || (await writeLabelOp(op))) {
      applied.push(op.t);
    }
  });
  const stamps = await updatedAtFor(applied);
  return new Map(applied.map(t => [t.pr, stamps.get(t.pr) ?? null]));
}

// --- gate-polling digest --------------------------------------------------

/** One GraphQL probe covering every input the gate-pending verdict reads,
 *  distilled to an opaque digest string (bro-s9oy8): equality against the
 *  reference pinned at the last full fetch means "nothing gate-relevant
 *  changed" and the waiter reuses the full state instead of paying 5-7
 *  host calls per poll. `updatedAt` is the catch-all for comment/review/
 *  thread activity; the CI rollup fields cover check-only transitions
 *  (a completing check never bumps updatedAt). */
function prDigestImpl(t: PrTarget): string {
  const { owner, name } = parts(t.repo);
  const res = ghJson<{
    data?: {
      repository?: {
        pullRequest?: {
          headRefOid?: string;
          state?: string;
          mergeable?: string;
          mergeStateStatus?: string;
          isDraft?: boolean;
          reviewDecision?: string | null;
          updatedAt?: string;
          reviewRequests?: { nodes?: unknown[] };
          reviewThreads?: {
            totalCount?: number;
            nodes?: { isResolved?: boolean }[];
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          };
          commits?: {
            nodes?: {
              commit?: {
                statusCheckRollup?: {
                  state?: string;
                  contexts?: { nodes?: unknown[] };
                } | null;
              };
            }[];
          };
        } | null;
      };
    };
    errors?: unknown;
  }>([
    'api',
    'graphql',
    '-f',
    `query=query($o:String!,$r:String!,$pr:Int!){repository(owner:$o,name:$r){pullRequest(number:$pr){headRefOid state mergeable mergeStateStatus isDraft reviewDecision updatedAt reviewRequests(first:50){nodes{id}} reviewThreads(first:100){totalCount nodes{isResolved} pageInfo{hasNextPage endCursor}} commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){nodes{__typename ... on CheckRun{status} ... on StatusContext{state}}}}}}}}}}`,
    '-f',
    `o=${owner}`,
    '-f',
    `r=${name}`,
    '-F',
    `pr=${t.pr}`,
  ]);
  if (res.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(res.errors)}`);
  }
  const pr = res.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`pull request #${t.pr} not found`);
  }
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup ?? null;
  const contexts = rollup?.contexts?.nodes ?? [];
  const pending = contexts.filter(c => {
    const run = c as { status?: string; state?: string };
    return run.status !== undefined ? run.status !== 'COMPLETED' : run.state === 'PENDING';
  }).length;
  // Thread pages beyond the first: a >100-thread PR must not silently
  // truncate the unresolved count — a resolve past the boundary would
  // leave the digest unchanged and the waiter serving stale state
  // (amazon-q on #1822). Extra pages cost one call each and only ever
  // happen on huge PRs; the cap bounds a pathological thread count.
  const threadNodes = [...(pr.reviewThreads?.nodes ?? [])];
  let pageInfo = pr.reviewThreads?.pageInfo;
  const totalCount = pr.reviewThreads?.totalCount ?? threadNodes.length;
  let pages = 1;
  while (pageInfo?.hasNextPage === true && pageInfo.endCursor != null && pages < 10) {
    const more = ghJson<{
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: { isResolved?: boolean }[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            };
          } | null;
        };
      };
      errors?: unknown;
    }>([
      'api',
      'graphql',
      '-f',
      `query=query($o:String!,$r:String!,$pr:Int!,$after:String!){repository(owner:$o,name:$r){pullRequest(number:$pr){reviewThreads(first:100,after:$after){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}`,
      '-f',
      `o=${owner}`,
      '-f',
      `r=${name}`,
      '-F',
      `pr=${t.pr}`,
      '-f',
      `after=${pageInfo.endCursor}`,
    ]);
    const page = more.data?.repository?.pullRequest?.reviewThreads;
    threadNodes.push(...(page?.nodes ?? []));
    pageInfo = page?.pageInfo;
    pages += 1;
  }
  const unresolved = threadNodes.filter(n => n.isResolved === false).length;
  // JSON.stringify key order is insertion-stable here — the digest is
  // opaque by contract, equality is the only use.
  return JSON.stringify({
    sha: pr.headRefOid ?? '',
    state: pr.state ?? '',
    mergeable: pr.mergeable ?? '',
    mss: pr.mergeStateStatus ?? '',
    draft: pr.isDraft === true,
    rd: pr.reviewDecision ?? null,
    updatedAt: pr.updatedAt ?? '',
    rr: pr.reviewRequests?.nodes?.length ?? 0,
    unresolved,
    threadCount: totalCount,
    rollup: rollup?.state ?? null,
    pending,
  });
}

// --- mutations ----------------------------------------------------------------

/** Auto-close keywords GitHub recognizes — a body already carrying one
 *  for a ref is wired; re-stamping must not duplicate the line. The
 *  token after `#` lands in a capture so the ref compare is a literal
 *  prefix + boundary test: a `new RegExp` built on the ref needs
 *  escaping (a bug farm) and trips dynamic-pattern scanners. */
const CLOSER_TOKEN_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\S+)/gi;

/** The original contract — `\bcloser\s+#<ref>\b` case-insensitive:
 *  the token must open with the ref and end it on a word boundary, so
 *  `#bro-7d5nb.3` wires ref `bro-7d5nb` (its `.` is a boundary) while
 *  `#bro-1x` does not wire `bro-1`. */
const isWired = (body: string, ref: string): boolean => {
  if (ref === '') return false;
  const wanted = ref.toLowerCase();
  for (const m of body.matchAll(CLOSER_TOKEN_RE)) {
    const tok = m[1];
    if (tok.toLowerCase().startsWith(wanted) && !/\w/.test(tok.charAt(wanted.length))) {
      return true;
    }
  }
  return false;
};

/** The projection's body stamp (spec specs/backends/bro-z2z7f) — one
 *  `Fixes #N` line per newly-linked ref, inserted before the bro
 *  trailer so the metadata comment stays last.
 *
 *  Race discipline (bro-g29ww): the stamp is a read-modify-write on
 *  the PR body and no transport here exposes a conditional write —
 *  `gh pr edit`, REST PATCH, and `updatePullRequest` all lack an
 *  If-Match/ETag — so the race narrows, never closes. A guard re-read
 *  just before the edit drops a pass whose snapshot already moved
 *  (the next pass remerges onto the fresh body instead of clobbering
 *  the intervening edit), and the post-edit read doubles as the next
 *  pass's merge source — a stamp a racing write clobbered is re-merged
 *  into that fresher body. Bounded: a body churning under every pass
 *  throws into the caller's best-effort warning. An edit landing
 *  inside the last guard→edit gap is still lost — revisit if a
 *  CAS-capable transport lands. */
function linkCloses(dir: string, t: PrTarget, refs: string[]): void {
  const wanted = [...new Set(refs.map(r => r.trim()).filter(r => r !== ''))];
  if (wanted.length === 0) {
    return;
  }
  const view = () =>
    ghJson<{ body?: string | null }>(
      ['pr', 'view', String(t.pr), '--repo', t.repo, '--json', 'body'],
      dir
    ).body ?? '';
  let body = view();
  for (let attempt = 0; attempt < 3; attempt++) {
    const missing = wanted.filter(r => !isWired(body, r));
    if (missing.length === 0) {
      return;
    }
    const lines = missing.map(r => `Fixes #${r}`).join('\n');
    const base = stripMeta(body);
    const next = withMeta(base === '' ? lines : `${base}\n\n${lines}`, bodyMeta(body));
    const fresh = view();
    if (fresh === body) {
      gh(['pr', 'edit', String(t.pr), '--repo', t.repo, '--body', next], dir);
      body = view();
    } else {
      body = fresh;
    }
  }
  if (wanted.every(r => isWired(body, r))) {
    return;
  }
  throw new Error(`linkCloses: ${prLink(t.repo, t.pr)} body kept changing under the stamp`);
}

function graphql(query: string, vars: Record<string, string>): void {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    args.push('-f', `${k}=${v}`);
  }
  const res = ghJson<{ errors?: unknown }>(args);
  if (res.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(res.errors)}`);
  }
}

/** GitHub accepts far more aliases than this, but small chunks keep one
 *  malformed/host-rejected mutation batch from becoming a second rate-limit
 *  problem of its own. */
const THREAD_MUTATION_BATCH_SIZE = 25;

function threadMutationField(mutation: ReviewThreadMutation, index: number): string {
  if (mutation.action === 'reply') {
    return (
      `m${index}: addPullRequestReviewThreadReply` +
      `(input:{pullRequestReviewThreadId:$t${index},body:$b${index}}){comment{id}}`
    );
  }
  return `m${index}: resolveReviewThread(input:{threadId:$id${index}}){thread{isResolved}}`;
}

function threadMutationVariables(
  mutation: ReviewThreadMutation,
  index: number
): [string, string][] {
  if (mutation.action === 'reply') {
    return [
      [`t${index}`, mutation.threadId],
      [`b${index}`, mutation.body],
    ];
  }
  return [[`id${index}`, mutation.threadId]];
}

function threadMutationVariableTypes(mutation: ReviewThreadMutation, index: number): string[] {
  return mutation.action === 'reply'
    ? [`$t${index}:ID!`, `$b${index}:String!`]
    : [`$id${index}:ID!`];
}

function threadMutationBatchArgs(mutations: readonly ReviewThreadMutation[]): string[] {
  const types = mutations.flatMap((m, i) => threadMutationVariableTypes(m, i));
  const fields = mutations.map((m, i) => threadMutationField(m, i));
  const args = ['api', 'graphql', '-f', `query=mutation(${types.join(',')}){${fields.join(' ')}}`];
  for (const [key, value] of mutations.flatMap((m, i) => threadMutationVariables(m, i))) {
    args.push('-f', `${key}=${value}`);
  }
  return args;
}

function applyThreadMutationDirect(mutation: ReviewThreadMutation): void {
  if (mutation.action === 'reply') {
    graphql(
      'mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}',
      { t: mutation.threadId, b: mutation.body }
    );
    return;
  }
  graphql('mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}', {
    id: mutation.threadId,
  });
}

function fallbackThreadMutations(
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] {
  const outcomes: ReviewThreadMutationOutcome[] = [];
  let quotaError: string | undefined;
  for (const mutation of mutations) {
    if (quotaError !== undefined) {
      outcomes.push({ ok: false, error: quotaError });
      continue;
    }
    try {
      applyThreadMutationDirect(mutation);
      outcomes.push({ ok: true });
    } catch (err) {
      // Wrapper quota is deterministic local backpressure: this mutation never
      // reached GitHub, and later direct mutations must not cascade more
      // blocked calls. Earlier successful outcomes stay visible so a retry
      // does not duplicate writes that already landed.
      const error = err instanceof Error ? err.message : 'host thread mutation failed';
      if (isDevinGhQuotaText(error)) {
        quotaError = error;
        outcomes.push({ ok: false, error: quotaError });
        continue;
      }
      // Host errors can quote the mutation input; the outcome attributes
      // the failure without replaying untrusted content into a later error.
      outcomes.push({ ok: false, error: 'host thread mutation failed' });
    }
  }
  return outcomes;
}

function mutationErrorHitsAlias(errors: unknown, alias: string): boolean {
  if (!Array.isArray(errors)) {
    return false;
  }
  return errors.some(err => {
    if (typeof err !== 'object' || err === null) {
      return false;
    }
    const path = (err as { path?: unknown }).path;
    return Array.isArray(path) && path[0] === alias;
  });
}

function missingAliasOutcome(errors: unknown, alias: string): ReviewThreadMutationOutcome {
  return {
    ok: false,
    error: mutationErrorHitsAlias(errors, alias)
      ? 'host reported the thread mutation failed'
      : 'host returned no result for the thread mutation',
  };
}

function parseThreadMutationBatch(
  res: { data?: Record<string, unknown | null> | null; errors?: unknown },
  count: number
): ReviewThreadMutationOutcome[] | undefined {
  const data = res.data;
  if (data === undefined || data === null) {
    return undefined;
  }
  const fields = new Map(Object.entries(data));
  return Array.from({ length: count }, (_, index) => {
    const alias = `m${index}`;
    const outcome = fields.get(alias);
    return outcome !== null && outcome !== undefined
      ? ({ ok: true } as const)
      : missingAliasOutcome(res.errors, alias);
  });
}

function executeThreadMutationBatch(
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] | undefined {
  try {
    const res = ghJson<{ data?: Record<string, unknown | null> | null; errors?: unknown }>(
      threadMutationBatchArgs(mutations)
    );
    return parseThreadMutationBatch(res, mutations.length);
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    // The batch never reached a GraphQL verdict (spawn, auth, network, or
    // unparseable transport answer): nothing here proves any mutation
    // landed, so the caller may safely retry operation-by-operation.
    return undefined;
  }
}

interface IndexedThreadMutation {
  index: number;
  mutation: ReviewThreadMutation;
}

function executeThreadMutationPhase(
  items: readonly IndexedThreadMutation[],
  quotaStop: { error?: string }
): Map<number, ReviewThreadMutationOutcome> {
  const outcomes = new Map<number, ReviewThreadMutationOutcome>();
  for (let start = 0; start < items.length; start += THREAD_MUTATION_BATCH_SIZE) {
    const chunkItems = items.slice(start, start + THREAD_MUTATION_BATCH_SIZE);
    const chunk = chunkItems.map(item => item.mutation);
    let chunkOutcomes: ReviewThreadMutationOutcome[];
    try {
      chunkOutcomes = executeThreadMutationBatch(chunk) ?? fallbackThreadMutations(chunk);
    } catch (err) {
      if (!isDevinGhQuotaError(err)) {
        throw err;
      }
      // Wrapper quota is local pre-send backpressure: this chunk and every
      // later chunk were not attempted, while earlier chunk outcomes stay
      // visible so the act caller can settle their bookkeeping before
      // reporting the failure.
      const error = err instanceof Error ? err.message : 'gh quota blocked the thread mutation';
      quotaStop.error = error;
      for (const item of chunkItems) {
        outcomes.set(item.index, { ok: false, error });
      }
      return outcomes;
    }
    const outcomeIterator = chunkOutcomes.values();
    chunkItems.forEach(item => {
      // Both producers above contract one outcome per input mutation, so the
      // iterator walks the same length as chunkItems without positional indexing.
      outcomes.set(
        item.index,
        outcomeIterator.next().value ?? {
          ok: false,
          error: 'host returned no outcome for the thread mutation',
        }
      );
    });
    const quotaOutcome = chunkOutcomes.find(
      outcome => outcome.ok === false && isDevinGhQuotaText(outcome.error)
    );
    if (quotaOutcome !== undefined && quotaOutcome.ok === false) {
      quotaStop.error = quotaOutcome.error;
      return outcomes;
    }
  }
  return outcomes;
}

/** Reply and resolve writes are separate phases even though GraphQL mutation
 *  fields execute serially: field errors do not abort later fields, so one
 *  batch cannot make a resolve conditional on its reply. A failed reply
 *  therefore vetoes every resolve on that thread — closing it would hide
 *  the evidence the reply was supposed to attach. Other threads resolve
 *  normally. */
function applyThreadMutationsBatched(
  mutations: readonly ReviewThreadMutation[]
): ReviewThreadMutationOutcome[] {
  const indexed = mutations.map((mutation, index) => ({ mutation, index }));
  const replies = indexed.filter(item => item.mutation.action === 'reply');
  const resolves = indexed.filter(item => item.mutation.action === 'resolve');
  const quotaStop: { error?: string } = {};
  const replyOutcomes = executeThreadMutationPhase(replies, quotaStop);
  const failedReplies = new Set<string>();
  for (const item of replies) {
    if (replyOutcomes.get(item.index)?.ok !== true) {
      failedReplies.add(item.mutation.threadId);
    }
  }
  const eligibleResolves = resolves.filter(item => !failedReplies.has(item.mutation.threadId));
  const resolveOutcomes =
    quotaStop.error === undefined
      ? executeThreadMutationPhase(eligibleResolves, quotaStop)
      : new Map<number, ReviewThreadMutationOutcome>();
  return indexed.map(item => {
    if (item.mutation.action === 'reply') {
      return (
        replyOutcomes.get(item.index) ?? {
          ok: false,
          error: quotaStop.error ?? 'host returned no outcome for the thread mutation',
        }
      );
    }
    const resolveOutcome = resolveOutcomes.get(item.index);
    if (resolveOutcome !== undefined) return resolveOutcome;
    if (quotaStop.error !== undefined) {
      return { ok: false, error: quotaStop.error };
    }
    if (failedReplies.has(item.mutation.threadId)) {
      return {
        ok: false,
        error: 'reply mutation failed; resolve skipped to keep the thread evidence visible',
      };
    }
    return {
      ok: false,
      error: 'host returned no outcome for the thread mutation',
    };
  });
}

const REACTION_ALIASES = new Map<ReactionKind, string>([
  ['+1', 'THUMBS_UP'],
  ['thumbs_up', 'THUMBS_UP'],
  ['-1', 'THUMBS_DOWN'],
  ['thumbs_down', 'THUMBS_DOWN'],
  ['eyes', 'EYES'],
]);

function viewerReactionId(content: string, kind: string): string | undefined {
  const found = ghJson<{
    data?: {
      node?: {
        reactionGroups?: Array<{
          content: string;
          viewerHasReacted: boolean;
          reactions?: { nodes?: Array<{ id: string }> };
        }>;
      };
    };
  }>([
    'api',
    'graphql',
    '-f',
    'query=query($id:ID!){node(id:$id){... on Reactable{reactionGroups{content viewerHasReacted reactions(first:1){nodes{id}}}}}}',
    '-f',
    `id=${content}`,
  ]);
  const group = found.data?.node?.reactionGroups
    ?.filter(item => item.content === kind)
    .find(item => item.viewerHasReacted);
  return group?.reactions?.nodes?.[0]?.id;
}

function removeGithubReaction(
  content: string,
  reaction: ReactionKind,
  kind: string
): ReactionResult {
  if (!viewerReactionId(content, kind)) {
    return { artifact: content, reaction, removed: true, counts: {} };
  }
  graphql(
    'mutation($id:ID!,$content:ReactionContent!){removeReaction(input:{subjectId:$id,content:$content}){reaction{id}}}',
    { id: content, content: kind }
  );
  return { artifact: content, reaction, removed: true, counts: {} };
}

function addGithubReaction(content: string, reaction: ReactionKind, kind: string): ReactionResult {
  const result = ghJson<{
    data?: { addReaction?: { reaction?: { content?: string } } };
    errors?: unknown;
  }>([
    'api',
    'graphql',
    '-f',
    'query=mutation($id:ID!,$content:ReactionContent!){addReaction(input:{subjectId:$id,content:$content}){reaction{content}}}',
    '-f',
    `id=${content}`,
    '-f',
    `content=${kind}`,
  ]);
  if (result.errors || !result.data?.addReaction?.reaction) {
    throw new Error(`GitHub reaction failed: ${JSON.stringify(result.errors ?? result)}`);
  }
  return { artifact: content, reaction, removed: false, counts: {} };
}

function pullRequestContentId(target: PrTarget): string {
  const { owner, name } = parts(target.repo);
  const result = ghJson<{ data?: { repository?: { pullRequest?: { id?: string } } } }>([
    'api',
    'graphql',
    '-f',
    'query=query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){id}}}',
    '-f',
    `o=${owner}`,
    '-f',
    `r=${name}`,
    '-F',
    `n=${target.pr}`,
  ]);
  const id = result.data?.repository?.pullRequest?.id;
  if (!id) throw new Error(`pull request #${target.pr} not found`);
  return id;
}

function reactionContent(target: PrTarget | string): string {
  return typeof target === 'string' ? target : pullRequestContentId(target);
}

function reactionKindOf(reaction: ReactionKind): string {
  const kind = REACTION_ALIASES.get(reaction);
  if (kind === undefined) throw new Error(`unsupported reaction kind: ${reaction}`);
  return kind;
}

function githubReaction(
  target: PrTarget | string,
  reaction: ReactionKind,
  remove = false
): ReactionResult {
  const content = reactionContent(target);
  const kind = reactionKindOf(reaction);
  return remove
    ? removeGithubReaction(content, reaction, kind)
    : addGithubReaction(content, reaction, kind);
}

/** `gh pr create`, idempotent on the head branch and intended base — a
 *  crash or a racing creator is resolved by re-listing the branch, never
 *  by editing, duplicating, or adopting a same-head PR against the wrong
 *  target branch. */
type CreatedPrRow = { number: number; url: string; baseRefName?: string };

function exactlyOne(rows: CreatedPrRow[], input: CreatePrInput): CreatedPrRow | null {
  if (rows.length > 1) {
    throw new Error(
      `gh pr list for ${input.head} matched ${rows.length} open PRs — refusing to guess`
    );
  }
  return rows.at(0) ?? null;
}

const baseMatches = (row: CreatedPrRow, input: CreatePrInput): boolean =>
  input.base === undefined || row.baseRefName === input.base;

function listOpenPrs(dir: string, input: CreatePrInput): CreatedPrRow[] {
  const args = [
    'pr',
    'list',
    '--repo',
    input.repo,
    '--head',
    input.head,
    '--state',
    'open',
    '--json',
    'number,url,baseRefName',
  ];
  if (input.base !== undefined) args.push('--base', input.base);
  return ghJson<CreatedPrRow[]>(args, dir).filter(row => baseMatches(row, input));
}

function createArgs(input: CreatePrInput): string[] {
  const args = [
    'pr',
    'create',
    '--repo',
    input.repo,
    '--head',
    input.head,
    '--title',
    input.title,
    '--body',
    input.body,
  ];
  if (input.base !== undefined) args.push('--base', input.base);
  if (input.draft === true) args.push('--draft');
  return args;
}

function createdFromOutput(out: string): CreatedPr | null {
  const found = /\/pull\/(\d+)/.exec(out.trim());
  return found === null ? null : { pr: Number(found[1]), url: out.trim() };
}

function createdOrThrow(dir: string, input: CreatePrInput): CreatedPr {
  const created = exactlyOne(listOpenPrs(dir, input), input);
  if (created === null) throw new Error(`gh pr create for ${input.head} returned no usable PR`);
  return { pr: created.number, url: created.url };
}

function createPr(dir: string, input: CreatePrInput): CreatedPr {
  const existing = exactlyOne(listOpenPrs(dir, input), input);
  if (existing !== null) return { pr: existing.number, url: existing.url };
  try {
    const created = createdFromOutput(gh(createArgs(input), dir));
    return created ?? createdOrThrow(dir, input);
  } catch (err) {
    if (isDevinGhQuotaError(err)) {
      throw err;
    }
    const raced = exactlyOne(listOpenPrs(dir, input), input);
    if (raced === null) throw err;
    return { pr: raced.number, url: raced.url };
  }
}

/** The ReviewFacade bound to a dir — `gh repo view`/`gh pr view` run
 *  there so repo/PR detection follows the facade's repo, not cwd. */
export function githubReview(dir: string = process.cwd()): ReviewFacade {
  return {
    refIdentity: { ...githubRefIdentity, host: ghHost() },
    resolveRepo: (positional: string[] = []) => resolveRepo(positional, dir),
    resolveRepoAsync: (positional: string[] = []) => resolveRepoAsync(positional, dir),
    prLink,
    currentPr() {
      // `gh pr view` resolves the PR for the checked-out branch — `gh pr
      // list --limit 1` would grab an arbitrary open PR instead. It also
      // resolves CLOSED/MERGED PRs, so the caller must check state.
      const res = ghTry(['pr', 'view', '--json', 'number,state,url'], dir);
      if (res.code !== 0 || res.out.trim() === '') {
        return null;
      }
      const view = JSON.parse(res.out) as { number: number; state: string; url: string };
      return { pr: view.number, state: view.state, url: view.url };
    },
    async currentPrAsync() {
      const res = await ghTryAsync(['pr', 'view', '--json', 'number,state,url'], dir);
      if (res.code !== 0 || res.out.trim() === '') {
        return null;
      }
      const view = JSON.parse(res.out) as { number: number; state: string; url: string };
      return { pr: view.number, state: view.state, url: view.url };
    },
    prsForBranch(branch, state) {
      // Explicit --repo: `gh pr list --head` would otherwise guess the
      // repo from the dir's remotes — a fork's `upstream` can answer
      // instead of the configured review host.
      return ghJson<Array<{ number: number }>>(
        [
          'pr',
          'list',
          '--head',
          branch,
          '--state',
          state === 'all' ? 'all' : 'open',
          '--repo',
          resolveRepo([], dir),
          '--json',
          'number',
        ],
        dir
      ).map(p => p.number);
    },
    async prsForBranchAsync(branch, state) {
      const rows = await ghJsonAsync<Array<{ number: number }>>(
        [
          'pr',
          'list',
          '--head',
          branch,
          '--state',
          state === 'all' ? 'all' : 'open',
          '--repo',
          await resolveRepoAsync([], dir),
          '--json',
          'number',
        ],
        dir
      );
      return rows.map(p => p.number);
    },
    createPr(input) {
      return createPr(dir, input);
    },
    openPrs(repo) {
      // the facade's most-recently-updated-first order comes from the
      // REST endpoint itself — `gh pr list` has no sort flags and pages
      // by creation time.
      //
      // `--paginate` walks every page: the fleet ceiling and orphan
      // reconcile count this listing as COMPLETE — a capped page would
      // undercount open PRs and admit work past the bound (and never
      // reconcile heads past the cut).
      //
      // `--jq` projects the two fields this reads. The REST pull objects
      // carry every body and reaction count, so one busy page answered
      // ~1.9 MB — past Node's spawnSync buffer, which killed the child
      // and read as a bare 'gh api failed: '. The projection answers
      // ~3.5 KB for the same page.
      //
      // The projection is TSV, one PR per line, and NO `--slurp`: gh
      // refuses `--slurp` together with `--jq` (the --slurp option is
      // not supported with --jq or --template), and that refusal killed
      // the listing — and with it the whole act gate, which reads it.
      // One line per PR is the same projection without the conflict.
      const out = gh(
        [
          'api',
          '--paginate',
          `repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`,
          '--jq',
          '.[] | [.number, .head.ref] | @tsv',
        ],
        dir
      );
      return (
        out
          .split('\n')
          // the emptiness check may trim; the LINE may not — a branch name
          // may end in Unicode whitespace (git allows a trailing NBSP), and
          // trimming it would name a DIFFERENT branch than the PR carries
          .filter(line => line.trim() !== '')
          .map(line => {
            // only the line TERMINATOR's CR is noise — not the ref's own
            // trailing whitespace
            const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
            const columns = clean.split('\t');
            return { pr: Number(columns.at(0)), headRef: columns.at(1) ?? '' };
          })
      );
    },
    parsePrRef(text) {
      const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(text);
      return m ? { repo: `${m[1]}/${m[2]}`, pr: Number(m[3]) } : null;
    },
    prMeta,
    prDigest(t) {
      return prDigestImpl(t);
    },
    mergedPrInfo,
    mergedPrs,
    scanMergedPrs,
    labelPrs,
    checks,
    commitChecks,
    commitTree,
    commitTime,
    commitTimeAsync,
    requiredStatusChecks,
    requiredStatusCheckSpecs,
    requiredCheckSnapshot,
    checkAnnotations,
    reviewedShas,

    prMetaAsync,
    prDigestAsync(t) {
      return Promise.resolve().then(() => prDigestImpl(t));
    },
    humanApproved,
    humanApprovedAsync,
    vetoReviews,
    checksAsync,
    requiredStatusChecksAsync,
    checkAnnotationsAsync,
    reviewedShasAsync,
    prFilesAsync,

    prFiles,
    reviewThreads,
    reviewNotes,
    react: githubReaction,
    labels,
    prUpdatedAt,
    prBody(t) {
      return (
        ghJson<{ body?: string }>(['pr', 'view', String(t.pr), '--repo', t.repo, '--json', 'body'])
          .body ?? ''
      );
    },
    updatePrBody(t, body) {
      gh(['pr', 'edit', String(t.pr), '--repo', t.repo, '--body', body]);
    },
    createLabel(repo, name, color) {
      gh(['label', 'create', name, '--repo', repo, '--color', color, '--force']);
    },
    addLabel(t, label) {
      gh(['pr', 'edit', String(t.pr), '--repo', t.repo, '--add-label', label]);
    },
    removeLabel(t, label) {
      // Ensure-absent: suppress only confirmed absent-label errors —
      // "repository not found" and other real failures propagate.
      try {
        gh(['pr', 'edit', String(t.pr), '--repo', t.repo, '--remove-label', label]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes(label) && /not found|does not exist|no such label/i.test(msg)) {
          return;
        }
        throw err;
      }
    },
    linkCloses(t, refs) {
      linkCloses(dir, t, refs);
    },
    resolveThread(id, unresolve = false) {
      const m = unresolve ? 'unresolveReviewThread' : 'resolveReviewThread';
      graphql(`mutation($id:ID!){${m}(input:{threadId:$id}){thread{isResolved}}}`, { id });
    },
    replyThread(id, body) {
      graphql(
        'mutation($t:ID!,$b:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$t,body:$b}){comment{id}}}',
        { t: id, b: body }
      );
    },
    applyThreadMutations(mutations) {
      return applyThreadMutationsBatched(mutations);
    },
    dismissReview(_t, reviewId, message) {
      // message is NON_NULL on DismissPullRequestReviewInput — the
      // contract's required param means a caller always sends one;
      // the review node id is globally unique, so the target rides
      // the signature for host symmetry, not the mutation
      graphql(
        'mutation($reviewId:ID!,$message:String!){dismissPullRequestReview(input:{pullRequestReviewId:$reviewId,message:$message}){pullRequestReview{id state}}}',
        { reviewId, message }
      );
    },
    retargetPr(t, base) {
      return ghTry(['pr', 'edit', String(t.pr), '--repo', t.repo, '--base', base]).code === 0;
    },
    closePr(t) {
      gh(['pr', 'close', String(t.pr), '--repo', t.repo]);
    },
    updateBranch(t, expectedHeadSha) {
      const r = ghTry([
        'api',
        '-X',
        'PUT',
        `repos/${t.repo}/pulls/${t.pr}/update-branch`,
        '-f',
        `expected_head_sha=${expectedHeadSha}`,
      ]);
      return r.code === 0;
    },
    mergePr(t, opts) {
      // The async endpoint is the path whenever `gh pr merge` can't be:
      // a stack member (the sync client is rejected for one), or any PR
      // whose base requires the merge queue — a queue-gated base refuses
      // the sync POST outright, stack or not (spec specs/bro-huy5o.6.md).
      // The probe decides first — a clean path, no doomed attempt — and
      // the reactive net covers what the probe could not see (an API
      // version without the field answers no question either way).
      const probe = opts.route ?? mergeProbe(t);
      const queued =
        probe.queued ?? (probe.base !== undefined && queueRequired(t.repo, probe.base));
      if (probe.stacked || queued) {
        mergeAsync(t, opts, { base: probe.base, stacked: probe.stacked, queued });
        return postMergeState(t);
      }
      const args = [
        'pr',
        'merge',
        String(t.pr),
        `--${opts.method}`,
        '--repo',
        t.repo,
        '--match-head-commit',
        opts.expectedHeadSha,
      ];
      if (opts.deleteBranch) {
        args.push('--delete-branch');
      }
      if (opts.admin) {
        args.push('--admin');
      }
      try {
        console.log(gh(args));
      } catch (err) {
        return mergeSyncRefusal(t, opts, args, probe, err);
      }
      // A merge queue accepts a PR without landing it — only the
      // authoritative state tells the caller what actually happened.
      return postMergeState(t);
    },
  };
}

/** Classify one synchronous-merge refusal and take its fallback. The
 *  policy arm stays the interactive default, but automation can make it
 *  final with `autoMerge: 'never'`; queue refusals resume through the
 *  async endpoint and every other refusal propagates unchanged. */
function mergeSyncRefusal(
  t: PrTarget,
  opts: MergeOpts,
  args: string[],
  probe: MergeRoute,
  err: unknown
): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/base branch policy prohibits the merge|add --auto/i.test(msg)) {
    if (opts.autoMerge === 'never') {
      throw err;
    }
    console.error(`merge: sync merge refused — ${msg.trim()} — retrying with --auto`);
    console.log(gh([...args, '--auto']));
    return postMergeState(t);
  }
  if (!/asynchronous merge|merge queue/i.test(msg)) {
    throw err;
  }
  console.error(`merge: sync merge refused — ${msg.trim()}`);
  // Naming the queue forces `queued` — no second probe on a verdict
  // GitHub just gave. An async-only refusal keeps probing the base.
  mergeAsync(t, opts, {
    base: probe.base,
    queued: /merge queue/i.test(msg) || undefined,
  });
  return postMergeState(t);
}

/** The PR's post-merge state, authoritative — a queue hold or a stack
 *  merge that landed nothing reads here, never in the merge call's own
 *  answer. */
function postMergeState(t: PrTarget): string {
  const after = ghJson<{ state: string }>([
    'pr',
    'view',
    String(t.pr),
    '--repo',
    t.repo,
    '--json',
    'state',
  ]);
  return (after.state || 'UNKNOWN').toUpperCase();
}
