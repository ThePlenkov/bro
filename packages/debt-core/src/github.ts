/**
 * GitHub attention-debt queries — reusable GraphQL fragments, qualifier
 * construction, response normalization, and a small `gh api graphql`
 * transport. The pure query/parse surface is transport-neutral; the `gh`
 * helpers are convenience for CLI embedders that intentionally share the
 * user's existing gh authentication, proxy, and GHES setup.
 */
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

export interface GitHubDebtItem {
  repo: string;
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  createdAt: string;
  type: 'pr' | 'issue';
  state: 'open' | 'closed' | 'merged';
  author?: string;
  labels: string[];
}

/** Drop-in alias for consumers that already use gh-debt's item name. */
export type GitHubItem = GitHubDebtItem;

export interface GitHubDebtQueryOptions {
  limit?: number;
  staleDays?: number;
  repo?: string;
}

/** Drop-in alias for consumers that already use gh-debt's options name. */
export type DebtQueryOptions = GitHubDebtQueryOptions;

/** Default subprocess bound for the convenience gh transport. Query work is
 *  small; half a minute is already generous for a healthy GitHub API path. */
export const GITHUB_GRAPHQL_TIMEOUT_MS = 30_000;

export type GitHubGraphqlVars = Record<string, string | number | boolean>;
export type GitHubGraphqlSync = <T>(query: string, vars: GitHubGraphqlVars) => T;
export type GitHubGraphqlAsync = <T>(query: string, vars: GitHubGraphqlVars) => Promise<T>;

/** Raw GraphQL search node for a pull request. */
export interface RawGitHubPrNode {
  number: number;
  title: string;
  repository: { nameWithOwner: string };
  url: string;
  updatedAt: string;
  createdAt: string;
  author: { login: string } | null;
  state: string;
  labels: { nodes: Array<{ name: string }> };
}

/** Raw GraphQL search node for an issue. */
export interface RawGitHubIssueNode {
  number: number;
  title: string;
  repository: { nameWithOwner: string };
  url: string;
  updatedAt: string;
  createdAt: string;
  labels: { nodes: Array<{ name: string }> };
}

export interface GitHubSearchData<T> {
  search: { nodes: Array<T | null> };
}

/** Common pull-request search fields for attention debt. */
export const GITHUB_PR_SEARCH_FRAGMENT = `... on PullRequest {
  number
  title
  repository { nameWithOwner }
  url
  updatedAt
  createdAt
  author { login }
  state
  labels(first: 20) { nodes { name } }
}`;

/** Common issue search fields for attention debt. */
export const GITHUB_ISSUE_SEARCH_FRAGMENT = `... on Issue {
  number
  title
  repository { nameWithOwner }
  url
  updatedAt
  createdAt
  labels(first: 20) { nodes { name } }
}`;

/** Query for PRs where the user is requested as a reviewer. GitHub
 *  search treats pull requests as an issue subtype, so the document uses
 *  type: ISSUE while the qualifier pins is:pull-request. */
export const GITHUB_REVIEWER_PRS_QUERY = `query($q: String!, $last: Int!) {
  search(query: $q, type: ISSUE, last: $last) {
    nodes {
      ${GITHUB_PR_SEARCH_FRAGMENT}
    }
  }
}`;

/** Query for issues assigned to the user. */
export const GITHUB_ASSIGNED_ISSUES_QUERY = `query($q: String!, $last: Int!) {
  search(query: $q, type: ISSUE, last: $last) {
    nodes {
      ${GITHUB_ISSUE_SEARCH_FRAGMENT}
    }
  }
}`;

/** YYYY-MM-DD `days` ago — the date shape GitHub's `updated:<date>`
 *  search qualifier expects. Injectable clock keeps tests exact. */
export function daysAgoISO(days: number, now = new Date()): string {
  const d = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().split('T')[0] ?? '';
}

export function reviewerQualifier(opts: GitHubDebtQueryOptions, now = new Date()): string {
  let qualifier = 'review-requested:@me is:pull-request state:open';
  if (opts.repo) qualifier += ` repo:${opts.repo}`;
  if (opts.staleDays) qualifier += ` updated:<${daysAgoISO(opts.staleDays, now)}`;
  return qualifier;
}

export function issueQualifier(opts: GitHubDebtQueryOptions, now = new Date()): string {
  let qualifier = 'assignee:@me is:issue state:open';
  if (opts.repo) qualifier += ` repo:${opts.repo}`;
  if (opts.staleDays) qualifier += ` updated:<${daysAgoISO(opts.staleDays, now)}`;
  return qualifier;
}

/** argv for `gh api graphql`. Strings use `-f` so gh never coerces a
 *  search qualifier; numbers/booleans use `-F` for GraphQL scalar types. */
export function gitHubGraphqlArgs(query: string, vars: GitHubGraphqlVars): string[] {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [key, value] of Object.entries(vars)) {
    args.push(typeof value === 'string' ? '-f' : '-F', `${key}=${value}`);
  }
  return args;
}

/** Parse gh's JSON envelope, preserving GraphQL errors as the failure
 *  they are instead of treating partial/absent data as an empty result. */
export function parseGitHubGraphql<T>(stdout: string): T {
  const parsed = JSON.parse(stdout) as { data?: T; errors?: unknown[] };
  if (parsed.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(parsed.errors)}`);
  }
  if (parsed.data === undefined || parsed.data === null) {
    throw new Error('No data in GraphQL response');
  }
  return parsed.data;
}

function executableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- candidate is the fixed gh executable leaf in one PATH directory, not request input
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function ghCandidates(): string[] {
  const windows = process.platform === 'win32';
  const exts = windows ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = (process.env.PATH ?? '').split(windows ? ';' : ':').filter(dir => dir !== '');
  return dirs.flatMap(dir => exts.map(ext => join(dir, `gh${ext}`)));
}

/** Absolute path to the user-installed `gh` executable. Resolving the
 *  fixed executable name against PATH before spawning avoids a shell/PATH
 *  lookup at the subprocess boundary while preserving gh's install and
 *  authentication contract. */
function ghBin(): string {
  for (const candidate of ghCandidates()) {
    if (executableFile(candidate)) {
      return candidate;
    }
  }
  throw new Error('gh executable not found on PATH');
}

/** Spawn `gh api graphql` synchronously and parse JSON. Suitable for a
 *  one-shot CLI; interactive consumers should use the async twin. */
export function ghGraphql<T>(
  query: string,
  vars: GitHubGraphqlVars,
  timeoutMs = GITHUB_GRAPHQL_TIMEOUT_MS
): T {
  const proc = spawnSync(ghBin(), gitHubGraphqlArgs(query, vars), {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (proc.error) {
    throw new Error(`gh api graphql failed: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    const detail = proc.stderr.trim() || 'unknown error';
    throw new Error(`gh api graphql failed: ${detail}`);
  }
  return parseGitHubGraphql<T>(proc.stdout);
}

/** Async `gh api graphql` transport for interactive applications. */
export function ghGraphqlAsync<T>(
  query: string,
  vars: GitHubGraphqlVars,
  timeoutMs = GITHUB_GRAPHQL_TIMEOUT_MS
): Promise<T> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ghBin(), gitHubGraphqlArgs(query, vars), {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    proc.on('error', reject);
    proc.on('close', (code, signal) => {
      if (code !== 0 || signal !== null) {
        const detail =
          stderr.trim() || (signal === null ? 'unknown error' : `terminated by ${signal}`);
        reject(new Error(`gh api graphql failed: ${detail}`));
        return;
      }
      try {
        resolve(parseGitHubGraphql<T>(stdout));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

/** Drop null nodes and malformed rows that lack a repository identity;
 *  GitHub search can null individual nodes without failing the query. */
export function usableGitHubSearchNodes<
  T extends { repository?: { nameWithOwner?: string } | null },
>(data: GitHubSearchData<T>): T[] {
  return data.search.nodes.filter(
    (node): node is T => node?.repository?.nameWithOwner !== undefined
  );
}

export function normalizeGitHubPrNode(node: RawGitHubPrNode): GitHubDebtItem {
  const item: GitHubDebtItem = {
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
    type: 'pr',
    state: node.state === 'MERGED' ? 'merged' : (node.state.toLowerCase() as 'open' | 'closed'),
    labels: node.labels.nodes.map(label => label.name),
  };
  if (node.author?.login !== undefined) {
    item.author = node.author.login;
  }
  return item;
}

export function normalizeGitHubIssueNode(node: RawGitHubIssueNode): GitHubDebtItem {
  return {
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
    type: 'issue',
    state: 'open',
    labels: node.labels.nodes.map(label => label.name),
  };
}

type GitHubSearchNode = { repository?: { nameWithOwner?: string } | null };

interface GitHubAttentionQuerySpec<Node extends GitHubSearchNode> {
  query: string;
  qualifier: (opts: GitHubDebtQueryOptions) => string;
  normalize: (node: Node) => GitHubDebtItem;
}

const REVIEW_REQUESTED_PRS_SPEC: GitHubAttentionQuerySpec<RawGitHubPrNode> = {
  query: GITHUB_REVIEWER_PRS_QUERY,
  qualifier: reviewerQualifier,
  normalize: normalizeGitHubPrNode,
};

const ASSIGNED_ISSUES_SPEC: GitHubAttentionQuerySpec<RawGitHubIssueNode> = {
  query: GITHUB_ASSIGNED_ISSUES_QUERY,
  qualifier: issueQualifier,
  normalize: normalizeGitHubIssueNode,
};

function fetchAttentionSync<Node extends GitHubSearchNode>(
  spec: GitHubAttentionQuerySpec<Node>,
  opts: GitHubDebtQueryOptions,
  graphql: GitHubGraphqlSync
): GitHubDebtItem[] {
  const { limit = 30 } = opts;
  const data = graphql<GitHubSearchData<Node>>(spec.query, {
    q: spec.qualifier(opts),
    last: limit,
  });
  return usableGitHubSearchNodes(data).map(spec.normalize);
}

async function fetchAttentionAsync<Node extends GitHubSearchNode>(
  spec: GitHubAttentionQuerySpec<Node>,
  opts: GitHubDebtQueryOptions,
  graphql: GitHubGraphqlAsync
): Promise<GitHubDebtItem[]> {
  const { limit = 30 } = opts;
  const data = await graphql<GitHubSearchData<Node>>(spec.query, {
    q: spec.qualifier(opts),
    last: limit,
  });
  return usableGitHubSearchNodes(data).map(spec.normalize);
}

export function fetchReviewRequestedPrs(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlSync = ghGraphql
): GitHubDebtItem[] {
  return fetchAttentionSync(REVIEW_REQUESTED_PRS_SPEC, opts, graphql);
}

/** gh-debt-compatible alias. */
export const fetchReviewerPRs = fetchReviewRequestedPrs;

export async function fetchReviewRequestedPrsAsync(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlAsync = ghGraphqlAsync
): Promise<GitHubDebtItem[]> {
  return fetchAttentionAsync(REVIEW_REQUESTED_PRS_SPEC, opts, graphql);
}

/** gh-debt-compatible alias. */
export const fetchReviewerPRsAsync = fetchReviewRequestedPrsAsync;

export function fetchAssignedIssues(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlSync = ghGraphql
): GitHubDebtItem[] {
  return fetchAttentionSync(ASSIGNED_ISSUES_SPEC, opts, graphql);
}

export async function fetchAssignedIssuesAsync(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlAsync = ghGraphqlAsync
): Promise<GitHubDebtItem[]> {
  return fetchAttentionAsync(ASSIGNED_ISSUES_SPEC, opts, graphql);
}

function splitDebtLimit(limit: number): { prs: number; issues: number } {
  return { prs: Math.ceil(limit / 2), issues: Math.floor(limit / 2) };
}

/** Fetch both attention-debt categories. A combined limit is split
 *  between the queries rather than applied independently to each. */
export function fetchAllDebt(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlSync = ghGraphql
): GitHubDebtItem[] {
  const share = splitDebtLimit(opts.limit ?? 30);
  return [
    ...fetchReviewRequestedPrs({ ...opts, limit: share.prs }, graphql),
    ...fetchAssignedIssues({ ...opts, limit: share.issues }, graphql),
  ];
}

export async function fetchAllDebtAsync(
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlAsync = ghGraphqlAsync
): Promise<GitHubDebtItem[]> {
  const share = splitDebtLimit(opts.limit ?? 30);
  const [prs, issues] = await Promise.all([
    fetchReviewRequestedPrsAsync({ ...opts, limit: share.prs }, graphql),
    fetchAssignedIssuesAsync({ ...opts, limit: share.issues }, graphql),
  ]);
  return [...prs, ...issues];
}

export type GitHubDebtCategory = 'all' | 'prs' | 'issues';

export async function fetchByCategoryAsync(
  category: GitHubDebtCategory,
  opts: GitHubDebtQueryOptions = {},
  graphql: GitHubGraphqlAsync = ghGraphqlAsync
): Promise<GitHubDebtItem[]> {
  if (category === 'prs') return fetchReviewRequestedPrsAsync(opts, graphql);
  if (category === 'issues') return fetchAssignedIssuesAsync(opts, graphql);
  return fetchAllDebtAsync(opts, graphql);
}
