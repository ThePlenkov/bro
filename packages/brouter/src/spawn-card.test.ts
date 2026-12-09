import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { card, sessionLine } from './spawn-card.ts';
import type { SpawnDecision } from './spawn-decide.ts';

const DECIDED: SpawnDecision = {
  status: 'decided',
  capacity: 'worker',
  profile: 'feature',
  kind: 'kilo',
  model: 'glm-5.3-flash',
  lane: 'base',
  probabilities: {
    capacity: 0.88,
    lane: 0.8,
    agent_kind: 0.7,
    profile: 0.91,
    isolate_worthwhile: 0.79,
  },
  topAnswers: {
    capacity: 'worker',
    lane: 'base',
    agent_kind: 'kilo/glm-5.3-flash',
    profile: 'feature',
    isolate_worthwhile: 'no',
  },
  filtersFired: ['omp: capability — lacks slack', 'typesafe: over budget — $10.00 of $10.00 spent'],
  modelId: 'jev-9.9',
  ms: 512,
  filtered: [{ name: 'omp/flash-2', reason: 'capability — lacks slack' }],
  pending: ['acme/gpt-x'],
};

describe('the session line', () => {
  test('one compact line naming the pick, the decider, the facts and the time', () => {
    const line = sessionLine(DECIDED);
    assert.equal(line.split('\n').length, 1, 'a single line');
    assert.match(line, /^▸ brouter: worker · kilo\/glm-5\.3-flash \(base\)/);
    assert.match(line, /decided by Jev/);
    assert.match(line, /2 filters/);
    assert.match(line, /0?\.5s|512ms/);
  });

  test('shadow marks the line — an unspawned worker is never mistaken for live', () => {
    assert.match(sessionLine(DECIDED, { shadow: true }), /shadow/);
    assert.doesNotMatch(sessionLine(DECIDED), /shadow/);
  });

  test('voided renders an honest line, not a pick', () => {
    const line = sessionLine({
      status: 'voided',
      probabilities: { capacity: 0.3 },
      filtersFired: [],
      ms: 400,
      reason: 'capacity below the confidence bar — no spawn',
    });
    assert.match(line, /voided/);
    assert.match(line, /no spawn/);
    assert.doesNotMatch(line, /undefined/);
  });

  test('fallback renders the table-order line', () => {
    const line = sessionLine({
      status: 'fallback',
      to: 'table-order',
      probabilities: {},
      filtersFired: [],
      ms: 0,
      reason: 'no decision model configured — the table order stands',
    });
    assert.match(line, /fallback/);
    assert.match(line, /table order/);
  });

  test('no filters says so instead of printing an empty slot', () => {
    const line = sessionLine({ ...DECIDED, filtersFired: [] });
    assert.doesNotMatch(line, /undefined/);
    assert.match(line, /no filters/);
  });
});

describe('the card', () => {
  test('boxed, with the digest, per-question answers and filters as FACTS', () => {
    const out = card(DECIDED, 'abc123', { taskDigest: 'add a spawn route' });
    const lines = out.split('\n');
    assert.ok(lines[0]?.startsWith('┌'), 'top border');
    assert.ok(lines.at(-1)?.startsWith('└'), 'bottom border');
    assert.match(out, /add a spawn route/, 'the task digest');
    assert.match(out, /abc123/, 'the decision id');
    assert.match(out, /worker/);
    assert.match(out, /kilo\/glm-5\.3-flash/);
    assert.match(out, /base/);
    // each question with its top answer + probability (the column pads)
    assert.match(out, /capacity\s+worker\s+88%/);
    assert.match(out, /lane\s+base\s+80%/);
    assert.match(out, /kind\s+kilo\/glm-5\.3-flash\s+70%/);
    assert.match(out, /profile\s+feature\s+91%/);
    assert.match(out, /isolate\s+no\s+79%/);
    // filters are facts with reasons, not probabilities
    assert.match(out, /FACTS/);
    assert.match(out, /lacks slack/);
    assert.match(out, /over budget/);
    // latency + model id
    assert.match(out, /512ms|0\.5s/);
    assert.match(out, /jev-9\.9/);
  });

  test('the card never prints undefined for an absent field', () => {
    const out = card(
      {
        status: 'decided',
        capacity: 'current',
        probabilities: {},
        filtersFired: [],
        ms: 12,
      },
      'id-1'
    );
    assert.doesNotMatch(out, /undefined/);
    assert.match(out, /current/);
  });

  test('a voided card carries the reason, never a fabricated pick', () => {
    const out = card(
      {
        status: 'voided',
        lane: 'base',
        probabilities: { capacity: 0.3, isolate_worthwhile: 0.55 },
        topAnswers: { capacity: 'worker' },
        filtersFired: ['kilo: over budget — $5.00 of $5.00 spent'],
        ms: 300,
        reason: 'capacity below the confidence bar — no spawn',
      },
      'id-2'
    );
    assert.match(out, /voided/);
    assert.match(out, /no spawn/);
    assert.match(out, /capacity\s+worker\s+30%/);
    assert.match(out, /isolate\s+—\s+55%/);
    assert.doesNotMatch(out, /kind\s+\S+/, 'no kind row on a voided card');
  });

  test('a fallback card names the table order and the reason', () => {
    const out = card(
      {
        status: 'fallback',
        to: 'table-order',
        probabilities: {},
        filtersFired: [],
        ms: 0,
        reason: 'every lane emptied by the hard filters — the table order stands',
      },
      'id-3'
    );
    assert.match(out, /fallback/);
    assert.match(out, /table order/);
  });

  test('terminal controls and line separators are removed from every output surface', () => {
    const wrapped = '\x1b[31mred\x1b[0m\x00';
    const decision = {
      ...DECIDED,
      kind: wrapped,
      model: 'model\u2028two',
      lane: 'lane\u2029two',
      modelId: wrapped,
    };
    const line = sessionLine(decision);
    assert.match(line, /red\/model two \(lane two\)/);
    assert.doesNotMatch(line, /[\p{Cc}\p{Zl}\p{Zp}]/u);
    const reason = {
      ...decision,
      status: 'fallback' as const,
      reason: `${wrapped}\u0085unavailable`,
    };
    assert.match(sessionLine(reason), /red unavailable/);
    const output = card(reason, wrapped, { taskDigest: `${wrapped}\u2028task` });
    assert.match(output, /red task/);
    assert.match(output, /red unavailable/);
    for (const row of output.split('\n')) assert.doesNotMatch(row, /[\p{Cc}\p{Zl}\p{Zp}]/u);
  });
});
