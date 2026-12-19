import type { AgentSessionEvent, RpcResponse as PiRpcResponse } from "@earendil-works/pi-coding-agent";

/**
 * 成员 RPC 事件/响应最小结构类型（阶段 4）。
 *
 * 验证结论（pi 0.83.0 / 0.84.2）：
 *  - 包根确实导出 AgentSessionEvent / RpcResponse（类型锚点见下方 Upstream*，
 *    本仓库 tsconfig 下可解析；禁止深导入 dist/... 子路径）。
 *  - 但线上 RPC 的 message_update 只带 delta（累计 partial 被剥离），与根类型
 *    AgentMessage 的完整形态不同；且 process_exit / process_error / 无 id 的
 *    response 拒绝信封属于扩展内部/信封字段，根联合未完整覆盖。
 *  - 因此按方案允许的「本地最小结构类型」消费：只声明实际读取的字段，全部可选，
 *    其余未知，入口用 isMemberRpcEvent 守卫，不直接断言外部 JSON。
 */
export type UpstreamAgentSessionEvent = AgentSessionEvent;
export type UpstreamRpcResponse = PiRpcResponse;

export interface RpcContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  arguments?: unknown;
  partialArgs?: string;
  input?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface RpcMessage {
  role?: string;
  content?: string | RpcContentBlock[];
  timestamp?: number;
  isError?: boolean;
  toolCallId?: string;
  toolName?: string;
  aborted?: boolean;
  success?: boolean;
  error?: string;
  errorMessage?: string;
  [key: string]: unknown;
}

export interface RpcDelta {
  type?: string;
  contentIndex?: number;
  delta?: string;
  content?: string;
  toolCall?: RpcContentBlock;
  toolCallId?: string;
  partial?: { content?: RpcContentBlock[]; [key: string]: unknown };
  [key: string]: unknown;
}

export interface RpcUsage {
  percent: number | null;
  tokens: number | null;
  contextWindow: number;
  [key: string]: unknown;
}

/** 响应 data 字段的按需集合（未知字段保留 unknown）。 */
export interface RpcResponseData {
  messages?: RpcMessage[];
  contextUsage?: RpcUsage | null;
  isStreaming?: boolean;
  isCompacting?: boolean;
  pendingMessageCount?: number;
  messageCount?: number;
  thinkingLevel?: string;
  sessionFile?: string;
  sessionId?: string;
  isScoped?: boolean;
  summary?: string;
  [key: string]: unknown;
}

export interface RpcResponseEvent {
  type: "response";
  id?: string;
  command?: string;
  success?: boolean;
  data?: RpcResponseData | null;
  error?: string;
  [key: string]: unknown;
}

/** 兼容别名：按命令判别的响应的公共消费形状。 */
export type RpcResponse = RpcResponseEvent;

export interface ProcessExitEvent {
  type: "process_exit";
  memberName: string;
  exitCode: number | null;
  wasRunning: boolean;
  [key: string]: unknown;
}

export interface ProcessErrorEvent {
  type: "process_error";
  memberName: string;
  error?: unknown;
  [key: string]: unknown;
}

export interface TeamMessageEventPayload {
  from?: string;
  to?: string;
  subject?: string;
  content?: string;
  timestamp?: number;
  [key: string]: unknown;
}

export interface ToolExecutionResult {
  details?: {
    teamMessage?: TeamMessageEventPayload;
    [key: string]: unknown;
  };
  content?: RpcContentBlock[];
  isError?: boolean;
  summary?: string;
  [key: string]: unknown;
}

/**
 * 成员 RPC 事件的最小消费形状（覆盖 AgentSessionEvent 消费子集 + 扩展内部
 * 事件 + 响应信封）。字段全部可选，type 必填；入口经 isMemberRpcEvent 守卫。
 */
export interface MemberRpcEvent {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: RpcResponseData | null;
  error?: string;
  errorMessage?: string;
  message?: RpcMessage;
  messages?: RpcMessage[];
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: ToolExecutionResult | null;
  isError?: boolean;
  assistantMessageEvent?: RpcDelta;
  memberName?: string;
  exitCode?: number | null;
  wasRunning?: boolean;
  willRetry?: boolean;
  reason?: string;
  [key: string]: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isMemberRpcEvent(value: unknown): value is MemberRpcEvent {
  return isRecord(value) && typeof value.type === "string";
}

export function isRpcResponseEvent(event: MemberRpcEvent): event is RpcResponseEvent {
  return event.type === "response";
}

export function isRpcMessage(value: unknown): value is RpcMessage {
  return isRecord(value);
}

export function isRpcDelta(value: unknown): value is RpcDelta {
  return isRecord(value) && typeof value.type === "string";
}
