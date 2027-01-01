import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FetchMirrorGitHubTransport, type MirrorFetch } from './mirror-github-transport.ts';
import { MirrorGitHubTransportError } from './mirror-github.ts';

test('fetch transport sends the configured API version and token without putting either in URLs', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as MirrorFetch;
  const transport = new FetchMirrorGitHubTransport({
    tokenEnv: 'BRO_TEST_TOKEN',
    env: { BRO_TEST_TOKEN: 'test-token-value' },
    apiUrl: 'https://github.example.test/api/v3/',
    fetchImpl,
  });
  const response = await transport.rest('PATCH', '/repos/o/r/issues/1', { title: 'x' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true });
  assert.equal(seen[0]?.url, 'https://github.example.test/api/v3/repos/o/r/issues/1');
  const headers = seen[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer test-token-value');
  assert.equal(headers['x-github-api-version'], '2022-11-28');
  assert.equal(seen[0]?.url.includes('test-token-value'), false);
});

test('fetch transport sanitizes GraphQL HTTP failure to status and Retry-After only', async () => {
  const fetchImpl = (async () =>
    new Response('{"message":"host text must not be copied"}', {
      status: 429,
      headers: { 'retry-after': '7' },
    })) as MirrorFetch;
  const transport = new FetchMirrorGitHubTransport({
    tokenEnv: 'BRO_TEST_TOKEN',
    env: { BRO_TEST_TOKEN: 'test-token-value' },
    fetchImpl,
  });
  await assert.rejects(
    () => transport.graphql('query { viewer { login } }', {}),
    error =>
      error instanceof MirrorGitHubTransportError &&
      error.status === 429 &&
      error.retryAfterMs === 7_000 &&
      !error.message.includes('host text')
  );
});

test('missing tokenEnv fails before any network attempt with only the variable name', () => {
  assert.throws(
    () => new FetchMirrorGitHubTransport({ tokenEnv: 'BRO_TEST_MISSING', env: {} }),
    error =>
      error instanceof MirrorGitHubTransportError &&
      error.message.includes('BRO_TEST_MISSING') &&
      !error.message.includes('undefined')
  );
});
test('HTTP 200 GraphQL rate-limit errors honor x-ratelimit-reset without copying the body', async () => {
  const fetchImpl = (async () =>
    new Response('{"errors":[{"message":"API rate limit exceeded"}],"data":null}', {
      status: 200,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1010' },
    })) as MirrorFetch;
  const transport = new FetchMirrorGitHubTransport({
    tokenEnv: 'BRO_TEST_TOKEN',
    env: { BRO_TEST_TOKEN: 'test-token-value' },
    fetchImpl,
    now: () => 1_000_000,
  });
  await assert.rejects(
    () => transport.graphql('query { viewer { login } }', {}),
    error =>
      error instanceof MirrorGitHubTransportError &&
      error.rateLimit === true &&
      error.retryAfterMs === 10_000 &&
      error.status === undefined &&
      !error.message.includes('API rate limit exceeded')
  );
});

test('an exhausted GraphQL quota header does not discard a successful mutation result', async () => {
  const payload = { data: { addProjectV2ItemById: { item: { id: 'PVTI_success' } } } };
  const fetchImpl = (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1010' },
    })) as MirrorFetch;
  const transport = new FetchMirrorGitHubTransport({
    tokenEnv: 'BRO_TEST_TOKEN',
    env: { BRO_TEST_TOKEN: 'test-token-value' },
    fetchImpl,
    now: () => 1_000_000,
  });
  assert.deepEqual(await transport.graphql('mutation { noop }', {}), payload);
});

test('GraphQL secondary-limit 403s classify as rate limits from boolean body evidence', async () => {
  const fetchImpl = (async () =>
    new Response('{"message":"You have exceeded a secondary rate limit"}', {
      status: 403,
    })) as MirrorFetch;
  const transport = new FetchMirrorGitHubTransport({
    tokenEnv: 'BRO_TEST_TOKEN',
    env: { BRO_TEST_TOKEN: 'test-token-value' },
    fetchImpl,
  });
  await assert.rejects(
    () => transport.graphql('query { viewer { login } }', {}),
    error =>
      error instanceof MirrorGitHubTransportError &&
      error.status === 403 &&
      error.rateLimit === true &&
      !error.message.includes('secondary rate limit')
  );
});
