import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemberWakeService, type MemberWakeDeps } from "./member-wake";
import { createMemberSleepRegistry, type MemberSleepRegistry } from "./member-sleep";
import type { MemberProcessConfig, MemberProcessHandle } from "./member-process";
import type { RuntimeProbe } from "./member-session";
import type { MemberOperationalState } from "../session/context";
import type { TeamMessage } from "../channel/types";

const NOW = 1_700_000_000_000;

/** 真实临时目录：唤醒用 existsSync 守卫 `--session`，虚构路径会走回退分支。 */
const tmpRoot = mkdtempSync(join(tmpdir(), "member-wake-test-"));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function makeSessionFile(name = "coder"): string {
  const path = join(tmpRoot, `${name}-${Math.random().toString(36).slice(2, 8)}.jsonl`);
  writeFileSync(path, "{}\n", "utf-8");
  return path;
}

function makeMessage(overrides: Partial<TeamMessage> = {}): TeamMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2, 8)}`,
    from: "tl",
    to: "coder",
    content: "do it",
    timestamp: NOW,
    ...overrides,
  } as TeamMessage;
}

function normalProbe(overrides: Partial<RuntimeProbe> = {}): RuntimeProbe {
  return {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 12,
    sessionFile: "/sessions/coder.jsonl",
    ...overrides,
  };
}

interface HandleOptions {
  start?: () => Promise<void>;
  pid?: number | null;
  /**
   * 初始句柄状态。休眠成员的句柄是 stopped（进程已释放），所以默认 stopped；
   * start() 成功后变 running（镜像生产）。
   */
  initialStatus?: "running" | "stopped";
  stopSetsStopped?: boolean;
}

function makeHandle(options: HandleOptions = {}): MemberProcessHandle & {
  stopCalls: number;
} {
  let status: "running" | "stopped" = options.initialStatus ?? "stopped";
  const handle = {
    name: "coder",
    stopCalls: 0,
    start: vi.fn(async () => {
      if (options.start) await options.start();
      status = "running";
    }),
    stop: vi.fn(async () => {
      handle.stopCalls += 1;
      if (options.stopSetsStopped !== false) status = "stopped";
      return { exited: true, exitCode: 0, exitSignal: null, escalated: false };
    }),
    getState: vi.fn(() => ({ name: "coder", pid: options.pid ?? 4321, status })),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn(),
  } as unknown as MemberProcessHandle & { stopCalls: number };
  return handle;
}

interface Harness {
  deps: MemberWakeDeps;
  registry: MemberSleepRegistry;
  opsStates: Map<string, MemberOperationalState>;
  handle: ReturnType<typeof makeHandle>;
  configs: Array<MemberProcessConfig>;
  created: MemberProcessHandle[];
  handleRef: { current: MemberProcessHandle | undefined };
  startCalls: number;
  createMember: ReturnType<typeof vi.fn>;
  queryState: ReturnType<typeof vi.fn>;
  syncManifestStarted: ReturnType<typeof vi.fn>;
  notifyTl: ReturnType<typeof vi.fn>;
  cancelWait: ReturnType<typeof vi.fn>;
  redispatch: ReturnType<typeof vi.fn>;
  onWoken: ReturnType<typeof vi.fn>;
  session: { active: boolean; sessionId?: string };
}

function makeHarness(
  options: {
    buildConfig?: (name: string, resumeSessionFile?: string) => MemberProcessConfig | null;
    createMember?: (config: MemberProcessConfig) => MemberProcessHandle;
    queryState?: () => Promise<RuntimeProbe | null>;
    handle?: ReturnType<typeof makeHandle>;
    released?: boolean;
    /** 显式指定释放前记录的会话文件（不存在则走回退分支）。 */
    sessionFile?: string;
    messageCount?: number;
    /** 可推进的时钟（失败通知冷却用例）。 */
    nowValue?: { value: number };
    budgetMs?: number;
  } = {}
): Harness {
  const registry = createMemberSleepRegistry();
  const opsStates = new Map<string, MemberOperationalState>([["coder", "stopped"]]);
  const handle = options.handle ?? makeHandle();
  const handleRef = { current: handle as MemberProcessHandle | undefined };
  const session = { active: true, sessionId: "s1" };
  const configs: Array<MemberProcessConfig> = [];

  const sessionFile = options.sessionFile ?? makeSessionFile();
  if (options.released !== false) {
    registry.noteReleased("coder", {
      sessionFile,
      messageCount: options.messageCount ?? 12,
      at: NOW,
    });
  }

  const createMember = vi.fn((config: MemberProcessConfig) => {
    configs.push(config);
    // 镜像 createAndRegisterMember：创建时把操作状态复位为 idle。
    opsStates.set(config.name, "idle");
    if (options.createMember) return options.createMember(config);
    return handle;
  });
  // 默认探测回显释放前记录的会话文件（正常续接）。
  const queryState = vi.fn(options.queryState ?? (async () => normalProbe({ sessionFile })));
  const syncManifestStarted = vi.fn();
  const notifyTl = vi.fn();
  const cancelWait = vi.fn();
  const redispatch = vi.fn();
  const onWoken = vi.fn();

  const deps: MemberWakeDeps = {
    getSession: () => session,
    registry,
    getHandle: (name) => (name === "coder" ? handleRef.current : undefined),
    memberOpsStates: opsStates,
    buildConfig:
      options.buildConfig ??
      ((name, resumeSessionFile) => {
        const config = { name, sessionDir: "/sessions/coder", resume: true } as MemberProcessConfig;
        return resumeSessionFile ? { ...config, resumeSessionFile } : config;
      }),
    createMember,
    queryState,
    syncManifestStarted,
    notifyTl,
    cancelWait,
    redispatch,
    onWoken,
    now: () => options.nowValue?.value ?? NOW,
    budgetMs: options.budgetMs ?? 20_000,
  };

  return {
    deps,
    registry,
    opsStates,
    handle,
    configs,
    created: [],
    handleRef,
    startCalls: 0,
    createMember,
    queryState,
    syncManifestStarted,
    notifyTl,
    cancelWait,
    redispatch,
    onWoken,
    session,
  };
}

describe("member-wake — 单飞与前置判定", () => {
  it("running → alreadyRunning，不启动、不发通知", async () => {
    const h = makeHarness();
    h.handleRef.current = makeHandle({ initialStatus: "running" });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toEqual({ ok: true, alreadyRunning: true });
    expect(h.createMember).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled();
  });

  it("dead（用户停止/崩溃）→ not-released，保持既有拒绝语义（不启动）", async () => {
    const h = makeHarness({ released: false });
    h.handleRef.current = makeHandle({ stopSetsStopped: true });
    h.handle.getState = vi.fn(() => ({
      name: "coder",
      pid: null,
      status: "stopped" as const,
    }));
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe("not-released");
    expect(h.createMember).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled(); // 无待发消息 → 不打扰 TL
  });

  it("连续唤醒失败 ≥2 → 拒绝唤醒（不再自动重试），无待发消息时不通知", async () => {
    const h = makeHarness();
    h.registry.noteWakeFailure("coder");
    h.registry.noteWakeFailure("coder");
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe("wake-failures-exhausted");
    expect(h.createMember).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled();
  });

  it("并发 3 次只启动一次（单飞复用同一 promise）", async () => {
    let releaseStart: (() => void) | undefined;
    const handle = makeHandle({
      start: () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        }),
    });
    const h = makeHarness({ handle });
    const service = createMemberWakeService(h.deps);

    const calls = [service.ensureAwake("coder"), service.ensureAwake("coder"), service.ensureAwake("coder")];
    // 让微任务链推进到 start() 挂起
    await Promise.resolve();
    await Promise.resolve();
    releaseStart!();
    const results = await Promise.all(calls);

    expect(h.createMember).toHaveBeenCalledTimes(1);
    expect(handle.start).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it("释放中 → 等释放结果；释放成功才唤醒，释放失败则拒绝", async () => {
    const h = makeHarness();
    // 释放进行中：休眠标记要等释放结算后才写入 → 先清标记再开始释放。
    h.registry.clearReleased("coder");
    h.registry.beginRelease("coder");
    const service = createMemberWakeService(h.deps);

    const pending = service.ensureAwake("coder");
    await Promise.resolve();
    expect(h.createMember).not.toHaveBeenCalled();

    // 释放失败 → 拒绝
    h.registry.finishRelease("coder", { released: false, reason: "crashed-during-release" });
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe("release-failed");
    expect(h.createMember).not.toHaveBeenCalled();
  });

  it("释放中且释放成功 → 继续唤醒", async () => {
    const h = makeHarness();
    h.registry.clearReleased("coder");
    h.registry.beginRelease("coder");
    const service = createMemberWakeService(h.deps);

    const pending = service.ensureAwake("coder");
    await Promise.resolve();
    h.registry.noteReleased("coder", { sessionFile: makeSessionFile(), messageCount: 3, at: NOW });
    h.registry.finishRelease("coder", { released: true });
    const outcome = await pending;

    expect(outcome.ok).toBe(true);
    expect(h.createMember).toHaveBeenCalledTimes(1);
  });
});

describe("member-wake — 成功路径", () => {
  it("重建配置并续接：--session 文件透传配置、working→idle、pid 写回清单、清休眠标记", async () => {
    const h = makeHarness();
    const recorded = h.registry.sessionFile("coder");
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toEqual({ ok: true, resume: "session", contextLoss: false });
    // 配置重建带 resumeSessionFile（member-process 用它走 --session）
    expect(recorded).toBeDefined();
    expect(h.configs[0]).toMatchObject({ name: "coder", resumeSessionFile: recorded });
    // 状态最终 idle（working → task_completed）
    expect(h.opsStates.get("coder")).toBe("idle");
    // 清单写回 pid
    expect(h.syncManifestStarted).toHaveBeenCalledWith("coder", 4321);
    // 休眠标记清除 + 失败计数清零 + 空闲计时从此刻开始
    expect(h.registry.isReleased("coder", h.handle)).toBe(false);
    expect(h.registry.wakeFailures("coder")).toBe(0);
    expect(h.registry.idleSince("coder")).toBe(NOW);
    // 成功路径零 TL 消息
    expect(h.notifyTl).not.toHaveBeenCalled();
    expect(h.onWoken).toHaveBeenCalledWith("coder");
  });

  it("没有记录的会话文件（已丢失）→ 回退 --continue/全新，仍成功", async () => {
    const h = makeHarness({ sessionFile: join(tmpRoot, "does-not-exist.jsonl") });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(true);
    expect(h.configs[0].resumeSessionFile).toBeUndefined();
  });

  it("续接校验：会话文件不一致 → contextLoss=true + 一条通知（仍算成功）", async () => {
    const h = makeHarness({ queryState: async () => normalProbe({ sessionFile: "/sessions/other.jsonl" }) });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(true);
    expect(outcome.contextLoss).toBe(true);
    expect(h.notifyTl).toHaveBeenCalledTimes(1);
    expect(String(h.notifyTl.mock.calls[0][0])).toContain("未能续接");
  });

  it("续接校验：消息条数低于休眠前 → contextLoss=true", async () => {
    const h = makeHarness({ messageCount: 50, queryState: async () => normalProbe({ messageCount: 3 }) });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: true, contextLoss: true });
  });

  it("待发队列在唤醒完成后按 FIFO 重放（不在唤醒内部重放）", async () => {
    const h = makeHarness();
    const service = createMemberWakeService(h.deps);
    const first = makeMessage({ id: "a", correlationId: "corr-a" });
    const second = makeMessage({ id: "b" });

    // 唤醒在飞期间到达两条消息
    expect(service.interceptDispatch("coder", first)).toBe(true);
    expect(service.interceptDispatch("coder", second)).toBe(true);

    await vi.waitFor(() => expect(h.redispatch).toHaveBeenCalledTimes(2));
    expect(h.redispatch.mock.calls.map((c: any[]) => c[1].id)).toEqual(["a", "b"]);
    // 重放的 to 必须是具体接收者（广播原样重放会再广播给所有人）
    expect(h.redispatch.mock.calls.every((c: any[]) => c[1].to === "coder")).toBe(true);
    // 成功后不再有额外唤醒
    expect(h.createMember).toHaveBeenCalledTimes(1);
  });
});

describe("member-wake — 失败路径（可见、可重试、不丢消息）", () => {
  it("创建失败 → 失败结果 + 恰一条通知 + 待发消息结算 + 计数递增 + 状态回滚", async () => {
    const h = makeHarness({
      createMember: () => {
        throw new Error("duplicate");
      },
    });
    const service = createMemberWakeService(h.deps);
    h.registry.enqueue("coder", "coder", makeMessage({ correlationId: "corr-1" }));
    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe("create-failed");
    expect(h.registry.wakeFailures("coder")).toBeGreaterThanOrEqual(1);
    expect(h.opsStates.get("coder")).not.toBe("working");
    expect(h.registry.isReleased("coder")).toBe(true); // 保持休眠，下次可重试
    // 等待链结算为未送达 + 恰一条通知
    expect(h.cancelWait).toHaveBeenCalledWith("coder", "corr-1", expect.any(String));
    expect(h.notifyTl).toHaveBeenCalledTimes(1);
  });

  it("启动被拒绝 → 失败 + 停掉新句柄 + 通知", async () => {
    const handle = makeHandle({
      start: async () => {
        throw new Error("spawn failed");
      },
    });
    const h = makeHarness({ handle });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: false, reason: "start-failed" });
    expect(handle.stop).toHaveBeenCalled();
    expect(h.notifyTl).toHaveBeenCalledTimes(1);
    expect(h.registry.isReleased("coder")).toBe(true);
  });

  it("启动超时（20s 预算）→ 失败；迟到的进程被立即停掉，不再残留常驻进程", async () => {
    let resolveStart: (() => void) | undefined;
    const handle = makeHandle({
      start: () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    });
    const h = makeHarness({ handle, budgetMs: 50 });
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");
    expect(outcome).toMatchObject({ ok: false, reason: "start-timeout" });
    expect(handle.stop).not.toHaveBeenCalled(); // 此时进程还没起来

    // 迟到的成功：start 最终 resolve → 立即停掉
    resolveStart!();
    await vi.waitFor(() => expect(handle.stop).toHaveBeenCalledTimes(1));
    expect(h.notifyTl).toHaveBeenCalledTimes(1);
  });

  it("就绪探测失败（get_state 无响应）→ 失败 + 停掉新进程 + 不发任何消息", async () => {
    const h = makeHarness({ queryState: async () => null });
    const service = createMemberWakeService(h.deps);
    const queued = makeMessage({ correlationId: "corr-x" });
    service.interceptDispatch("coder", queued);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: false, reason: "probe-failed" });
    expect(h.handle.stop).toHaveBeenCalled();
    expect(h.redispatch).not.toHaveBeenCalled();
    expect(h.cancelWait).toHaveBeenCalledWith("coder", "corr-x", expect.any(String));
    expect(h.opsStates.get("coder")).not.toBe("working");
  });

  it("失败一次后仍可重试；成功清空失败计数", async () => {
    let fail = true;
    const handle = makeHandle({
      start: async () => {
        if (fail) throw new Error("boom");
      },
    });
    const h = makeHarness({ handle });
    const service = createMemberWakeService(h.deps);

    expect((await service.ensureAwake("coder")).ok).toBe(false);
    expect(h.registry.wakeFailures("coder")).toBe(1);
    fail = false;
    expect((await service.ensureAwake("coder")).ok).toBe(true);
    expect(h.registry.wakeFailures("coder")).toBe(0);
  });
});

describe("member-wake — 耗尽态的人工恢复（审查 M1）", () => {
  it("连续失败 2 次后自动路径拒绝，但 manual=true 仍可唤醒，成功后清零计数", async () => {
    let fail = true;
    const handle = makeHandle({
      start: async () => {
        if (fail) throw new Error("temporary failure");
      },
    });
    const h = makeHarness({ handle });
    const service = createMemberWakeService(h.deps);

    expect((await service.ensureAwake("coder")).ok).toBe(false);
    expect((await service.ensureAwake("coder")).ok).toBe(false);
    expect(h.registry.wakeFailures("coder")).toBe(2);

    // 自动路径：拒绝，且文案必须给出人工恢复的明路
    const auto = await service.ensureAwake("coder");
    expect(auto.reason).toBe("wake-failures-exhausted");
    expect(auto.message).toContain("start_member");
    expect(auto.message).toContain("fresh: true");
    expect(auto.message).toContain("stop_member");
    expect(h.createMember).toHaveBeenCalledTimes(2);

    // 人工路径：不受暂停限制（否则唯一的人工恢复入口被自己堵死）
    fail = false;
    const manual = await service.ensureAwake("coder", { manual: true });
    expect(manual.ok).toBe(true);
    expect(h.createMember).toHaveBeenCalledTimes(3);
    expect(h.registry.wakeFailures("coder")).toBe(0);
    expect(h.registry.isReleased("coder", handle)).toBe(false);
  });

  it("失败通知冷却：同一成员 60s 内只发一条，合并过的次数并入下一条（S2）", async () => {
    const nowValue = { value: NOW };
    const handle = makeHandle({
      start: async () => {
        throw new Error("down");
      },
    });
    const h = makeHarness({ handle, nowValue });
    const service = createMemberWakeService(h.deps);

    await service.ensureAwake("coder");
    expect(h.notifyTl).toHaveBeenCalledTimes(1);
    // 冷却窗口内的第二次失败：不刷屏
    nowValue.value += 10_000;
    await service.ensureAwake("coder");
    expect(h.notifyTl).toHaveBeenCalledTimes(1);

    // 超过冷却后再失败：发一条并合并计数（manual 绕过耗尽守卫，仍是一次真实失败）
    nowValue.value += 60_000;
    await service.ensureAwake("coder", { manual: true });
    expect(h.notifyTl).toHaveBeenCalledTimes(2);
    expect(String(h.notifyTl.mock.calls[1][0])).toContain("已合并");
  });
});

describe("member-wake — 迟到成功回收与收养账本（审查 M2）", () => {
  it("已被收养的进程不得被迟到回收停掉（否则消息落进将死进程）", async () => {
    let resolveStart: (() => void) | undefined;
    const handle = makeHandle({
      start: () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    });
    const h = makeHarness({ handle, budgetMs: 50 });
    const service = createMemberWakeService(h.deps);

    const timedOut = await service.ensureAwake("coder");
    expect(timedOut.reason).toBe("start-timeout");

    // 进程随后就绪（start promise 尚未 settle 时，句柄已报 running —— 真实路径
    // 里由 RPC ready 触发），另一条路径观察到 running 并收养它。
    h.handle.getState = vi.fn(() => ({ name: "coder", pid: 999, status: "running" as const }));
    const adopted = await service.ensureAwake("coder");
    expect(adopted).toMatchObject({ ok: true, alreadyRunning: true });

    resolveStart!();
    await new Promise((r) => setTimeout(r, 20));

    expect(handle.stop).not.toHaveBeenCalled();
  });

  it("收养时完成全部收尾：休眠标记/失败计数/空闲计时/清单 pid/操作状态", async () => {
    const h = makeHarness();
    h.opsStates.set("coder", "stopped");
    h.registry.noteWakeFailure("coder");
    h.handle.getState = vi.fn(() => ({ name: "coder", pid: 777, status: "running" as const }));
    const service = createMemberWakeService(h.deps);

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: true, alreadyRunning: true });
    expect(h.createMember).not.toHaveBeenCalled();
    expect(h.registry.isReleased("coder", h.handle)).toBe(false);
    expect(h.registry.wakeFailures("coder")).toBe(0);
    expect(h.registry.idleSince("coder")).toBe(NOW);
    expect(h.syncManifestStarted).toHaveBeenCalledWith("coder", 777);
    expect(h.opsStates.get("coder")).toBe("idle");
    expect(h.notifyTl).not.toHaveBeenCalled(); // 收养不是失败
  });

  it("无人收养的迟到进程仍会被停掉（原有回收不被削弱）", async () => {
    let resolveStart: (() => void) | undefined;
    const handle = makeHandle({
      start: () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    });
    const h = makeHarness({ handle, budgetMs: 50 });
    const service = createMemberWakeService(h.deps);

    await service.ensureAwake("coder");
    resolveStart!();
    await vi.waitFor(() => expect(handle.stop).toHaveBeenCalledTimes(1));
  });
});

describe("member-wake — 提交顺序（审查 S3）", () => {
  it("唤醒提交时同步重放 outbox；提交后到达的消息不再入队（不成为孤儿）", async () => {
    const order: string[] = [];
    const h = makeHarness();
    let service: ReturnType<typeof createMemberWakeService>;
    h.deps.redispatch = vi.fn((_receiver: string, message: TeamMessage) => {
      order.push(`replay:${message.id}`);
    });
    h.deps.onWoken = vi.fn(() => {
      // onWoken 在完成收尾之后、飞行结算之前触发：此时已提交（进程 running +
      // 休眠标记已清），新消息必须走直发而不是重新入队。
      const queued = service.interceptDispatch("coder", makeMessage({ id: "late" }));
      order.push(`intercept-late:${queued}`);
    });
    service = createMemberWakeService(h.deps);
    h.registry.enqueue("coder", "coder", makeMessage({ id: "a" }));

    const outcome = await service.ensureAwake("coder");

    expect(outcome.ok).toBe(true);
    // 积压消息先重放，提交后到达的消息不被入队（由调用方直接派发）
    expect(order).toEqual(["replay:a", "intercept-late:false"]);
    expect(h.registry.outboxSize("coder")).toBe(0);
  });
});

describe("member-wake — 会话结束与迟到回收", () => {
  it("会话在启动前结束 → 拒绝且不创建进程", async () => {
    const h = makeHarness();
    const service = createMemberWakeService(h.deps);
    h.session.active = false;

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: false, reason: "session-ended" });
    expect(h.createMember).not.toHaveBeenCalled();
  });

  it("会话在启动后结束（探测前）→ 停掉新进程，不留孤儿", async () => {
    const h = makeHarness();
    const service = createMemberWakeService(h.deps);
    h.handle.start = vi.fn(async () => {
      h.session.active = false;
    });

    const outcome = await service.ensureAwake("coder");

    expect(outcome).toMatchObject({ ok: false, reason: "session-ended" });
    expect(h.handle.stop).toHaveBeenCalled();
    expect(h.redispatch).not.toHaveBeenCalled();
  });

  it("clearAll() 中止在飞唤醒：探测回来发现 epoch 变化 → 停掉进程", async () => {
    let releaseProbe: ((p: RuntimeProbe | null) => void) | undefined;
    const h = makeHarness({
      queryState: () =>
        new Promise<RuntimeProbe | null>((resolve) => {
          releaseProbe = resolve;
        }),
    });
    const service = createMemberWakeService(h.deps);

    const pending = service.ensureAwake("coder");
    await vi.waitFor(() => expect(releaseProbe).toBeDefined());
    service.clearAll();
    releaseProbe!(normalProbe());
    const outcome = await pending;

    expect(outcome).toMatchObject({ ok: false, reason: "session-ended" });
    expect(h.handle.stop).toHaveBeenCalled();
  });
});

describe("member-wake — 多目标并发（广播场景，验收 6）", () => {
  it("三个休眠目标各自入队一次并并行唤醒；唤醒挂起时派发到运行中成员不被阻塞", async () => {
    const registry = createMemberSleepRegistry();
    const opsStates = new Map<string, MemberOperationalState>([
      ["a", "stopped"],
      ["b", "stopped"],
      ["d", "stopped"],
      ["c", "idle"],
    ]);
    const stoppedHandle = (_name: string) => makeHandle({ start: () => new Promise<void>(() => {}) });
    const handles = new Map<string, MemberProcessHandle>([
      ["a", stoppedHandle("a")],
      ["b", stoppedHandle("b")],
      ["d", stoppedHandle("d")],
      ["c", makeHandle({ initialStatus: "running" })],
    ]);
    registry.noteReleased("a", { at: NOW });
    registry.noteReleased("b", { at: NOW });
    registry.noteReleased("d", { at: NOW });
    const ensureAwake = vi.fn();
    const deps: MemberWakeDeps = {
      getSession: () => ({ active: true, sessionId: "s1" }),
      registry,
      getHandle: (name) => handles.get(name),
      memberOpsStates: opsStates,
      buildConfig: (name) => ({ name, sessionDir: "/sessions" }) as MemberProcessConfig,
      createMember: (config) => {
        // 唤醒创建的新句柄同样挂起在 start（模拟慢启动）
        const handle = makeHandle({ start: () => new Promise<void>(() => {}) });
        handles.set(config.name, handle);
        return handle;
      },
      queryState: async () => normalProbe(),
      syncManifestStarted: vi.fn(),
      notifyTl: vi.fn(),
      cancelWait: vi.fn(),
      redispatch: vi.fn(),
    };
    const service = createMemberWakeService(deps);
    const realEnsureAwake = service.ensureAwake.bind(service);
    ensureAwake.mockImplementation(realEnsureAwake);
    const { createSendToMember } = await import("../channel/event-handler");
    const send = createSendToMember({
      pi: { sendMessage: vi.fn() } as any,
      memberOpsStates: opsStates,
      memberHandles: handles,
      lastPendingCorrId: new Map(),
      responseWaiter: { waitForResponse: vi.fn(), resolveIfWaiting: vi.fn(), cancelAll: vi.fn(), cancelByCorrId: vi.fn(), clearCorrelation: vi.fn() } as any,
      getAutoCompact: () => ({ enabled: false, thresholdPercent: undefined, thresholdTokens: undefined, timeoutMinutes: 1, percentIsDefaultFallback: false }),
      sleep: service,
    });

    // 广播拆成逐目标派发（router 的真实行为）
    send("a", makeMessage({ to: "all" }));
    send("b", makeMessage({ to: "all" }));
    send("d", makeMessage({ to: "all" }));

    // 三个目标各入队一份（to 已改写），尚未派发；每个目标各自触发一次唤醒
    expect(registry.outboxSize("a")).toBe(1);
    expect(registry.outboxSize("b")).toBe(1);
    expect(registry.outboxSize("d")).toBe(1);
    expect(handles.get("a")!.sendCommand).not.toHaveBeenCalled();

    // 唤醒挂起期间，派发到运行中成员照常完成（同一消息队列不被阻塞）
    send("c", makeMessage({ to: "c", id: "for-c" }));
    expect(handles.get("c")!.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "prompt" })
    );
  });
});

describe("member-wake — 发送层拦截与生命周期", () => {
  it("interceptDispatch：running / dead 返回 false（交回原路径），released 接管", async () => {
    const h = makeHarness();
    const service = createMemberWakeService(h.deps);
    const running = makeHandle({ initialStatus: "running" });
    h.handleRef.current = running;
    expect(service.interceptDispatch("coder", makeMessage())).toBe(false);

    h.handleRef.current = makeHandle({ stopSetsStopped: true });
    h.handle.getState = vi.fn(() => ({
      name: "coder",
      pid: null,
      status: "stopped" as const,
    }));
    h.registry.clearReleased("coder");
    expect(service.interceptDispatch("coder", makeMessage())).toBe(false);

    h.registry.noteReleased("coder", { at: NOW });
    expect(service.interceptDispatch("coder", makeMessage())).toBe(true);
  });

  it("process_exit 时静默结算待发消息（不产生第二条失败通知）", async () => {
    const h = makeHarness();
    const service = createMemberWakeService(h.deps);
    h.registry.enqueue("coder", "coder", makeMessage({ correlationId: "corr-9" }));

    service.onMemberEvent("coder", { type: "process_exit", exitCode: 1 });
    service.onMemberEvent("coder", { type: "message_end" }); // 非生命周期事件：不结算

    expect(h.cancelWait).toHaveBeenCalledTimes(1);
    expect(h.cancelWait).toHaveBeenCalledWith("coder", "corr-9", expect.any(String));
    expect(h.notifyTl).not.toHaveBeenCalled();
    expect(h.registry.outboxSize("coder")).toBe(0);
  });
});
