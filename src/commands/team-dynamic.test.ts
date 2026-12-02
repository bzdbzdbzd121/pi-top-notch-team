import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMockExtensionAPI, createMockContext } from "../test/fixtures/mock-extension-api";
import { registerTeamCommand } from "./team";
import { endSession, getSessionState, startSession, renameTeamInSession } from "../session/state";
import { registerStartTeamSessionTool } from "../tools/agent-session-tools";
import { ensureAddDynamicMemberTool } from "../setup/dynamic-session-bootstrap";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "../session/team-link";
import { DEFAULT_SETTINGS, type TeamSettings } from "../settings/settings";
import type { TeamContext, SessionUI } from "../session/context";

function createTeamContext(): TeamContext {
  return {
    isCreatingTeam: false,
    editingTeamName: null,
    isDynamicSession: false,
    dynamicPhase: "design",
    agentInitiatedTask: null,
    sessionEndedNotice: false,
    processManager: null,
    memberHandles: new Map(),
    getHandle: vi.fn(),
    setHandle: vi.fn(),
    clearHandles: vi.fn(),
    router: { route: vi.fn(), updateMembers: vi.fn() } as any,
    messageQueue: { enqueue: vi.fn(), drain: vi.fn(), length: vi.fn(), stop: vi.fn() } as any,
    responseWaiter: { waitForResponse: vi.fn(), resolveIfWaiting: vi.fn(), cancelAll: vi.fn(), cancelByCorrId: vi.fn() } as any,
    tlToolNames: ["start_member", "stop_member", "list_members", "get_member_log", "team_send_and_wait", "wait_and_get_member_status"],
    memberOperationalStates: null,
  };
}

describe("/team dynamic", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-dynamic-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    endSession();
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("starts a session with 0 members and activates TL tools", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    teamCtx.onSessionStart = vi.fn();

    registerTeamCommand(pi, teamCtx);

    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    await cmdHandler.handler("dynamic", ctx);

    const state = getSessionState();
    expect(state.active).toBe(true);
    expect(state.teamDefinition!.members).toHaveLength(0);
    expect(state.teamDefinition!.name).toMatch(/^_dynamic_/);
    expect(state.teamDefinition!.description).toBe("动态团队");
    expect(teamCtx.isDynamicSession).toBe(true);
    expect(pi.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: "add_dynamic_member" })
    );
    expect(pi.setActiveTools).toHaveBeenCalled();
    expect(teamCtx.onSessionStart).toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("动态团队模式已启动"),
      "info"
    );
    // Unnamed dynamic sessions hint that the team can still be named.
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("可以告诉 TL 你希望的团队名称"),
      "info"
    );
  });

  it("writes exactly one session pointer for the fresh dynamic session (阶段 2, 写点②)", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    teamCtx.onSessionStart = vi.fn();
    registerTeamCommand(pi, teamCtx);
    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];

    await cmdHandler.handler("dynamic", createMockContext());

    const session = getSessionState();
    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    expect(appendEntry.mock.calls[0][0]).toBe(TEAM_SESSION_LINK_CUSTOM_TYPE);
    expect(appendEntry.mock.calls[0][1]).toMatchObject({
      teamName: session.teamDefinition!.name,
      sessionId: session.sessionId,
    });
  });

  it("ignores a trailing name argument (no command parameter; no naming side effect)", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    teamCtx.onSessionStart = vi.fn();
    registerTeamCommand(pi, teamCtx);
    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    await cmdHandler.handler("dynamic 订单并发重构", ctx);

    const state = getSessionState();
    expect(state.active).toBe(true);
    expect(state.teamDefinition!.name).toMatch(/^_dynamic_/);
    expect(existsSync(join(tmpDir, "sessions", "订单并发重构"))).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("可以告诉 TL 你希望的团队名称"),
      "info"
    );
  });

  it("rejects if session is already active", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();

    registerTeamCommand(pi, teamCtx);

    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    // First call should succeed
    await cmdHandler.handler("dynamic", ctx);

    // Second call should reject
    (ctx.ui.notify as ReturnType<typeof vi.fn>).mockClear();
    await cmdHandler.handler("dynamic", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("团队会话期间仅支持"),
      "warning"
    );

    // Clean up
    endSession();
  });

  it("creates the session directory on start", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();

    registerTeamCommand(pi, teamCtx);

    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    await cmdHandler.handler("dynamic", ctx);

    const state = getSessionState();
    const sessionDir = join(tmpDir, "sessions", state.teamDefinition!.name);
    const { existsSync } = await import("node:fs");
    expect(existsSync(sessionDir)).toBe(true);

    endSession();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("/team stop marks the dynamic session stopped and keeps the directory", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    const stopAllMock = vi.fn().mockResolvedValue(undefined);
    teamCtx.processManager = { stopAll: stopAllMock } as any;
    teamCtx.responseWaiter!.cancelAll = vi.fn();
    teamCtx.onSessionEnd = vi.fn();

    registerTeamCommand(pi, teamCtx);

    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    // Start dynamic session
    await cmdHandler.handler("dynamic", ctx);
    const state = getSessionState();
    const teamName = state.teamDefinition!.name;
    const sessionDir = join(tmpDir, "sessions", teamName);

    // Verify dir exists
    const { existsSync } = await import("node:fs");
    expect(existsSync(sessionDir)).toBe(true);

    // Stop dynamic session
    (ctx.ui.notify as ReturnType<typeof vi.fn>).mockClear();
    await cmdHandler.handler("stop", ctx);

    // Verify cleanup
    const afterState = getSessionState();
    expect(afterState.active).toBe(false);
    expect(teamCtx.isDynamicSession).toBe(false);
    expect(stopAllMock).toHaveBeenCalled();
    expect(teamCtx.onSessionEnd).toHaveBeenCalled();

    // Directory is PRESERVED (session stays resumable via /team resume);
    // the manifest is marked stopped instead of being deleted (ADR-0004).
    expect(existsSync(sessionDir)).toBe(true);
    const { readFileSync } = await import("node:fs");
    const manifest = JSON.parse(
      readFileSync(join(sessionDir, state.sessionId!, "session.json"), "utf-8")
    );
    expect(manifest.status).toBe("stopped");
    expect(manifest.isDynamic).toBe(true);
  });

  it("appears in the help output", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();

    registerTeamCommand(pi, teamCtx);

    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    await cmdHandler.handler("help", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/team dynamic"),
      expect.any(String)
    );
  });
});

describe("红线守护（beta A4）：禁用态下 /team dynamic 仍可正常开会（阶段③ 随行落地）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-dynamic-gate-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    endSession();
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allowAgentInitiatedSessions=false 时：/team dynamic 会话正常 bootstrap（origin user）、成员可注册——开关只管 agent 启动相，手动入口零影响", async () => {
    // 环境全禁用态：磁盘全局设置写禁用 + L2 依赖注入禁用（与生产接线同构）
    writeFileSync(
      join(tmpDir, "settings.yaml"),
      "allowAgentInitiatedSessions: false\n",
      "utf-8"
    );
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    teamCtx.onSessionStart = vi.fn();
    registerStartTeamSessionTool({
      pi,
      teamCtx,
      getSettings: (): TeamSettings => ({
        ...structuredClone(DEFAULT_SETTINGS),
        allowAgentInitiatedSessions: false,
      }),
    });
    registerTeamCommand(pi, teamCtx);
    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    const ctx = createMockContext();

    // /team dynamic 正常开会（红线：无差别门控会在此红）
    await cmdHandler.handler("dynamic", ctx);
    const state = getSessionState();
    expect(state.active).toBe(true);
    expect(state.origin).toBe("user");
    expect(state.teamDefinition!.name).toMatch(/^_dynamic_/);
    expect(teamCtx.isDynamicSession).toBe(true);
    expect(teamCtx.dynamicPhase).toBe("design");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("动态团队模式已启动"), "info");

    // 开会继续：add_dynamic_member 已注册且实际可注册成员（getSessionState 返回深拷贝，重新读取）
    const addToolCall = (pi.registerTool as any).mock.calls.find(
      ([def]: any) => def.name === "add_dynamic_member"
    );
    expect(addToolCall).toBeDefined();
    await addToolCall[0].execute("id", { name: "analyzer", label: "分析员", systemPrompt: "负责分析" }, undefined, undefined, ctx);
    expect(getSessionState().teamDefinition!.members.map((m: any) => m.name)).toContain("analyzer");

    // 对照组：同环境下 L2 门控对 start_team_session 仍然生效（工具路径与命令路径分流）
    const startTool = (pi.registerTool as any).mock.calls.find(
      ([def]: any) => def.name === "start_team_session"
    );
    const rejected = await startTool[0].execute("id", { task: "测试任务" }, undefined, undefined, ctx);
    expect(rejected.content[0].text).toContain("已被设置禁用");
    // 且未扰动进行中的 user 会话
    expect(getSessionState().active).toBe(true);
    expect(getSessionState().origin).toBe("user");
  });
});

describe("add_dynamic_member 的未命名一次性提醒（阶段 5）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-dynamic-naming-hint-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    endSession();
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startDynamic(pi: ReturnType<typeof createMockExtensionAPI>, teamCtx: TeamContext) {
    registerTeamCommand(pi, teamCtx);
    const cmdHandler = (pi.registerCommand as any).mock.calls[0][1];
    await cmdHandler.handler("dynamic", createMockContext());
  }

  function addTool(pi: ReturnType<typeof createMockExtensionAPI>): any {
    const call = (pi.registerTool as any).mock.calls.find(
      ([def]: any) => def.name === "add_dynamic_member"
    );
    if (!call) throw new Error("add_dynamic_member not registered");
    return call[0];
  }

  const addMember = (tool: any, name: string, label: string) =>
    tool.execute("id", { name, label, systemPrompt: "负责某项工作" }, undefined, undefined, createMockContext());

  it("未命名动态会话：首个成员带一次提醒，第二个成员不再出现", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    await startDynamic(pi, teamCtx);
    const tool = addTool(pi);

    // The guideline's freeze point is start_member, never add_dynamic_member.
    const guidelines = (tool.promptGuidelines as string[]).join("\n");
    expect(guidelines).toContain("启动成员");
    expect(guidelines).toContain("注册成员不受影响");
    expect(guidelines).not.toContain("在注册成员之前先用");

    const first = await addMember(tool, "analyst", "分析员");
    expect(first.content[0].text).toContain("set_team_name");
    expect(first.content[0].text).toContain("系统默认名");
    expect(first.content[0].text).toContain("成员启动后不能再改名");

    const second = await addMember(tool, "coder", "编码员");
    expect(second.content[0].text).not.toContain("set_team_name");
    expect(second.content[0].text).not.toContain("系统默认名");
  });

  it("已命名的动态会话：首个成员不出现提醒", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext();
    await startDynamic(pi, teamCtx);
    renameTeamInSession("登录重构");

    const first = await addMember(addTool(pi), "analyst", "分析员");
    expect(first.content[0].text).not.toContain("set_team_name");
  });

  it("非动态会话：即使名字仍是兜底名也不出现提醒", async () => {
    const pi = createMockExtensionAPI();
    const teamCtx = createTeamContext(); // isDynamicSession = false
    ensureAddDynamicMemberTool(pi, teamCtx);
    startSession({ name: "_dynamic_9", description: "", members: [] });

    const first = await addMember(addTool(pi), "analyst", "分析员");
    expect(first.content[0].text).not.toContain("set_team_name");
  });

  it("start_member 实现中没有「请先 set_team_name」类死指令", () => {
    const source = readFileSync(new URL("../tools/tl-tools.ts", import.meta.url), "utf-8");
    expect(source).not.toContain("set_team_name");
  });
});
