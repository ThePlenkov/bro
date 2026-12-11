/** Sparse-object construction in one place. Optional protocol fields are
 *  presence-significant; callers pass the complete candidate bag and this
 *  boundary drops only undefined members without dynamic assignment. */
export function compactRecord(fields: Record<string, unknown>): Record<string, unknown> {
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    Object.defineProperty(compacted, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return compacted;
}
