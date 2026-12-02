import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResume, type ResumeHandlerDeps } from "./resume-handler";
import { createMockExtensionAPI, createMockContext } from "../../test/fixtures/mock-extension-api";
import { scrollSelect } from "../../ui/scroll-select";

// The resume picker uses the scrollable scrollSelect component (ctx.ui.select
// renders all options without scrolling) — mock it at the module boundary.
vi.mock("../../ui/scroll-select", () => ({
  scrollSelect: vi.fn(),
}));
const mockScrollSelect = scrollSelect as unknown as ReturnType<typeof vi.fn>;
import type { TeamContext } from "../../session/context";
import { getSessionState, endSession, startSession } from "../../session/state";
import { getGoalState, resetGoal } from "../../tools/goal-tools";
import { resetManifestRuntimeContext, readManifestFile, getManifestPath, setManifestRuntimeContext, syncActiveManifest, markManifestStopped } from "../../session/manifest";
import type { TeamSessionManifest } from "../../session/manifest";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "../../session/team-link";

function makeTeamCtx(overrides?: Partial<TeamContext>): TeamContext {
  return {
    isCreatingTeam: false,
    editingTeamName: null,
    isDynamicSession: false,
    dynamicPhase: "design",
    agentInitiatedTask: null,
    resumedFrom: null,
    processManager: null,
    memberHandles: new Map(),
    getHandle: vi.fn(),
    setHandle: vi.fn(),
    clearHandles: vi.fn(),
    tlToolNames: ["start_member", "stop_member"],
    router: { updateMembers: vi.fn() } as any,
    messageQueue: null,
    responseWaiter: null,
    memberOperationalStates: null,
    ...overrides,
  } as TeamContext;
}

function writeManifest(rootDir: string, m: Partial<TeamSessionManifest> & { teamName: string; sessionId: string }) {
  const dir = join(rootDir, "sessions", m.teamName, m.sessionId);
  mkdirSync(dir, { recursive: true });
  const full: TeamSessionManifest = {
    version: 1,
    origin: "user",
    isDynamic: false,
    dynamicPhase: "execution",
    status: "active",
    startedAt: Date.now() - 10000,
    lastActiveAt: Date.now() - 5000,
    cwd: "/test/project", // matches createMockContext().cwd
    sharedContextWritten: true,
    goal: null,
    agentInitiatedTask: null,
    members: [{ name: "analyst", label: "分析员", systemPrompt: "分析" }],
    startedMembers: ["analyst"],
    memberPids: {},
    ...m,
  };
  writeFileSync(join(dir, "session.json"), JSON.stringify(full));
  return full;
}

let rootDir: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "resume-handler-"));
  process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
  mockScrollSelect.mockReset();
});

afterEach(() => {
  endSession();
  resetGoal();
  resetManifestRuntimeContext();
  rmSync(rootDir, { recursive: true, force: true });
  delete process.env.TOP_NOTCH_TEAM_ROOT;
});

describe("/team resume", () => {
  it("refuses when a session is already active", async () => {
    startSession({ name: "x", description: "", members: [] }, { sessionId: "s0" });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    await handleResume(pi as any, makeTeamCtx(), ctx as any, "", { startResumedMember: vi.fn() });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("已有活跃团队会话"), "warning");
  });

  it("notifies when no manifests exist", async () => {
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    await handleResume(pi as any, makeTeamCtx(), ctx as any, "", { startResumedMember: vi.fn() });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("没有可恢复"), "info");
  });

  it("rehydrates state and restarts previously-started members", async () => {
    writeManifest(rootDir, {
      teamName: "think-tank",
      sessionId: "abc123-x",
      goal: { text: "完成分析", criteria: "- 报告产出" },
    });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    const onSessionStart = vi.fn();
    const startResumedMember = vi.fn().mockResolvedValue(4242);
    const teamCtx = makeTeamCtx({ onSessionStart });

    await handleResume(pi as any, teamCtx, ctx as any, "", { startResumedMember });

    const s = getSessionState();
    expect(s.active).toBe(true);
    expect(s.teamDefinition?.name).toBe("think-tank");
    expect(s.sessionId).toBe("abc123-x");
    expect(s.sharedContextWritten).toBe(true);
    expect(getGoalState()?.text).toBe("完成分析");
    expect(onSessionStart).toHaveBeenCalled();
    expect(startResumedMember).toHaveBeenCalledWith("analyst");
    expect(teamCtx.resumedFrom?.restartedMembers).toEqual(["analyst"]);

    // Manifest re-stamped active
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "abc123-x"))!;
    expect(m.status).toBe("active");
  });

  it("writes exactly one session pointer for the resumed session (阶段 2, 写点③)", async () => {
    // 目录名是权威团队名：清单里的 teamName 与目录名一致时无歧义
    writeManifest(rootDir, { teamName: "think-tank", sessionId: "pointer-1" });
    const pi = createMockExtensionAPI();
    const teamCtx = makeTeamCtx({ onSessionStart: vi.fn() });

    await handleResume(pi as any, teamCtx, createMockContext() as any, "pointer", {
      startResumedMember: vi.fn().mockResolvedValue(1),
    });

    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    expect(appendEntry.mock.calls[0][0]).toBe(TEAM_SESSION_LINK_CUSTOM_TYPE);
    expect(appendEntry.mock.calls[0][1]).toMatchObject({
      teamName: "think-tank",
      sessionId: "pointer-1",
    });
  });

  it("matches by sessionId prefix and reports restart failures", async () => {
    writeManifest(rootDir, { teamName: "think-tank", sessionId: "prefix-1" });
    writeManifest(rootDir, { teamName: "other", sessionId: "zzzz-2", startedMembers: [] });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    const startResumedMember = vi.fn().mockRejectedValue(new Error("spawn failed"));
    const teamCtx = makeTeamCtx();

    await handleResume(pi as any, teamCtx, ctx as any, "pref", { startResumedMember });

    expect(getSessionState().teamDefinition?.name).toBe("think-tank");
    expect(teamCtx.resumedFrom?.failedMembers).toEqual(["analyst"]);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("重启失败"), "info");
  });

  it("lets the user pick when multiple sessions match", async () => {
    writeManifest(rootDir, { teamName: "a-team", sessionId: "s-1", startedMembers: [], lastActiveAt: 1000 });
    writeManifest(rootDir, { teamName: "b-team", sessionId: "s-2", startedMembers: [], lastActiveAt: 2000 });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    // Sorted by lastActiveAt desc → items[0] is b-team (most recent)
    mockScrollSelect.mockImplementation(async (_ctx: unknown, opts: { items: { value: string }[] }) => opts.items[0]?.value);

    await handleResume(pi as any, makeTeamCtx(), ctx as any, "", { startResumedMember: vi.fn() });

    expect(mockScrollSelect).toHaveBeenCalled();
    // Scrollable window bounded so long session lists never overflow the screen
    expect(mockScrollSelect.mock.calls[0][1].maxVisible).toBeLessThanOrEqual(10);
    expect(getSessionState().teamDefinition?.name).toBe("b-team");
  });

  it("restores dynamic session flags and agent origin extras", async () => {
    writeManifest(rootDir, {
      teamName: "_dynamic_123",
      sessionId: "dyn-1",
      isDynamic: true,
      dynamicPhase: "execution",
      origin: "agent",
      agentInitiatedTask: "自主任务",
      startedMembers: [],
    });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    const teamCtx = makeTeamCtx();

    await handleResume(pi as any, teamCtx, ctx as any, "", { startResumedMember: vi.fn() });

    expect(teamCtx.isDynamicSession).toBe(true);
    expect(teamCtx.dynamicPhase).toBe("execution");
    expect(teamCtx.agentInitiatedTask).toBe("自主任务");
    expect(getSessionState().origin).toBe("agent");
    // add_dynamic_member + stop_team_session activated
    const active = (pi.setActiveTools as any).mock.calls.at(-1)?.[0] as string[];
    expect(active).toContain("add_dynamic_member");
    expect(active).toContain("stop_team_session");
  });

  it("注册并激活 set_team_name（动态会话恢复后仍可在设计阶段改名）", async () => {
    writeManifest(rootDir, {
      teamName: "_dynamic_1",
      sessionId: "dyn-1",
      isDynamic: true,
      dynamicPhase: "design",
      startedMembers: [],
      sharedContextWritten: true,
    });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    const teamCtx = makeTeamCtx();

    await handleResume(pi as any, teamCtx, ctx as any, "", { startResumedMember: vi.fn() });

    // Registered (pi.setActiveTools silently ignores unregistered names)
    expect(pi.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: "set_team_name" })
    );
    // Activated
    const active = (pi.setActiveTools as any).mock.calls.at(-1)?.[0] as string[];
    expect(active).toContain("set_team_name");
    expect(teamCtx.dynamicPhase).toBe("design");

    // 未启动成员的会话恢复后仍可改名（工具能真的执行成功）
    const tool = (pi.registerTool as any).mock.calls.find(
      ([d]: any) => d.name === "set_team_name"
    )![0];
    const outcome = await tool.execute("id", { name: "登录重构" }, undefined, undefined, ctx);
    expect(outcome.content[0].text).toContain("登录重构");
    expect(getSessionState().teamDefinition!.name).toBe("登录重构");
    expect(existsSync(join(rootDir, "sessions", "登录重构", "dyn-1"))).toBe(true);
  });

  it("自愈：目录名是权威团队名（与清单 teamName 不一致时按目录名恢复并修正清单）", async () => {
    // Simulate "directory renamed, manifest write lost": dir says 登录重构, manifest says _dynamic_1.
    writeManifest(rootDir, {
      teamName: "_dynamic_1",
      sessionId: "dyn-1",
      isDynamic: true,
      dynamicPhase: "design",
      startedMembers: [],
    });
    renameSync(join(rootDir, "sessions", "_dynamic_1"), join(rootDir, "sessions", "登录重构"));
    // Settings snapshot lives in the DIRECTORY (authoritative) name.
    writeFileSync(
      join(rootDir, "sessions", "登录重构", "dyn-1", "session-settings.yaml"),
      JSON.stringify({ waitTimeoutMinutes: 7 }),
      "utf-8"
    );

    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    await handleResume(pi as any, makeTeamCtx(), ctx as any, "登录重构", {
      startResumedMember: vi.fn(),
    });

    const s = getSessionState();
    expect(s.active).toBe(true);
    expect(s.teamDefinition!.name).toBe("登录重构");
    expect(s.sessionId).toBe("dyn-1");
    // Warning + manifest corrected in place
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("不一致"),
      "warning"
    );
    const m = readManifestFile(getManifestPath(rootDir, "登录重构", "dyn-1"))!;
    expect(m.teamName).toBe("登录重构");
    // Snapshot loaded from the directory (authoritative) path
    const settings = await import("../../settings/session-settings");
    expect(settings.getSessionSettings().waitTimeoutMinutes).toBe(7);
    settings.resetSessionSettingsState();

    // Member paths follow the authoritative (directory) name too.
    const { buildMemberConfig } = await import("../../setup/member-lifecycle");
    const config = buildMemberConfig("analyst", getSessionState(), {});
    expect(config?.sessionDir).toBe(join(rootDir, "sessions", "登录重构", "dyn-1", "analyst"));
  });

  it("only lists sessions from the current working directory by default", async () => {
    writeManifest(rootDir, { teamName: "this-dir", sessionId: "s-here", startedMembers: [] });
    writeManifest(rootDir, { teamName: "other-dir", sessionId: "s-else", startedMembers: [], cwd: "/other/project" });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();

    // Only one candidate in this cwd → resumed directly without a picker
    await handleResume(pi as any, makeTeamCtx(), ctx as any, "", { startResumedMember: vi.fn() });
    expect(mockScrollSelect).not.toHaveBeenCalled();
    expect(getSessionState().teamDefinition?.name).toBe("this-dir");
  });

  it("--all lists sessions from every directory", async () => {
    writeManifest(rootDir, { teamName: "this-dir", sessionId: "s-here", startedMembers: [] });
    writeManifest(rootDir, { teamName: "other-dir", sessionId: "s-else", startedMembers: [], cwd: "/other/project" });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();
    mockScrollSelect.mockImplementation(async (_ctx: unknown, opts: { items: { value: string }[] }) => opts.items[0]?.value);

    await handleResume(pi as any, makeTeamCtx(), ctx as any, "--all", { startResumedMember: vi.fn() });
    expect(mockScrollSelect).toHaveBeenCalled();
    // Picker shows 2 candidates and the working directory appears in --all mode
    const items = mockScrollSelect.mock.calls[0][1].items as { label: string; description?: string }[];
    expect(items).toHaveLength(2);
    expect(items.some((o) => (o.label + (o.description ?? "")).includes("/other/project"))).toBe(true);
  });

  it("reports the --all escape hatch when the current directory has no sessions", async () => {
    writeManifest(rootDir, { teamName: "other-dir", sessionId: "s-else", startedMembers: [], cwd: "/other/project" });
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();

    await handleResume(pi as any, makeTeamCtx(), ctx as any, "", { startResumedMember: vi.fn() });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("--all"), "info");
    expect(getSessionState().active).toBe(false);
  });
});

describe("临时设置恢复通道 (阶段 3)", () => {
  let sessionSettingsMod: typeof import("../../settings/session-settings");

  beforeEach(async () => {
    sessionSettingsMod = await import("../../settings/session-settings");
    sessionSettingsMod.resetSessionSettingsState();
  });

  afterEach(() => {
    sessionSettingsMod.resetSessionSettingsState();
  });

  function writeSnapshot(teamName: string, sessionId: string, overlay: Record<string, unknown>) {
    const dir = join(rootDir, "sessions", teamName, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-settings.yaml"), JSON.stringify(overlay), "utf-8");
  }

  it("S2/S3: /new 后及跨进程 resume 恢复临时设置，且在 startResumedMember 之前加载", async () => {
    writeManifest(rootDir, { teamName: "team-a", sessionId: "sid-1" });
    writeSnapshot("team-a", "sid-1", { waitTimeoutMinutes: 5, memberThinkingLevel: "high" });
    // 模拟 /new 或跨进程重启：内存 overlay 为空
    expect(sessionSettingsMod.getSessionSettings()).toEqual({});

    let overlayAtSpawn: Record<string, unknown> = {};
    const startResumedMember = vi.fn(async () => {
      overlayAtSpawn = { ...sessionSettingsMod.getSessionSettings() };
      return 111;
    });
    const deps: ResumeHandlerDeps = { startResumedMember };
    await handleResume(createMockExtensionAPI(), makeTeamCtx(), createMockContext() as any, "team-a", deps);

    // 快照已恢复进内存
    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(5);
    expect(sessionSettingsMod.getSessionSettings().memberThinkingLevel).toEqual({
      mode: "fixed",
      level: "high",
    });
    // 加载先于成员重启（spawn 时 overlay 已就位 → buildMemberConfig 读到恢复值）
    expect(overlayAtSpawn.waitTimeoutMinutes).toBe(5);
    expect(overlayAtSpawn.memberThinkingLevel).toEqual({ mode: "fixed", level: "high" });
    expect(startResumedMember).toHaveBeenCalledWith("analyst");
  });

  it("S5: 本会话已显式设置时 resume 不加载快照（内存优先）", async () => {
    writeManifest(rootDir, { teamName: "team-a", sessionId: "sid-1" });
    writeSnapshot("team-a", "sid-1", { waitTimeoutMinutes: 5 });
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 30);

    await handleResume(
      createMockExtensionAPI(),
      makeTeamCtx(),
      createMockContext() as any,
      "team-a",
      { startResumedMember: vi.fn(async () => 111) }
    );

    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(30);
  });

  it("恢复后成员 spawn 反映恢复的 model/thinking（S2/S3 验收口径）", async () => {
    writeManifest(rootDir, { teamName: "team-a", sessionId: "sid-1" });
    writeSnapshot("team-a", "sid-1", {
      memberModel: { mode: "fixed", model: "openai/gpt-5" },
      memberThinkingLevel: "low",
    });
    await handleResume(
      createMockExtensionAPI(),
      makeTeamCtx(),
      createMockContext() as any,
      "team-a",
      { startResumedMember: vi.fn(async () => 111) }
    );

    // 与 index.ts 相同的 effective-settings 组合 → buildMemberConfig
    const { loadSettings } = await import("../../settings/settings");
    const effective = sessionSettingsMod.resolveEffectiveSettings(
      loadSettings(rootDir),
      sessionSettingsMod.getSessionSettings()
    );
    const { buildMemberConfig } = await import("../../setup/member-lifecycle");
    const config = buildMemberConfig("analyst", getSessionState(), {
      settings: effective,
      lookupSupportedThinkingLevels: () => ["off", "low"],
    });
    expect(config?.model).toBe("openai/gpt-5");
    expect(config?.thinking).toBe("low");
  });

  it("改名后写临时设置 → 新目录 → stop → resume 仍生效，且旧目录未被重建", async () => {
    const { applyTeamName } = await import("../../session/rename-team");
    const { ensureSharedContextFile } = await import("../../session/shared-context");

    const team = { name: "_dynamic_1", description: "动态团队", members: [] };
    startSession(team, { sessionId: "sid-1" });
    setManifestRuntimeContext({ isDynamic: true, dynamicPhase: "design", agentInitiatedTask: null });
    mkdirSync(join(rootDir, "sessions", "_dynamic_1", "sid-1"), { recursive: true });
    syncActiveManifest();
    ensureSharedContextFile(team, "sid-1");
    // Same binding as index.ts onSessionStart / onTeamRenamed.
    sessionSettingsMod.setActiveSessionDir(join(rootDir, "sessions", "_dynamic_1", "sid-1"));

    const outcome = applyTeamName("登录重构", {
      rootDir,
      isDynamic: true,
      dynamicPhase: "design",
      hasRunningMember: () => false,
      onRenamed: (newName) =>
        sessionSettingsMod.setActiveSessionDir(join(rootDir, "sessions", newName, "sid-1")),
    });
    expect(outcome.ok).toBe(true);

    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    expect(
      existsSync(join(rootDir, "sessions", "登录重构", "sid-1", "session-settings.yaml"))
    ).toBe(true);
    expect(existsSync(join(rootDir, "sessions", "_dynamic_1"))).toBe(false);

    // /team stop: snapshot frozen, in-memory overlay cleared
    sessionSettingsMod.setActiveSessionDir(null);
    markManifestStopped("登录重构", "sid-1");
    endSession();
    resetManifestRuntimeContext();
    sessionSettingsMod.resetSessionSettingsState();

    // /team resume (--all: the manifest cwd is the real working directory)
    await handleResume(
      createMockExtensionAPI(),
      makeTeamCtx(),
      createMockContext() as any,
      "--all",
      { startResumedMember: vi.fn(async () => 111) }
    );

    expect(getSessionState().teamDefinition!.name).toBe("登录重构");
    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(5);
    // The old-name directory is never recreated by the resume path.
    expect(existsSync(join(rootDir, "sessions", "_dynamic_1"))).toBe(false);
  });

  it("S7: 活跃期 clear 后快照已删 → resume 不复活", async () => {
    writeManifest(rootDir, { teamName: "team-a", sessionId: "sid-1" });
    // 活跃期：set + clearAll → 快照删除
    sessionSettingsMod.setActiveSessionDir(join(rootDir, "sessions", "team-a", "sid-1"));
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    sessionSettingsMod.clearAllSessionSettings();
    expect(existsSync(join(rootDir, "sessions", "team-a", "sid-1", "session-settings.yaml"))).toBe(false);

    await handleResume(
      createMockExtensionAPI(),
      makeTeamCtx(),
      createMockContext() as any,
      "team-a",
      { startResumedMember: vi.fn(async () => 111) }
    );
    expect(sessionSettingsMod.getSessionSettings()).toEqual({});
  });
});
