/**
 * 定时器分享工具（零依赖叶子模块）。
 *
 * unrefTimer：尽力 unref，避免后台定时器持有事件循环；unref 缺失或失败时
 * fail-open（不影响其余清理路径）。
 */
export function unrefTimer(timer: unknown): void {
  const maybe = timer as { unref?: () => void } | null | undefined;
  try {
    if (typeof maybe?.unref === "function") maybe.unref();
  } catch {
    /* fail-open */
  }
}
