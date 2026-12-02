/**
 * Idle-release wiring (决策 #53，阶段 1): the release scanner lifecycle must
 * follow the team session, and leaving the session must clear every trace
 * (sleep registry, stale corrIds) so the next session starts clean.
 *
 * The scanner and registry are mocked here: this file asserts the WIRING
 * (start/stop/clear order and the injected dependencies), not the release
 * algorithm (covered by idle-release.test.ts / member-sleep.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockContext } from "./test/fixtures/mock-extension-api";
import { DEFAULT_SETTINGS } from "./settings/settings";
import { resolveIdleRelease } from "./settings/resolve-idle-release";

const h = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(),
  runOnce: vi.fn(),
  clearAll: vi.fn(),
  clearSessionFiles: vi.fn(),
  deps: [] as any[],
  wakeEnsureAwake: vi.fn(async (_name: string, _options?: { manual?: boolean }) => ({ ok: true })),
  disposition: vi.fn((_name: string) => "running" as string),
  inspectorDeps: [] as any[],
  wakeIntercept: vi.fn(() => false),
  wakeOnMemberEvent: vi.fn(),
  wakeClearAll: vi.fn(),
  wakeDeps: [] as any[],
}));

vi.mock("./process/member-wake", () => ({
  createMemberWakeService: (deps: any) => {
    h.wakeDeps.push(deps);
    return {
      ensureAwake: h.wakeEnsureAwake,
      interceptDispatch: h.wakeIntercept,
      onMemberEvent: h.wakeOnMemberEvent,
      clearAll: h.wakeClearAll,
    };
  },
}));

vi.mock("./process/idle-release", () => ({
  createIdleReleaseService: (deps: any) => {
    h.deps.push(deps);
    return { start: h.start, stop: h.stop, runOnce: h.runOnce };
  },
}));

vi.mock("./process/member-sleep", () => ({
  createMemberSleepRegistry: () => ({
    disposition: (name: string) => h.disposition(name),
    isReleased: () => false,
    stampIdle: () => {},
    clearIdle: () => {},
    idleSince: () => undefined,
    beginRelease: () => true,
    finishRelease: () => {},
    releasePromise: () => undefined,
    noteReleased: () => {},
    clearReleased: () => {},
    sessionFile: () => undefined,
    messageCountAtRelease: () => undefined,
    releasedAt: () => undefined,
    clearSessionFiles: h.clearSessionFiles,
    singleFlightWake: async () => ({ ok: true }),
    wakeFailures: () => 0,
    noteWakeFailure: () => {},
    noteWakeSuccess: () => {},
    enqueue: () => true,
    drainOutbox: () => [],
    outboxSize: () => 0,
    clearAll: h.clearAll,
  }),
}));

vi.mock("./process/member-process", () => ({
  createMemberProcess: vi.fn(),
  hasSessionFiles: () => false,
}));

vi.mock("./ui/member-inspector", () => ({
  openMemberInspector: (_ctx: any, deps: any) => {
    h.inspectorDeps.push(deps);
    return { isOpen: () => true, close: vi.fn(), markDirty: vi.fn(), onMemberEvent: vi.fn() };
  },
}));

vi.mock("./ui/team-mode-editor", () => ({
  isBashModeText: () => false,
  TeamModeEditor: class {
    setTeamMode = vi.fn();
  },
}));

describe("idle-release wiring (阶段 1)", () => {
  let root: string;
  let pi: any;
  let command: (args: string, ctx: any) => Promise<void>;

  const handler = (name: string) =>
    pi.on.mock.calls.find(([event]: any[]) => event === name)![1];

  beforeEach(async () => {
    vi.resetModules();
    h.start.mockClear();
    h.stop.mockClear();
    h.runOnce.mockClear();
    h.clearAll.mockClear();
    h.clearSessionFiles.mockClear();
    h.wakeClearAll.mockClear();
    h.wakeEnsureAwake.mockClear();
    h.disposition.mockReset();
    h.disposition.mockReturnValue("running");
    h.inspectorDeps.length = 0;
    h.wakeDeps.length = 0;
    h.deps.length = 0;
    delete process.env.TEAM_ROLE;
    root = mkdtempSync(join(tmpdir(), "idle-release-wiring-"));
    process.env.TOP_NOTCH_TEAM_ROOT = root;

    const tools: any[] = [];
    pi = {
      registerShortcut: vi.fn(),
      registerCommand: vi.fn(),
      registerEntryRenderer: vi.fn(),
      registerTool: vi.fn((def: any) => tools.push(def)),
      on: vi.fn(),
      getAllTools: () => tools,
      getActiveTools: () => tools.map((def) => def.name),
      setActiveTools: vi.fn(),
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
      appendEntry: vi.fn(),
    };

    const extension = await import("../index");
    extension.default(pi);
    command = pi.registerCommand.mock.calls.find(([name]: any[]) => name === "team")![1].handler;
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(root, { recursive: true, force: true });
  });

  it("构造时注入释放判定所需的全部只读依赖（缺一个就永远不释放）", () => {
    expect(h.deps).toHaveLength(1);
    const deps = h.deps[0];
    for (const key of [
      "getSession",
      "getSettings",
      "getHandle",
      "memberOpsStates",
      "lastPendingCorrId",
      "coalescer",
      "autoCompact",
      "tlWaitGate",
      "registry",
      "probe",
      "notifyTl",
      "notifyUser",
      "markManifestReleased",
      "onReleased",
    ]) {
      expect(deps[key], `missing dep: ${key}`).toBeDefined();
    }
    // 权威探测走 member-session 的真实实现（函数形态）
    expect(typeof deps.probe).toBe("function");
  });

  it("阶段 3：默认开启 + 30 分钟；生产接线不带测试后门", () => {
    const deps = h.deps[0];
    // 测试专用解析注入已随闸门打开移除；生产只走真实 resolver。
    expect(deps.resolveSettings).toBeUndefined();
    expect(resolveIdleRelease(structuredClone(DEFAULT_SETTINGS))).toEqual({
      enabled: true,
      idleMinutes: 30,
    });
    // 关闭即完全回到升级前行为（扫描器空转，见阶段 1 用例）
    expect(
      resolveIdleRelease({
        ...structuredClone(DEFAULT_SETTINGS),
        idleRelease: { enabled: false, idleMinutes: 30 },
      }).enabled
    ).toBe(false);
  });

  it("会话开始启动扫描器，并先清掉上一会话的休眠登记", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);

    expect(h.clearAll).toHaveBeenCalled();
    expect(h.start).toHaveBeenCalledTimes(1);
    // 先清残留、再启动（顺序：上一会话的状态不得参与本会话）
    const clearedAt = h.clearAll.mock.invocationCallOrder[0]!;
    const startedAt = h.start.mock.invocationCallOrder[0]!;
    expect(clearedAt).toBeLessThan(startedAt);
  });

  it("/team stop 停扫描器并清登记（teardown 最开头就停，早于停成员）", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);
    h.stop.mockClear();
    h.clearAll.mockClear();

    await command("stop", ctx);

    expect(h.stop).toHaveBeenCalled();
    expect(h.clearAll).toHaveBeenCalled();
  });

  it("session_shutdown 停扫描器（/reload、/new、/resume）", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);
    h.stop.mockClear();

    handler("session_shutdown")({ type: "session_shutdown", reason: "reload" });

    expect(h.stop).toHaveBeenCalled();
  });

  it("唤醒服务注入：配置重建/创建入口/探测/清单/通知/结算/重放 全部接线", () => {
    expect(h.wakeDeps).toHaveLength(1);
    const deps = h.wakeDeps[0];
    for (const key of [
      "getSession",
      "registry",
      "getHandle",
      "memberOpsStates",
      "buildConfig",
      "createMember",
      "queryState",
      "syncManifestStarted",
      "notifyTl",
      "cancelWait",
      "redispatch",
    ]) {
      expect(deps[key], `missing wake dep: ${key}`).toBeDefined();
    }
    // 重放必须把 to 改写成具体接收者（广播原样重放会再广播给所有人）
    expect(typeof deps.redispatch).toBe("function");
  });

  it("会话开始与结束都会中止在飞唤醒（epoch guard），/team stop 也走同一路径", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);
    expect(h.wakeClearAll).toHaveBeenCalled();

    h.wakeClearAll.mockClear();
    await command("stop", ctx);
    expect(h.wakeClearAll).toHaveBeenCalled();
  });

  it("session_shutdown 同样中止在飞唤醒", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);
    h.wakeClearAll.mockClear();

    handler("session_shutdown")({ type: "session_shutdown", reason: "reload" });

    expect(h.wakeClearAll).toHaveBeenCalled();
  });

  it("工具层适配器透传 {manual:true}（M1 回归：两端各自测了、中间不能漏传）", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);

    // 成员处于休眠 → start_member 走人工唤醒分支
    h.disposition.mockReturnValue("released");
    const startMember = pi.registerTool.mock.calls
      .map(([def]: any[]) => def)
      .find((def: any) => def.name === "start_member");
    expect(startMember).toBeDefined();

    const result = await startMember.execute("call-1", { name: "coder" });

    // 适配器必须把第二个参数原样交给服务；丢掉它 → 耗尽后 start_member 又被守卫拒绝
    expect(h.wakeEnsureAwake).toHaveBeenCalledWith("coder", { manual: true });
    expect(result.content[0].text).toContain("已唤醒");
  });

  it("浮窗适配器同样透传 options（不成为第二处漏点）", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);

    // 触发 alt+t 打开浮窗 → 捕获 index 传入的 deps
    const shortcut = pi.registerShortcut.mock.calls.find(
      ([key]: any[]) => key === "alt+t"
    )![1];
    await shortcut.handler(ctx);
    expect(h.inspectorDeps).toHaveLength(1);

    await h.inspectorDeps[0].ensureAwake("coder", { manual: true });
    expect(h.wakeEnsureAwake).toHaveBeenCalledWith("coder", { manual: true });
  });

  it("团队改名清空缓存的成员会话文件路径（搬目录后旧路径失效）", async () => {
    const ctx = createMockContext();
    handler("session_start")({ type: "session_start", reason: "new" }, ctx);
    await command("dynamic", ctx);

    // set_team_name 在动态 bootstrap 中注册（模式工具族）；此处驱动真实改名事务。
    const setTeamName = pi.registerTool.mock.calls
      .map(([def]: any[]) => def)
      .find((def: any) => def.name === "set_team_name");
    expect(setTeamName).toBeDefined();
    h.clearSessionFiles.mockClear();

    const result = await setTeamName.execute("call-1", { name: "renamed-idle" });

    expect(result.details.ok).toBe(true);
    expect(h.clearSessionFiles).toHaveBeenCalledTimes(1);
  });
});
