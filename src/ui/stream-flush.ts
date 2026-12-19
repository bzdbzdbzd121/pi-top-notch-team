/**
 * P2 adaptive stream-flush cadence（独立叶子模块，无依赖）。
 *
 * 从 member-inspector-state.ts 抽出：team-status-widget.ts 只需该纯函数，
 * 不应反向依赖 Inspector 状态模块。member-inspector-state.ts 保留再导出兼容。
 */
/**
 * P2 adaptive stream-flush cadence. Hysteresis band between 1/8 and 1/2 of
 * the current interval: a rebuild eating over half the interval doubles the
 * delay (bounded by maxMs); a rebuild cheaper than an eighth of it recovers
 * toward minMs. Keeps the rebuild CPU fraction bounded under pathological
 * loads (huge single deltas, cold caches) without sacrificing the 100ms
 * snappiness of the common case.
 */
export function nextStreamFlushDelay(
  currentMs: number,
  buildMs: number,
  minMs: number,
  maxMs: number
): number {
  if (buildMs > currentMs / 2 && currentMs < maxMs) {
    return Math.min(maxMs, currentMs * 2);
  }
  if (buildMs < currentMs / 8 && currentMs > minMs) {
    return Math.max(minMs, Math.floor(currentMs / 2));
  }
  return currentMs;
}
