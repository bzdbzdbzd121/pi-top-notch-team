/** recentlyProcessedMessages 去重（阶段 6 从 event-handler.ts 拆出：逐行搬移）。 */

/** TTL for recentlyProcessedMessages dedup entries. */
const DEDUP_TTL_MS = 60_000;
/** Max entries in recentlyProcessedMessages dedup map. */
const DEDUP_MAX_SIZE = 500;

// ── Dedup helpers ───────────────────────────────────────────
// Replace individual setTimeout(delete, 60s) with timestamp-based
// Map pruning. On each insertion, expired entries are cleaned up
// and a max-size cap prevents unbounded growth.

/**
 * Mark a dedup key as processed, storing its expiry timestamp.
 * Lazy cleanup: only prunes expired entries when size exceeds 2x max.
 * Typical case is O(1) — just a map set.
 */
export function markDedupProcessed(
  map: Map<string, number>,
  key: string
): void {
  const expiry = Date.now() + DEDUP_TTL_MS;
  map.set(key, expiry);

  // Lazy cleanup: only prune when map exceeds 2x the max size
  if (map.size > DEDUP_MAX_SIZE * 2) {
    const now = Date.now();
    for (const [k, ts] of map) {
      if (ts < now) {
        map.delete(k);
      }
    }
  }
}

/**
 * Check if a dedup key was recently processed (within DEDUP_TTL_MS).
 * Lazily removes the entry if expired (single-entry cleanup).
 */
export function wasDedupProcessed(
  map: Map<string, number>,
  key: string
): boolean {
  const expiry = map.get(key);
  if (expiry === undefined) return false;
  if (Date.now() > expiry) {
    map.delete(key);
    return false;
  }
  return true;
}
