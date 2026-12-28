import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { EventsFacade, EventInput, EventPublishResult } from '@broject/core';
import { publishAskEvents, answerDigest, type AskEventsDeps } from './ask-events.ts';

const eventsStub = (published = true) => {
  const calls: EventInput[] = [];
  const facade: EventsFacade = {
    publish: async (e: EventInput): Promise<EventPublishResult> => {
      calls.push(e);
      return { published, locator: published ? '/mb/drop.txt' : undefined };
    },
    subscribe: async () => ({ close: () => {} }),
    probe: async () => ({ events: [], gapped: false }),
  };
  return { calls, facade };
};

describe('answerDigest', () => {
  test('returns full answer when full is true', () => {
    const text = 'hello world';
    assert.equal(answerDigest(text, true), 'hello world');
  });

  test('returns digest object with length, sha256, and prefix (first 256 chars) when full is false', () => {
    const text = 'a'.repeat(300);
    const digest = answerDigest(text, false);
    assert.deepEqual(digest, {
      length: 300,
      sha256: '9835fa6bf4e20a9b9ea812506302e98982721a6cf8d2cae67af57129bf21ae90',
      prefix: 'a'.repeat(256),
    });
  });

  test('prefix is bounded by text length if text is shorter than 256 chars', () => {
    const text = 'short answer';
    const digest = answerDigest(text, false);
    assert.deepEqual(digest, {
      length: 12,
      sha256: '185644b4c4cbf61ee41d433c2ff28d5944fd075a303ca1fd4e2f44d41508c3ac',
      prefix: 'short answer',
    });
  });
});

describe('publishAskEvents', () => {
  test('publishes one ask.fanout event and one ask.step event per result', async () => {
    const { calls, facade } = eventsStub();
    const deps: AskEventsDeps = {
      events: facade,
      env: { BRO_AGENT_ID: 'agent-42' },
      fullAnswers: false,
    };

    const run = { selection: ['g1', 'g2'], planSource: 'a.toml' };
    const results = {
      g1: { asker: 'g1', answer: 'answer from g1' },
      g2: { asker: 'g2', error: 'boom from g2' },
    };

    await publishAskEvents('/tmp/test', run, results, deps);

    assert.equal(calls.length, 3);

    const fanout = calls[0];
    assert.equal(fanout.topic, 'notify');
    assert.equal(fanout.kind, 'ask.fanout');
    assert.ok(fanout.key !== undefined && fanout.key !== '');
    assert.equal(fanout.source, 'agent-42');
    assert.deepEqual(fanout.payload, {
      selection: ['g1', 'g2'],
      planSource: 'a.toml',
    });

    const runId = fanout.key;

    const step1 = calls[1];
    assert.equal(step1.topic, 'notify');
    assert.equal(step1.kind, 'ask.step');
    assert.equal(step1.key, 'g1');
    assert.equal(step1.cause, runId);
    assert.equal(step1.source, 'agent-42');
    assert.deepEqual(step1.payload, {
      asker: 'g1',
      ok: true,
      digest: answerDigest('answer from g1', false),
    });

    const step2 = calls[2];
    assert.equal(step2.topic, 'notify');
    assert.equal(step2.kind, 'ask.step');
    assert.equal(step2.key, 'g2');
    assert.equal(step2.cause, runId);
    assert.equal(step2.source, 'agent-42');
    assert.deepEqual(step2.payload, {
      asker: 'g2',
      ok: false,
      error: 'boom from g2',
    });
  });

  test('provenance rule: source defaults to cli when BRO_AGENT_ID is unset', async () => {
    const { calls, facade } = eventsStub();
    const deps: AskEventsDeps = {
      events: facade,
      env: {},
      fullAnswers: false,
    };

    await publishAskEvents(
      '/tmp/test',
      { selection: ['g1'] },
      { g1: { asker: 'g1', answer: 'ans' } },
      deps
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].source, 'cli');
    assert.equal(calls[1].source, 'cli');
  });

  test('Review Focus pin: with fullAnswers=false, step payload contains length/sha256/prefix and NOT full string', async () => {
    const { calls, facade } = eventsStub();
    const secret = 'TOP_SECRET_INTERNAL_SEARCH_RESULT_DO_NOT_LEAK';
    const deps: AskEventsDeps = {
      events: facade,
      env: {},
      fullAnswers: false,
    };

    await publishAskEvents(
      '/tmp/test',
      { selection: ['g1'] },
      { g1: { asker: 'g1', answer: secret } },
      deps
    );

    const step = calls[1];
    assert.notEqual(step.payload, secret);
    const payload = step.payload as { digest: { length: number; sha256: string; prefix: string } };
    assert.equal(typeof payload.digest, 'object');
    assert.equal(payload.digest.length, secret.length);
    assert.equal(typeof payload.digest.sha256, 'string');
    assert.equal(payload.digest.prefix, secret);
    assert.equal(JSON.stringify(step).includes(secret.repeat(10)), false);
  });

  test('Review Focus pin: with fullAnswers=true, step payload contains full answer', async () => {
    const { calls, facade } = eventsStub();
    const text = 'a full public answer';
    const deps: AskEventsDeps = {
      events: facade,
      env: {},
      fullAnswers: true,
    };

    await publishAskEvents(
      '/tmp/test',
      { selection: ['g1'] },
      { g1: { asker: 'g1', answer: text } },
      deps
    );

    const step = calls[1];
    const payload = step.payload as { digest: string };
    assert.equal(payload.digest, text);
  });

  test('fail-open: facade throwing does not reject or throw', async () => {
    const throwingFacade: EventsFacade = {
      publish: async () => {
        throw new Error('network down');
      },
      subscribe: async () => ({ close: () => {} }),
      probe: async () => ({ events: [], gapped: false }),
    };

    const deps: AskEventsDeps = {
      events: throwingFacade,
      env: {},
      fullAnswers: false,
    };

    // Should not throw
    await assert.doesNotReject(() =>
      publishAskEvents(
        '/tmp/test',
        { selection: ['g1'] },
        { g1: { asker: 'g1', answer: 'ans' } },
        deps
      )
    );
  });

  test('publishes are bounded: a hanging publish resolves gracefully within timeout', async () => {
    const hangingFacade: EventsFacade = {
      publish: async () => new Promise(() => {}), // never resolves
      subscribe: async () => ({ close: () => {} }),
      probe: async () => ({ events: [], gapped: false }),
    };

    const deps: AskEventsDeps = {
      events: hangingFacade,
      env: {},
      fullAnswers: false,
      timeoutMs: 50, // fast timeout for test
    };

    await assert.doesNotReject(() =>
      publishAskEvents(
        '/tmp/test',
        { selection: ['g1'] },
        { g1: { asker: 'g1', answer: 'ans' } },
        deps
      )
    );
  });
});
