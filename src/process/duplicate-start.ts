import type { MemberProcessHandle } from "./types";

/**
 * 重复启动判定的唯一实现（工具层 start_member 与结构性兜底共用）。
 *
 * 只看进程句柄自己的状态：
 *   - running            → 拒绝（避免两个同名进程同时运行）
 *   - stopped + PID 非空 → 拒绝（正在停止中：已置停止态、进程仍在退出。
 *                          把 stop_member 与 start_member 放进同一条消息并行
 *                          执行时必现——旧进程退出会把新成员标成已停、清掉它
 *                          名下的消息队列）
 *   - 其余（stopped + PID 空 / error / idle / 无句柄）→ 放行
 *     （崩溃后句柄是 stopped + PID 空，属「崩溃后可重试」的既有恢复路径）
 *
 * 刻意不看成员操作状态表（可能残留已停止成员的条目——表里有条目 ≠ 在运行）
 * 与进程管理器状态（崩溃循环冻结会把仍在运行的成员报成错误态）。
 * fail-open：句柄缺失或 getState 抛错 → 放行（结构性兜底仍在创建函数内）。
 */
export interface DuplicateStartBlock {
  /** running = 已在运行；stopping = 正在停止中（已置停止态、进程仍在退出）。 */
  reason: "running" | "stopping";
  pid: number | null;
}

export function detectDuplicateStart(
  handle: MemberProcessHandle | undefined
): DuplicateStartBlock | null {
  if (!handle) return null;
  let state;
  try {
    state = handle.getState();
  } catch {
    return null;
  }
  if (!state) return null;
  if (state.status === "running") {
    return { reason: "running", pid: state.pid ?? null };
  }
  if (state.status === "stopped" && state.pid !== null && state.pid !== undefined) {
    return { reason: "stopping", pid: state.pid };
  }
  return null;
}
