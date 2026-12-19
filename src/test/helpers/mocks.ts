import { vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessManager } from "../../process/manager";
import type { ResponseWaiter } from "../../channel/response-waiter";
import type { MessageQueue } from "../../channel/message-queue";
import type { MemberProcessHandle, MemberStatus } from "../../process/types";

/**
 * 共享测试工厂（阶段 4：抽取最高频 4–6 个重复 mock）。
 * 保留各文件局部定制能力：通过 options 覆盖，或对返回对象重新赋值 vi.fn。
 */

export interface MockPiOptions {
  /** 初始工具列表（默认空）。 */
  tools?: Array<{ name?: string; [key: string]: unknown }>;
  /** 覆盖任意方法。 */
  overrides?: Record<string, unknown>;
}

/** createMockPi：pi ExtensionAPI 的通用替身（工具注册/读取 + 常用宿主方法）。 */
export function createMockPi(options: MockPiOptions = {}): ExtensionAPI {
  const tools = options.tools ?? [];
  const base: Record<string, unknown> = {
    registerTool: vi.fn((def: { name?: string; [key: string]: unknown }) => {
      tools.push(def);
    }),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t) => t.name)),
    setActiveTools: vi.fn(),
    registerCommand: vi.fn(),
    on: vi.fn(),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    getCommands: vi.fn().mockReturnValue([]),
    appendEntry: vi.fn(),
    setSessionName: vi.fn(),
    getSessionName: vi.fn().mockReturnValue(undefined),
    setLabel: vi.fn(),
    setModel: vi.fn().mockResolvedValue(true),
    getThinkingLevel: vi.fn().mockReturnValue("off"),
    setThinkingLevel: vi.fn(),
    exec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", code: 0 }),
    events: { on: vi.fn(), emit: vi.fn() },
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    ...(options.overrides ?? {}),
  };
  return base as unknown as ExtensionAPI;
}

/** createMockManager：使用内存 opsMap 记录 set/getOperationalState（可选无状态）。 */
export function createMockManager(
  options: { trackOperationalState?: boolean } = {}
): ProcessManager {
  const track = options.trackOperationalState !== false;
  const opsMap = new Map<string, "idle" | "working" | "compacting" | "crashed" | "stopped">();
  return {
    listStatus: vi.fn().mockReturnValue([]),
    getStatus: vi.fn().mockReturnValue(null),
    stop: vi.fn().mockResolvedValue(undefined),
    stopAll: vi.fn().mockResolvedValue(undefined),
    handleExit: vi.fn(),
    addHandle: vi.fn(),
    setOperationalState: track
      ? vi.fn((name: string, state: "idle" | "working" | "compacting" | "crashed" | "stopped") =>
          opsMap.set(name, state)
        )
      : vi.fn(),
    getOperationalState: track ? vi.fn((name: string) => opsMap.get(name)) : vi.fn(),
    getOperationalStateMap: track ? vi.fn(() => opsMap) : vi.fn(() => new Map()),
  };
}

export function createMockResponseWaiter(
  options: { waitForResponse?: ReturnType<typeof vi.fn> } = {}
): ResponseWaiter {
  return {
    waitForResponse: options.waitForResponse ?? vi.fn(),
    resolveIfWaiting: vi.fn().mockReturnValue(false),
    cancelAll: vi.fn(),
    cancelByCorrId: vi.fn(),
    clearCorrelation: vi.fn(),
  };
}

export function createMockMessageQueue(
  options: {
    onEnqueue?: (msg: unknown) => void;
    getLength?: () => number;
  } = {}
): MessageQueue {
  return {
    enqueue: vi.fn((msg: unknown) => {
      options.onEnqueue?.(msg);
    }),
    length: vi.fn(() => options.getLength?.() ?? 0),
    drain: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  };
}

export function createMockHandle(
  name: string,
  options: {
    initial?: { status: MemberStatus; pid: number | null };
    sendCommandAndWait?: ReturnType<typeof vi.fn>;
  } = {}
): MemberProcessHandle {
  let state: { name: string; pid: number | null; status: MemberStatus } = {
    name,
    pid: options.initial?.pid ?? 4321,
    status: options.initial?.status ?? "stopped",
  };
  return {
    name,
    start: vi.fn(async () => {
      state = { ...state, pid: state.pid ?? 4321, status: "running" };
    }),
    stop: vi.fn(async () => {
      state = { name, pid: null, status: "stopped" };
      return { exited: true, exitCode: 0, exitSignal: null, escalated: false };
    }),
    getState: vi.fn(() => ({ ...state })),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: options.sendCommandAndWait ?? vi.fn().mockResolvedValue({}),
  };
}

export function makeTheme(): { fg(color: string, text: string): string; bold(text: string): string } {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

export function makeTui(): { requestRender: ReturnType<typeof vi.fn> } {
  return { requestRender: vi.fn() };
}
