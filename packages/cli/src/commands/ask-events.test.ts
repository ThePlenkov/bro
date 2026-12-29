import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { loadConfig, mailboxEvents, type EventPublishResult } from '@broject/core';
import type { AskPlanResult } from '@broject/ask';
import { publishAskEvents, answerDigest, type AskEventsDeps } from './ask-events.ts';
import { eventsStub, isolateAskTests } from './ask-testkit.ts';
import { capture, tmpDir } from './testrepo.ts';

isolateAskTests();
const dir = tmpDir('bro-ask-events-');
const run = { selection: ['g1'] };
const repeated = {
  first: { id: 'first', asker: 'g1', answer: 'private-one' },
  second: { id: 'second', asker: 'g1', answer: 'private-two' },
};

describe('answerDigest', () => {
  test('returns full answer when full is true', () => {
    const text = 'hello world';
    assert.equal(answerDigest(text, true), 'hello world');
  });

  test('the default digest contains only length and sha256', () => {
    const text = 'a'.repeat(300);
    const digest = answerDigest(text, false);
    assert.deepEqual(digest, {
      length: 300,
      sha256: '9835fa6bf4e20a9b9ea812506302e98982721a6cf8d2cae67af57129bf21ae90',
    });
  });

  test('even short answers are private by default', () => {
    const text = 'short answer';
    const digest = answerDigest(text, false);
    assert.deepEqual(digest, {
      length: 12,
      sha256: '185644b4c4cbf61ee41d433c2ff28d5944fd075a303ca1fd4e2f44d41508c3ac',
    });
  });
});

async function publishMixedRun() {
  const { calls, facade } = eventsStub();
  const deps: AskEventsDeps = {
    events: facade,
    env: { BRO_AGENT_ID: 'agent-42' },
    fullAnswers: false,
  };
  const plan = { selection: ['g1', 'g2'], planSource: 'a.toml' };
  const results: AskPlanResult['asks'] = {
    a: { id: 'a', asker: 'g1', answer: 'answer from g1' },
    b: {
      id: 'b',
      asker: 'g2',
      error: 'boom from g2',
      errorInfo: { errorClass: 'ProcessExit', signal: 'SIGTERM' },
    },
  };
  await publishAskEvents(dir, plan, results, deps);
  return calls;
}

describe('publishAskEvents', () => {
  test('publishes one attributed ask.fanout followed by one event per result', async () => {
    const calls = await publishMixedRun();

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
  });

  test('successful ask.step links its digest to the fan-out', async () => {
    const [fanout, step1] = await publishMixedRun();
    const runId = fanout.key;
    assert.equal(step1.topic, 'notify');
    assert.equal(step1.kind, 'ask.step');
    assert.equal(step1.key, `${runId}:a`);
    assert.equal(step1.cause, runId);
    assert.equal(step1.source, 'agent-42');
    assert.deepEqual(step1.payload, {
      asker: 'g1',
      ok: true,
      digest: answerDigest('answer from g1', false),
    });
  });

  test('failed ask.step links only structured diagnostics to the fan-out', async () => {
    const [fanout, , step2] = await publishMixedRun();
    const runId = fanout.key;
    assert.equal(step2.topic, 'notify');
    assert.equal(step2.kind, 'ask.step');
    assert.equal(step2.key, `${runId}:b`);
    assert.equal(step2.cause, runId);
    assert.equal(step2.source, 'agent-42');
    assert.deepEqual(step2.payload, {
      asker: 'g2',
      ok: false,
      error: { errorClass: 'ProcessExit', signal: 'SIGTERM' },
    });
  });

  test('mailbox coalescing retains both steps on one asker across two runs', async () => {
    const events = mailboxEvents(dir, 'ask-reader');
    for (let i = 0; i < 2; i++) {
      await publishAskEvents(dir, run, repeated, { events, env: {}, fullAnswers: false });
    }
    const { events: delivered } = await events.probe();
    const fanouts = delivered.filter(e => e.kind === 'ask.fanout');
    const steps = delivered.filter(e => e.kind === 'ask.step');
    assert.equal(fanouts.length, 2);
    assert.equal(steps.length, 4);
    for (const { key } of fanouts) {
      const keys = steps
        .filter(e => e.cause === key)
        .map(e => e.key)
        .sort();
      assert.deepEqual(keys, [`${key}:first`, `${key}:second`]);
    }
  });

  test('provenance rule: source defaults to cli when BRO_AGENT_ID is unset', async () => {
    const { calls, facade } = eventsStub();
    const deps: AskEventsDeps = {
      events: facade,
      env: {},
      fullAnswers: false,
    };

    await publishAskEvents(dir, run, { g1: { id: 'g1', asker: 'g1', answer: 'ans' } }, deps);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].source, 'cli');
    assert.equal(calls[1].source, 'cli');
  });

  test('default events leak neither short answers nor either end of a long answer', async () => {
    const { calls, facade } = eventsStub();
    const answer = `private-prefix${'a'.repeat(300)}unique-private-suffix`;
    await publishAskEvents(
      dir,
      run,
      {
        long: { id: 'long', asker: 'g1', answer },
        short: { id: 'short', asker: 'g1', answer: 'short-private-answer' },
      },
      { events: facade }
    );
    assert.equal(calls.length, 3);
    assert.doesNotMatch(
      JSON.stringify(calls),
      /private-prefix|unique-private-suffix|short-private-answer/
    );
    assert.deepEqual(calls[1].payload, {
      asker: 'g1',
      ok: true,
      digest: answerDigest(answer, false),
    });
  });

  test('fullAnswers includes answer text but cannot reveal error messages or HTTP bodies', async () => {
    const { calls, facade } = eventsStub();
    const text = 'a full public answer';
    // A structurally compatible transport diagnostic may carry more than
    // the public event vocabulary. The publisher must project, not forward.
    const diagnostic = { errorClass: 'Http', httpStatus: 503, body: 'private-body' } as const;
    const deps: AskEventsDeps = {
      events: facade,
      env: {},
      fullAnswers: true,
    };

    await publishAskEvents(
      dir,
      run,
      {
        g1: { id: 'g1', asker: 'g1', answer: text },
        http: {
          id: 'http',
          asker: 'g1',
          error: 'private-http-body',
          errorInfo: diagnostic,
        },
        other: { id: 'other', asker: 'g1', error: 'private-transport-error' },
      },
      deps
    );

    const step = calls[1];
    const payload = step.payload as { digest: string };
    assert.equal(payload.digest, text);
    assert.deepEqual(calls[2].payload, {
      asker: 'g1',
      ok: false,
      error: { errorClass: 'Http', httpStatus: 503 },
    });
    assert.deepEqual(calls[3].payload, {
      asker: 'g1',
      ok: false,
      error: { errorClass: 'Transport' },
    });
    assert.doesNotMatch(JSON.stringify(calls), /private-/);
  });

  for (const mode of ['throw', 'reject', 'negative']) {
    test(`a ${mode} fanout publish still attempts every step and warns once without data`, async () => {
      const { calls, facade } = eventsStub();
      facade.publish = event => {
        calls.push(event);
        if (event.kind === 'ask.step') return Promise.resolve({ published: true });
        const detail = 'private-backend-diagnostic';
        if (mode === 'throw') throw new Error(detail);
        if (mode === 'reject') return Promise.reject(new Error(detail));
        return Promise.resolve({ published: false, reason: detail });
      };
      const { code, err } = await capture(() =>
        publishAskEvents(dir, run, repeated, { events: facade, fullAnswers: true })
      );
      assert.equal(code, 0);
      assert.deepEqual(
        calls.map(e => e.kind),
        ['ask.fanout', 'ask.step', 'ask.step']
      );
      assert.equal(err.length, 1);
      assert.match(err[0], /warning.*ask.*event/i);
      assert.doesNotMatch(err[0], /private-/);
    });
  }

  test('facade resolution failure is reported once without disclosing connector details', async () => {
    const invalid = tmpDir('bro-ask-invalid-connector-');
    writeFileSync(
      join(invalid, 'bro.config.json'),
      JSON.stringify({ connectors: { events: 'private-missing' } })
    );
    const { code, err } = await capture(() => publishAskEvents(invalid, run, repeated));
    assert.equal(code, 0);
    assert.equal(err.length, 1);
    assert.match(err[0], /warning.*ask.*event/i);
    assert.doesNotMatch(err[0], /private-missing/);
  });

  test('a stalled batch has one overall deadline and one warning', async () => {
    const { calls, facade } = eventsStub();
    const pending = Promise.withResolvers<EventPublishResult>();
    facade.publish = event => {
      calls.push(event);
      return pending.promise;
    };
    const steps = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, asker: 'g1', answer: 'ok' }));
    const results = Object.fromEntries(steps.map(step => [step.id, step]));
    // Match askFanout: time only publication, not config discovery and git probes.
    const config = loadConfig(dir);
    const started = performance.now();
    const { code, err } = await capture(() =>
      publishAskEvents(dir, run, results, { config, events: facade, timeoutMs: 80 })
    );
    pending.resolve({ published: true });
    assert.ok(
      performance.now() - started < 450,
      'publication deadline must not scale with step count'
    );
    assert.equal(code, 0);
    assert.equal(calls.length, 9);
    assert.equal(err.length, 1);
  });
});
