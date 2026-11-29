/**
 * 闲置释放的现场排查开关（方案 §4.15；决策 #53）。
 *
 * `TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1` → 每次释放/唤醒决策输出一行到 stderr。
 * 只影响诊断输出：不影响释放/唤醒行为，不写聊天区（console.error 走 stderr）。
 * 环境变量按调用时读取（无需重启即可在测试里开关）。
 */
export const IDLE_RELEASE_DEBUG_ENV = "TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG";

export function idleReleaseDebug(message: string): void {
  if (process.env[IDLE_RELEASE_DEBUG_ENV] !== "1") return;
  try {
    console.error(`[idle-release] ${message}`);
  } catch {
    /* fail-open：调试输出绝不影响控制流 */
  }
}
