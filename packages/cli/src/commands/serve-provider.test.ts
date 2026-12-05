import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  fileProviderConfig,
  forwardBody,
  providerConfig,
  providerProxy,
} from './serve-provider.ts';
import {
  authHeaders as auth,
  listen,
  serveDeps as deps,
  testToken as TOKEN,
} from './serve-testkit.ts';

describe('providerConfig', () => {
  test('unwired without a key; BRO_PROVIDER_API_KEY wins; ANTHROPIC_* fall back', () => {
    assert.equal(providerConfig({}), undefined);
    assert.equal(providerConfig({ BRO_PROVIDER_API_KEY: '   ' }), undefined);
    assert.deepEqual(providerConfig({ BRO_PROVIDER_API_KEY: 'sk-real' }), {
      upstream: 'https://api.anthropic.com',
      apiKey: 'sk-real',
    });
    assert.equal(providerConfig({ ANTHROPIC_API_KEY: 'sk-op' })?.apiKey, 'sk-op');
    assert.equal(providerConfig({ ANTHROPIC_AUTH_TOKEN: 'tok-op' })?.apiKey, 'tok-op');
    // a set-but-blank override starves nothing — the fallback still resolves
    assert.equal(
      providerConfig({ BRO_PROVIDER_API_KEY: '  ', ANTHROPIC_API_KEY: 'sk-fb' })?.apiKey,
      'sk-fb'
    );
    const cfg = providerConfig({
      BRO_PROVIDER_API_KEY: 'k',
      BRO_PROVIDER_UPSTREAM: 'http://127.0.0.1:9000/',
    });
    assert.equal(cfg?.upstream, 'http://127.0.0.1:9000');
  });

  test('serve config owns upstream and apiKeyEnv; env overrides and carries secret', () => {
    // config upstream + apiKeyEnv, key resolved from env
    assert.deepEqual(
      providerConfig(
        { MY_PROXY_KEY: 'sk-cfg' },
        { upstream: 'http://proxy.local/', apiKeyEnv: 'MY_PROXY_KEY' }
      ),
      { upstream: 'http://proxy.local', apiKey: 'sk-cfg' }
    );
    // env upstream overrides config upstream
    assert.equal(
      providerConfig(
        { MY_PROXY_KEY: 'sk-cfg', BRO_PROVIDER_UPSTREAM: 'http://env-override/' },
        { upstream: 'http://proxy.local', apiKeyEnv: 'MY_PROXY_KEY' }
      )?.upstream,
      'http://env-override'
    );
    // BRO_PROVIDER_API_KEY overrides apiKeyEnv-resolved key
    assert.equal(
      providerConfig(
        { BRO_PROVIDER_API_KEY: 'sk-env', MY_PROXY_KEY: 'sk-cfg' },
        { upstream: 'http://proxy.local', apiKeyEnv: 'MY_PROXY_KEY' }
      )?.apiKey,
      'sk-env'
    );
    // config upstream alone is not enough without any key
    assert.equal(providerConfig({}, { upstream: 'http://proxy.local' }), undefined);
    // apiKeyEnv naming an unset/blank var leaves it unwired
    assert.equal(providerConfig({ MY_PROXY_KEY: '  ' }, { apiKeyEnv: 'MY_PROXY_KEY' }), undefined);
  });

  test('a blank upstream override starves nothing; slash-only normalizes to default', () => {
    // set-but-blank BRO_PROVIDER_UPSTREAM falls through to serve.upstream
    assert.equal(
      providerConfig(
        { ANTHROPIC_API_KEY: 'k', BRO_PROVIDER_UPSTREAM: '   ' },
        { upstream: 'http://proxy.local' }
      )?.upstream,
      'http://proxy.local'
    );
    // …and with no config value behind it, to the default
    assert.equal(
      providerConfig({ ANTHROPIC_API_KEY: 'k', BRO_PROVIDER_UPSTREAM: '' })?.upstream,
      'https://api.anthropic.com'
    );
    // a slash-only override is unset, not a relative-fetch base
    assert.equal(
      providerConfig({ ANTHROPIC_API_KEY: 'k', BRO_PROVIDER_UPSTREAM: '///' })?.upstream,
      'https://api.anthropic.com'
    );
  });
});

describe('fileProviderConfig', () => {
  test('feeds the file layer into providerConfig', () => {
    const cfg = fileProviderConfig({ MY_KEY: 'sk-1' }, () => ({
      serve: { upstream: 'http://proxy.local/', apiKeyEnv: 'MY_KEY' },
    }));
    assert.deepEqual(cfg, { upstream: 'http://proxy.local', apiKey: 'sk-1' });
  });

  test('a throwing load warns and falls back to env-only, never silent', () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      errs.push(args.join(' '));
    };
    try {
      const cfg = fileProviderConfig({ ANTHROPIC_API_KEY: 'sk-env' }, () => {
        throw new Error('broken config');
      });
      assert.equal(cfg?.apiKey, 'sk-env');
      assert.equal(cfg?.upstream, 'https://api.anthropic.com');
    } finally {
      console.error = orig;
    }
    assert.equal(errs.length, 1);
    assert.match(errs[0]!, /bro\.config failed to load.*serve\.upstream\/apiKeyEnv ignored/);
    assert.match(errs[0]!, /broken config/);
  });
});

describe('serve /v1/* provider plane — guards and wiring', () => {
  test('no session token → 401 on every method, GET included', async () => {
    const { url, close } = await listen(
      deps({
        provider: async (_req, res) => {
          res.end('ok');
        },
      })
    );
    try {
      for (const [m, p] of [
        ['POST', '/v1/messages'],
        ['GET', '/v1/models'],
        ['POST', '/v1/messages/count_tokens'],
      ] as const) {
        const r = await fetch(`${url}${p}`, {
          method: m,
          headers: { 'content-type': 'application/json' },
          body: m === 'GET' ? undefined : '{}',
        });
        assert.equal(r.status, 401, `${m} ${p}`);
      }
    } finally {
      await close();
    }
  });

  test('x-api-key carries the credential too — bodiless DELETE is not 415', async () => {
    let reached = 0;
    const { url, close } = await listen(
      deps({
        provider: async (_req, res) => {
          reached++;
          res.end('ok');
        },
      })
    );
    try {
      const viaXApiKey = await fetch(`${url}/v1/models`, {
        headers: { 'x-api-key': TOKEN },
      });
      assert.equal(viaXApiKey.status, 200);
      // a DELETE with no body owes no content-type — the guard must not
      // demand application/json on a bodiless request
      const viaDelete = await fetch(`${url}/v1/messages/msg_1`, {
        method: 'DELETE',
        headers: auth,
      });
      assert.equal(viaDelete.status, 200);
      assert.equal(reached, 2);
    } finally {
      await close();
    }
  });

  test('unwired dep → 404; wired dep owns the raw stream — body >256KB passes', async () => {
    const miss = await listen(deps());
    try {
      const r = await fetch(`${miss.url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(r.status, 404);
      assert.match(await r.text(), /provider not wired/);
    } finally {
      await miss.close();
    }

    let seenBytes = 0;
    let seenHeaders: IncomingMessage['headers'] = {};
    const { url, close } = await listen(
      deps({
        provider: async (req, res) => {
          seenHeaders = req.headers;
          for await (const chunk of req) {
            seenBytes += (chunk as Buffer).length;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"msg_1"}');
        },
      })
    );
    try {
      const big = 'x'.repeat(512 * 1024);
      const r = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', 'x-custom': 'rides' },
        body: `{"blob":"${big}"}`,
      });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { id: 'msg_1' });
      assert.ok(seenBytes > 512 * 1024, `streamed body reached the dep — ${seenBytes}B`);
      assert.equal(seenHeaders['x-custom'], 'rides');
    } finally {
      await close();
    }
  });
});

describe('mounted provider surfaces', () => {
  test('rejects cross-dialect endpoints, forwards same-dialect endpoints, and shares models', async () => {
    const forwarded: string[] = [];
    const { url, close } = await listen(
      deps({
        provider: async (req, res) => {
          forwarded.push(req.url ?? '');
          res.end('ok');
        },
      })
    );
    try {
      const crossDialect = await fetch(`${url}/anthropic/v1/responses`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(crossDialect.status, 404);

      const anthropic = await fetch(`${url}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(anthropic.status, 200);

      const openai = await fetch(`${url}/openai/v1/responses`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(openai.status, 200);

      for (const mount of ['anthropic', 'openai']) {
        const models = await fetch(`${url}/${mount}/v1/models`, { headers: auth });
        assert.equal(models.status, 200, mount);
      }
      assert.deepEqual(forwarded, [
        '/anthropic/v1/messages',
        '/openai/v1/responses',
        '/anthropic/v1/models',
        '/openai/v1/models',
      ]);
    } finally {
      await close();
    }
  });
});

describe('providerProxy — byte proxy to the upstream', () => {
  async function fakeUpstream(
    handler: (req: IncomingMessage, res: ServerResponse) => void
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer(handler);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>(r => server.close(() => r())),
    };
  }

  test('swaps credentials, preserves path+query and headers, pipes the body', async () => {
    let gotHeaders: IncomingMessage['headers'] = {};
    let gotUrl = '';
    let gotBody = '';
    const up = await fakeUpstream((req, res) => {
      gotHeaders = req.headers;
      gotUrl = req.url ?? '';
      req.on('data', c => (gotBody += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'seen' });
        res.end('{"ok":true}');
      });
    });
    const serve = await listen(
      deps({ provider: providerProxy({ upstream: up.url, apiKey: 'sk-real' }) })
    );
    try {
      const r = await fetch(`${serve.url}/v1/messages?x=1`, {
        method: 'POST',
        headers: {
          ...auth,
          'content-type': 'application/json',
          'x-api-key': 'client-fake',
          'anthropic-version': '2023-06-01',
        },
        body: '{"messages":[{"role":"user","content":"hi"}]}',
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-upstream'), 'seen');
      assert.deepEqual(await r.json(), { ok: true });
      assert.equal(gotUrl, '/v1/messages?x=1');
      assert.equal(gotHeaders['x-api-key'], 'sk-real');
      assert.equal(gotHeaders.authorization, 'Bearer sk-real');
      assert.equal(gotHeaders['anthropic-version'], '2023-06-01');
      assert.match(gotBody, /"content":"hi"/);
    } finally {
      await serve.close();
      await up.close();
    }
  });

  test('SSE frames stream through verbatim', async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(events[0]);
      setTimeout(() => {
        res.write(events[1]);
        setTimeout(() => {
          res.write(events[2]);
          res.end();
        }, 10);
      }, 10);
    });
    const serve = await listen(
      deps({ provider: providerProxy({ upstream: up.url, apiKey: 'k' }) })
    );
    try {
      const r = await fetch(`${serve.url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{"stream":true}',
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'text/event-stream');
      assert.equal(await r.text(), events.join(''));
    } finally {
      await serve.close();
      await up.close();
    }
  });

  test('a body close releases the lane deadline after a mid-stream failure', async () => {
    const originalFetch = globalThis.fetch;
    let aborted = false;
    globalThis.fetch = async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('upstream stream failed'));
        },
      });
      return new Response(body, { status: 200 });
    };
    const server = createServer((req, res) => {
      void forwardBody(
        req,
        res,
        { upstream: 'http://upstream.test', apiKey: 'k' },
        { payload: '{}', timeoutMs: 30 }
      );
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        headers: auth,
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined);
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(aborted, false, 'body close must clear the lane deadline');
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('redirect is not followed — the swapped key never crosses origins', async () => {
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/evil' });
      res.end();
    });
    const serve = await listen(
      deps({ provider: providerProxy({ upstream: up.url, apiKey: 'k' }) })
    );
    try {
      const r = await fetch(`${serve.url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
        redirect: 'manual',
      });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), 'http://127.0.0.1:1/evil');
    } finally {
      await serve.close();
      await up.close();
    }
  });

  test('a client disconnect aborts the upstream request', async () => {
    let upstreamClosed = false;
    const up = await fakeUpstream((req, res) => {
      req.on('close', () => {
        upstreamClosed = true;
      });
      // never answers — the only way out is the client's abort
      res.on('close', () => {
        upstreamClosed = true;
      });
      void res;
    });
    const serve = await listen(
      deps({ provider: providerProxy({ upstream: up.url, apiKey: 'k' }) })
    );
    try {
      const controller = new AbortController();
      const pending = fetch(`${serve.url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      }).catch(() => 'aborted');
      // let the request land upstream, then cut the client
      await new Promise(r => setTimeout(r, 60));
      controller.abort();
      assert.equal(await pending, 'aborted');
      await new Promise(r => setTimeout(r, 100));
      assert.equal(upstreamClosed, true, 'client close must propagate upstream');
    } finally {
      await serve.close();
      await up.close();
    }
  });

  test('unreachable upstream → 502 anthropic-shaped error', async () => {
    const serve = await listen(
      deps({ provider: providerProxy({ upstream: 'http://127.0.0.1:1', apiKey: 'k' }) })
    );
    try {
      const r = await fetch(`${serve.url}/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(r.status, 502);
      const body = (await r.json()) as { type: string; error: { type: string } };
      assert.equal(body.type, 'error');
      assert.equal(body.error.type, 'api_error');
    } finally {
      await serve.close();
    }
  });
});
