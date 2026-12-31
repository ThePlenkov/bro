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
