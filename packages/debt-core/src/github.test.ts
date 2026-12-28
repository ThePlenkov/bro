import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  daysAgoISO,
  fetchAssignedIssues,
  fetchAssignedIssuesAsync,
  fetchReviewRequestedPrs,
  GITHUB_ASSIGNED_ISSUES_QUERY,
  GITHUB_REVIEWER_PRS_QUERY,
  gitHubGraphqlArgs,
  ghGraphql,
  ghGraphqlAsync,
  issueQualifier,
  normalizeGitHubPrNode,
  parseGitHubGraphql,
  reviewerQualifier,
  type GitHubGraphqlVars,
  type GitHubSearchData,
  type RawGitHubIssueNode,
  type RawGitHubPrNode,
} from './github.ts';

const NOW = new Date('2026-01-31T12:00:00Z');
const PR_NODE: RawGitHubPrNode = {
  number: 42,
  title: 'fix widgets',
  repository: { nameWithOwner: 'acme/widgets' },
  url: 'https://github.com/acme/widgets/pull/42',
  updatedAt: '2026-01-30T00:00:00Z',
  createdAt: '2026-01-20T00:00:00Z',
  author: { login: 'alice' },
  state: 'OPEN',
  labels: { nodes: [{ name: 'review' }] },
};
const ISSUE_NODE: RawGitHubIssueNode = {
  number: 7,
  title: 'triage widgets',
  repository: { nameWithOwner: 'acme/widgets' },
  url: 'https://github.com/acme/widgets/issues/7',
  updatedAt: '2026-01-29T00:00:00Z',
  createdAt: '2026-01-21T00:00:00Z',
  labels: { nodes: [{ name: 'debt' }] },
};

function makeFakeGh(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'debt-core-gh-'));
  const gh = join(dir, 'gh');
  writeFileSync(gh, lines.join('\n'));
  chmodSync(gh, 0o755);
  return dir;
}

async function withPrependedPath(dirs: string[], fn: () => Promise<void>): Promise<void> {
  const previousPath = process.env.PATH;
  process.env.PATH = [...dirs, previousPath ?? ''].join(':');
  try {
    await fn();
  } finally {
    process.env.PATH = previousPath;
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

describe('GitHub query fragments and qualifiers', () => {
  test('documents embed the shared fragments', () => {
    assert.match(GITHUB_REVIEWER_PRS_QUERY, /\.\.\. on PullRequest/);
    assert.match(GITHUB_REVIEWER_PRS_QUERY, /repository \{ nameWithOwner \}/);
    assert.match(GITHUB_REVIEWER_PRS_QUERY, /labels\(first: 20\)/);
    assert.match(GITHUB_ASSIGNED_ISSUES_QUERY, /\.\.\. on Issue/);
    assert.doesNotMatch(GITHUB_ASSIGNED_ISSUES_QUERY, /\.\.\. on PullRequest/);
  });

  test('qualifiers preserve gh-debt semantics with repo and stale filters', () => {
    assert.equal(daysAgoISO(7, NOW), '2026-01-24');
    assert.equal(
      reviewerQualifier({ repo: 'acme/widgets', staleDays: 7 }, NOW),
      'review-requested:@me is:pull-request state:open repo:acme/widgets updated:<2026-01-24'
    );
    assert.equal(
      issueQualifier({ repo: 'acme/widgets', staleDays: 7 }, NOW),
      'assignee:@me is:issue state:open repo:acme/widgets updated:<2026-01-24'
    );
  });
});

describe('gh transport helpers', () => {
  test('strings use -f while typed scalars use -F', () => {
    const args = gitHubGraphqlArgs('query { viewer { login } }', {
      q: 'review-requested:@me',
      last: 30,
      verbose: false,
    });
    assert.deepEqual(args.slice(0, 4), [
      'api',
      'graphql',
      '-f',
      'query=query { viewer { login } }',
    ]);
    assert.deepEqual(args.slice(4), [
      '-f',
      'q=review-requested:@me',
      '-F',
      'last=30',
      '-F',
      'verbose=false',
    ]);
  });

  test('parse rejects GraphQL errors and missing data', () => {
    assert.throws(() => parseGitHubGraphql('{"errors":[{"message":"bad"}]}'), /GraphQL errors/);
    assert.throws(() => parseGitHubGraphql('{}'), /No data/);
    assert.throws(() => parseGitHubGraphql('{"data":null}'), /No data/);
    assert.deepEqual(parseGitHubGraphql('{"data":{"ok":true}}'), { ok: true });
  });

  test('async transport preserves a multibyte character split across chunks', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const dir = makeFakeGh([
      '#!/usr/bin/env node',
      'const euro = Buffer.from("€", "utf8")',
      'process.stdout.write(String.raw`{"data":{"x":"`)',
      'process.stdout.write(euro.subarray(0, 1))',
      'setTimeout(() => {',
      '  process.stdout.write(euro.subarray(1))',
      '  process.stdout.write(String.raw`"}}`)',
      '}, 20)',
    ]);
    await withPrependedPath([dir], async () => {
      const data = await ghGraphqlAsync<{ x: string }>('query', {});
      assert.equal(data.x, '€');
    });
  });

  test('gh resolution skips a searchable directory and finds the executable', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const blocker = mkdtempSync(join(tmpdir(), 'debt-core-gh-dir-'));
    mkdirSync(join(blocker, 'gh'));
    const real = makeFakeGh([
      '#!/usr/bin/env node',
      'console.log(JSON.stringify({ data: { ok: true } }))',
    ]);
    await withPrependedPath([blocker, real], async () => {
      const data = await ghGraphqlAsync<{ ok: boolean }>('query', {});
      assert.equal(data.ok, true);
    });
  });

  test('sync and async transports bound a hung gh subprocess', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const dir = makeFakeGh(['#!/usr/bin/env node', 'setTimeout(() => {}, 1000)']);
    await withPrependedPath([dir], async () => {
      assert.throws(() => ghGraphql('query', {}, 20), /ETIMEDOUT|timed out/i);
      await assert.rejects(ghGraphqlAsync('query', {}, 20), /terminated by SIGTERM/);
    });
  });
});

describe('normalization and collection', () => {
  test('pull-request nodes normalize state, author, labels, and repo', () => {
    assert.deepEqual(normalizeGitHubPrNode(PR_NODE), {
      repo: 'acme/widgets',
      number: 42,
      title: 'fix widgets',
      url: 'https://github.com/acme/widgets/pull/42',
      updatedAt: '2026-01-30T00:00:00Z',
      createdAt: '2026-01-20T00:00:00Z',
      type: 'pr',
      state: 'open',
      author: 'alice',
      labels: ['review'],
    });
  });

  test('fetchReviewRequestedPrs runs the shared document through an injected transport', () => {
    const calls: GitHubGraphqlVars[] = [];
    const graphql = <T>(_query: string, vars: GitHubGraphqlVars): T => {
      calls.push(vars);
      return { search: { nodes: [PR_NODE, null] } } as T;
    };
    const items = fetchReviewRequestedPrs({ repo: 'acme/widgets', limit: 10 }, graphql);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.repo, 'acme/widgets');
    assert.equal(calls[0]?.last, 10);
    assert.match(String(calls[0]?.q), /review-requested:@me/);
  });

  test('fetchAssignedIssues normalizes issue nodes through an injected async transport', async () => {
    const graphql = async <T>(_query: string, _vars: GitHubGraphqlVars): Promise<T> =>
      ({ search: { nodes: [ISSUE_NODE] } }) as T;
    const items = await fetchAssignedIssuesAsync({ limit: 5 }, graphql);
    assert.equal(items[0]?.type, 'issue');
    assert.equal(items[0]?.state, 'open');
    assert.deepEqual(items[0]?.labels, ['debt']);
  });

  test('sync issue fetch accepts an injected transport and drops malformed nodes', () => {
    const graphql = <T>(_query: string, _vars: GitHubGraphqlVars): T =>
      ({ search: { nodes: [null, ISSUE_NODE] } }) as T;
    const items = fetchAssignedIssues({ limit: 5 }, graphql);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.number, 7);
  });

  test('search data type stays public for custom transports', () => {
    const data: GitHubSearchData<RawGitHubPrNode> = { search: { nodes: [PR_NODE] } };
    assert.equal(data.search.nodes[0]?.number, 42);
  });
});
