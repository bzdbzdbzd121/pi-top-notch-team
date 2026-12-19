/**
 * 成员进程句柄/状态类型叶子模块——零运行时依赖。
 *
 * 由 member-process.ts 与 member-session.ts 共同引用，打破二者的类型级循环；
 * member-process.ts 保留全部旧导出（再导出本文件符号）以兼容既有导入方。
 */

import type { MemberRpcEvent, RpcResponse } from "./rpc-types";

export type MemberStatus = "stopped" | "running" | "error";

export interface MemberState {
  name: string;
  pid: number | null;
  status: MemberStatus;
}

/**
 * 一次停止尝试的结果。现有调用方全部忽略返回值（行为不变）；释放流程依赖它
 * ——只有「退出事件已观察到」才能当进程真的没了（方案 §4.3）。
 */
export interface StopOutcome {
  /** 退出事件已观察到（否则进程可能仍在退出）。 */
  exited: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  /** 本次停止是否真的发过 SIGKILL（自带标志判断，不看 child.killed）。 */
  escalated: boolean;
}

export interface MemberProcessHandle {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<StopOutcome>;
  getState(): MemberState;
  onEvent(handler: (event: MemberRpcEvent) => void): void;
  sendCommand(command: object): void;
  /** Send a command and wait for a matching response event. */
  sendCommandAndWait(
    command: object,
    matchFn: (event: MemberRpcEvent) => boolean,
    timeoutMs?: number
  ): Promise<RpcResponse>;
}
