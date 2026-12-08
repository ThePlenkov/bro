import type { DecideResult, JudgeQuestion } from '@broject/core';
import { canonicalJson, contentHash, textHash } from '@broject/router-store';
import { decisionContextId } from './context.ts';
import {
  consultCache,
  decodeCacheValue,
  encodeCacheValue,
  storeCacheValue,
} from './decision-cache.ts';
import { decodeSpawnResult } from './spawn-answers.ts';

/** Production and injected stores use the same key and wire codec. */
export interface SpawnCacheStore {
  get(keyHash: string): { valueJson: string } | undefined;
  set(keyHash: string, keyJson: string, contextId: string, valueJson: string): Promise<boolean>;
}

interface CacheInput {
  dir?: string;
  cache?: 'digest' | 'off';
  now?: number;
  cacheStore?: SpawnCacheStore;
}

interface SpawnAsk {
  task: string;
  questions: Record<string, JudgeQuestion>;
  facts: unknown;
}

function keyOf(input: CacheInput, ask: SpawnAsk) {
  const contextId = input.dir === undefined ? 'test' : decisionContextId(input.dir);
  // v1 embedded raw text and did not scope lookup by project. Never
  // consult those keys. Store an opaque identity for the prompt and facts.
  const key = {
    v: 2,
    kind: 'spawn-answers',
    contextId,
    taskHash: textHash(ask.task),
    askHash: contentHash({ questions: ask.questions, facts: ask.facts }),
  };
  return { keyJson: canonicalJson(key), keyHash: contentHash(key), contextId };
}

function cacheHit(valueJson: string | undefined, ask: SpawnAsk): DecideResult | undefined {
  const value = valueJson === undefined ? undefined : decodeCacheValue(valueJson);
  if (value?.kind !== 'answers' || value.t3) return undefined;
  const decoded = decodeSpawnResult(value.res, ask.questions);
  return 'result' in decoded && !decoded.dropped ? decoded.result : undefined;
}

export async function spawnCache(input: CacheInput, ask: SpawnAsk) {
  if (input.cache === 'off') return undefined;
  const injected = input.cacheStore;
  if (injected === undefined && input.dir === undefined) return undefined;
  const key = keyOf(input, ask);
  return injected === undefined
    ? productionCache(key, ask, input.now)
    : injectedCache(key, ask, injected);
}

type Key = ReturnType<typeof keyOf>;
const CACHE_TTL_MS = 24 * 3_600_000;

async function productionCache(key: Key, ask: SpawnAsk, now?: number) {
  const consult = await consultCache(key.keyHash, now);
  if (consult === undefined) return undefined;
  return {
    hit: cacheHit(consult.hit?.valueJson, ask),
    store: (res: DecideResult) =>
      storeCacheValue(key, consult, { kind: 'answers', res, t3: false }, CACHE_TTL_MS, now),
  };
}

function injectedCache(key: Key, ask: SpawnAsk, store: SpawnCacheStore) {
  return {
    hit: cacheHit(store.get(key.keyHash)?.valueJson, ask),
    store: (res: DecideResult) =>
      store.set(
        key.keyHash,
        key.keyJson,
        key.contextId,
        encodeCacheValue({ kind: 'answers', res, t3: false })
      ),
  };
}
