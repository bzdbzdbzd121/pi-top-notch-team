import type { MemberStatus } from "../process/types";

/**
 * Callback to provide real-time member process statuses for /team status display.
 * `asleep` / `releasedAt`（阶段 2）：休眠成员显示「💤 休眠」而不是「已停止」。
 */
export type StatusProvider = () => Array<{
  name: string;
  status: MemberStatus;
  pid: number | null;
  asleep?: boolean;
  releasedAt?: number;
}>;
