/** Run `fn` over `items` with at most `cap` in flight — a Promise pool,
 *  not a thread pool: the win is overlapping spawned CLI processes (`gh`,
 *  `glab`). A cap <= 0 clamps to one serial worker — zero workers would
 *  silently process nothing. A non-finite cap is invalid input and throws:
 *  NaN would otherwise build zero workers and silently drop the batch.
 *
 *  Shared monotonic index instead of `pending.shift()` — shift is O(n)
 *  per take, so the queue degrades to O(n²) on bulk scans/writes. The
 *  index is safe across workers because JS runs each worker's
 *  take-and-increment synchronously between awaits. */
export async function pooled<T>(
  items: T[],
  cap: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (!Number.isFinite(cap)) {
    throw new TypeError(`pooled: cap must be finite, got ${cap}`);
  }
  let next = 0;
  const workers = Math.max(1, Math.min(Math.floor(cap), items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        // index — not the item — is the end sentinel: undefined is a
        // valid T and a sparse-array hole still reaches the callback.
        const item = items.at(index) as T;
        try {
          await fn(item); // NOSONAR — serial within a worker; the workers overlap
        } catch (err) {
          // fail-fast at the dispatch boundary: items already in flight
          // settle, but no sibling takes fresh work after the rejection.
          next = items.length;
          throw err;
        }
      }
    })
  );
}
