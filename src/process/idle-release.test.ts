import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createIdleReleaseService, type IdleReleaseDeps } from "./idle-release";
import { createMemberSleepRegistry, type MemberSleepRegistry } from "./member-sleep";
import type { MemberProcessHandle, StopOutcome } from "./member-process";
import type { RuntimeProbe } from "./member-session";
import type { MemberOperationalState } from "../session/context";
import {
  DEFAULT_SETTINGS,
  getSettingsPath,
  loadSettings,
  type TeamSettings,
} from "../settings/settings";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import {
  loadEffectiveSettings,
  resetSessionSettingsState,
  setSessionSetting,
} from "../settings/session-settings";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = 1_000_000_000;
const IDLE_MINUTES = 30;

function makeHandle(options: {
  status?: "running" | "stopped" | "error";
  stop?: () => Promise<StopOutcome>;
} = {}): MemberProcessHandle {
  // 镜像生产行为：stop() 先把句柄状态写成 stopped，再等退出事件（§4.3）。
  let status = options.status ?? "running";
  const stopImpl = options.stop ?? (async () => normalExit());
  return {
    name: "coder",
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(async () => {
      status = "stopped";
      return stopImpl();
    }),
    getState: vi.fn(() => ({ name: "coder", pid: 123, status })),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn(),
  } as unknown as MemberProcessHandle;
}

function normalExit(overrides: Partial<StopOutcome> = {}): StopOutcome {
  return { exited: true, exitCode: 0, exitSignal: "SIGTERM", escalated: false, ...overrides };
}

function makeProbe(overrides: Partial<RuntimeProbe> = {}): RuntimeProbe {
  return {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 12,
    sessionFile: "/sessions/coder.jsonl",
    ...overrides,
  };
}

function enabledSettings(idleMinutes = IDLE_MINUTES): TeamSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    idleRelease: { enabled: true, idleMinutes },
  };
}

interface Harness {
  deps: IdleReleaseDeps;
  registry: MemberSleepRegistry;
  handle: MemberProcessHandle;
  opsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  probe: ReturnType<typeof vi.fn>;
  notifyTl: ReturnType<typeof vi.fn>;
  notifyUser: ReturnType<typeof vi.fn>;
  markManifestReleased: ReturnType<typeof vi.fn>;
  onReleased: ReturnType<typeof vi.fn>;
  coalescerHas: ReturnType<typeof vi.fn>;
  pendingCount: ReturnType<typeof vi.fn>;
  hasInFlight: ReturnType<typeof vi.fn>;
  isWaitActive: ReturnType<typeof vi.fn>;
}

function makeHarness(overrides: Partial<IdleReleaseDeps> = {}, idleMs = IDLE_MINUTES * 60_000): Harness {
  const registry = overrides.registry ?? createMemberSleepRegistry();
  const handle = makeHandle();
  const opsStates = new Map<string, MemberOperationalState>([["coder", "idle"]]);
  const lastPendingCorrId = new Map<string, string>();
  const probe = (overrides.probe as ReturnType<typeof vi.fn>) ?? vi.fn(async () => makeProbe());
  const notifyTl = vi.fn();
  const notifyUser = vi.fn();
  const markManifestReleased = vi.fn();
  const onReleased = vi.fn();
  const coalescerHas = vi.fn(() => false);
  const pendingCount = vi.fn(() => 0);
  const hasInFlight = vi.fn(() => false);
  const isWaitActive = vi.fn(() => false);

  registry.stampIdle("coder", NOW - idleMs);

  const deps: IdleReleaseDeps = {
    now: () => NOW,
    getSession: () => ({ active: true, sessionId: "s1", members: ["coder"] }),
    getSettings: () => enabledSettings(),
    getHandle: (name) => (name === "coder" ? handle : undefined),
    memberOpsStates: opsStates,
    lastPendingCorrId,
    coalescer: { has: coalescerHas },
    autoCompact: { hasInFlightCompaction: hasInFlight, pendingCount },
    tlWaitGate: { isWaitActive },
    registry,
    probe,
    notifyTl,
    notifyUser,
    markManifestReleased,
    onReleased,
    ...overrides,
  };

  return {
    deps,
    registry,
    handle,
    opsStates,
    lastPendingCorrId,
    probe,
    notifyTl,
    notifyUser,
    markManifestReleased,
    onReleased,
    coalescerHas,
    pendingCount,
    hasInFlight,
    isWaitActive,
  };
}

describe("idle-release — 设置读取失败的两种方向（阶段 3 返工）", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "idle-release-settings-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("settings.yaml 损坏 → 读不到配置 → 不释放（零探测/零 stop），并 warn 一次", async () => {
    writeFileSync(getSettingsPath(root), "idleRelease: [broken: {", "utf-8");
    const h = makeHarness({ getSettings: () => loadSettings(root) });

    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    expect(result).toEqual({ released: [], skipped: [] });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.handle.stop).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("settings.yaml 缺失 → 「尚未配置」→ 默认开启 + 30 分钟 → 照常释放", async () => {
    const h = makeHarness({ getSettings: () => loadSettings(root) });

    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    expect(result.released).toEqual(["coder"]);
  });

  it("settings.yaml 写入后又被删除 → 走「缺文件」分支，不误判为损坏（零告警）", async () => {
    writeFileSync(getSettingsPath(root), "idleRelease:\n  enabled: true\n  idleMinutes: 30\n", "utf-8");
    expect(loadSettings(root).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
    unlinkSync(getSettingsPath(root));
    // 删除后是「缺文件」→ 默认开启（不是读取失败）
    expect(loadSettings(root).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("idle-release — 会话内临时设置 overlay 与损坏文件（§38.10 契约）", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "idle-release-overlay-"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    resetSessionSettingsState();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionSettingsState();
    rmSync(root, { recursive: true, force: true });
  });

  it("磁盘文件损坏（→ 关闭）+ 会话内显式 enabled:true → 按用户意图释放", async () => {
    writeFileSync(getSettingsPath(root), "idleRelease: [broken: {", "utf-8");
    setSessionSetting("idleRelease", { enabled: true });
    const h = makeHarness({ getSettings: () => loadEffectiveSettings(root) });

    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    // 用户刚表达的意图优先于「读不到配置时的保守猜测」
    expect(loadEffectiveSettings(root).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
    expect(result.released).toEqual(["coder"]);
  });

  it("磁盘文件损坏 + 无 overlay → 仍然不释放（overlay 是唯一例外）", async () => {
    writeFileSync(getSettingsPath(root), "idleRelease: [broken: {", "utf-8");
    const h = makeHarness({ getSettings: () => loadEffectiveSettings(root) });

    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    expect(result).toEqual({ released: [], skipped: [] });
    expect(h.handle.stop).not.toHaveBeenCalled();
  });
});

describe("idle-release — 判定矩阵（任一条件不满足 → 不释放）", () => {
  it("全满足 → 释放（停进程一次、标记休眠、清单清 pid、刷新显示）", async () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);

    const result = await service.runOnce(NOW);

    expect(result.released).toEqual(["coder"]);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
    expect(h.registry.isReleased("coder", h.handle)).toBe(true);
    expect(h.registry.sessionFile("coder")).toBe("/sessions/coder.jsonl");
    expect(h.registry.messageCountAtRelease("coder")).toBe(12);
    expect(h.registry.releasedAt("coder")).toBe(NOW);
    expect(h.markManifestReleased).toHaveBeenCalledWith("coder");
    expect(h.onReleased).toHaveBeenCalledWith("coder");
    expect(h.notifyTl).not.toHaveBeenCalled(); // 成功路径零 TL 消息
  });

  it("开关关闭 → 零探测、零 stop、零消息、零清单写入", async () => {
    const h = makeHarness({ getSettings: () => enableOff() });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    expect(result).toEqual({ released: [], skipped: [] });
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.handle.stop).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled();
    expect(h.notifyUser).not.toHaveBeenCalled();
    expect(h.markManifestReleased).not.toHaveBeenCalled();
  });

  it("设置读取抛错 → 不释放（保守方向）", async () => {
    const h = makeHarness({
      getSettings: () => {
        throw new Error("boom");
      },
    });
    expect((await createIdleReleaseService(h.deps).runOnce(NOW)).released).toEqual([]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("会话不活跃 / 名册为空 → 跳过", async () => {
    const inactive = makeHarness({ getSession: () => ({ active: false, members: ["coder"] }) });
    expect((await createIdleReleaseService(inactive.deps).runOnce(NOW)).released).toEqual([]);
    expect(inactive.handle.stop).not.toHaveBeenCalled();

    const empty = makeHarness({ getSession: () => ({ active: true, sessionId: "s1", members: [] }) });
    expect((await createIdleReleaseService(empty.deps).runOnce(NOW)).released).toEqual([]);
    expect(empty.handle.stop).not.toHaveBeenCalled();
  });

  it("成员不在名册 / 无句柄 → 跳过", async () => {
    const notInRoster = makeHarness({
      getSession: () => ({ active: true, sessionId: "s1", members: ["other"] }),
    });
    expect((await createIdleReleaseService(notInRoster.deps).runOnce(NOW)).released).toEqual([]);
    expect(notInRoster.handle.stop).not.toHaveBeenCalled();

    const noHandle = makeHarness({ getHandle: () => undefined });
    const result = await createIdleReleaseService(noHandle.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "no-handle" }]);
    expect(noHandle.handle.stop).not.toHaveBeenCalled();
  });

  it("句柄不在运行（已停止/崩溃）→ 跳过（不唤醒、不重复 stop）", async () => {
    const h = makeHarness({ getHandle: () => makeHandle({ status: "stopped" }) });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.released).toEqual([]);
    expect(result.skipped[0].reason).toBe("not-running");
  });

  it("操作状态非 idle（working/compacting/crashed/stopped）→ 跳过", async () => {
    for (const state of ["working", "compacting", "crashed", "stopped"] as const) {
      const h = makeHarness();
      h.opsStates.set("coder", state);
      const result = await createIdleReleaseService(h.deps).runOnce(NOW);
      expect(result.skipped).toEqual([{ name: "coder", reason: "not-idle" }]);
      expect(h.handle.stop).not.toHaveBeenCalled();
    }
  });

  it("有未闭合 corrId → 跳过", async () => {
    const h = makeHarness();
    h.lastPendingCorrId.set("coder", "corr-1");
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "pending-response" }]);
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("合并桶非空 → 跳过", async () => {
    const h = makeHarness();
    h.coalescerHas.mockReturnValue(true);
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "coalescing-pending" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("压缩积压非空 / 压缩在飞 → 跳过", async () => {
    const withBacklog = makeHarness();
    withBacklog.pendingCount.mockReturnValue(2);
    expect((await createIdleReleaseService(withBacklog.deps).runOnce(NOW)).skipped).toEqual([
      { name: "coder", reason: "compaction-pending" },
    ]);
    expect(withBacklog.handle.stop).not.toHaveBeenCalled();

    const inFlight = makeHarness();
    inFlight.hasInFlight.mockReturnValue(true);
    expect((await createIdleReleaseService(inFlight.deps).runOnce(NOW)).skipped).toEqual([
      { name: "coder", reason: "compaction-in-flight" },
    ]);
    expect(inFlight.handle.stop).not.toHaveBeenCalled();
  });

  it("等待在飞（team_send_and_wait）→ 跳过", async () => {
    const h = makeHarness();
    h.isWaitActive.mockReturnValue(true);
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "wait-in-flight" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("连续唤醒失败 ≥2 → 跳过（不再自动休眠它）", async () => {
    const h = makeHarness();
    h.registry.noteWakeFailure("coder");
    h.registry.noteWakeFailure("coder");
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "wake-failures-exhausted" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("阈值边界：阈值差 1ms 不释放，达到阈值释放", async () => {
    const below = makeHarness({}, IDLE_MINUTES * 60_000 - 1);
    expect((await createIdleReleaseService(below.deps).runOnce(NOW)).released).toEqual([]);
    expect(below.handle.stop).not.toHaveBeenCalled();

    const at = makeHarness({}, IDLE_MINUTES * 60_000);
    expect((await createIdleReleaseService(at.deps).runOnce(NOW)).released).toEqual(["coder"]);
  });

  it("依赖未接线（合并/压缩/等待门无法确认）→ 不释放", async () => {
    for (const key of ["coalescer", "autoCompact", "tlWaitGate"] as const) {
      const h = makeHarness({ [key]: undefined } as Partial<IdleReleaseDeps>);
      const result = await createIdleReleaseService(h.deps).runOnce(NOW);
      expect(result.released).toEqual([]);
      expect(h.handle.stop).not.toHaveBeenCalled();
    }
  });
});

function enableOff(): TeamSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), idleRelease: { enabled: false, idleMinutes: 30 } };
}

describe("idle-release — 事件驱动的空闲计时（阶段 2 前置修正）", () => {
  const THRESHOLD_MS = IDLE_MINUTES * 60_000;

  it("回归：空闲已超阈值 → 短任务（agent_start…agent_end）→ 下一次扫描不得释放", async () => {
    const h = makeHarness();
    // 起点已超阈值（休眠前状态）
    expect(h.registry.idleSince("coder")).toBe(NOW - THRESHOLD_MS);
    const service = createIdleReleaseService(h.deps);

    // 短任务发生在两次扫描之间：事件驱动计时必须把它清零并重新盖章
    service.onMemberEvent("coder", { type: "agent_start" });
    service.onMemberEvent("coder", { type: "agent_end" });

    const result = await service.runOnce(NOW);
    expect(result.released).toEqual([]);
    expect(result.skipped).toEqual([{ name: "coder", reason: "idle-below-threshold" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("只靠扫描盖章的旧行为会释放（负例：事件缺失时由扫描兜底计时）", async () => {
    // 事件钩子未触发时，扫描仍会把「首次观察到的 idle」盖章为当前时刻；
    // 这里验证兜底路径存在（否则没有任何事件的最小装配永不计时）。
    const h = makeHarness();
    h.registry.clearIdle("coder");
    const service = createIdleReleaseService(h.deps);
    const first = await service.runOnce(NOW);
    expect(first.released).toEqual([]);
    expect(h.registry.idleSince("coder")).toBe(NOW);
    // 一个阈值后再扫描 → 可释放（证明扫描兜底会推进计时）
    const later = await service.runOnce(NOW + THRESHOLD_MS);
    expect(later.released).toEqual(["coder"]);
  });

  it("其它成员事件（tool/message/compaction）清零空闲起点", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);
    for (const type of [
      "agent_start",
      "message_start",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "compaction_start",
      "compaction_end",
      "process_exit",
      "process_error",
    ]) {
      h.registry.stampIdle("coder", NOW - THRESHOLD_MS);
      service.onMemberEvent("coder", { type });
      expect(h.registry.idleSince("coder"), type).toBeUndefined();
    }
  });

  it("非活动事件（RPC 响应 / 周期 extension_ui_request / 未知类型）不清零空闲计时", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);
    const before = h.registry.idleSince("coder");
    const noisy: Array<any> = [
      { type: "response", command: "get_session_stats", success: true, id: "req-1" },
      { type: "response", command: "get_state", success: true, id: "req-2" },
      { type: "response", command: "get_messages", success: true, id: "req-3" },
      { type: "extension_ui_request", id: "ui-1" },
      { type: "extension_error", error: "boom" },
      { type: "some_future_event" },
    ];
    for (const event of noisy) {
      service.onMemberEvent("coder", event);
      expect(h.registry.idleSince("coder"), event.type).toBe(before);
    }
  });

  it("agent_settled 也是「回合结束」盖章信号（无起点时盖章，不往后推）", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);
    h.registry.clearIdle("coder");
    service.onMemberEvent("coder", { type: "agent_settled" });
    expect(h.registry.idleSince("coder")).toBe(NOW);
    service.onMemberEvent("coder", { type: "agent_settled" });
    expect(h.registry.idleSince("coder")).toBe(NOW);
  });

  it("回归：状态栏周期轮询 + 扫描不能再把空闲计时永久重置（阈值必须能到达）", async () => {
    // 复现缺陷：widget 每 15–30 秒发一次 get_session_stats，响应事件进入
    // onMemberEvent；若把响应当活动清零，扫描每次盖的新章立刻被清，
    // now - since 永远小于阈值 → 永不释放。
    const h = makeHarness({ getSettings: () => enabledSettings(1) });
    h.registry.clearIdle("coder");
    const service = createIdleReleaseService(h.deps);

    service.onMemberEvent("coder", { type: "agent_end" }); // 回合结束：t=NOW 盖章
    expect(h.registry.idleSince("coder")).toBe(NOW);

    for (const dt of [15_000, 30_000, 45_000, 59_000]) {
      service.onMemberEvent("coder", {
        type: "response",
        command: "get_session_stats",
        success: true,
        id: `req-${dt}`,
      });
      expect(h.registry.idleSince("coder"), `t+${dt}`).toBe(NOW);
    }

    const result = await service.runOnce(NOW + 61_000);
    expect(result.released).toEqual(["coder"]);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
  });

  it("回归：周期 extension_ui_request（实测约 2s）+ 状态栏轮询不得让计时永远重置", async () => {
    // 真实成员 pi 在每个回合结束后会持续发 extension_ui_request（全局扩展状态查询），
    // 且 agent_end 后紧跟 agent_settled；旧实现两者都会清零，阈值永远达不到。
    const h = makeHarness({ getSettings: () => enabledSettings(1) });
    h.registry.clearIdle("coder");
    const service = createIdleReleaseService(h.deps);

    service.onMemberEvent("coder", { type: "agent_end" }); // t=NOW
    service.onMemberEvent("coder", { type: "agent_settled" }); // t=NOW（不重置）
    expect(h.registry.idleSince("coder")).toBe(NOW);

    for (let t = 2; t < 60; t += 2) {
      service.onMemberEvent("coder", { type: "extension_ui_request", id: `ui-${t}` });
      if (t % 15 === 0) {
        service.onMemberEvent("coder", {
          type: "response",
          command: "get_session_stats",
          success: true,
          id: `stats-${t}`,
        });
      }
    }
    expect(h.registry.idleSince("coder")).toBe(NOW);

    const result = await service.runOnce(NOW + 61_000);
    expect(result.released).toEqual(["coder"]);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
  });

  it("重复 agent_end 不重置已经开始的计时（不把空闲起点往后推）", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);
    const before = h.registry.idleSince("coder");
    service.onMemberEvent("coder", { type: "agent_end" });
    expect(h.registry.idleSince("coder")).toBe(before);
  });

  it("空事件/非对象 → no-op（事件流里的噪声不打断计时）", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(h.deps);
    service.onMemberEvent("coder", undefined);
    service.onMemberEvent("coder", null);
    service.onMemberEvent("coder", "agent_end");
    expect(h.registry.idleSince("coder")).toBe(NOW - THRESHOLD_MS);
  });
});

describe("idle-release — 权威探测矩阵（任何不确定 → 不释放）", () => {
  it("探测失败（null）→ 跳过，下一轮再试", async () => {
    const h = makeHarness({ probe: vi.fn(async () => null) });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "probe-failed" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("探测抛错 → 按探测失败处理（不抛出）", async () => {
    const h = makeHarness({
      probe: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "probe-failed" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("isStreaming=true（回合在跑）→ 不释放", async () => {
    const h = makeHarness({ probe: vi.fn(async () => makeProbe({ isStreaming: true })) });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "probe-streaming" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("isCompacting=true → 不释放", async () => {
    const h = makeHarness({ probe: vi.fn(async () => makeProbe({ isCompacting: true })) });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "probe-compacting" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("pendingMessageCount>0（排队中的提示）→ 不释放", async () => {
    const h = makeHarness({ probe: vi.fn(async () => makeProbe({ pendingMessageCount: 1 })) });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "probe-pending-messages" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("pendingMessageCount 字段缺失 → 不释放 + 提示一次（每会话）", async () => {
    const h = makeHarness({
      probe: vi.fn(async () => makeProbe({ pendingMessageCount: undefined })),
      getSession: () => ({ active: true, sessionId: "s1", members: ["coder"] }),
    });
    const service = createIdleReleaseService(h.deps);
    await service.runOnce(NOW);
    await service.runOnce(NOW);
    expect(h.notifyUser).toHaveBeenCalledTimes(1);
    expect(String(h.notifyUser.mock.calls[0][0])).toContain("无法确认");
    expect(h.handle.stop).not.toHaveBeenCalled();
  });

  it("新会话再次遇到字段缺失 → 重新提示一次", async () => {
    let sessionId = "s1";
    const h = makeHarness({
      probe: vi.fn(async () => makeProbe({ pendingMessageCount: undefined })),
      getSession: () => ({ active: true, sessionId, members: ["coder"] }),
    });
    const service = createIdleReleaseService(h.deps);
    await service.runOnce(NOW);
    sessionId = "s2";
    await service.runOnce(NOW);
    expect(h.notifyUser).toHaveBeenCalledTimes(2);
  });

  it("探测后复检：期间变 working / 出现 corrId / 开始压缩 → 不 stop", async () => {
    const scenarios: Array<(h: Harness) => void> = [
      (h) => h.opsStates.set("coder", "working"),
      (h) => h.opsStates.set("coder", "compacting"),
      (h) => h.lastPendingCorrId.set("coder", "corr-x"),
      (h) => h.coalescerHas.mockReturnValue(true),
      (h) => h.hasInFlight.mockReturnValue(true),
      (h) => h.pendingCount.mockReturnValue(1),
      (h) => h.isWaitActive.mockReturnValue(true),
    ];
    for (const mutate of scenarios) {
      const h = makeHarness();
      h.deps.probe = vi.fn(async () => {
        mutate(h);
        return makeProbe();
      });
      const result = await createIdleReleaseService(h.deps).runOnce(NOW);
      expect(result.skipped).toEqual([{ name: "coder", reason: "not-idle-anymore" }]);
      expect(h.handle.stop).not.toHaveBeenCalled();
    }
  });

  it("探测期间会话结束 → 放弃（不 stop、不标记）", async () => {
    let active = true;
    const h = makeHarness();
    h.deps.getSession = () => ({ active, sessionId: "s1", members: ["coder"] });
    h.deps.probe = vi.fn(async () => {
      active = false;
      return makeProbe();
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "session-ended" }]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });
});

describe("idle-release — 释放执行与退出确认", () => {
  it("stop 只调用一次；正常退出 → 标记休眠", async () => {
    const h = makeHarness();
    await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
    expect(h.registry.isReleased("coder", h.handle)).toBe(true);
    expect(h.notifyTl).not.toHaveBeenCalled();
  });

  it("exited=false（SIGKILL 后仍未见退出事件）→ 不标记休眠、不写清单、不发 TL 通知", async () => {
    const h = makeHarness({
      getHandle: () =>
        makeHandle({
          stop: async () =>
            normalExit({ exited: false, exitCode: null, exitSignal: null, escalated: true }),
        }),
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "exit-unconfirmed" }]);
    expect(h.registry.isReleased("coder")).toBe(false);
    expect(h.markManifestReleased).not.toHaveBeenCalled();
    expect(h.onReleased).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled();
  });

  it("S1：「本来就没了」（exited=true 且无退出信息、未升级）不当作崩溃，不发通知", async () => {
    const h = makeHarness({
      getHandle: () =>
        makeHandle({
          stop: async () =>
            normalExit({ exited: true, exitCode: null, exitSignal: null, escalated: false }),
        }),
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);

    expect(result.skipped).toEqual([{ name: "coder", reason: "exit-unconfirmed" }]);
    expect(h.notifyTl).not.toHaveBeenCalled();
    expect(h.registry.isReleased("coder")).toBe(false);
  });

  it("stop 抛错 → 按退出未确认处理（不标记休眠）", async () => {
    const h = makeHarness({
      getHandle: () =>
        makeHandle({
          stop: async () => {
            throw new Error("kill failed");
          },
        }),
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "exit-unconfirmed" }]);
    expect(h.registry.isReleased("coder")).toBe(false);
  });

  it("已观察到退出但退出方式异常（非 0/143、非本次信号）→ 不标记休眠 + 一条 TL 通知", async () => {
    for (const abnormal of [
      { exitCode: 1, exitSignal: null },
      { exitCode: 3, exitSignal: null },
      { exitCode: null, exitSignal: "SIGSEGV" },
      { exitCode: 137, exitSignal: null },
    ]) {
      const h = makeHarness({
        getHandle: () => makeHandle({ stop: async () => normalExit(abnormal) }),
      });
      const result = await createIdleReleaseService(h.deps).runOnce(NOW);
      expect(result.skipped).toEqual([{ name: "coder", reason: "crashed-during-release" }]);
      expect(h.registry.isReleased("coder")).toBe(false);
      expect(h.notifyTl).toHaveBeenCalledTimes(1);
      expect(String(h.notifyTl.mock.calls[0][0])).toContain("异常退出");
      expect(h.markManifestReleased).not.toHaveBeenCalled();
    }
  });

  it("SIGTERM/SIGKILL 收尾与退出码 143 视为正常休眠", async () => {
    for (const normal of [
      { exitCode: 0, exitSignal: null },
      { exitCode: null, exitSignal: "SIGTERM" },
      { exitCode: null, exitSignal: "SIGKILL" },
      { exitCode: 143, exitSignal: null },
    ]) {
      const h = makeHarness({
        getHandle: () => makeHandle({ stop: async () => normalExit(normal) }),
      });
      const result = await createIdleReleaseService(h.deps).runOnce(NOW);
      expect(result.released).toEqual(["coder"]);
      expect(h.notifyTl).not.toHaveBeenCalled();
    }
  });

  it("释放中会话结束（stop 期间）→ 不标记休眠（防跨会话残留）", async () => {
    let sessionActive = true;
    const registry = createMemberSleepRegistry();
    registry.stampIdle("coder", NOW - IDLE_MINUTES * 60_000);
    const h = makeHarness({
      registry,
      getSession: () => ({ active: sessionActive, sessionId: "s1", members: ["coder"] }),
      getHandle: () =>
        makeHandle({
          stop: async () => {
            sessionActive = false;
            return normalExit();
          },
        }),
    });
    const result = await createIdleReleaseService(h.deps).runOnce(NOW);
    expect(result.skipped).toEqual([{ name: "coder", reason: "session-ended" }]);
    expect(registry.isReleased("coder")).toBe(false);
  });

  it("首次休眠给一次用户提示（多成员只提示一次；新会话重新提示）", async () => {
    let names = ["coder", "writer"];
    const registry = createMemberSleepRegistry();
    const now = NOW;
    registry.stampIdle("coder", now - IDLE_MINUTES * 60_000);
    registry.stampIdle("writer", now - IDLE_MINUTES * 60_000);
    const opsStates = new Map<string, MemberOperationalState>([
      ["coder", "idle"],
      ["writer", "idle"],
    ]);
    const handles = new Map<string, MemberProcessHandle>([
      ["coder", makeHandle()],
      ["writer", makeHandle()],
    ]);
    const notifyUser = vi.fn();
    const deps: IdleReleaseDeps = {
      now: () => now,
      getSession: () => ({ active: true, sessionId: "s1", members: names }),
      getSettings: () => enabledSettings(),
      getHandle: (n) => handles.get(n),
      memberOpsStates: opsStates,
      lastPendingCorrId: new Map(),
      coalescer: { has: () => false },
      autoCompact: { hasInFlightCompaction: () => false, pendingCount: () => 0 },
      tlWaitGate: { isWaitActive: () => false },
      registry,
      probe: async () => makeProbe(),
      notifyTl: vi.fn(),
      notifyUser,
      markManifestReleased: vi.fn(),
      onReleased: vi.fn(),
    };
    const service = createIdleReleaseService(deps);
    const first = await service.runOnce(now);
    expect(first.released.sort()).toEqual(["coder", "writer"]);
    expect(notifyUser).toHaveBeenCalledTimes(1);

    // 新会话（成员重新标记 idle）→ 再次提示一次
    names = ["coder"];
    registry.clearAll();
    registry.stampIdle("coder", now - IDLE_MINUTES * 60_000);
    handles.set("coder", makeHandle());
    opsStates.set("coder", "idle");
    deps.getSession = () => ({ active: true, sessionId: "s2", members: names });
    await service.runOnce(now);
    expect(notifyUser).toHaveBeenCalledTimes(2);
  });
});

describe("idle-release — 扫描器生命周期", () => {
  let setIntervalMock: ReturnType<typeof vi.fn>;
  let clearIntervalMock: ReturnType<typeof vi.fn>;
  let unref: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    unref = vi.fn();
    setIntervalMock = vi.fn(() => ({ unref }));
    clearIntervalMock = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function withTimer(h: Harness): IdleReleaseDeps {
    return { ...h.deps, timer: { setInterval: setIntervalMock as any, clearInterval: clearIntervalMock as any } };
  }

  it("start 创建恰好一个定时器并 unref（不持有事件循环）；重复 start 幂等", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(withTimer(h));
    service.start();
    service.start();
    expect(setIntervalMock).toHaveBeenCalledTimes(1);
    expect(setIntervalMock.mock.calls[0][1]).toBe(60_000);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it("stop 清除定时器（幂等）", () => {
    const h = makeHarness();
    const service = createIdleReleaseService(withTimer(h));
    service.start();
    service.stop();
    service.stop();
    expect(clearIntervalMock).toHaveBeenCalledTimes(1);
  });

  it("关闭开关时定时器照样存在（空转），tick 不产生任何副作用", async () => {
    const h = makeHarness({ getSettings: () => enableOff() });
    const service = createIdleReleaseService(withTimer(h));
    service.start();
    expect(setIntervalMock).toHaveBeenCalledTimes(1);
    // 手动触发一次 tick（模拟 60 秒到点）
    const tick = setIntervalMock.mock.calls[0][0] as () => void;
    tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.handle.stop).not.toHaveBeenCalled();
    expect(h.notifyTl).not.toHaveBeenCalled();
    expect(h.notifyUser).not.toHaveBeenCalled();
  });

  it("会话中开启（关闭 → 开启）：下一次扫描立即生效，无需重启扫描器", async () => {
    let settings = enableOff();
    const h = makeHarness({ getSettings: () => settings });
    const service = createIdleReleaseService(withTimer(h));
    service.start();
    await service.runOnce(NOW);
    expect(h.handle.stop).not.toHaveBeenCalled();

    settings = enabledSettings();
    await service.runOnce(NOW);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
  });

  it("不重叠扫描：上一轮仍在探测时，第二次 runOnce 直接返回空结果", async () => {
    let releaseProbe: ((p: RuntimeProbe | null) => void) | undefined;
    const h = makeHarness({
      probe: vi.fn(
        () =>
          new Promise<RuntimeProbe | null>((resolve) => {
            releaseProbe = resolve;
          })
      ),
    });
    const service = createIdleReleaseService(h.deps);
    const first = service.runOnce(NOW);
    const second = await service.runOnce(NOW);
    expect(second).toEqual({ released: [], skipped: [] });
    releaseProbe!(makeProbe());
    await first;
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.handle.stop).toHaveBeenCalledTimes(1);
  });

  it("S2：时钟注入抛错不会让扫描永久卡死（下一轮仍能正常工作），也不产生未处理异常", async () => {
    let boom = true;
    const h = makeHarness();
    h.deps.now = () => {
      if (boom) throw new Error("clock exploded");
      return NOW;
    };
    const service = createIdleReleaseService(h.deps);

    await expect(service.runOnce()).resolves.toEqual({ released: [], skipped: [] });
    expect(h.handle.stop).not.toHaveBeenCalled();

    boom = false;
    // scanning 已复位：第二轮正常执行并释放
    const second = await service.runOnce();
    expect(second.released).toEqual(["coder"]);
  });

  it("stop() 中止在飞扫描的后续判定（探测回来发现会话已停用）", async () => {
    let releaseProbe: ((p: RuntimeProbe | null) => void) | undefined;
    const h = makeHarness({
      probe: vi.fn(
        () =>
          new Promise<RuntimeProbe | null>((resolve) => {
            releaseProbe = resolve;
          })
      ),
    });
    const service = createIdleReleaseService(h.deps);
    const scanning = service.runOnce(NOW);
    service.stop();
    releaseProbe!(makeProbe());
    const result = await scanning;
    expect(result.released).toEqual([]);
    expect(h.handle.stop).not.toHaveBeenCalled();
  });
});
