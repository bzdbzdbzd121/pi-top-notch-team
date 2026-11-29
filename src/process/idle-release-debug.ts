/**
 * 闲置释放的现场排查开关（方案 §4.15；决策 #53）。
 *
 * `TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1` → 每次释放/唤醒决策输出一行到 stderr。
 * 只影响诊断输出：不影响释放/唤醒行为，不写聊天区（console.error 走 stderr）。
 * 环境变量按调用时读取（无需重启即可在测试里开关）。
 */
export const IDLE_RELEASE_DEBUG_ENV = "TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG";

/**
 * 开关是否开启（调用点用它**先**判断，避免在热路径上白拼模板字符串——
 * 参数在函数入口前就被求值了）。环境变量按调用时读取。
 */
export function isIdleReleaseDebugEnabled(): boolean {
  return process.env[IDLE_RELEASE_DEBUG_ENV] === "1";
}

export function idleReleaseDebug(message: string): void {
  if (!isIdleReleaseDebugEnabled()) return;
  try {
    console.error(`[idle-release] ${message}`);
  } catch {
    /* fail-open：调试输出绝不影响控制流 */
  }
}
