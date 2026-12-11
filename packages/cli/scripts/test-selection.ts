export interface ShardSpec {
  index: number;
  total: number;
}

export interface ShardEnvironment {
  BRO_E2E_SHARD?: string;
}

const SHARD_PATTERN = /^\d+\/\d+$/;

/** Parse BRO_E2E_SHARD's 1-based `k/n` form. Invalid input fails loud. */
export function parseShardSpec(env: ShardEnvironment): ShardSpec | undefined {
  const raw = env.BRO_E2E_SHARD;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parts = trimmed.split('/');
  const index = Number(parts[0]);
  const total = Number(parts[1]);
  const valid = [
    SHARD_PATTERN.test(trimmed),
    index > 0,
    total > 0,
    Number.isSafeInteger(index),
    Number.isSafeInteger(total),
    index <= total,
  ].every(Boolean);
  if (!valid) {
    throw new Error(`Invalid BRO_E2E_SHARD ${JSON.stringify(raw)} — expected 1 <= k <= n`);
  }
  return { index, total };
}

/** Round-robin over the caller's deterministic file order. */
export function selectShard(files: string[], shard: ShardSpec | undefined): string[] {
  if (shard === undefined) return files;
  return files.filter((_, index) => index % shard.total === shard.index - 1);
}
