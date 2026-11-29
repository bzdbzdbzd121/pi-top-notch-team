import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTlTools, WAIT_IDLE_CHECK_INTERVAL_MS, WAIT_IDLE_REQUIRED_CONSECUTIVE } from "./tl-tools";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberOperationalState } from "../session/context";
import type { MessageQueue } from "../channel/message-queue";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { ProcessManager } from "../process/manager";
import type { TeamMessage } from "../channel/types";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { createAutoCompactRuntime } from "../channel/auto-compact";
import { startSession, endSession, markSharedContextWritten } from "../session/state";

function createMockPi(): ExtensionAPI {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => {
      tools.push(def);
    }),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
}

function createMockManager(): ProcessManager {
  return {
    listStatus: vi.fn().mockReturnValue([]),
    getStatus: vi.fn().mockReturnValue(null),
    stop: vi.fn().mockResolvedValue(undefined),
    stopAll: vi.fn().mockResolvedValue(undefined),
    handleExit: vi.fn(),
    addHandle: vi.fn(),
    setOperationalState: vi.fn(),
    getOperationalState: vi.fn(),
    getOperationalStateMap: vi.fn(() => new Map()),
  } as any;
}

function createMockResponseWaiter(): ResponseWaiter {
  return {
    waitForResponse: vi.fn(() => new Promise(() => {})), // 永不回复：等待只由 all-idle 门控结束
    resolveIfWaiting: vi.fn().mockReturnValue(false),
    cancelAll: vi.fn(),
    cancelByCorrId: vi.fn(),
    clearCorrelation: vi.fn(),
  } as any;
}

function createMockMessageQueue(order: string[], lengthRef: { value: number }): MessageQueue {
  return {
    enqueue: vi.fn((msg: TeamMessage) => {
      order.push(`enqueue:${msg.to}`);
      lengthRef.value += 1;
    }),
    length: vi.fn(() => lengthRef.value),
    drain: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  } as any;
}

function createMemberHandle(name: string, status: "running" | "stopped" = "running"): MemberProcessHandle {
  let current = status;
  return {
    name,
    start: vi.fn(async () => {
      current = "running";
    }),
    stop: vi.fn(async () => {
      current = "stopped";
      return { exited: true, exitCode: 0, exitSignal: null, escalated: false };
    }),
    getState: vi.fn(() => ({ name, pid: current === "running" ? 111 : null, status: current })),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn().mockResolvedValue({
      type: "response",
      command: "get_session_stats",
      success: true,
      data: { contextUsage: { tokens: 100, contextWindow: 100000, percent: 1 } },
    }),
  } as unknown as MemberProcessHandle;
}

interface SetupOptions {
  states?: Record<string, MemberOperationalState>;
  handles?: Record<string, MemberProcessHandle>;
  ensureAwake?: (name: string) => Promise<any>;
  getSleepDisposition?: (name: string) => any;
  extraDeps?: Record<string, any>;
  managerStatuses?: Array<{ name: string; pid: number | null; status: string }>;
}

function setup(opts: SetupOptions = {}) {
  const order: string[] = [];
  const lengthRef = { value: 0 };
  const pi = createMockPi();
  const manager = createMockManager();
  if (opts.managerStatuses) {
    (manager.listStatus as any).mockReturnValue(opts.managerStatuses);
  }
  const memberOpsStates = new Map<string, MemberOperationalState>();
  for (const [k, v] of Object.entries(opts.states ?? {})) memberOpsStates.set(k, v);
  const handles = new Map<string, MemberProcessHandle>();
  for (const [k, v] of Object.entries(opts.handles ?? {})) handles.set(k, v);
  const responseWaiter = createMockResponseWaiter();
  const messageQueue = createMockMessageQueue(order, lengthRef);
  const lastPendingCorrId = new Map<string, string>();

  const tools = new Map<string, Function>();
  pi.registerTool = vi.fn((def: any) => {
    tools.set(def.name, def.execute);
  }) as any;

  const autoCompact = createAutoCompactRuntime(memberOpsStates);
  const wakeImpl = opts.ensureAwake ?? (async () => ({ ok: true, resume: "session" }));
  // 唤醒成功 = 句柄变成 running（镜像生产），否则后续「未运行」校验会拦下整批。
  const ensureAwake = vi.fn(async (name: string) => {
    const outcome = await wakeImpl(name);
    const handle = handles.get(name);
    if (outcome?.ok && handle) {
      handle.getState = vi.fn(() => ({ name, pid: 111, status: "running" })) as any;
    }
    return outcome;
  });
  const onMemberStarted = vi.fn();
  const onMemberStopped = vi.fn();

  registerTlTools({
    pi,
    manager,
    responseWaiter,
    memberOpsStates,
    lastPendingCorrId,
    messageQueue,
    getAutoCompact: () => ({
      enabled: true,
      thresholdPercent: 80,
      thresholdTokens: undefined,
      timeoutMinutes: 1,
      percentIsDefaultFallback: false,
    }),
    getSettings: () => ({ ...structuredClone(DEFAULT_SETTINGS), waitTimeoutMinutes: 15 }),
    getHandle: (name: string) => handles.get(name),
    getSleepDisposition: opts.getSleepDisposition ?? (() => "running"),
    ensureAwake,
    onMemberStarted,
    onMemberStopped,
    getSleepReleasedAt: () => 1_700_000_000_000,
    // 真实共享运行时：租约/积压原语与生产一致（屏障会调用 queryStats/compact）
    autoCompact,
    ...opts.extraDeps,
  });

  return {
    order,
    lengthRef,
    pi,
    manager,
    handles,
    memberOpsStates,
    lastPendingCorrId,
    messageQueue,
    responseWaiter,
    ensureAwake,
    onMemberStarted,
    onMemberStopped,
    execute: (name: string) => tools.get(name)!,
  };
}

/** 推过 all-idle 门控的去抖窗口（4 次连续 3s 检查 + 余量）。 */
async function settleAllIdleGate() {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(
    WAIT_IDLE_CHECK_INTERVAL_MS * (WAIT_IDLE_REQUIRED_CONSECUTIVE + 2)
  );
}

describe("team_send_and_wait — 休眠目标前置唤醒（阶段 2 验收 1）", () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.useRealTimers());

  it("顺序不变式：唤醒 → 屏障 → 注册 corrId → 入队 → 等待（唤醒完成前队列为空）", async () => {
    const trace: string[] = [];
    let releaseWake: ((v: any) => void) | undefined;

    const s = setup({
      states: { a: "stopped", b: "idle" },
      handles: { a: createMemberHandle("a", "stopped"), b: createMemberHandle("b") },
      getSleepDisposition: (name) => (name === "a" ? "released" : "running"),
      ensureAwake: (name) =>
        new Promise((resolve) => {
          trace.push(`wake-start:${name}`);
          releaseWake = (v) => {
            trace.push(`wake-end:${name}`);
            resolve(v);
          };
        }),

    });

    // 让屏障的 stats 查询留下顺序痕迹
    const handleB = s.handles.get("b")!;
    (handleB.sendCommandAndWait as any).mockImplementation(async (cmd: any) => {
      if (cmd.type === "get_session_stats") trace.push("barrier-stats:b");
      return {
        type: "response",
        command: cmd.type,
        success: true,
        data: { contextUsage: { tokens: 1, contextWindow: 1000, percent: 1 } },
      };
    });

    vi.useFakeTimers();
    const execPromise = s.execute("team_send_and_wait")("call-1", {
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });
    await Promise.resolve();
    await Promise.resolve();

    // 唤醒在飞：屏障未开始、队列为空、corrId 未注册
    expect(trace).toEqual(["wake-start:a"]);
    expect(s.messageQueue.enqueue).not.toHaveBeenCalled();
    expect(s.lastPendingCorrId.size).toBe(0);

    releaseWake!({ ok: true, resume: "session" });
    await settleAllIdleGate();
    const result = await execPromise;

    // 屏障在唤醒之后；入队在屏障之后（且顺序与任务一致）
    expect(trace).toEqual(["wake-start:a", "wake-end:a", "barrier-stats:b"]);
    expect(s.order.filter((e) => e.startsWith("enqueue:"))).toEqual(["enqueue:a", "enqueue:b"]);
    expect(result.content[0].text).not.toContain("未在运行");
    // corrId 已注册（等待收尾会清掉）
    expect(s.lastPendingCorrId.size).toBe(0);
  });

  it("唤醒失败 → 整批拒绝、零副作用（不入队、不注册等待、不写状态）", async () => {
    const s = setup({
      states: { a: "stopped", b: "idle" },
      handles: { a: createMemberHandle("a", "stopped"), b: createMemberHandle("b") },
      getSleepDisposition: (name) => (name === "a" ? "released" : "running"),
      ensureAwake: async () => ({ ok: false, reason: "probe-failed", message: "就绪探测失败" }),
    });

    const result = await s.execute("team_send_and_wait")("call-1", {
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    expect(result.content[0].text).toContain("自动唤醒失败");
    expect(result.content[0].text).toContain("就绪探测失败");
    expect(result.content[0].text).toContain("没有发送任何任务");
    expect(result.details.wakeFailed).toEqual(["a"]);
    expect(s.messageQueue.enqueue).not.toHaveBeenCalled();
    expect(s.lastPendingCorrId.size).toBe(0);
    expect(s.memberOpsStates.get("a")).toBe("stopped");
    expect(s.memberOpsStates.get("b")).toBe("idle");
  });

  it("广播（to:\"all\"）不参与工具层唤醒（由发送层逐目标处理）", async () => {
    const s = setup({
      states: { a: "idle" },
      handles: { a: createMemberHandle("a") },
      getSleepDisposition: () => "released",
    });

    vi.useFakeTimers();
    const execPromise = s.execute("team_send_and_wait")("call-1", {
      tasks: [{ to: "all", content: "broadcast" }],
      nextSteps: "next",
    });
    await settleAllIdleGate();
    const result = await execPromise;

    // 广播不进显式目标 → 不预先唤醒；消息进队列后由通道逐目标拦截。
    expect(s.ensureAwake).not.toHaveBeenCalled();
    // to:"all" 本身不是成员：既有未知目标校验拒绝（与改动前一致）
    expect(result.content[0].text).toContain("不存在或未启动");
  });

  it("多个休眠目标并发唤醒（上限 3，不阻塞到串行）", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const s = setup({
      states: { a: "stopped", b: "stopped", c: "stopped" },
      handles: {
        a: createMemberHandle("a", "stopped"),
        b: createMemberHandle("b", "stopped"),
        c: createMemberHandle("c", "stopped"),
      },
      getSleepDisposition: () => "released",
      ensureAwake: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight -= 1;
        return { ok: true };
      },
    });

    vi.useFakeTimers();
    const execPromise = s.execute("team_send_and_wait")("call-1", {
      tasks: [
        { to: "a", content: "a" },
        { to: "b", content: "b" },
        { to: "c", content: "c" },
      ],
      nextSteps: "next",
    });
    await settleAllIdleGate();
    await execPromise;

    expect(s.ensureAwake).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });
});

describe("休眠词面（阶段 2 验收 10：TTL 可见文本）", () => {
  it("list_members：休眠成员显示 💤 + 自动唤醒说明，不再显示 stopped", async () => {
    const s = setup({
      managerStatuses: [
        { name: "a", pid: null, status: "stopped" },
        { name: "b", pid: 222, status: "running" },
      ],
      getSleepDisposition: (name) => (name === "a" ? "released" : "running"),
    });

    const result = await s.execute("list_members")("call-1", {});
    const text = result.content[0].text as string;

    expect(text).toContain("💤 a: 休眠");
    expect(text).toContain("无需 start_member");
    expect(text.split("\n").find((l: string) => l.includes("a:"))).not.toContain("stopped");
    expect(text).toContain("b: running");
  });

  it("wait_and_get_member_status：休眠成员显示休眠说明（且不因休眠而阻塞等待）", async () => {
    const s = setup({
      states: { a: "stopped" },
      getSleepDisposition: (name) => (name === "a" ? "released" : "running"),
    });

    const result = await s.execute("wait_and_get_member_status")("call-1", {});
    const text = result.content[0].text as string;

    expect(text).toContain("💤 a: 休眠");
    expect(text).toContain("无需 start_member");
    expect(text).not.toContain("⏹️");
  });

  it("get_member_log：休眠成员不唤醒，返回说明（含空闲时长），零 RPC", async () => {
    const handle = createMemberHandle("a", "stopped");
    const s = setup({
      states: { a: "stopped" },
      handles: { a: handle },
      getSleepDisposition: () => "released",
    });

    const result = await s.execute("get_member_log")("call-1", { name: "a" });
    const text = result.content[0].text as string;

    expect(text).toContain("处于休眠");
    expect(text).toContain("会话记录完整保留在磁盘上");
    expect(text).toContain("本工具不唤醒它");
    expect(handle.sendCommandAndWait).not.toHaveBeenCalled();
  });
});

describe("交互点：start_member / stop_member 的休眠语义（阶段 2）", () => {
  it("start_member 打到休眠成员 → 走唤醒（不创建第二个进程）+ 附注已唤醒", async () => {
    const s = setup({
      states: { a: "stopped" },
      handles: { a: createMemberHandle("a", "stopped") },
      getSleepDisposition: () => "released",
      extraDeps: { buildMemberConfig: () => {
        throw new Error("不应走普通启动路径");
      } },
    });

    const result = await s.execute("start_member")("call-1", { name: "a" });
    const text = result.content[0].text as string;

    // manual: true —— 人工显式启动不受「自动唤醒已暂停」限制（M1）
    expect(s.ensureAwake).toHaveBeenCalledWith("a", { manual: true });
    expect(text).toContain("已唤醒");
    expect(text).toContain("此前处于休眠");
    expect(result.details.woken).toBe(true);
  });

  it("start_member 唤醒失败 → 返回可执行原因 + 三条人工出路（M1）", async () => {
    const s = setup({
      states: { a: "stopped" },
      getSleepDisposition: () => "released",
      ensureAwake: async () => ({ ok: false, reason: "start-timeout", message: "启动超时" }),
    });

    const result = await s.execute("start_member")("call-1", { name: "a" });
    const text = result.content[0].text as string;

    expect(text).toContain("唤醒失败");
    expect(text).toContain("启动超时");
    // 耗尽态/连续失败时必须写明可执行的出路（否则 LLM 会原地循环）
    expect(text).toContain("fresh: true");
    expect(text).toContain("先 stop_member");
    expect(text).toContain("不受自动唤醒暂停限制");
    expect(result.details.wakeFailed).toBe(true);
  });

  it("start_member 成功（普通路径）→ 清休眠登记与失败计数（onMemberStarted）", async () => {
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "a", systemPrompt: "work" }],
    });
    markSharedContextWritten();
    const handle = createMemberHandle("a", "stopped");
    const s = setup({
      states: { a: "stopped" },
      handles: { a: handle },
      getSleepDisposition: () => "dead",
      extraDeps: {
        buildMemberConfig: () => ({
          name: "a",
          sessionDir: "/tmp/nonexistent-member-dir",
        }),
        createMember: () => handle,
      },
    });

    const result = await s.execute("start_member")("call-1", { name: "a" });

    expect(s.onMemberStarted).toHaveBeenCalledWith("a");
    expect(result.content[0].text).toContain("已启动");
    endSession();
  });

  it("批量唤醒部分成功 → 文案说明「已唤醒 N 个成员保持运行」，不再说零副作用（S4）", async () => {
    const s = setup({
      states: { a: "stopped", b: "stopped", c: "stopped" },
      handles: {
        a: createMemberHandle("a", "stopped"),
        b: createMemberHandle("b", "stopped"),
        c: createMemberHandle("c", "stopped"),
      },
      getSleepDisposition: () => "released",
      ensureAwake: async (name: string) => {
        if (name === "c") return { ok: false, reason: "probe-failed", message: "就绪探测失败" };
        return { ok: true };
      },
    });

    const result = await s.execute("team_send_and_wait")("call-1", {
      tasks: [
        { to: "a", content: "a" },
        { to: "b", content: "b" },
        { to: "c", content: "c" },
      ],
      nextSteps: "next",
    });
    const text = result.content[0].text as string;

    expect(text).toContain("已唤醒 2 个成员");
    expect(text).not.toContain("零副作用");
    expect(text).toContain("fresh: true");
    expect(s.messageQueue.enqueue).not.toHaveBeenCalled();
  });

  it("stop_member 打到休眠成员 → 成功 + 清休眠登记（此后不自动唤醒）", async () => {
    const s = setup({
      states: { a: "stopped" },
      getSleepDisposition: () => "released",
    });

    const result = await s.execute("stop_member")("call-1", { name: "a" });
    const text = result.content[0].text as string;

    expect(s.onMemberStopped).toHaveBeenCalledWith("a");
    expect(text).toContain("处于休眠");
    expect(text).toContain("不会自动唤醒");
  });
});
