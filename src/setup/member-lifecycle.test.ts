import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { MemberProcessHandle, MemberProcessConfig } from "../process/member-process";
import type { MemberOperationalState } from "../session/context";
import type { TeamSessionState } from "../session/state";
import type { TeamDefinition } from "../team/definition";
import { DEFAULT_SETTINGS } from "../settings/settings";

// ── Mock the modules that member-lifecycle imports ──────────

const mockCreateMemberProcess = vi.fn();
// 可变桩（阶段 2）：fresh / 自动续接判定依赖「目录里有没有会话文件」，
// 需要逐用例切换（原来恒返回 false 的桩覆盖不到自动续接分支）。
const mockHasSessionFiles = vi.fn((_sessionDir: string) => false);
vi.mock("../process/member-process", () => ({
  createMemberProcess: (...args: any[]) => mockCreateMemberProcess(...args),
  hasSessionFiles: (sessionDir: string) => mockHasSessionFiles(sessionDir),
}));

// ── Test helpers ────────────────────────────────────────────

function createMockHandle(
  overrides?: Partial<MemberProcessHandle>
): MemberProcessHandle {
  return {
    name: "test-member",
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockReturnValue({
      name: "test-member",
      pid: 12345,
      status: "running",
    }),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn().mockResolvedValue({
      type: "response",
      command: "get_messages",
      data: { messages: [] },
    }),
    ...overrides,
  };
}

function createMockTeamDefinition(
  overrides?: Partial<TeamDefinition>
): TeamDefinition {
  return {
    name: "test-team",
    description: "A test team",
    members: [
      { name: "analyzer", label: "分析员", systemPrompt: "你是一个分析专家" },
      { name: "worker", label: "编码员", systemPrompt: "你是一个编码专家" },
      { name: "reviewer", label: "审查员", systemPrompt: "你是一个审查专家" },
    ],
    ...overrides,
  };
}

describe("buildMemberConfig", () => {
  let tmpDir: string;
  let session: TeamSessionState;
  const originalRoot = process.env.TOP_NOTCH_TEAM_ROOT;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "member-lifecycle-test-"));
    mkdirSync(join(tmpDir, "sessions", "test-team"), { recursive: true });
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    mockHasSessionFiles.mockImplementation(() => false);
    session = {
      active: true,
      teamDefinition: createMockTeamDefinition(),
      startedAt: Date.now(),
      sessionId: "abc123",
      sharedContextWritten: true,
      origin: "user",
    };
  });

  afterEach(async () => {
    // 隔离 overlay 状态，防止用例间泄漏（阶段 5：合并感知回退测试会写 overlay）
    const { resetSessionSettingsState } = await import("../settings/session-settings");
    resetSessionSettingsState();
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalRoot) {
      process.env.TOP_NOTCH_TEAM_ROOT = originalRoot;
    } else {
      delete process.env.TOP_NOTCH_TEAM_ROOT;
    }
  });

  async function loadModule() {
    return await import("./member-lifecycle");
  }

  it("should return null when no active session (teamDefinition is null)", async () => {
    const { buildMemberConfig } = await loadModule();
    session.teamDefinition = null;
    const result = buildMemberConfig("analyzer", session);
    expect(result).toBeNull();
  });

  it("should return null when member not found in team definition", async () => {
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("nonexistent", session);
    expect(result).toBeNull();
  });

  it("P3：settings.allowPeerMessaging=false → config.peerMessaging=\"tl-only\"并传给 spawn 配置", async () => {
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("worker", session, {
      settings: { ...structuredClone(DEFAULT_SETTINGS), allowPeerMessaging: false },
    });
    expect(result!.peerMessaging).toBe("tl-only");
  });

  it("P3：settings.allowPeerMessaging=true/缺失 → peerMessaging 字段不写入（allowed 缺省语义同构，与 model/thinking 先例一致）", async () => {
    const { buildMemberConfig } = await loadModule();
    const explicit = buildMemberConfig("worker", session, {
      settings: { ...structuredClone(DEFAULT_SETTINGS), allowPeerMessaging: true },
    });
    expect(explicit!.peerMessaging).toBeUndefined();
    // options.settings 缺省回退（loadEffectiveSettings 全局） → 默认允许
    const fallback = buildMemberConfig("worker", session);
    expect(fallback!.peerMessaging).toBeUndefined();
  });

  it("should return a valid MemberProcessConfig for a valid member", async () => {
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("worker", session);
    expect(result).not.toBeNull();
    expect(result!.name).toBe("worker");
    expect(result!.role).toBe("worker");
    expect(result!.roleLabel).toBe("编码员");
    expect(result!.teamName).toBe("test-team");
    expect(result!.teamMembers).toEqual(["analyzer", "worker", "reviewer"]);
    expect(result!.memberDescription).toBe("你是一个编码专家");
    expect(result!.memberExtensionPath).not.toContain("file://");
    expect(result!.memberExtensionPath).toContain("member.ts");
    // Verify session dir was created
    expect(existsSync(result!.sessionDir)).toBe(true);
  });

  it("should use default label (member name) when label is not set", async () => {
    const { buildMemberConfig } = await loadModule();
    session.teamDefinition!.members.push({
      name: "tester",
      systemPrompt: "你是一个测试专家",
    });
    const result = buildMemberConfig("tester", session);
    expect(result!.roleLabel).toBe("tester");
  });

  it("should construct correct session dir and shared context dir paths with sessionId", async () => {
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session);
    expect(result!.sessionDir).toBe(join(tmpDir, "sessions", "test-team", "abc123", "analyzer"));
    expect(result!.sharedContextPath).toBe(
      join(tmpDir, "sessions", "test-team", "abc123", ".shared-context.md")
    );
  });

  it("should fall back to flat path when sessionId is null", async () => {
    const { buildMemberConfig } = await loadModule();
    const sessionNoId = { ...session, sessionId: null };
    const result = buildMemberConfig("analyzer", sessionNoId);
    expect(result!.sessionDir).toBe(join(tmpDir, "sessions", "test-team", "analyzer"));
    expect(result!.sharedContextPath).toBe(
      join(tmpDir, "sessions", "test-team", ".shared-context.md")
    );
  });

  it("should include cwd in the config", async () => {
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session);
    expect(result!.cwd).toBe(process.cwd());
  });

  // ── 阶段 2（方案 §3.2.2 / D.2）：fresh 与续接判定 ──
  describe("fresh / 续接判定", () => {
    it("fresh: true + 目录有会话文件 → 配置不含 resume", async () => {
      mockHasSessionFiles.mockImplementation(() => true);
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session, { fresh: true });
      expect(result!.resume).toBeUndefined();
    });

    it("fresh 优先于强制续接：fresh: true + resume: true → 仍不含 resume", async () => {
      mockHasSessionFiles.mockImplementation(() => true);
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session, { fresh: true, resume: true });
      expect(result!.resume).toBeUndefined();
    });

    it("resume: false + 有文件 → 仍续接（既有「false ≡ 未指定」语义不变）", async () => {
      mockHasSessionFiles.mockImplementation(() => true);
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session, { resume: false });
      expect(result!.resume).toBe(true);
    });

    it("未传 fresh + 目录有文件 → 自动续接（既有分支，本阶段补上覆盖）", async () => {
      mockHasSessionFiles.mockImplementation(() => true);
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session);
      expect(result!.resume).toBe(true);
    });

    it("未传 fresh + 目录无文件 → 不续接（与今日逐字节一致）", async () => {
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session);
      expect(result!.resume).toBeUndefined();
    });

    it("/team resume 路径（resume: true，无 fresh）→ 强制续接，行为不变", async () => {
      mockHasSessionFiles.mockImplementation(() => false);
      const { buildMemberConfig } = await loadModule();
      const result = buildMemberConfig("worker", session, { resume: true });
      expect(result!.resume).toBe(true);
    });
  });

  it("should auto-create a shared context stub when the file is missing (no warning)", async () => {
    const { buildMemberConfig } = await loadModule();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = buildMemberConfig("analyzer", session);
      expect(result).not.toBeNull();
      // File is auto-created instead of merely warning
      expect(existsSync(result!.sharedContextPath!)).toBe(true);
      // No "Shared context file not found" warning should be emitted
      expect(
        warnSpy.mock.calls.some((args) =>
          args.some((a) => String(a).includes("Shared context file not found"))
        )
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("should not overwrite an existing shared context file", async () => {
    const { buildMemberConfig } = await loadModule();
    const dir = join(tmpDir, "sessions", "test-team", "abc123");
    mkdirSync(dir, { recursive: true });
    const ctxPath = join(dir, ".shared-context.md");
    const { writeFileSync, readFileSync } = await import("node:fs");
    writeFileSync(ctxPath, "# 已有内容", "utf-8");

    buildMemberConfig("analyzer", session);
    expect(readFileSync(ctxPath, "utf-8")).toBe("# 已有内容");
  });

  // ── 思考强度解析（memberThinkingLevel 设置 + 模型支持性检测）──

  async function writeThinkingSetting(level: string | undefined): Promise<void> {
    const { saveSettings } = await import("../settings/settings");
    const { DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), memberThinkingLevel: level as never },
      tmpDir
    );
  }

  it("passes thinking when the setting is set and the model supports the level", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingSetting("high");
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const lookups: string[] = [];
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: (ref) => {
        lookups.push(ref);
        return ["off", "low", "high"];
      },
    });
    expect(lookups).toEqual(["anthropic/claude-sonnet-4-5"]);
    expect(result!.thinking).toBe("high");
  });

  it("omits thinking when the model does NOT support the level (保持默认)", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingSetting("xhigh");
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
    });
    expect(result!.thinking).toBeUndefined();
    expect(result!.model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("omits thinking when the support lookup is unavailable (fail-open)", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingSetting("high");
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => undefined,
    });
    expect(result!.thinking).toBeUndefined();
  });

  // ── follow 模式（P2：tlThinkingLevel 快照注入 resolveMemberThinking）──

  async function writeThinkingObjectSetting(setting: {
    mode: "follow" | "fixed";
    level?: string;
  }): Promise<void> {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: setting as never,
      },
      tmpDir
    );
  }

  it("follow + TL 级别 + 模型支持 → spawn 使用 TL 级别（跟随成功）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "follow" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      tlThinkingLevel: "high",
      lookupSupportedThinkingLevels: () => ["off", "low", "high"],
    });
    expect(result!.thinking).toBe("high");
  });

  it("follow + TL 级别 + 模型不支持 → 无 flag（fail-open 不 clamp）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "follow" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      tlThinkingLevel: "xhigh",
      lookupSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
    });
    expect(result!.thinking).toBeUndefined();
  });

  it("follow + TL 级别未知 → 无 flag（fail-open，spawn 早期竞态）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "follow" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => ["off", "low", "high"],
    });
    expect(result!.thinking).toBeUndefined();
  });

  it("follow + 支持集未知 → 无 flag（fail-open）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "follow" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      tlThinkingLevel: "high",
      lookupSupportedThinkingLevels: () => undefined,
    });
    expect(result!.thinking).toBeUndefined();
  });

  it("follow + 非法 TL 级别字符串 → 无 flag（fail-open）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "follow" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      tlThinkingLevel: "ultra",
      lookupSupportedThinkingLevels: () => ["off", "low", "high"],
    });
    expect(result!.thinking).toBeUndefined();
  });

  it("fixed 不受 tlThinkingLevel 影响（固定级别优先）", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingObjectSetting({ mode: "fixed", level: "high" });
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const result = buildMemberConfig("analyzer", session, {
      tlThinkingLevel: "low",
      lookupSupportedThinkingLevels: () => ["off", "low", "high"],
    });
    expect(result!.thinking).toBe("high");
  });

  it("omits thinking when no setting is configured (lookup never consulted)", async () => {
    const { buildMemberConfig } = await loadModule();
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    let called = false;
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => {
        called = true;
        return ["off", "high"];
      },
    });
    expect(called).toBe(false);
    expect(result!.thinking).toBeUndefined();
  });

  it("omits thinking when no model override resolves (nothing to check)", async () => {
    const { buildMemberConfig } = await loadModule();
    await writeThinkingSetting("high");
    // team defaults.model 未设置且无 global fixed（默认 follow 且无 tlCurrentModel）
    let called = false;
    const result = buildMemberConfig("analyzer", session, {
      tlCurrentModel: undefined,
      lookupSupportedThinkingLevels: () => {
        called = true;
        return ["off", "high"];
      },
    });
    expect(result!.model).toBeUndefined();
    expect(called).toBe(false);
    expect(result!.thinking).toBeUndefined();
  });
});

describe("createAndRegisterMember", () => {
  let mockHandle: MemberProcessHandle;
  let eventHandler: ((event: any) => void) | null;
  let memberOpsStates: Map<string, MemberOperationalState>;
  let messageQueue: {
    enqueue: ReturnType<typeof vi.fn>;
  };
  let responseWaiter: {
    resolveIfWaiting: ReturnType<typeof vi.fn>;
  };
  let lastPendingCorrId: Map<string, string>;
  let recentlyProcessedMessages: Map<string, number>;
  let pi: { sendMessage: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    eventHandler = null;
    mockHandle = createMockHandle({
      onEvent: vi.fn((handler) => {
        eventHandler = handler;
      }),
    });
    mockCreateMemberProcess.mockReturnValue(mockHandle);

    memberOpsStates = new Map();
    messageQueue = { enqueue: vi.fn() };
    responseWaiter = { resolveIfWaiting: vi.fn().mockReturnValue(false) };
    lastPendingCorrId = new Map();
    recentlyProcessedMessages = new Map();
    pi = { sendMessage: vi.fn() };
  });

  async function loadModule() {
    return await import("./member-lifecycle");
  }

  it("should create a member process and register it", async () => {
    const { createAndRegisterMember } = await loadModule();
    const config: MemberProcessConfig = {
      name: "worker",
      role: "worker",
      roleLabel: "编码员",
      teamName: "test-team",
      teamMembers: ["analyzer", "worker", "reviewer"],
      memberDescription: "你是一个编码专家",
      sessionDir: "/fake/sessions/test-team/worker",
      memberExtensionPath: "/path/to/member.ts",
      cwd: "/fake/project",
    };
    const deps = {
      pi: pi as any,
      memberOpsStates,
      messageQueue,
      responseWaiter,
      lastPendingCorrId,
      recentlyProcessedMessages,
    };

    const handle = createAndRegisterMember(pi as any, config, deps as any);

    expect(mockCreateMemberProcess).toHaveBeenCalledWith(
      config,
      expect.any(Function)
    );
    expect(handle).toBe(mockHandle);
    expect(memberOpsStates.get("worker")).toBe("idle");
  });

  it("should add handle to processManager when provided", async () => {
    const { createAndRegisterMember } = await loadModule();
    const manager = { addHandle: vi.fn() };
    const config: MemberProcessConfig = {
      name: "worker",
      role: "worker",
      roleLabel: "编码员",
      teamName: "test-team",
      teamMembers: [],
      memberDescription: "",
      sessionDir: "/fake/sessions/test-team/worker",
      memberExtensionPath: "/path/to/member.ts",
      cwd: "/fake/project",
    };
    const deps = {
      pi: pi as any,
      memberOpsStates,
      messageQueue,
      responseWaiter,
      lastPendingCorrId,
      recentlyProcessedMessages,
      processManager: manager as any,
    };

    createAndRegisterMember(pi as any, config, deps as any);
    expect(manager.addHandle).toHaveBeenCalledWith(mockHandle);
  });

  it("should register an event handler on the handle", async () => {
    const { createAndRegisterMember } = await loadModule();
    const config: MemberProcessConfig = {
      name: "worker",
      role: "worker",
      roleLabel: "编码员",
      teamName: "test-team",
      teamMembers: [],
      memberDescription: "",
      sessionDir: "/fake/sessions/test-team/worker",
      memberExtensionPath: "/path/to/member.ts",
      cwd: "/fake/project",
    };
    const deps = {
      pi: pi as any,
      memberOpsStates,
      messageQueue,
      responseWaiter,
      lastPendingCorrId,
      recentlyProcessedMessages,
    };

    createAndRegisterMember(pi as any, config, deps as any);
    expect(mockHandle.onEvent).toHaveBeenCalledWith(expect.any(Function));
    // 未注入观察者时只挂主处理器（既有注册顺序/数量不变）。
    expect(mockHandle.onEvent).toHaveBeenCalledTimes(1);
  });

  it("阶段 2：onMemberRawEvent 在主处理器之后追加运行生命周期观察者（喂事件 → 跟踪器状态变化）", async () => {
    const { createAndRegisterMember } = await loadModule();
    const { createMemberRunTracker } = await import("../channel/member-run-tracker");
    const tracker = createMemberRunTracker();

    // 捕获全部注册的处理器（主处理器 + 观察者）。
    const handlers: Array<(event: any) => void> = [];
    mockCreateMemberProcess.mockReturnValue(
      createMockHandle({
        onEvent: vi.fn((handler: (event: any) => void) => {
          handlers.push(handler);
        }),
      })
    );

    const config: MemberProcessConfig = {
      name: "worker",
      role: "worker",
      roleLabel: "编码员",
      teamName: "test-team",
      teamMembers: [],
      memberDescription: "",
      sessionDir: "/fake/sessions/test-team/worker",
      memberExtensionPath: "/path/to/member.ts",
      cwd: "/fake/project",
    };
    const deps = {
      pi: pi as any,
      memberOpsStates,
      messageQueue,
      responseWaiter,
      lastPendingCorrId,
      recentlyProcessedMessages,
      onMemberRawEvent: (name: string, event: any) => tracker.onEvent(name, event),
    };

    createAndRegisterMember(pi as any, config, deps as any);

    // 主处理器在前、观察者在后。
    expect(handlers).toHaveLength(2);
    expect(tracker.isQuiescent("worker")).toBe(true);

    handlers[1]({ type: "agent_start" });
    expect(tracker.isQuiescent("worker")).toBe(false);

    // 回束结束后的阈值压缩仍算已停，settle 也恢复已停。
    handlers[1]({ type: "agent_end" });
    handlers[1]({ type: "compaction_start", reason: "threshold" });
    expect(tracker.isQuiescent("worker")).toBe(true);
    handlers[1]({ type: "agent_settled" });
    expect(tracker.isQuiescent("worker")).toBe(true);
  });

  // ── 阶段 1（方案 §3.1.2 第二层 / 不变式 E7）：结构性重复启动守卫 ──
  // 置在函数最顶部，必须早于「把成员操作状态重置为 idle」——那个写入发生在
  // 注册句柄之前，挡在后面的话被拒绝的调用已经把运行中成员的状态改成了 idle。
  describe("结构性重复启动守卫", () => {
    function makeConfig(): MemberProcessConfig {
      return {
        name: "worker",
        role: "worker",
        roleLabel: "编码员",
        teamName: "test-team",
        teamMembers: [],
        memberDescription: "",
        sessionDir: "/fake/sessions/test-team/worker",
        memberExtensionPath: "/path/to/member.ts",
        cwd: "/fake/project",
      };
    }

    it("同名句柄仍在运行 → 抛错，且操作状态未被改写、句柄未被注册、进程未被创建", async () => {
      const { createAndRegisterMember } = await loadModule();
      mockCreateMemberProcess.mockClear();
      const running = createMockHandle({
        getState: vi.fn().mockReturnValue({ name: "worker", pid: 999, status: "running" }),
      });
      const manager = { addHandle: vi.fn() };
      memberOpsStates.set("worker", "working");
      const deps = {
        pi: pi as any,
        memberOpsStates,
        messageQueue,
        responseWaiter,
        lastPendingCorrId,
        recentlyProcessedMessages,
        processManager: manager as any,
        memberHandles: new Map([["worker", running]]),
      };

      expect(() => createAndRegisterMember(pi as any, makeConfig(), deps as any)).toThrow(
        /已在运行/
      );

      // 门控依赖的操作状态必须保持原样（不能被重置成 idle 提前放行）
      expect(memberOpsStates.get("worker")).toBe("working");
      expect(manager.addHandle).not.toHaveBeenCalled();
      expect(mockHandle.onEvent).not.toHaveBeenCalled();
      expect(mockCreateMemberProcess).not.toHaveBeenCalled();
    });

    it("同名句柄正在停止中（stopped + PID 非空）→ 抛错", async () => {
      const { createAndRegisterMember } = await loadModule();
      mockCreateMemberProcess.mockClear();
      const stopping = createMockHandle({
        getState: vi.fn().mockReturnValue({ name: "worker", pid: 999, status: "stopped" }),
      });
      const deps = {
        pi: pi as any,
        memberOpsStates,
        messageQueue,
        responseWaiter,
        lastPendingCorrId,
        recentlyProcessedMessages,
        memberHandles: new Map([["worker", stopping]]),
      };

      expect(() => createAndRegisterMember(pi as any, makeConfig(), deps as any)).toThrow(
        /正在停止中/
      );
      expect(mockCreateMemberProcess).not.toHaveBeenCalled();
    });

    it("同名句柄已停止（stopped + PID 空）→ 放行（崩溃/主动停止后的既有恢复路径）", async () => {
      const { createAndRegisterMember } = await loadModule();
      mockCreateMemberProcess.mockClear();
      const stopped = createMockHandle({
        getState: vi.fn().mockReturnValue({ name: "worker", pid: null, status: "stopped" }),
      });
      const deps = {
        pi: pi as any,
        memberOpsStates,
        messageQueue,
        responseWaiter,
        lastPendingCorrId,
        recentlyProcessedMessages,
        memberHandles: new Map([["worker", stopped]]),
      };

      const handle = createAndRegisterMember(pi as any, makeConfig(), deps as any);

      expect(handle).toBe(mockHandle);
      expect(memberOpsStates.get("worker")).toBe("idle");
    });

    it("未接线 memberHandles（最小装配）→ fail-open 不阻断", async () => {
      const { createAndRegisterMember } = await loadModule();
      const deps = {
        pi: pi as any,
        memberOpsStates,
        messageQueue,
        responseWaiter,
        lastPendingCorrId,
        recentlyProcessedMessages,
      };

      expect(() => createAndRegisterMember(pi as any, makeConfig(), deps as any)).not.toThrow();
    });
  });

  describe("event handling", () => {
    let config: MemberProcessConfig;

    beforeEach(async () => {
      const { createAndRegisterMember } = await loadModule();
      config = {
        name: "worker",
        role: "worker",
        roleLabel: "编码员",
        teamName: "test-team",
        teamMembers: [],
        memberDescription: "",
        sessionDir: "/fake/sessions/test-team/worker",
        memberExtensionPath: "/path/to/member.ts",
        cwd: "/fake/project",
      };
      const deps = {
        pi: pi as any,
        memberOpsStates,
        messageQueue,
        responseWaiter,
        lastPendingCorrId,
        recentlyProcessedMessages,
      };
      createAndRegisterMember(pi as any, config, deps as any);
    });

    it("should transition to working on agent_start", () => {
      eventHandler!({ type: "agent_start" });
      expect(memberOpsStates.get("worker")).toBe("working");
    });

    it("should transition to idle on agent_end", () => {
      memberOpsStates.set("worker", "working");
      eventHandler!({ type: "agent_end" });
      expect(memberOpsStates.get("worker")).toBe("idle");
    });

    it("should transition to stopped on normal process_exit (code=0)", () => {
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 0,
        wasRunning: false,
      });
      expect(memberOpsStates.get("worker")).toBe("stopped");
    });

    it("should transition to stopped on process_exit code=143 (SIGTERM)", () => {
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 143,
        wasRunning: false,
      });
      expect(memberOpsStates.get("worker")).toBe("stopped");
    });

    it("should transition to crashed on abnormal process_exit (code=1)", () => {
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 1,
        wasRunning: false,
      });
      expect(memberOpsStates.get("worker")).toBe("crashed");
    });

    it("should transition to crashed on process_error", () => {
      eventHandler!({ type: "process_error", memberName: "worker" });
      expect(memberOpsStates.get("worker")).toBe("crashed");
    });

    it("should notify TL on abnormal process_exit with wasRunning=true", () => {
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 1,
        wasRunning: true,
      });
      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: "team-message",
          display: true,
        })
      );
    });

    it("should notify TL on normal process_exit with wasRunning=true", () => {
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 0,
        wasRunning: true,
      });
      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          customType: "team-message",
          display: true,
        })
      );
    });

    it("should resolve pending wait on abnormal process_exit", () => {
      lastPendingCorrId.set("worker", "corr-123");
      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 1,
        wasRunning: true,
      });
      expect(responseWaiter.resolveIfWaiting).toHaveBeenCalledWith(
        "corr-123",
        "worker",
        expect.stringContaining("崩溃")
      );
      expect(lastPendingCorrId.has("worker")).toBe(false);
    });

    it("should resolve pending wait on process_error", () => {
      lastPendingCorrId.set("worker", "corr-456");
      eventHandler!({ type: "process_error", memberName: "worker" });
      expect(responseWaiter.resolveIfWaiting).toHaveBeenCalledWith(
        "corr-456",
        "worker",
        expect.stringContaining("错误")
      );
      expect(lastPendingCorrId.has("worker")).toBe(false);
    });

    it("should enqueue team_send_message tool result", () => {
      // from 为真实成员名（worker）——D6 防绕过加固后 event-handler 交叉校验
      // teamMsg.from 与成员名，不自洽的回传会被修正（见 event-handler.test.ts
      // 红线 7 专锁用例）。
      const teamMsg = {
        from: "worker",
        to: "tl",
        content: "任务完成",
        subject: "报告",
        timestamp: 1234567890,
      };
      eventHandler!({
        type: "tool_execution_end",
        toolName: "team_send_message",
        result: { details: { teamMessage: teamMsg } },
      });
      expect(messageQueue.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          from: "worker",
          to: "tl",
          content: "任务完成",
          subject: "报告",
          timestamp: 1234567890,
        })
      );
    });

    it("should handle multiple events and track state correctly", () => {
      eventHandler!({ type: "agent_start" });
      expect(memberOpsStates.get("worker")).toBe("working");

      eventHandler!({ type: "agent_end" });
      expect(memberOpsStates.get("worker")).toBe("idle");

      eventHandler!({ type: "agent_start" });
      expect(memberOpsStates.get("worker")).toBe("working");

      eventHandler!({
        type: "process_exit",
        memberName: "worker",
        exitCode: 1,
        wasRunning: false,
      });
      expect(memberOpsStates.get("worker")).toBe("crashed");
    });
  });
});

describe("getMemberLog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function loadModule() {
    return await import("./member-lifecycle");
  }

  it("should return empty string for empty messages", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: { messages: [] },
      }),
    });

    const result = await getMemberLog(handle, 10);
    expect(result).toBe("");
  });

  it("should format messages as [role] content", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: {
          messages: [
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there" },
          ],
        },
      }),
    });

    const result = await getMemberLog(handle, 10, 100);
    expect(result).toBe("[user] Hello\n[assistant] Hi there");
  });

  it("should truncate content to default 200 characters", async () => {
    const { getMemberLog } = await loadModule();
    const longContent = "A".repeat(300);
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: { messages: [{ role: "user", content: longContent }] },
      }),
    });

    const result = await getMemberLog(handle, 10);
    expect(result).toBe("[user] " + "A".repeat(197) + "...");
  });

  it("should respect custom maxContentLength", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: { messages: [{ role: "user", content: "A".repeat(100) }] },
      }),
    });

    const result = await getMemberLog(handle, 10, 10);
    expect(result).toBe("[user] " + "A".repeat(7) + "...");
  });

  it("should not truncate content shorter than maxContentLength", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: { messages: [{ role: "assistant", content: "Short msg" }] },
      }),
    });

    const result = await getMemberLog(handle, 10, 50);
    expect(result).toBe("[assistant] Short msg");
    expect(result).not.toContain("...");
  });

  it("should respect maxLines parameter", async () => {
    const { getMemberLog } = await loadModule();
    const messages = [
      { role: "user", content: "first" },
      { role: "assistant", content: "second" },
      { role: "user", content: "third" },
    ];
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: { messages },
      }),
    });

    const result = await getMemberLog(handle, 2, 50);
    expect(result).not.toContain("first");
    expect(result).toContain("second");
    expect(result).toContain("third");
  });

  it("should reject when handle.sendCommandAndWait rejects", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi
        .fn()
        .mockRejectedValue(new Error("Connection lost")),
    });

    await expect(getMemberLog(handle, 10)).rejects.toThrow("Connection lost");
  });

  it("should handle non-string content (object)", async () => {
    const { getMemberLog } = await loadModule();
    const handle = createMockHandle({
      sendCommandAndWait: vi.fn().mockResolvedValue({
        data: {
          messages: [{ role: "tool", content: { result: "ok" } }],
        },
      }),
    });

    const result = await getMemberLog(handle, 10, 100);
    expect(result).toContain("[tool]");
    expect(result).toContain("result");
    expect(result).toContain("ok");
  });
});

describe("buildMemberConfig model resolution", () => {
  let tmpDir: string;
  let session: TeamSessionState;
  const originalRoot = process.env.TOP_NOTCH_TEAM_ROOT;

  function teamWithDefaults(
    members: TeamDefinition["members"],
    defaultModel?: string
  ): TeamDefinition {
    return {
      name: "test-team",
      description: "A test team",
      defaults: defaultModel ? { model: defaultModel } : undefined,
      members,
    };
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "member-lifecycle-model-test-"));
    mkdirSync(join(tmpDir, "sessions", "test-team"), { recursive: true });
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    session = {
      active: true,
      teamDefinition: teamWithDefaults([
        { name: "coder", label: "编码员", systemPrompt: "你是一个编码专家" },
      ]),
      startedAt: Date.now(),
      sessionId: "abc123",
      sharedContextWritten: true,
      origin: "user",
    };
  });

  afterEach(async () => {
    // 隔离 overlay 状态，防止用例间泄漏（阶段 5：合并感知回退测试会写 overlay）
    const { resetSessionSettingsState } = await import("../settings/session-settings");
    resetSessionSettingsState();
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalRoot) {
      process.env.TOP_NOTCH_TEAM_ROOT = originalRoot;
    } else {
      delete process.env.TOP_NOTCH_TEAM_ROOT;
    }
  });

  async function loadModule() {
    return await import("./member-lifecycle");
  }

  async function saveFixed(model: string) {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings({ ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "fixed", model } }, tmpDir);
  }

  it("follow mode: uses the TL current model at spawn time", async () => {
    const { buildMemberConfig } = await loadModule();
    const config = buildMemberConfig("coder", session, {
      tlCurrentModel: "anthropic/claude-sonnet-4-5",
    });
    expect(config?.model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("follow mode without a TL model: no model override", async () => {
    const { buildMemberConfig } = await loadModule();
    const config = buildMemberConfig("coder", session);
    expect(config?.model).toBeUndefined();
  });

  it("fixed mode: uses the configured model regardless of TL model", async () => {
    await saveFixed("openai/gpt-5");
    const { buildMemberConfig } = await loadModule();
    const config = buildMemberConfig("coder", session, {
      tlCurrentModel: "anthropic/claude-sonnet-4-5",
    });
    expect(config?.model).toBe("openai/gpt-5");
  });

  it("team YAML member.model wins over the global setting", async () => {
    await saveFixed("openai/gpt-5");
    session.teamDefinition = teamWithDefaults([
      { name: "coder", systemPrompt: "…", model: "google/gemini-3-pro" },
    ]);
    const { buildMemberConfig } = await loadModule();
    const config = buildMemberConfig("coder", session, {
      tlCurrentModel: "anthropic/claude-sonnet-4-5",
    });
    expect(config?.model).toBe("google/gemini-3-pro");
  });

  it("team YAML defaults.model wins over the global setting", async () => {
    await saveFixed("openai/gpt-5");
    session.teamDefinition = teamWithDefaults(
      [{ name: "coder", systemPrompt: "…" }],
      "anthropic/claude-opus-4"
    );
    const { buildMemberConfig } = await loadModule();
    const config = buildMemberConfig("coder", session, {
      tlCurrentModel: "anthropic/claude-sonnet-4-5",
    });
    expect(config?.model).toBe("anthropic/claude-opus-4");
  });
});

describe("buildMemberConfig — options.settings（临时设置覆盖层，阶段 2）", () => {
  let tmpDir: string;
  let session: TeamSessionState;
  const originalRoot = process.env.TOP_NOTCH_TEAM_ROOT;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "member-lifecycle-settings-test-"));
    mkdirSync(join(tmpDir, "sessions", "test-team"), { recursive: true });
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    session = {
      active: true,
      teamDefinition: createMockTeamDefinition(),
      startedAt: Date.now(),
      sessionId: "abc123",
      sharedContextWritten: true,
      origin: "user",
    };
  });

  afterEach(async () => {
    // 隔离 overlay 状态，防止用例间泄漏（阶段 5：合并感知回退测试会写 overlay）
    const { resetSessionSettingsState } = await import("../settings/session-settings");
    resetSessionSettingsState();
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalRoot) {
      process.env.TOP_NOTCH_TEAM_ROOT = originalRoot;
    } else {
      delete process.env.TOP_NOTCH_TEAM_ROOT;
    }
  });

  async function loadModule() {
    return await import("./member-lifecycle");
  }

  it("spawn 参数反映临时 model/thinking（overlay 合并后传入 options.settings）", async () => {
    // 磁盘全局：fixed anthropic + thinking high（旧字符串形态，经 loadSettings 迁移守卫转对象；会被 overlay 覆盖）
    const { saveSettings, DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberModel: { mode: "fixed", model: "anthropic/claude-sonnet-4-5" },
        // 旧字符串形态（P1 迁移前的存量 settings.yaml 形态）——经 loadSettings
        // 迁移守卫转 fixed 对象（as never：TeamSettings 已对象化，此处刻意写旧形态）
        memberThinkingLevel: "high" as never,
      },
      tmpDir
    );
    // 临时覆盖层：fixed openai/gpt-5 + thinking low
    const { setSessionSetting, getSessionSettings, resolveEffectiveSettings, resetSessionSettingsState } = await import("../settings/session-settings");
    resetSessionSettingsState();
    const { loadSettings } = await import("../settings/settings");
    setSessionSetting("memberModel", { mode: "fixed", model: "openai/gpt-5" });
    setSessionSetting("memberThinkingLevel", { mode: "fixed", level: "low" });
    const effective = resolveEffectiveSettings(loadSettings(tmpDir), getSessionSettings());

    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session, {
      settings: effective,
      lookupSupportedThinkingLevels: () => ["off", "low"],
    });
    expect(result!.model).toBe("openai/gpt-5");
    expect(result!.thinking).toBe("low");
  });

  it("options.settings 缺省时回退 loadEffectiveSettings——overlay 仍生效（阶段 5：合并感知回退）", async () => {
    // 磁盘全局：fixed anthropic（会被 overlay 覆盖）
    const { saveSettings, DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberModel: { mode: "fixed", model: "anthropic/claude-sonnet-4-5" },
      },
      tmpDir
    );
    // overlay：fixed openai/gpt-5（未传 options.settings，回退必须经合并层）
    const { setSessionSetting, resetSessionSettingsState } = await import("../settings/session-settings");
    resetSessionSettingsState();
    setSessionSetting("memberModel", { mode: "fixed", model: "openai/gpt-5" });

    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => ["off", "low"],
    });
    expect(result!.model).toBe("openai/gpt-5");
  });

  it("options.settings 缺省时回退磁盘全局设置（legacy 路径行为不变）", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberModel: { mode: "fixed", model: "anthropic/claude-sonnet-4-5" },
        // 旧字符串形态（迁移守卫经 loadEffectiveSettings→loadSettings 生效）
        memberThinkingLevel: "high" as never,
      },
      tmpDir
    );
    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session, {
      lookupSupportedThinkingLevels: () => ["off", "high"],
    });
    expect(result!.model).toBe("anthropic/claude-sonnet-4-5");
    expect(result!.thinking).toBe("high");
  });

  it("overlay 只替换全局层、不压团队 YAML（优先级链不变）", async () => {
    // 团队 YAML defaults.model 高于临时/全局设置
    session.teamDefinition = createMockTeamDefinition({
      defaults: { model: "anthropic/claude-sonnet-4-5" },
    });
    const { setSessionSetting, getSessionSettings, resolveEffectiveSettings, resetSessionSettingsState } = await import("../settings/session-settings");
    const { loadSettings } = await import("../settings/settings");
    resetSessionSettingsState();
    setSessionSetting("memberModel", { mode: "fixed", model: "openai/gpt-5" });
    const effective = resolveEffectiveSettings(loadSettings(tmpDir), getSessionSettings());

    const { buildMemberConfig } = await loadModule();
    const result = buildMemberConfig("analyzer", session, { settings: effective });
    expect(result!.model).toBe("anthropic/claude-sonnet-4-5");
  });
});
