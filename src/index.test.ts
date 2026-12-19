import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { transitionState } from "./session/state-machine";
import type { MemberOperationalState } from "./session/context";
import { createMockContext } from "./test/fixtures/mock-extension-api";
import {
  decideEntryNotice,
  SESSION_ENTRY_NOTICE_ANCHOR,
  SESSION_ENTRY_NOTICE_MAX_TURNS,
} from "./prompts/session-transition-notice";
import { MEMBER_RESTART_GUIDANCE } from "./prompts/member-restart-guidance";
import { saveSyncConfig } from "./sync/config";

// P2 集成测试：start_member 完整链路需要 mock 成员子进程 spawn（避免真实启动
// pi 子进程）。其余既有测试不触发 spawn，mock 工厂零副作用。
const { mockCreateMemberProcess } = vi.hoisted(() => ({
  mockCreateMemberProcess: vi.fn(),
}));
vi.mock("./process/member-process", () => ({
  createMemberProcess: (...args: any[]) => mockCreateMemberProcess(...args),
  hasSessionFiles: () => false,
}));

// Ordering assertions anchor on the protocol BLOCK HEADING, not the bare phrase
// "第一动作协议": since decision #47 the state declaration at the top of the
// team block also names the protocol ("收到任务型诉求时先按第一动作协议派发"),
// so a bare-phrase indexOf hits that mention instead. The assertion would still
// pass — but it would measure the declaration, not the protocol block, and stay
// green even if the block moved below the 铁律 section.
const PROTOCOL_HEADING = "### 🚨 最高优先级：第一动作协议";

// ── Helpers ────────────────────────────────────────────────

function createMockUi() {
  return {
    theme: {
      fg: (_style: string, text: string) => text,
    },
    setWidget: vi.fn(),
    setStatus: vi.fn(),
    notify: vi.fn(),
    requestRender: vi.fn(),
  };
}

function createMockPi(): ExtensionAPI {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => {
      tools.push(def);
    }),
    registerCommand: vi.fn(),
    on: vi.fn(),
    sendMessage: vi.fn(),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
    getCommands: vi.fn().mockReturnValue([]),
    sendUserMessage: vi.fn(),
    appendEntry: vi.fn(),
    setSessionName: vi.fn(),
    getSessionName: vi.fn().mockReturnValue(undefined),
    setLabel: vi.fn(),
    setModel: vi.fn().mockResolvedValue(true),
    getThinkingLevel: vi.fn().mockReturnValue("off"),
    setThinkingLevel: vi.fn(),
    exec: vi.fn().mockResolvedValue({ stdout: "", stderr: "", code: 0 }),
    events: { on: vi.fn(), emit: vi.fn() } as any,
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
  } as any;
}

// ── Integration tests ──────────────────────────────────────

describe("index.ts default export (integration)", () => {
  let pi: ExtensionAPI;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createMockPi();
  });

  // Explicit timeout: the first case pays the cold import of the whole
  // extension (~2-5s under a loaded parallel suite; the 5s default flakes).
  it("registers the /team command on load", { timeout: 20_000 }, async () => {
    const mod = await import("../index");
    mod.default(pi);
    expect(pi.registerCommand).toHaveBeenCalledWith(
      "team",
      expect.objectContaining({
        description: expect.any(String),
      })
    );
  });

  it("registers ONLY start_team_session at load (ADR-0003 exception to session-scoped registration)", { timeout: 20_000 }, async () => {
    const mod = await import("../index");
    mod.default(pi);

    // In this fresh-load test, session-only tools (start_member …
    // wait_and_get_member_status, write_shared_context, set_goal/finish_goal,
    // stop_team_session) have not yet been registered. A real session starts
    // registration on-demand (onSessionStart → ensureSessionToolsRegistered);
    // after the first registration pi retains them because it has no unregister
    // API, while before_agent_start removes them from activeTools outside a
    // session. The single deliberate exception (ADR-0003): start_team_session
    // is registered at load so the agent can autonomously enter a session.
    const registered = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: any) => c[0].name
    );
    expect(registered).toEqual(["start_team_session"]);
  });

  it("registers pi.on for tool_call handler", async () => {
    const mod = await import("../index");
    mod.default(pi);

    expect(pi.on).toHaveBeenCalled();
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    const eventNames = onCalls.map((c: any) => c[0]);
    expect(eventNames).toContain("tool_call");
    expect(eventNames).toContain("session_start");
    expect(eventNames).toContain("before_agent_start");
  });

  // 决策 #54：团队工具网关默认开启——pi 只拿到一个固定 `team` 入口，
  // 直连团队工具名不再出现在注册表里（它们在扩展内部登记为虚拟工具）。
  // 关闭变量仍保留直连形态（整套测试的默认值，见 src/test/setup-env.ts）。
  describe("team gateway default (决策 #54)", () => {
    const savedGatewayEnv = process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;

    afterEach(() => {
      if (savedGatewayEnv === undefined) delete process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;
      else process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY = savedGatewayEnv;
    });

    it("registers the single fixed team entry by default", async () => {
      delete process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;
      const mod = await import("../index");
      mod.default(pi);

      const registered = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: any) => c[0].name
      );
      expect(registered).toEqual(["team"]);
      expect(registered).not.toContain("start_team_session");
      expect(registered).not.toContain("start_member");
      expect(registered).not.toContain("write_shared_context");
    });

    it("keeps the direct tool registration when the gateway is disabled", async () => {
      process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY = "0";
      const mod = await import("../index");
      mod.default(pi);

      const registered = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: any) => c[0].name
      );
      expect(registered).toEqual(["start_team_session"]);
      expect(registered).not.toContain("team");
    });
  });

  it("returns early without registering tools when TEAM_ROLE is set", async () => {
    process.env.TEAM_ROLE = "worker";
    try {
      const mod = await import("../index");
      mod.default(pi);

      // When TEAM_ROLE is set, index.ts should return early
      // so registerTool/registerCommand shouldn't have been called
      expect(pi.registerTool).not.toHaveBeenCalled();
      expect(pi.registerCommand).not.toHaveBeenCalled();
    } finally {
      delete process.env.TEAM_ROLE;
    }
  });

  it("calls pi.on with before_agent_start handler", async () => {
    const mod = await import("../index");
    mod.default(pi);

    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    const beforeAgentStart = onCalls.find((c: any) => c[0] === "before_agent_start");
    expect(beforeAgentStart).toBeDefined();

    // The handler should be an async function
    const handler = beforeAgentStart![1];
    expect(typeof handler).toBe("function");
  });

  // ── Workflow prompt injection tests ───────────────────

  describe("workflow prompt injection in before_agent_start", () => {
    beforeEach(async () => {
      vi.resetModules();
      delete process.env.TEAM_ROLE;
      pi = createMockPi();
      const mod = await import("../index");
      mod.default(pi);
    });

    function getBeforeAgentStartHandler(): Function {
      const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
      const entry = onCalls.find((c: any) => c[0] === "before_agent_start");
      return entry![1];
    }

    it("injects the shared task dispatch protocol once for a pre-defined team", async () => {
      const { TASK_DISPATCH_PROTOCOL_PROMPT } = await import("./prompts/task-dispatch-protocol");
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team", description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      });
      try {
        const result = await getBeforeAgentStartHandler()({ systemPrompt: "BASE" }, { ui: createMockUi() });
        expect(result.systemPrompt.split(TASK_DISPATCH_PROTOCOL_PROMPT)).toHaveLength(2);
      } finally {
        endSession();
      }
    });

    it("injects strict workflow prompt when workflow.strictness is strict", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
        workflow: {
          strictness: "strict",
          stages: [{ member: "worker", name: "build", description: "Build the thing" }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).toContain("严格模式");
      expect(result.systemPrompt).toContain("不得跳过、调序、合并 stage");
      expect(result.systemPrompt).toContain("【build】");
      expect(result.systemPrompt).toContain("Build the thing");
    });

    it("injects reference workflow prompt when workflow.strictness is reference", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
        workflow: {
          strictness: "reference",
          stages: [{ member: "worker", name: "build", description: "Build the thing" }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).toContain("参考模式");
      expect(result.systemPrompt).toContain("默认按以下步骤顺序执行");
      expect(result.systemPrompt).toContain("【build】");
    });

    it("injects the activation banner near the top when the team has a workflow", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
        workflow: {
          strictness: "strict",
          stages: [{ member: "worker", name: "build", description: "Build the thing" }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      // Banner appears above the team section (before the workflow detail)
      const bannerIdx = result.systemPrompt.indexOf("本团队定义了「团队工作流」");
      const workflowIdx = result.systemPrompt.indexOf("### 团队工作流");
      expect(bannerIdx).toBeGreaterThanOrEqual(0);
      expect(workflowIdx).toBeGreaterThan(bannerIdx);
      expect(result.systemPrompt).toContain("不得自己开工分析");
    });

    it("does not inject workflow prompt when team has no workflow", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).not.toContain("严格");
      expect(result.systemPrompt).not.toContain("参考");
      expect(result.systemPrompt).not.toContain("本团队定义了「团队工作流」");
      expect(result.systemPrompt).toContain("Team Lead");
    });

    it("does not inject workflow prompt when session is not active", async () => {
      const { endSession } = await import("./session/state");
      endSession();

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result).toBeUndefined();
    });

    it("injects workflow prompt with loops", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }, { name: "reviewer", systemPrompt: "review" }],
        workflow: {
          strictness: "reference",
          description: "Dev workflow",
          stages: [
            { member: "worker", name: "code", description: "Write code" },
            { member: "reviewer", name: "review", description: "Review code" },
          ],
          loops: [{ condition: "Review failed", stages: ["code", "review"] }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).toContain("Review failed");
      expect(result.systemPrompt).toContain("code");
      expect(result.systemPrompt).toContain("review");
    });

    it("injects workflow prompt with onFailure", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
        workflow: {
          strictness: "strict",
          stages: [{
            member: "worker",
            name: "code",
            description: "Write code",
            onFailure: { returnToStage: "code", condition: "tests fail" },
          }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).toContain("tests fail");
      expect(result.systemPrompt).toContain("code");
    });

    it("injects workflow prompt with all optional fields", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "architect", systemPrompt: "design" }],
        workflow: {
          strictness: "reference",
          description: "Full workflow",
          stages: [{
            member: "architect",
            name: "design",
            description: "Create design",
            input: "Requirements",
            output: "Design doc",
            constraints: "Use approved patterns",
          }],
        },
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      expect(result.systemPrompt).toContain("【design】");
      expect(result.systemPrompt).toContain("Create design");
      expect(result.systemPrompt).toContain("Requirements");
      expect(result.systemPrompt).toContain("Design doc");
      expect(result.systemPrompt).toContain("Use approved patterns");
    });

    it("injects the mandatory goal closing protocol into the pre-defined team prompt", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      // 工具列表含 set_goal/finish_goal 指引
      expect(result.systemPrompt).toContain("set_goal");
      expect(result.systemPrompt).toContain("finish_goal");
      // 收尾步骤：汇总并验证 → finish_goal → 向用户最终汇报 → /team stop
      expect(result.systemPrompt).toContain("汇总并验证");
      expect(result.systemPrompt).toContain("调用 \`finish_goal\`");
      expect(result.systemPrompt).toContain("禁止仅口头宣称");
      const verifyIdx = result.systemPrompt.indexOf("汇总并验证");
      const finishIdx = result.systemPrompt.indexOf("调用 \`finish_goal\`");
      const reportIdx = result.systemPrompt.indexOf("向用户汇报最终结果");
      const stopIdx = result.systemPrompt.indexOf("/team stop");
      expect(verifyIdx).toBeGreaterThan(-1);
      expect(verifyIdx).toBeLessThan(finishIdx);
      expect(finishIdx).toBeLessThan(reportIdx);
      expect(reportIdx).toBeLessThan(stopIdx);
    });

    it("does not advertise third-party orchestration aids (decision #44: their own prompts cover discovery)", async () => {
      const { startSession, endSession } = await import("./session/state");
      endSession();
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      });

      const handler = getBeforeAgentStartHandler();
      const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
      // ask_user_question / todo are whitelisted (see the tool_call guard tests)
      // but must not be listed in our prompt — they are third-party tools whose
      // own promptSnippet/promptGuidelines handle discoverability.
      expect(result.systemPrompt).not.toContain("ask_user_question");
      expect(result.systemPrompt).not.toContain("todo");
    });
  });
});

// ── transitionState integration with real module ──────────

describe("transitionState (imported from state-machine)", () => {
  it("imports the pure function correctly", () => {
    expect(transitionState("idle", { type: "task_started" })).toBe("working");
    expect(transitionState("working", { type: "task_completed" })).toBe("idle");
    expect(transitionState("working", { type: "process_exit", isCrashLoop: false })).toBe("stopped");
    expect(transitionState("working", { type: "process_exit", isCrashLoop: true })).toBe("crashed");
    expect(transitionState("crashed", { type: "started" })).toBe("idle");
    expect(transitionState("working", { type: "stopped" })).toBe("stopped");
  });
});

// ── MemberOperationalState type tests ─────────────────────

describe("MemberOperationalState type (imported from context)", () => {
  it("accepts valid state values", () => {
    const idle: MemberOperationalState = "idle";
    const working: MemberOperationalState = "working";
    const crashed: MemberOperationalState = "crashed";
    const stopped: MemberOperationalState = "stopped";
    expect([idle, working, crashed, stopped]).toHaveLength(4);
  });
});

// ── agent_settled handler tests ───────────────────────────

describe("agent_settled handler", () => {
  let pi: ExtensionAPI;

  beforeEach(() => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
  });

  it("registers pi.on for agent_settled", async () => {
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);

    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    const eventNames = onCalls.map((c: any) => c[0]);
    expect(eventNames).toContain("agent_settled");
  });

  it("clears stale status when session is not active (e.g. /team stop)", async () => {
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);

    const { endSession } = await import("./session/state");
    endSession();

    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    const handler = onCalls.find((c: any) => c[0] === "agent_settled")![1];

    const ui = createMockUi();
    await handler({}, { ui, signal: {} });

    // Should clear the stale status rather than returning silently
    expect(ui.setStatus).toHaveBeenCalledWith("team-members-running", undefined);
  });

  it("clears status when no members are running", async () => {
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);

    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({ name: "test", description: "", members: [] });

    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    const handler = onCalls.find((c: any) => c[0] === "agent_settled")![1];

    const ui = createMockUi();
    await handler({}, { ui, signal: { aborted: false } });

    expect(ui.setStatus).toHaveBeenCalledWith("team-members-running", undefined);
  });
});

// ── Team session state declaration (stage 0) ─────────────
// The team prompt block used to carry NO statement of authority, while the exit
// banner was fixed exactly that way (decision #24) and verified end to end.
// The declaration is the same variable applied to the entry side: it sits at the
// very top of the team block so it is read before the long role/rules sections.

describe("team session state declaration", () => {
  let pi: ExtensionAPI;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  it("injects the declaration at the top of the team block, before the first-action protocol", async () => {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "decl-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    const prompt = result.systemPrompt;

    const idxHeading = prompt.indexOf("## 当前任务：Team Lead");
    const idxDecl = prompt.indexOf("状态：你正在团队会话中（Team Lead）");
    const idxProtocol = prompt.indexOf(PROTOCOL_HEADING);

    expect(idxHeading).toBeGreaterThan(-1);
    expect(idxDecl).toBeGreaterThan(idxHeading);
    expect(idxProtocol).toBeGreaterThan(-1);
    expect(idxDecl).toBeLessThan(idxProtocol);

    // authoritative wording + team name rendered from live session state
    expect(prompt).toContain("当前唯一有效的状态");
    expect(prompt).toContain("以本提示为准");
    expect(prompt).toContain("团队会话「decl-team」");
    endSession();
  });

  it("does not inject the declaration outside a team session", async () => {
    const { endSession } = await import("./session/state");
    endSession();

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    expect(result).toBeUndefined();
  });
});

// ── TL first-action protocol prompt injection ─────────────

describe("TL first-action protocol prompt injection", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    // 测试隔离（阶段 3）：before_agent_start 现在按生效设置构建协议段，
    // 不指向临时目录会读开发者本机真实 settings.yaml。
    tmpDir = mkdtempSync(join(tmpdir(), "first-action-protocol-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  it("injects first-action protocol above the detailed iron-rule section", async () => {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    expect(result.systemPrompt).toContain("第一动作协议");

    // protocol must appear before the detailed 铁律 section
    const idxProtocol = result.systemPrompt.indexOf(PROTOCOL_HEADING);
    const idxIronRule = result.systemPrompt.indexOf("铁律：你绝不能自己做");
    expect(idxProtocol).toBeGreaterThan(-1);
    expect(idxIronRule).toBeGreaterThan(-1);
    expect(idxProtocol).toBeLessThan(idxIronRule);
    endSession();
  });

  it("bounds the 'verify with code' rule to 1-2 files (removes contradiction with delegation)", async () => {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    expect(result.systemPrompt).toContain("允许读取 1-2 个文件");
    // old wording gave the model a loophole to analyze code itself
    expect(result.systemPrompt).not.toContain("先查阅代码再给出结论");
    endSession();
  });

  it("上限 7：注入的协议写「超过 7 次」，不再写「超过 3 次」（提示词与运行时一致）", async () => {
    writeFileSync(
      join(tmpDir, "settings.yaml"),
      "tlSelfWorkGuard:\n  enabled: true\n  threshold: 7\n",
      "utf-8"
    );
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    expect(result.systemPrompt).toContain("超过 7 次");
    expect(result.systemPrompt).not.toContain("超过 3 次");
    endSession();
  });

  it("关闭：注入的协议不含「持续拦截」与「超过 … 次」，行为规则与硬门控仍在", async () => {
    writeFileSync(
      join(tmpDir, "settings.yaml"),
      "tlSelfWorkGuard:\n  enabled: false\n",
      "utf-8"
    );
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });

    const handler = getHandler("before_agent_start");
    const result = await handler({ systemPrompt: "BASE" }, { ui: createMockUi() });
    expect(result.systemPrompt).not.toContain("持续拦截");
    expect(result.systemPrompt).not.toMatch(/超过\s*\d+\s*次/);
    // 行为规则与 start_member 硬门控与开关无关
    expect(result.systemPrompt).toContain("禁止 read / bash 代码文件");
    expect(result.systemPrompt).toContain("允许读取 1-2 个文件");
    expect(result.systemPrompt).toContain("未写入前 `start_member` 会被系统拦截");
    endSession();
  });
});

// ── TL pre-dispatch guard in tool_call handler ────────────────────

describe("TL pre-dispatch guard in tool_call handler", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    // 测试隔离（阶段 2）：agent_start 现在会在团队会话活跃时解析生效设置。
    // 不指向临时目录的话，本组会读开发者本机真实 settings.yaml——本机若把上限
    // 改成 10 或关闭，下面「第 4 次被拦」的用例会随机变红。
    tmpDir = mkdtempSync(join(tmpdir(), "tl-pre-dispatch-guard-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  async function startActiveSession() {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
  }

  it("sticky-blocks after the 4th code read until dispatch happens", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    expect(read("src/a.ts")).toBeUndefined();
    expect(read("src/b.ts")).toBeUndefined();
    expect(read("src/c.ts")).toBeUndefined();

    const blocked = read("src/d.ts");
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("team_send_and_wait");

    // sticky: no escape hatch before dispatch — subsequent calls stay blocked
    expect(read("src/e.ts")).toEqual(expect.objectContaining({ block: true }));
    expect(read("src/f.ts")).toEqual(expect.objectContaining({ block: true }));
    expect(read("src/g.ts")).toEqual(expect.objectContaining({ block: true }));
  });

  it("unlocks after a dispatch: reads pass again", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    toolCall({ toolName: "read", input: { path: "src/a.ts" } });
    toolCall({ toolName: "read", input: { path: "src/b.ts" } });
    toolCall({ toolName: "read", input: { path: "src/c.ts" } });
    expect(toolCall({ toolName: "read", input: { path: "src/d.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );

    toolCall({ toolName: "team_send_and_wait", input: { tasks: [{ to: "worker", content: "go" }] } });
    expect(toolCall({ toolName: "read", input: { path: "src/e.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "bash", input: { command: "grep foo src/" } })).toBeUndefined();
  });

  it("notifies the user on the first block via ctx.ui", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    toolCall({ toolName: "read", input: { path: "src/a.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/b.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/c.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/d.ts" } }, ctx);

    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("team_send_and_wait"), "warning");
    expect(ui.setStatus).toHaveBeenCalledWith(
      "tl-pre-dispatch-guard",
      expect.stringContaining("拦截")
    );

    // after dispatch, status is cleared
    toolCall({ toolName: "team_send_and_wait", input: { tasks: [{ to: "worker", content: "go" }] } }, ctx);
    expect(ui.setStatus).toHaveBeenLastCalledWith("tl-pre-dispatch-guard", undefined);
  });

  it("never blocks .md reads", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    for (let i = 0; i < 6; i++) {
      expect(toolCall({ toolName: "read", input: { path: `doc${i}.md` } })).toBeUndefined();
    }
  });

  it("does not block code reads after a team_send_and_wait dispatch", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    toolCall({ toolName: "team_send_and_wait", input: { tasks: [{ to: "worker", content: "go" }] } });
    for (let i = 0; i < 6; i++) {
      expect(toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } })).toBeUndefined();
    }
  });

  it("set_team_name 在执行阶段白名单内，且不计入派发预算、sticky 期仍可用", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
      toolCall({ toolName: "read", input: { path: p } });
    }
    // sticky: code reads are blocked…
    expect(toolCall({ toolName: "read", input: { path: "src/d.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );
    // …but the naming tool is whitelisted AND exempt from the guard budget.
    expect(toolCall({ toolName: "set_team_name", input: { name: "登录重构" } })).toBeUndefined();
    expect(toolCall({ toolName: "set_team_name", input: { name: "登录重构2" } })).toBeUndefined();
  });

  it("agent_start resets the per-turn budget", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    const agentStart = getHandler("agent_start");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    read("src/a.ts");
    read("src/b.ts");
    read("src/c.ts");
    expect(read("src/d.ts")).toEqual(expect.objectContaining({ block: true }));

    agentStart(); // new user-message turn → fresh budget
    expect(read("src/e.ts")).toBeUndefined();
  });

  it("counts bash calls too (not just read) — sticky-blocks when mixed calls exceed threshold", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");

    // 2 reads + 1 bash = 3 calls (at threshold), should pass
    expect(toolCall({ toolName: "read", input: { path: "src/a.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "bash", input: { command: "grep foo src/*.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/b.ts" } })).toBeUndefined();

    // 4th non-management call → block, and stays sticky
    const blocked = toolCall({ toolName: "bash", input: { command: "cat src/c.ts" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("team_send_and_wait");
    expect(toolCall({ toolName: "bash", input: { command: "rg foo src/" } })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("never blocks management tools (write, edit, team_send_and_wait, etc.)", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");

    // Many management calls should never trigger the guard
    for (let i = 0; i < 10; i++) {
      expect(toolCall({ toolName: "write", input: { path: "doc.md", content: "# test" } })).toBeUndefined();
      expect(toolCall({ toolName: "edit", input: { path: "doc.md", edits: [] } })).toBeUndefined();
      expect(toolCall({ toolName: "list_members", input: {} })).toBeUndefined();
      expect(toolCall({ toolName: "get_member_log", input: { name: "w" } })).toBeUndefined();
      expect(toolCall({ toolName: "wait_and_get_member_status", input: {} })).toBeUndefined();
    }
  });

  it("allows orchestration aids (ask_user_question, todo) and never counts them toward the guard", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");

    // Planning/alignment calls are coordination, not "doing the work": many
    // calls must neither trip the threshold nor be blocked while sticky.
    for (let i = 0; i < 5; i++) {
      expect(toolCall({ toolName: "ask_user_question", input: { questions: [] } })).toBeUndefined();
      expect(toolCall({ toolName: "todo", input: { action: "list" } })).toBeUndefined();
    }

    // Budget untouched: exactly `threshold` (3) code reads still pass.
    expect(toolCall({ toolName: "read", input: { path: "src/a.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/b.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/c.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/d.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );

    // Even in sticky mode the orchestration aids stay usable.
    expect(toolCall({ toolName: "ask_user_question", input: { questions: [] } })).toBeUndefined();
    expect(toolCall({ toolName: "todo", input: { action: "create", subject: "x" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/e.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("does nothing when no team session is active", async () => {
    const { endSession } = await import("./session/state");
    endSession();
    const toolCall = getHandler("tool_call");
    for (let i = 0; i < 6; i++) {
      expect(toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } })).toBeUndefined();
    }
  });
});

// ── Design-phase read limiter (dynamic mode) in tool_call handler ────

describe("design-phase read limiter in tool_call handler", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "design-read-guard-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
    // Enter the REAL design phase via /team dynamic (flips the internal
    // teamCtx to isDynamicSession=true + dynamicPhase="design").
    const cmdDef = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmdDef.handler("dynamic", createMockContext());
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  it("blocks non-whitelisted tools in the design phase (bash etc.)", () => {
    const toolCall = getHandler("tool_call");
    const blocked = toolCall({ toolName: "bash", input: { command: "ls" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("设计阶段");
  });

  it("allows ask_user_question and todo in the design phase (orchestration aids)", () => {
    const toolCall = getHandler("tool_call");
    // Structured user questioning (grilling) and design-progress tracking are
    // legitimate design-phase work — only code work is blocked there.
    expect(toolCall({ toolName: "ask_user_question", input: { questions: [] } })).toBeUndefined();
    expect(toolCall({ toolName: "todo", input: { action: "list" } })).toBeUndefined();
  });

  it("allows set_team_name in the design phase (naming must happen before members start)", () => {
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "set_team_name", input: { name: "登录重构" } })).toBeUndefined();
  });

  it("改名成功后追加一条带新团队名的会话指针（阶段 2，写点④）", async () => {
    // 动态 import：beforeEach 的 vi.resetModules() 重建了模块注册表。
    const stateMod = await import("./session/state");
    const linkMod = await import("./session/team-link");

    const toolDef = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls
      .map(([def]: any) => def)
      .find((def: any) => def?.name === "set_team_name");
    expect(toolDef).toBeDefined();

    const sessionId = stateMod.getSessionState().sessionId!;
    // bootstrap 已写一条（未命名兜底名）——先把它留在 calls[0]，再清空重数
    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    appendEntry.mockClear();

    const result = await toolDef.execute("call-1", { name: "登录重构" }, undefined, undefined, createMockContext());
    expect(result.isError).not.toBe(true);

    // 恰好新增一条（不是重写全部）
    expect(appendEntry).toHaveBeenCalledTimes(1);
    const [customType, data] = appendEntry.mock.calls[0];
    expect(customType).toBe(linkMod.TEAM_SESSION_LINK_CUSTOM_TYPE);
    expect(data).toMatchObject({ v: 1, teamName: "登录重构", sessionId });

    // 按 sessionId 去重 → 只有最新一条参与判定
    const pointers = linkMod.findTeamSessionPointers([
      { type: "custom", customType: linkMod.TEAM_SESSION_LINK_CUSTOM_TYPE,
        data: { v: 1, teamName: stateMod.getSessionState().teamDefinition!.name, sessionId, at: 1 } },
      { type: "custom", customType, data },
    ]);
    expect(pointers).toEqual([{ teamName: "登录重构", sessionId, source: "link" }]);
  });

  it("session_shutdown removes set_team_name from the active set (no leak past the session)", () => {
    // The dynamic bootstrap activated the tool (registered + extras).
    const activatedByBootstrap = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string[];
    expect(activatedByBootstrap).toContain("set_team_name");

    const shutdown = getHandler("session_shutdown");
    (pi.getActiveTools as any).mockReturnValue(["read", "set_team_name", "add_dynamic_member", "start_member"]);
    shutdown();

    const remaining = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string[];
    expect(remaining).not.toContain("set_team_name");
    expect(remaining).not.toContain("add_dynamic_member");
    expect(remaining).toContain("read");
  });

  it("/new（全新会话）清理路径同样移除 set_team_name", () => {
    const sessionStart = getHandler("session_start");
    (pi.getActiveTools as any).mockReturnValue(["read", "set_team_name", "add_dynamic_member"]);

    sessionStart({ type: "session_start", reason: "new" }, createMockContext());

    const remaining = (pi.setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string[];
    expect(remaining).not.toContain("set_team_name");
    expect(remaining).toContain("read");
  });

  it("allows read, then soft-blocks every 4th code read with a reminder (next read passes again)", () => {
    const toolCall = getHandler("tool_call");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    expect(read("src/a.ts")).toBeUndefined();
    expect(read("src/b.ts")).toBeUndefined();
    expect(read("src/c.ts")).toBeUndefined();

    const blocked = read("src/d.ts");
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("再次调用 read");

    // soft: genuinely needed reads are retryable — NOT sticky
    expect(read("src/e.ts")).toBeUndefined();
    expect(read("src/f.ts")).toBeUndefined();
    expect(read("src/g.ts")).toBeUndefined();
    expect(read("src/h.ts")).toEqual(expect.objectContaining({ block: true })); // 8th
  });

  it("never blocks .md reads in the design phase", () => {
    const toolCall = getHandler("tool_call");
    for (let i = 0; i < 6; i++) {
      expect(toolCall({ toolName: "read", input: { path: `docs/readme${i}.md` } })).toBeUndefined();
    }
  });

  it("notifies the user on the first design-phase read block via ctx.ui", () => {
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    toolCall({ toolName: "read", input: { path: "src/a.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/b.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/c.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/d.ts" } }, ctx);

    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("read"), "warning");
    expect(ui.setStatus).toHaveBeenCalledWith("tl-design-read-guard", expect.stringContaining("read"));

    // next blocked read (8th) does NOT re-notify (firstBlock only on first)
    ui.notify.mockClear();
    toolCall({ toolName: "read", input: { path: "src/e.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/f.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/g.ts" } }, ctx);
    toolCall({ toolName: "read", input: { path: "src/h.ts" } }, ctx);
    expect(ui.notify).not.toHaveBeenCalled();
  });

  it("agent_start resets the design-phase read budget", () => {
    const toolCall = getHandler("tool_call");
    const agentStart = getHandler("agent_start");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    read("src/a.ts");
    read("src/b.ts");
    read("src/c.ts");
    expect(read("src/d.ts")).toEqual(expect.objectContaining({ block: true }));

    agentStart(); // new user-message turn → fresh budget
    expect(read("src/e.ts")).toBeUndefined();
    expect(read("src/f.ts")).toBeUndefined();
    expect(read("src/g.ts")).toBeUndefined();
    expect(read("src/h.ts")).toEqual(expect.objectContaining({ block: true })); // 4th again
  });

  it("execution-phase sticky guard does not apply in the design phase", () => {
    const toolCall = getHandler("tool_call");
    // 4+ code reads: soft blocks only, never the sticky pre-dispatch guard
    for (let i = 0; i < 8; i++) {
      const v = toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } });
      if (v) {
        expect(v.reason).toContain("设计阶段");
        expect(v.reason).not.toContain("team_send_and_wait");
      }
    }
  });
});

// ── codemode in the team whitelist (decision #58) ─────────────────────
//
// codemode（pi 内置 JS 脚本工具）在团队会话两个阶段都放行。安全性来自 pi 的嵌套
// 调用管线：脚本里的每次 tools.<name>() 都会再走一遍本 tool_call 处理器
// （pi 1.8.0：ctx.executeTool → _beforeToolCall(context, parentToolCallId)，
// dist/core/nested-tool-calls.js 与 dist/extensions/codemode/tool.js 的注释均明写
// 「tool_call/tool_result hooks … apply exactly as for direct calls」），所以白名单
// 对内层调用依然生效。本组把「内层调用与直接调用同等判定」写成可执行断言——
// 处理器不读 parentToolCallId，因此带不带它结果必须完全一致。

describe("codemode in the team whitelist (decision #58)", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "codemode-whitelist-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  async function startPredefinedSession() {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
  }

  async function enterDesignPhase() {
    // 真实进入动态设计阶段（/team dynamic），不直接改写内部状态。
    const { endSession } = await import("./session/state");
    endSession();
    const cmdDef = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmdDef.handler("dynamic", createMockContext());
  }

  it("execution phase: codemode itself is allowed", async () => {
    await startPredefinedSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "codemode", input: { code: "return 1" } })).toBeUndefined();
    expect(
      toolCall({ toolName: "codemode", input: { code: "return 2" }, parentToolCallId: "call-7" })
    ).toBeUndefined();
  });

  it("execution phase: nested calls get the same verdict as direct calls", async () => {
    await startPredefinedSession();
    const toolCall = getHandler("tool_call");
    const nested = (toolName: string, input: unknown) =>
      toolCall({ toolName, toolCallId: "call-1/1", parentToolCallId: "call-1", input });

    // 白名单内：与直接调用一致放行
    expect(nested("read", { path: "src/a.ts" })).toBeUndefined();
    expect(nested("bash", { command: "ls" })).toBeUndefined();
    expect(nested("write", { path: "notes.md", content: "# n" })).toBeUndefined();
    // 白名单外：仍被拦（脚本不是绕过白名单的通道）
    expect(nested("ctx_execute", { language: "shell", code: "ls" })).toEqual(
      expect.objectContaining({ block: true })
    );
    // 逐调用检查同样生效：非 .md 写入 / 共享上下文重定向
    expect(nested("write", { path: "src/a.ts", content: "x" })).toEqual(
      expect.objectContaining({ block: true })
    );
    const shared = nested("edit", { path: ".shared-context.md", edits: [] });
    expect(shared).toEqual(expect.objectContaining({ block: true }));
    expect(shared.reason).toContain("write_shared_context");
  });

  it("execution phase: codemode consumes the self-work budget like any non-management call", async () => {
    await startPredefinedSession();
    const toolCall = getHandler("tool_call");
    // threshold = 3（默认）：2 reads + 1 codemode = 3 → 放行
    expect(toolCall({ toolName: "read", input: { path: "src/a.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "read", input: { path: "src/b.ts" } })).toBeUndefined();
    expect(toolCall({ toolName: "codemode", input: { code: "return 1" } })).toBeUndefined();
    // 第 4 次非管理调用 → 首次拦截（sticky）；handler 只回 block+reason，firstBlock
    // 只在内部驱动通知，不出现在返回值上（见 pre-dispatch guard 单元测试）。
    const blocked = toolCall({ toolName: "codemode", input: { code: "return 2" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("team_send_and_wait");
    // sticky：codemode 也持续被拦，直到派发
    expect(toolCall({ toolName: "codemode", input: { code: "return 3" } })).toEqual(
      expect.objectContaining({ block: true })
    );
    toolCall({ toolName: "team_send_and_wait", input: { tasks: [{ to: "worker", content: "go" }] } });
    expect(toolCall({ toolName: "codemode", input: { code: "return 4" } })).toBeUndefined();
  });

  it("design phase: codemode itself is allowed (decision: both phases)", async () => {
    await enterDesignPhase();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "codemode", input: { code: "return 1" } })).toBeUndefined();
  });

  it("design phase: nested calls keep the design-phase restrictions", async () => {
    await enterDesignPhase();
    const toolCall = getHandler("tool_call");
    const nested = (toolName: string, input: unknown) =>
      toolCall({ toolName, toolCallId: "call-1/1", parentToolCallId: "call-1", input });

    expect(nested("read", { path: "README.md" })).toBeUndefined();
    const bash = nested("bash", { command: "ls" });
    expect(bash).toEqual(expect.objectContaining({ block: true }));
    expect(bash.reason).toContain("设计阶段");
    // edit 不在设计阶段白名单内；write 在白名单内但受 .md 检查约束
    expect(nested("edit", { path: "src/a.ts", edits: [] })).toEqual(
      expect.objectContaining({ block: true })
    );
    const nonMd = nested("write", { path: "src/a.ts", content: "x" });
    expect(nonMd).toEqual(expect.objectContaining({ block: true }));
    expect(nonMd.reason).toContain("设计阶段");
  });

  it("design phase: nested reads count toward the read limiter like direct reads", async () => {
    await enterDesignPhase();
    const toolCall = getHandler("tool_call");
    const nestedRead = (p: string) =>
      toolCall({ toolName: "read", input: { path: p }, toolCallId: "call-1/1", parentToolCallId: "call-1" });
    // 节奏固定 4 次：脚本不能把「批量 read」变成免提醒通道
    expect(nestedRead("src/a.ts")).toBeUndefined();
    expect(nestedRead("src/b.ts")).toBeUndefined();
    expect(nestedRead("src/c.ts")).toBeUndefined();
    expect(nestedRead("src/d.ts")).toEqual(expect.objectContaining({ block: true }));
  });
});

// ── write_shared_context gate: whitelist + direct-write interception ────

describe("write_shared_context in tool_call guard", () => {
  let pi: ExtensionAPI;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  async function startActiveSession() {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
  }

  it("write_shared_context is whitelisted during an active session", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    const verdict = toolCall({ toolName: "write_shared_context", input: { content: "# doc" } });
    expect(verdict).toBeUndefined(); // not blocked
  });

  it("blocks write to .shared-context.md and redirects to write_shared_context", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");

    const blocked = toolCall({
      toolName: "write",
      input: { path: "/tmp/sessions/test-team/abc/.shared-context.md", content: "# doc" },
    });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("write_shared_context");
  });

  it("blocks edit to .shared-context.md as well", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");

    const blocked = toolCall({
      toolName: "edit",
      input: { path: "sessions/test-team/abc/.shared-context.md", edits: [] },
    });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("write_shared_context");
  });

  it("still allows write to other .md files", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "write", input: { path: "/tmp/docs/adr-001.md", content: "# ADR" } })).toBeUndefined();
  });

  it("still blocks write to code files", async () => {
    await startActiveSession();
    const toolCall = getHandler("tool_call");
    const blocked = toolCall({ toolName: "write", input: { path: "/tmp/src/a.ts", content: "code" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("代码文件");
  });
});

// ── Agent-initiated session: full tool freedom (ADR-0003 revision) ────

// Sessions started via start_team_session (origin: "agent") no longer restrict
// the TL's tools: the early-exit branch fires BEFORE phase/whitelist resolution,
// so design + execution phases both allow write/edit (any extension), bash,
// ctx_execute, fetch_content, mcp, etc. — the same tool surface as normal mode.
// The single origin-independent rule that remains: .shared-context.md must be
// written via write_shared_context (the start_member hard gate depends on that
// tool setting the session flag — a mechanism contract, not a file-type
// restriction). User-origin sessions (/team start, /team dynamic) are untouched.

describe("agent-initiated session tool_call guard (ADR-0003 revision)", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "agent-guard-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  async function startAgentSession() {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession(
      {
        name: "test-agent-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      },
      { origin: "agent" },
    );
  }

  /**
   * Start a REAL agent-initiated session via the load-time start_team_session
   * tool (the production entry point): bootstrapDynamicSession flips the
   * internal teamCtx to isDynamicSession=true + dynamicPhase="design" and
   * starts the session with origin "agent" — no state-manipulation hacks.
   */
  async function startAgentDesignPhase() {
    const { endSession } = await import("./session/state");
    endSession();
    const toolDef = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls.find(
      ([def]: any) => def.name === "start_team_session"
    )![0];
    await toolDef.execute("id", { task: "测试使命：验证 agent 会话守卫" }, undefined, undefined, createMockContext());
  }

  it("design phase: write to a code file is allowed", async () => {
    await startAgentDesignPhase();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "write", input: { path: "/tmp/src/a.ts", content: "code" } })).toBeUndefined();
  });

  it("design phase: edit to a code file is allowed", async () => {
    await startAgentDesignPhase();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "edit", input: { path: "/tmp/src/a.ts", edits: [] } })).toBeUndefined();
  });

  it("design phase: bash is allowed (inverse of the user-origin design-phase block)", async () => {
    await startAgentDesignPhase();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "bash", input: { command: "cat src/a.ts" } })).toBeUndefined();
  });

  it("design phase: non-whitelist tools (fetch_content, ctx_execute) are allowed", async () => {
    await startAgentDesignPhase();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "fetch_content", input: { url: "https://example.com" } })).toBeUndefined();
    expect(toolCall({ toolName: "ctx_execute", input: { language: "bash", code: "ls" } })).toBeUndefined();
  });

  it("execution phase: write/edit to code files are allowed", async () => {
    await startAgentSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "write", input: { path: "src/lib.ts", content: "code" } })).toBeUndefined();
    expect(toolCall({ toolName: "edit", input: { path: "src/lib.ts", edits: [] } })).toBeUndefined();
  });

  it("execution phase: non-whitelist tool (ctx_execute) is allowed", async () => {
    await startAgentSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "ctx_execute", input: { language: "bash", code: "ls" } })).toBeUndefined();
  });

  it("design phase: write to .shared-context.md still blocked, redirected to write_shared_context", async () => {
    await startAgentDesignPhase();
    const toolCall = getHandler("tool_call");
    const blocked = toolCall({
      toolName: "write",
      input: { path: "/tmp/sessions/test-agent-team/abc/.shared-context.md", content: "# doc" },
    });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("write_shared_context");
  });

  it("execution phase: edit to .shared-context.md still blocked", async () => {
    await startAgentSession();
    const toolCall = getHandler("tool_call");
    const blocked = toolCall({
      toolName: "edit",
      input: { path: "sessions/test-agent-team/abc/.shared-context.md", edits: [] },
    });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("write_shared_context");
  });

  it("write_shared_context itself is allowed", async () => {
    await startAgentSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "write_shared_context", input: { content: "# doc" } })).toBeUndefined();
  });

  it("management tools still pass through (dispatch tracking unaffected)", async () => {
    await startAgentSession();
    const toolCall = getHandler("tool_call");
    expect(toolCall({ toolName: "team_send_and_wait", input: { tasks: [{ to: "worker", content: "go" }] } })).toBeUndefined();
    expect(toolCall({ toolName: "list_members", input: {} })).toBeUndefined();
    expect(toolCall({ toolName: "start_member", input: { name: "worker" } })).toBeUndefined();
  });

  it("regression: user-origin sessions still block code writes and design-phase bash", async () => {
    const { startSession, endSession } = await import("./session/state");

    // user-origin execution phase: code write blocked
    endSession();
    startSession({ name: "test-team", description: "Test", members: [{ name: "w", systemPrompt: "x" }] });
    const toolCall = getHandler("tool_call");
    const blockedExec = toolCall({ toolName: "write", input: { path: "/tmp/src/a.ts", content: "code" } });
    expect(blockedExec).toEqual(expect.objectContaining({ block: true }));
    expect(blockedExec.reason).toContain("代码文件");

    // user-origin design phase (real /team dynamic): code write + bash blocked
    endSession();
    const cmdDef = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmdDef.handler("dynamic", createMockContext());
    const blockedDesign = toolCall({ toolName: "write", input: { path: "/tmp/src/a.ts", content: "code" } });
    expect(blockedDesign).toEqual(expect.objectContaining({ block: true }));
    expect(blockedDesign.reason).toContain("代码文件");
    expect(toolCall({ toolName: "bash", input: { command: "ls" } })).toEqual(expect.objectContaining({ block: true }));
  });
});

// ── Session entry notice (stage 1) ────────────────────────────────

// The persistent state declaration (stage 0) states the role on every turn but
// carries no event. This layer adds the event: after entering a team session,
// the next turn(s) get one extra message (customType team-session-notice) that
// says "the switch just happened" and gives the ordered next step. It rides a
// user-initiated turn (never starts one), is bounded to 2 turns, and stops
// early once the team is operational (shared context written + a member
// started). Delivery is pi's `before_agent_start` message return: mapped to the
// user role right after the user's message, persisted as a custom entry.

describe("session entry notice", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    mockCreateMemberProcess.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "entry-notice-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(async () => {
    const { endSession } = await import("./session/state");
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  function getToolDef(name: string): any {
    const toolCalls = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls;
    return toolCalls.find((c: any) => c[0].name === name)![0];
  }

  function getTeamCommand() {
    const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls;
    return calls.find((c: any) => c[0] === "team")![1].handler;
  }

  function mockHandle(name = "worker") {
    return {
      name,
      start: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn().mockReturnValue({ name, pid: 12345, status: "running" }),
      stop: vi.fn(),
      onEvent: vi.fn(),
      sendCommand: vi.fn(),
      sendCommandAndWait: vi.fn(),
    };
  }

  /** Turn boundary as pi would call it (system prompt in, prompt out). */
  function runTurn(ctx: any = createMockContext()) {
    return getHandler("before_agent_start")({ systemPrompt: "BASE" }, ctx);
  }

  /** Enter a REAL pre-defined session through /team start (the production path). */
  async function startPredefined(teamName = "entry-team") {
    const { writeTeam } = await import("./team/store");
    writeTeam(
      {
        name: teamName,
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      } as any,
      tmpDir,
    );
    await getTeamCommand()(`start ${teamName}`, createMockContext({ cwd: process.cwd() }));
  }

  async function startDynamic() {
    await getTeamCommand()("dynamic", createMockContext({ cwd: process.cwd() }));
  }

  it("acceptance 1: /team start → the first turn returns the dispatch notice alongside the team prompt", async () => {
    await startPredefined("entry-team");
    const result = await runTurn();

    expect(result.message).toBeDefined();
    expect(result.message.customType).toBe("team-session-notice");
    // display:false — invisible in the chat history, still in the model context.
    expect(result.message.display).toBe(false);
    expect(result.message.details).toEqual({
      kind: "session-entry",
      teamName: "entry-team",
      sessionId: expect.any(String),
      variant: "dispatch",
    });
    for (const fragment of [
      "不要回复本条",
      "本提示优先于对话历史",
      "write_shared_context",
      "start_member",
      "team_send_and_wait",
    ]) {
      expect(result.message.content).toContain(fragment);
    }

    // Both coexist: the team prompt is still injected for this turn…
    expect(result.systemPrompt).toContain("当前任务：Team Lead");
    expect(result.systemPrompt).toContain("状态：你正在团队会话中（Team Lead）");
    // …and the notice is a separate message, not system-prompt text.
    expect(result.systemPrompt).not.toContain("本条不是用户输入");
  });

  it("acceptance 2: repeats on the second turn, then stops (bounded to 2 turns)", async () => {
    await startPredefined();

    const first = await runTurn();
    expect(first.message).toBeDefined();
    expect(first.message.content).toContain("前 2 个回合");

    const second = await runTurn();
    expect(second.message).toBeDefined();

    const third = await runTurn();
    expect(third.message).toBeUndefined();
    // The session is still active — only the notice window closed.
    expect(third.systemPrompt).toContain("当前任务：Team Lead");
  });

  it("acceptance 3: stops early once the team is operational (shared context + a started member)", async () => {
    await startPredefined();
    const { markSharedContextWritten } = await import("./session/state");
    markSharedContextWritten();
    mockCreateMemberProcess.mockReturnValue(mockHandle());
    await getToolDef("start_member").execute("id-3", { name: "worker" });

    const result = await runTurn();
    // Not "inject" — decideEntryNotice cleared the counter instead.
    expect(result.message).toBeUndefined();
    expect(result.systemPrompt).toContain("当前任务：Team Lead");
  });

  it("acceptance 4: after /team stop the next turn carries only the exit banner", async () => {
    await startPredefined();
    await getTeamCommand()("stop", createMockContext({ cwd: process.cwd() }));

    // History contains a team trace → the exit banner is allowed to fire.
    const tracedCtx = {
      ...createMockContext(),
      sessionManager: {
        getEntries: () => [
          {
            type: "message",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "t1", name: "team_send_and_wait", arguments: {} }],
            },
          },
        ],
      },
    };
    const result = await runTurn(tracedCtx);
    expect(result.message).toMatchObject({
      customType: "team-session-exit-notice",
      display: false,
      content: expect.stringContaining("团队会话已结束"),
    });
    expect(result.systemPrompt).toBeUndefined();
  });

  it("acceptance 5: session_start(reason:new) drops the armed notice", async () => {
    await startPredefined();

    // /new with a non-empty history → the stale-session cleanup does not fire,
    // so only the reason:"new" clearing can drop the notice (isolated check).
    await getHandler("session_start")({ type: "session_start", reason: "new" }, {
      ...createMockContext(),
      sessionManager: {
        getEntries: () => [
          { type: "message", message: { role: "user", content: "hi" } },
          { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
        ],
      },
    });

    const result = await runTurn();
    expect(result.message).toBeUndefined();
    // Session still active (proves the assertion isn't passing via teardown)
    expect(result.systemPrompt).toContain("当前任务：Team Lead");
  });

  it("acceptance 6: /team resume does not inject (the resume banner is more specific)", async () => {
    await startPredefined();
    await getTeamCommand()("stop", createMockContext({ cwd: process.cwd() }));
    await getTeamCommand()("resume entry-team", createMockContext({ cwd: process.cwd() }));

    const result = await runTurn();
    expect(result.message).toMatchObject({
      customType: "team-session-resume-notice",
      display: false,
      content: expect.stringContaining("团队会话已从中断中恢复"),
    });
    expect(result.systemPrompt).toContain("当前任务：Team Lead");
    expect(result.systemPrompt).not.toContain("团队会话已从中断中恢复");
    // Do not promise that every member retained its previous conversation.
    expect(result.message.content).not.toContain("完整对话上下文已保留");
    expect(result.message.content).toContain("取决于该成员是否有可用的会话记录");
  });

  it("阶段 4：预定义提示词逐字节注入 MEMBER_RESTART_GUIDANCE，工具清单行含 fresh? 与「尝试续接」", async () => {
    await startPredefined("guidance-team");
    const result = await runTurn();

    expect(result.systemPrompt).toContain(MEMBER_RESTART_GUIDANCE);
    const toolLine = result.systemPrompt
      .split("\n")
      .find((line: string) => line.includes("start_member(name, fresh?)"));
    expect(toolLine).toBeDefined();
    expect(toolLine).toContain("尝试续接");
  });

  it("acceptance 7: agent-initiated sessions never get the notice", async () => {
    await getToolDef("start_team_session").execute(
      "id-9",
      { task: "测试使命：验证自主会话不注入进入通知" },
      undefined,
      undefined,
      createMockContext(),
    );

    const result = await runTurn();
    expect(result.message).toBeUndefined();
    expect(result.systemPrompt).toContain("agent 自主团队会话");
  });

  it("acceptance 8: the dynamic design phase gets the design variant (no dispatch chain)", async () => {
    await startDynamic();
    const result = await runTurn();

    expect(result.message).toBeDefined();
    expect(result.message.details.variant).toBe("design");
    expect(result.message.content).toContain("设计阶段");
    expect(result.message.content).toContain("明确确认");
    expect(result.message.content).not.toContain("这一回合的动作顺序");
  });

  it("clears the armed notice on stale-session cleanup (the second entry point)", async () => {
    await startDynamic();

    // A fresh pi session was detected (<=1 entry) while the team session was
    // still marked active: the stale cleanup ends the session and must drop the
    // armed entry notice with the rest of the stale state. `reason` is not
    // "new" here, so only the cleanup path can clear it.
    await getHandler("session_start")({ type: "session_start", reason: "resume" }, {
      ...createMockContext(),
      sessionManager: { getEntries: () => [] },
    });

    const result = await runTurn();
    expect(result).toBeUndefined();
  });

  it("acceptance 9: never injects while the session is inactive", async () => {
    const result = await runTurn();
    expect(result).toBeUndefined();
  });

  it("acceptance 11: a failing notice builder degrades locally — the team prompt still lands, counter untouched", async () => {
    vi.resetModules();
    let buildAttempts = 0;
    vi.doMock("./prompts/session-transition-notice", async () => {
      const actual = await vi.importActual<
        typeof import("./prompts/session-transition-notice")
      >("./prompts/session-transition-notice");
      return {
        ...actual,
        buildSessionEntryNotice: (input: Parameters<typeof actual.buildSessionEntryNotice>[0]) => {
          buildAttempts += 1;
          // Fail only the first attempt, so the counter's behaviour on failure
          // is observable: an un-decremented counter still yields two later
          // injections (2 → 1 → 0), a decremented one only yields one.
          if (buildAttempts === 1) throw new Error("builder boom");
          return actual.buildSessionEntryNotice(input);
        },
      };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const freshPi = createMockPi();
      const mod = await import("../index");
      mod.default(freshPi);

      const cmdCalls = (freshPi.registerCommand as ReturnType<typeof vi.fn>).mock.calls;
      const cmd = cmdCalls.find((c: any) => c[0] === "team")![1].handler;
      await cmd("dynamic", createMockContext({ cwd: process.cwd() }));

      const handler = (freshPi.on as ReturnType<typeof vi.fn>).mock.calls.find(
        (c: any) => c[0] === "before_agent_start",
      )![1];

      // Turn 1: builder throws → no message, the team prompt still lands.
      const failed = await handler({ systemPrompt: "BASE" }, createMockContext());
      expect(failed.systemPrompt).toContain("当前任务：Team Lead（动态团队模式");
      expect(failed.message).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);

      // Failure did not consume a turn: turns 2 and 3 still inject, turn 4 stops.
      expect((await handler({ systemPrompt: "BASE" }, createMockContext())).message).toBeDefined();
      expect((await handler({ systemPrompt: "BASE" }, createMockContext())).message).toBeDefined();
      expect((await handler({ systemPrompt: "BASE" }, createMockContext())).message).toBeUndefined();
    } finally {
      warn.mockRestore();
      vi.doUnmock("./prompts/session-transition-notice");
      vi.resetModules();
    }
  });
});

// ── Quiescence gate wiring (decision #57, stage 2) ─────────────

// The wait gate consumes the member run-lifecycle tracker through the SECOND
// event observer attached in createAndRegisterMember (`onMemberRawEvent`).
// This test drives a real dynamic session: start a member → agent_start keeps
// the gate waiting (state table already idle) → agent_settled releases it
// without any 3-second tick (the old path needed 4 × 3 s).

describe("quiescence gate wiring (stage 2)", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    mockCreateMemberProcess.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "quiescence-wiring-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(async () => {
    const { endSession } = await import("./session/state");
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getToolDef(name: string): any {
    const toolCalls = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls;
    return toolCalls.find((c: any) => c[0].name === name)![0];
  }

  function getTeamCommand() {
    const calls = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls;
    return calls.find((c: any) => c[0] === "team")![1].handler;
  }

  function mockHandle(name = "worker") {
    return {
      name,
      start: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn().mockReturnValue({ name, pid: 12345, status: "running" }),
      stop: vi.fn().mockResolvedValue(undefined),
      onEvent: vi.fn(),
      sendCommand: vi.fn(),
      sendCommandAndWait: vi.fn(),
    };
  }

  /** Enter a dynamic session, register + start one member, and expose its handlers. */
  async function startDynamicMember() {
    await getTeamCommand()("dynamic", createMockContext({ cwd: process.cwd() }));
    await getToolDef("add_dynamic_member").execute("id-1", {
      name: "worker",
      label: "执行员",
      systemPrompt: "do work",
    });
    await getToolDef("write_shared_context").execute("id-2", { content: "# 团队上下文" });

    const handle = mockHandle("worker");
    mockCreateMemberProcess.mockReturnValue(handle);
    await getToolDef("start_member").execute("id-3", { name: "worker" });

    // Two handlers: the main event handler first, the run-lifecycle observer second.
    const handlerCalls = (handle.onEvent as ReturnType<typeof vi.fn>).mock.calls;
    expect(handlerCalls).toHaveLength(2);
    const mainHandler = handlerCalls[0][0] as (event: any) => void;
    const observer = handlerCalls[1][0] as (event: any) => void;
    /** Deliver an event exactly like member-process.notifyHandlers (FIFO). */
    const emit = (event: any) => {
      mainHandler(event);
      observer(event);
    };
    return { handle, emit, mainHandler, observer };
  }

  function executeWait(nextSteps = "收尾") {
    return getToolDef("team_send_and_wait").execute("wait-1", {
      tasks: [{ to: "worker", content: "do work" }],
      nextSteps,
    }) as Promise<any>;
  }

  it(
    "tracker 驱动门控 + 真实最后文本：agent_settled 后立即返回，[worker reply] 是真答案而非兜底文案",
    { timeout: 20_000 },
    async () => {
      const { emit } = await startDynamicMember();

      vi.useFakeTimers();
      try {
        let settled = false;
        const promise = executeWait().then((result) => {
          settled = true;
          return result;
        });

        // Dispatch is in flight (state table = working): the gate must not resolve.
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);

        // A real turn: agent_start → message_end (last assistant text) →
        // agent_end (state idle, run lifecycle still awaiting settlement → the
        // gate must STILL wait) → agent_settled.
        emit({ type: "agent_start" });
        emit({ type: "message_end", message: { role: "assistant", content: "真实最终答案" } });
        emit({ type: "agent_end" });
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);

        emit({ type: "agent_settled" });
        const result = await promise;
        expect(settled).toBe(true);
        expect(result.content[0].text).toContain("下一步计划：收尾");
        // Gate opened before the 3s auto-reply timer fired; the tool consumed
        // the pending auto-reply through the production flushAutoReply wiring.
        expect(result.content[0].text).toContain("[worker reply] 真实最终答案");
        expect(result.content[0].text).not.toContain("（任务完成，未生成报告）");
        expect(result.content[0].text).not.toContain("未收到回复");
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it(
    "成员没有文本时不凭空造回答：标未收到回复，不出现兜底占位文案",
    { timeout: 20_000 },
    async () => {
      const { emit } = await startDynamicMember();

      vi.useFakeTimers();
      try {
        const promise = executeWait();
        await vi.advanceTimersByTimeAsync(0);

        emit({ type: "agent_start" });
        emit({ type: "agent_end" });
        emit({ type: "agent_settled" });
        const result = await promise;

        expect(result.content[0].text).toContain("未收到回复");
        expect(result.content[0].text).not.toContain("（任务完成，未生成报告）");
        // A late 3s auto-reply must not fabricate a reply after the tool returned.
        await vi.advanceTimersByTimeAsync(3000);
        expect(result.content[0].text).not.toContain("（任务完成，未生成报告）");
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it(
    "probe 生产接线：运行时三项全清 → 5 秒后经真实 get_state 放行",
    { timeout: 20_000 },
    async () => {
      const { handle, emit } = await startDynamicMember();
      handle.sendCommandAndWait.mockImplementation(async (command: any) => ({
        type: "response",
        command: command.type,
        success: true,
        data:
          command.type === "get_state"
            ? { isStreaming: false, isCompacting: false, pendingMessageCount: 0 }
            : {},
      }));

      vi.useFakeTimers();
      try {
        let settled = false;
        const promise = executeWait("探针放行").then((result) => {
          settled = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync(0);

        // State table idle + run lifecycle still active (no agent_settled):
        // only the 5s probe can release this wait.
        emit({ type: "agent_start" });
        emit({ type: "agent_end" });
        // The 5s probe window starts at the first check that sees "state idle +
        // run still active" (one recheck tick after the events above).
        await vi.advanceTimersByTimeAsync(7000);

        const result = await promise;
        expect(settled).toBe(true);
        expect(result.content[0].text).toContain("下一步计划：探针放行");
        expect(
          handle.sendCommandAndWait.mock.calls.some(([command]: any[]) => command.type === "get_state")
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it(
    "probe：句柄非 running 直接算已停（不查询 get_state）",
    { timeout: 20_000 },
    async () => {
      const { handle, observer } = await startDynamicMember();
      handle.getState = vi.fn().mockReturnValue({ name: "worker", pid: null, status: "stopped" });
      // Tracker says running, state table stays idle — only the probe decides.
      observer({ type: "agent_start" });

      vi.useFakeTimers();
      try {
        const promise = getToolDef("wait_and_get_member_status").execute("status-1", {});
        await vi.advanceTimersByTimeAsync(5000);
        const result = await promise;

        expect(result.content[0].text).toContain("worker");
        expect(
          handle.sendCommandAndWait.mock.calls.some(([command]: any[]) => command.type === "get_state")
        ).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("空文本判空与 event-handler 共用 hasAutoReplyText（静态可查，防漂移）", () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(source).toContain("hasAutoReplyText(");
    // No second "trim + non-empty" predicate in index.ts.
    expect(source).not.toMatch(/\.trim\(\)\.length/);
  });
});

// ── Session-ended banner in before_agent_start ─────────────────────

// After the user exits a team session (/team stop or stop_team_session), the
// TL's history still contains the Team Lead system prompt and team-tool usage
// patterns. The teardown sets the one-shot sessionEndedNotice flag; the next
// before_agent_start consumes it and injects a banner telling the agent the
// session is over — riding the next user-initiated turn, never triggering a
// conversation of its own.

describe("session-ended banner in before_agent_start", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "session-ended-banner-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  function getTeamCommandHandler() {
    return (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
  }

  async function runStop() {
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("stop", createMockContext());
  }

  async function runBeforeAgentStart(systemPrompt = "BASE", ctx: any = { ui: createMockUi() }) {
    const handler = getHandler("before_agent_start");
    return handler({ systemPrompt }, ctx);
  }

  it("injects the session-ended banner once on the next turn after /team stop (no new conversation)", async () => {
    // Enter a real team session via /team dynamic (no YAML needed on disk)
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());

    // Turn while the session is active: normal TL prompt, no banner
    let result = await runBeforeAgentStart();
    expect(result.systemPrompt).toContain("Team Lead");
    expect(result.systemPrompt).not.toContain("团队会话已结束");

    // User exits the session via /team stop
    await runStop();

    // Next turn: the one-shot banner tells the TL the session is over and the
    // team tools are deactivated — the TL stops acting as Team Lead
    result = await runBeforeAgentStart();
    expect(result.systemPrompt).toBeUndefined();
    expect(result.message.customType).toBe("team-session-exit-notice");
    expect(result.message.content).toContain("团队会话已结束");
    expect(result.message.content).toContain("team_send_and_wait");
    expect(result.message.content).toContain("普通模式");
    // Explain why old successful calls are not proof that team mode is active.
    expect(result.message.content).toContain("以本提示为准");
    expect(result.message.content).toContain("不代表团队现在仍活跃");
    expect(result.message.content).toContain("以更新的状态为准");

    // Second turn: banner consumed — not repeated (no prompt modification at all)
    result = await runBeforeAgentStart();
    expect(result).toBeUndefined();
  });

  it("no banner when no team session was ever active", async () => {
    const result = await runBeforeAgentStart();
    expect(result).toBeUndefined();
  });

  it("drops the pending notice when a new session starts before it is consumed", async () => {
    // Exit one session, then immediately start another (/team dynamic again)
    // before any turn boundary — the stale notice must not leak into the new
    // session's prompt.
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();
    await cmdDef.handler("dynamic", createMockContext());

    const result = await runBeforeAgentStart();
    expect(result.systemPrompt).toContain("Team Lead");
    expect(result.systemPrompt).not.toContain("团队会话已结束");
  });

  it("no banner in a fresh /new conversation — session_start reason 'new' clears the pending notice", async () => {
    // /team stop leaves the notice pending…
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();

    // …then the user starts a brand-new conversation (/new): session_start
    // fires with reason "new" and must drop the stale notice.
    const sessionStart = getHandler("session_start");
    await sessionStart({ type: "session_start", reason: "new" }, createMockContext());

    // First turn of the new conversation: no banner (not even fail-open, the
    // flag is gone).
    const result = await runBeforeAgentStart();
    expect(result).toBeUndefined();
  });

  it("no banner when the current history has no team traces (e.g. /new without the session_start reason signal)", async () => {
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();

    // Fresh-conversation history: only an ordinary user message, no team tools.
    const freshCtx = {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          { type: "message", message: { role: "user", content: "hello" } },
        ],
      },
    };
    const result = await runBeforeAgentStart(undefined, freshCtx);
    expect(result).toBeUndefined();
  });

  it("banner fires when the history contains team traces (fork/resume of a team conversation)", async () => {
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();

    // Copied/restored history: an assistant team tool call is a durable trace.
    const tracedCtx = {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          {
            type: "message",
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "let me dispatch" },
                { type: "toolCall", id: "t1", name: "team_send_and_wait", arguments: {} },
              ],
            },
          },
        ],
      },
    };
    const result = await runBeforeAgentStart(undefined, tracedCtx);
    expect(result.message.content).toContain("团队会话已结束");

    // Consumed exactly once.
    const again = await runBeforeAgentStart(undefined, tracedCtx);
    expect(again).toBeUndefined();
  });

  it.each(["team-session-notice", "team-session-resume-notice"])("banner fires when the only trace is %s", async (customType) => {
    // The most common shape of this feature: the user enters a team session,
    // discusses a few turns without ever calling a team tool, then /team stop.
    // Before the entry notice counted as a trace, this history looked
    // trace-free and the exit banner was suppressed — exactly when the TL still
    // believes it is the Team Lead.
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runBeforeAgentStart(); // injects the entry notice (session still active)
    await runStop();

    const noticeOnlyCtx = {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          { type: "message", message: { role: "user", content: "我们聊聊方案" } },
          {
            type: "custom_message",
            customType,
            // Real entries carry display:false (the notice is user-invisible).
            // Trace detection looks at type + customType only, never at display —
            // that is exactly why the exit banner still fires here.
            display: false,
            content: "【系统通知｜团队会话状态】…",
          },
        ],
      },
    };
    const result = await runBeforeAgentStart(undefined, noticeOnlyCtx);
    expect(result.message.content).toContain("团队会话已结束");
  });

  it("acceptance 3: the exit banner names the entry notice as equally invalid", async () => {
    // The entry notice is a NEW user-role text that says "you are the Team
    // Lead". Without naming it, the banner and the notice would tie in the
    // history; the banner must win explicitly.
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();

    const result = await runBeforeAgentStart(undefined, {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          { type: "custom_message", customType: "team-session-notice", content: "【系统通知…】" },
        ],
      },
    });
    expect(result.message.content).toContain("团队会话已结束");
    // The cross-reference must quote text that actually exists in the
    // transcript — the notice's first-line prefix — not a paraphrase, or the
    // model cannot find it in history.
    expect(result.message.content).toContain(SESSION_ENTRY_NOTICE_ANCHOR);
    // Conditional: sessions resumed without ever arming the notice exist, so
    // the banner must not assert that a notice was present.
    expect(result.message.content).toContain("若历史里出现过");
    // The internal customType identifier never leaks into model-facing text.
    expect(result.message.content).not.toContain("team-session-notice");
  });

  it("acceptance 4: entry notice and exit banner never co-occur in one turn", async () => {
    // What the runtime halves actually show: an active turn yields the notice
    // and no banner; the turn after /team stop yields the banner and no notice.
    // They do NOT by themselves prove the structural rule — after teardown the
    // counter is also zeroed, so absence of the notice has two independent
    // causes. The structural half is pinned below by decideEntryNotice with an
    // inactive session and a full counter, which is what fails if the notice
    // decision ever moves out of the active branch.
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());

    // Turn while active: the notice fires, the banner cannot.
    const active = await runBeforeAgentStart();
    expect(active.message).toBeDefined();
    expect(active.message.customType).toBe("team-session-notice");
    expect(active.systemPrompt).not.toContain("团队会话已结束");

    // start → stop → first turn: only the banner, never both.
    await runStop();
    const after = await runBeforeAgentStart(undefined, {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          { type: "custom_message", customType: "team-session-notice", content: "【系统通知…】" },
        ],
      },
    });
    expect(after.message.customType).toBe("team-session-exit-notice");
    expect(after.message.content).toContain("团队会话已结束");
    expect(after.systemPrompt).toBeUndefined();

    // Structural half: an inactive session never injects, even with a full
    // counter and an otherwise injectable state.
    expect(
      decideEntryNotice({
        sessionActive: false,
        remaining: SESSION_ENTRY_NOTICE_MAX_TURNS,
        hasResumeBanner: false,
        sharedContextWritten: false,
        startedMemberCount: 0,
      }),
    ).toBe("none");
  });

  it("banner fires on routed member messages too (custom_message team-message trace)", async () => {
    const cmdDef = getTeamCommandHandler();
    await cmdDef.handler("dynamic", createMockContext());
    await runStop();

    const tracedCtx = {
      ui: createMockUi(),
      sessionManager: {
        getEntries: () => [
          { type: "custom_message", customType: "team-message", content: "member reply" },
        ],
      },
    };
    const result = await runBeforeAgentStart(undefined, tracedCtx);
    expect(result.message.content).toContain("团队会话已结束");
  });
});

describe("云同步启动检测挂载（阶段 3）", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;
  let calls: string[][];
  let fakeRunGit: any;

  const REMOTE_SHA = "2222222222222222222222222222222222222222";
  const CONFIG_URL = "git@github.com:me/team-defs.git";
  const okResult = (stdout = ""): any => ({
    ok: true,
    stdout,
    stderr: "",
    code: 0,
    timedOut: false,
    outputLimitExceeded: false,
    command: "git",
  });

  function routeHealthy(behind: number): (args: string[]) => any {
    const teamsDir = join(tmpDir, "teams");
    return (args) => {
      if (args[0] === "--version") return okResult("git version 2.43.0\n");
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return okResult(`${teamsDir}\n`);
      if (args[0] === "rev-parse" && args[1] === "--absolute-git-dir") return okResult(`${join(teamsDir, ".git")}\n`);
      if (args[0] === "config" && args[1] === "--get") return okResult(`${CONFIG_URL}\n`);
      if (args[0] === "symbolic-ref") return okResult("main\n");
      if (args[0] === "ls-remote") return okResult(`${REMOTE_SHA}\trefs/heads/main\n`);
      if (args[0] === "fetch") return okResult("");
      if (args[0] === "rev-list") return okResult(`${behind}\t0\n`);
      return undefined;
    };
  }

  function writeEnabledConfig(): void {
    saveSyncConfig({ enabled: true, remoteUrl: CONFIG_URL, branch: "" }, tmpDir);
  }

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "index-sync-detect-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    mkdirSync(join(tmpDir, "teams"), { recursive: true });
    calls = [];
    fakeRunGit = async (args: string[]) => {
      calls.push(args);
      return routeHealthy(3)(args) ?? okResult();
    };
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
    // 注入假执行器：测试零真实 git / 零网络
    mod.setCloudDetectOptionsForTests({ runGit: fakeRunGit, hardTimeoutMs: 500 });
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  it("session_start 触发一次启动检测并按 §7.F 通知（进程级一次：/new 不重复）", async () => {
    writeEnabledConfig();
    const sessionStart = getHandler("session_start");
    const ctx = createMockContext();
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    await new Promise((r) => setTimeout(r, 30));

    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(String((ctx.ui.notify as any).mock.calls[0][0])).toBe(
      "☁ 云端有 3 个提交尚未同步到本机（运行 /team sync 查看并同步）"
    );
    expect(calls.some((a) => a[0] === "ls-remote")).toBe(true);
    const callsAfterFirst = calls.length;

    // 同进程内 /new、/fork、/resume 不重复检测
    for (const reason of ["new", "fork", "resume"]) {
      await sessionStart({ type: "session_start", reason }, createMockContext());
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(calls.length).toBe(callsAfterFirst);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("reason === 'reload' 跳过检测（扩展热重载不触发网络）", async () => {
    writeEnabledConfig();
    const sessionStart = getHandler("session_start");
    const ctx = createMockContext();
    await sessionStart({ type: "session_start", reason: "reload" }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.length).toBe(0);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("未配置（默认无 sync.yaml）→ 零 git 调用、零通知（测试零真实网络）", async () => {
    const sessionStart = getHandler("session_start");
    const ctx = createMockContext();
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.length).toBe(0);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("非 TUI 模式静默降级：零调用、不抛错", async () => {
    writeEnabledConfig();
    const sessionStart = getHandler("session_start");
    const ctx = createMockContext({ mode: "rpc", hasUI: false } as any);
    expect(() => sessionStart({ type: "session_start", reason: "startup" }, ctx)).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.length).toBe(0);
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("成员进程（TEAM_ROLE）早退：完全不注册 session_start（结构性零检测）", async () => {
    process.env.TEAM_ROLE = "worker";
    try {
      vi.resetModules();
      const memberPi = createMockPi();
      const mod = await import("../index");
      mod.default(memberPi);
      const eventNames = (memberPi.on as ReturnType<typeof vi.fn>).mock.calls.map((c: any) => c[0]);
      expect(eventNames).not.toContain("session_start");
    } finally {
      delete process.env.TEAM_ROLE;
    }
  });
});

describe("per-session settings wiring (阶段 2)", () => {
  let pi: ExtensionAPI;
  let sessionSettingsMod: typeof import("./settings/session-settings");
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    // 测试卫生（阶段 3）：本块会触发 session_start（云同步启动检测挂载点），
    // 必须把数据目录指向临时目录——否则会读真实 ~/.pi/top-notch-team/sync.yaml，
    // 在开发者机器上可能产生真实网络访问。
    tmpDir = mkdtempSync(join(tmpdir(), "index-session-settings-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
    sessionSettingsMod = await import("./settings/session-settings");
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
    sessionSettingsMod.resetSessionSettingsState();
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  function ctxWithSessionId(sessionId?: string) {
    return createMockContext({
      sessionManager: {
        getEntries: vi.fn().mockReturnValue([]),
        getSessionId: sessionId ? vi.fn().mockReturnValue(sessionId) : undefined,
      } as any,
    });
  }

  it("session_start records the sessionId — a later session change clears the overlay (reconcile 兜底, shutdown 缺失时也清除)", async () => {
    const sessionStart = getHandler("session_start");
    await sessionStart({ type: "session_start" }, ctxWithSessionId("session-A"));
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(5);
    // 会话切换（例如 /new 后 shutdown 事件丢失）：session_start 的 reconcile 兜底清除
    await sessionStart({ type: "session_start" }, ctxWithSessionId("session-B"));
    expect(sessionSettingsMod.getSessionSettings()).toEqual({});
  });

  it("same-session session_start keeps the overlay (reconcile 同 ID 保留)", async () => {
    const sessionStart = getHandler("session_start");
    await sessionStart({ type: "session_start" }, ctxWithSessionId("session-A"));
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    await sessionStart({ type: "session_start" }, ctxWithSessionId("session-A"));
    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(5);
  });

  it("session_start with an unavailable session id is fail-open (overlay kept)", async () => {
    const sessionStart = getHandler("session_start");
    await sessionStart({ type: "session_start" }, ctxWithSessionId());
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    await sessionStart({ type: "session_start" }, ctxWithSessionId());
    expect(sessionSettingsMod.getSessionSettings().waitTimeoutMinutes).toBe(5);
  });

  it("session_shutdown clears the overlay unconditionally (no active team session)", async () => {
    // 无任何团队会话活跃（fresh load 默认状态）：清除逻辑必须无条件执行
    const shutdown = getHandler("session_shutdown");
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    await shutdown({ type: "session_shutdown" });
    expect(sessionSettingsMod.getSessionSettings()).toEqual({});
  });

  it("session_shutdown keeps the snapshot (只清内存, resume 恢复通道保留)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "index-session-settings-"));
    try {
      const sessionDir = join(tmpDir, "sessions", "team-a", "sid-1");
      sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
      expect(sessionSettingsMod.saveSessionSettingsSnapshot(sessionDir)).toBe(true);

      const shutdown = getHandler("session_shutdown");
      await shutdown({ type: "session_shutdown" });

      expect(sessionSettingsMod.getSessionSettings()).toEqual({});
      expect(existsSync(sessionSettingsMod.getSessionSettingsSnapshotPath(sessionDir))).toBe(true);
      // 跨进程 resume 语义：快照仍可恢复
      expect(sessionSettingsMod.loadSessionSettingsSnapshot(sessionDir, "session-B")).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("manifest ownership wiring: session_start feeds the pi session id into the manifest (survives shutdown)", async () => {
    // 动态 import：beforeEach 的 vi.resetModules() 会重建模块注册表，静态 import 的
    // 实例与 index.ts 用的是不同副本（与同块 sessionSettingsMod 同理）。
    const stateMod = await import("./session/state");
    const manifestMod = await import("./session/manifest");
    const team = { name: "wired-team", description: "接线测试", members: [] };

    const sessionStart = getHandler("session_start");
    await sessionStart({ type: "session_start" }, ctxWithSessionId("pi-session-A"));

    // /team start 路径：开团队会话 + 同步清单
    stateMod.startSession(team as any, { sessionId: "sid-1" });
    expect(manifestMod.syncActiveManifest()).toBe(true);

    const path = manifestMod.getManifestPath(tmpDir, "wired-team", "sid-1");
    expect(manifestMod.readManifestFile(path)!.piSessionId).toBe("pi-session-A");

    // session_shutdown 不写清单，也不清所有权字段（resetManifestRuntimeContext 不碰它）
    const shutdown = getHandler("session_shutdown");
    await shutdown({ type: "session_shutdown" });

    // 真正的回归点：shutdown 之后**同一个 pi 会话**里再开一个团队会话，
    // 新清单仍带该 pi 会话 id（否则「/team stop → /team start」会丢身份）
    stateMod.startSession(team as any, { sessionId: "sid-2" });
    expect(manifestMod.syncActiveManifest()).toBe(true);
    expect(
      manifestMod.readManifestFile(manifestMod.getManifestPath(tmpDir, "wired-team", "sid-2"))!.piSessionId
    ).toBe("pi-session-A");
  });

  it("wiring lock: index.ts reads settings ONLY through the getEffectiveSettings entry", async () => {
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf-8");
    const gatewaySource = readFileSync(
      new URL("../src/setup/gateway-wiring.ts", import.meta.url),
      "utf-8"
    );
    const runtimeSource = readFileSync(
      new URL("../src/setup/member-runtime-wiring.ts", import.meta.url),
      "utf-8"
    );
    // 阶段 5：合并层入口收敛到 session-settings.loadEffectiveSettings——
    // index.ts 与拆出的 setup 接线模块内不得再有裸 loadSettings 调用点（静态扫描守卫覆盖全仓）
    const loadSettingsCallSites =
      (source.match(/\bloadSettings\(/g) ?? []).length +
      (gatewaySource.match(/\bloadSettings\(/g) ?? []).length +
      (runtimeSource.match(/\bloadSettings\(/g) ?? []).length;
    expect(loadSettingsCallSites).toBe(0);
    // 唯一入口形态：委托合并层
    expect(source).toContain("loadEffectiveSettings(getRootDir())");
    // 14 个消费点全部经 getEffectiveSettings：getAutoCompact×2 / getCoalescing /
    // getPeerMessagingAllowed（P2）/ getSettings（tlToolsDeps）+ buildMemberConfig 两
    // 调用点（start_member、startResumedMember）/ start_team_session getSettings
    // （阶段② L2 execute 门控）/ startTeamSessionVisible（阶段③ L1 可见性门控）/
    // 阶段 2：回合边界 TL 亲自分析限制（resolveTlSelfWorkGuard，团队会话才读）/
    // 阶段 3：提示词构建处的同一限制解析（getSelfWorkGuardForPrompt）/
    // 实验入口的自主开团权限检查（isGatewayActionAllowed）/
    // 闲置成员释放扫描器（阶段 1：每轮扫描实时读取开关与阈值）/
    // 唤醒服务的配置重建（阶段 2：唤醒时按当前设置重建成员配置）。
    // 计数是刻意锁死的：新增消费点必须经合并层，且这里要同步 +1（而不是静默漂移）。
    const effectiveCalls = [
      ...(source.match(/getEffectiveSettings\(\)/g) ?? []),
      ...(gatewaySource.match(/getEffectiveSettings\(\)/g) ?? []),
      ...(runtimeSource.match(/getEffectiveSettings\(\)/g) ?? []),
    ];
    expect(effectiveCalls.length).toBe(14);
  });
});

describe("P2: TL thinking-level tracking（memberThinkingLevel follow 事件接线）", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    mockCreateMemberProcess.mockReset();
    tmpDir = mkdtempSync(join(tmpdir(), "index-tl-thinking-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  function getToolDef(name: string): any {
    const toolCalls = (pi.registerTool as ReturnType<typeof vi.fn>).mock.calls;
    return toolCalls.find((c: any) => c[0].name === name)![0];
  }

  function mockHandle() {
    return {
      name: "coder",
      start: vi.fn().mockResolvedValue(undefined),
      getState: vi.fn().mockReturnValue({ name: "coder", pid: 12345, status: "running" }),
      stop: vi.fn(),
      onEvent: vi.fn(),
      sendCommand: vi.fn(),
      sendCommandAndWait: vi.fn(),
    };
  }

  /** 进入动态会话 + 注册成员 + 写共享上下文（start_member 前置） */
  async function setupDynamicSession() {
    const cmdDef = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmdDef.handler("dynamic", createMockContext());
    const addMember = getToolDef("add_dynamic_member");
    await addMember.execute("id-1", {
      name: "coder",
      label: "编码员",
      systemPrompt: "你是一个编码员",
    });
    const writeCtx = getToolDef("write_shared_context");
    await writeCtx.execute("id-2", { content: "# 团队上下文\n成员：coder" });
  }

  function reasoningRegistry(
    extra: Record<string, unknown> = {}
  ): { getAvailable: () => any[] } {
    return {
      getAvailable: () => [
        {
          provider: "anthropic",
          id: "claude-sonnet-4-5",
          reasoning: true,
          thinkingLevelMap: undefined,
          ...extra,
        },
      ],
    };
  }

  it("session_start 快照 ctx.thinkingLevel + thinking_level_select 更新 → start_member follow 附注与 spawn 参数（快照语义）", async () => {
    const { setSessionSetting } = await import("./settings/session-settings");
    setSessionSetting("memberThinkingLevel", { mode: "follow" });
    // session_start 必须先于团队会话（真实 pi 时序）：TL 级别 = high +
    // 模型 = anthropic/claude-sonnet-4-5（registry 缓存）
    const sessionStart = getHandler("session_start");
    await sessionStart(
      { type: "session_start" },
      createMockContext({
        model: { provider: "anthropic", id: "claude-sonnet-4-5" } as any,
        thinkingLevel: "high" as any,
        modelRegistry: reasoningRegistry() as any,
      })
    );
    await setupDynamicSession();

    // start_member：follow + TL=high + 成员模型支持 high → spawn 参数含 --thinking high
    mockCreateMemberProcess.mockReturnValue(mockHandle());
    const startMember = getToolDef("start_member");
    const r1 = await startMember.execute("id-3", { name: "coder" });
    expect(r1.content[0].text).toContain("思考强度：high（跟随 TL，模型支持该级别）");
    expect(mockCreateMemberProcess.mock.calls[0][0].thinking).toBe("high");
    expect(mockCreateMemberProcess.mock.calls[0][0].model).toBe("anthropic/claude-sonnet-4-5");

    // thinking_level_select：TL 切到 low → 新 spawn 用新级别（快照语义）
    const tls = getHandler("thinking_level_select");
    tls({ type: "thinking_level_select", level: "low", previousLevel: "high" });
    const addMember2 = getToolDef("add_dynamic_member");
    await addMember2.execute("id-4", {
      name: "coder2",
      label: "编码员2",
      systemPrompt: "你是一个编码员",
    });
    const r2 = await startMember.execute("id-5", { name: "coder2" });
    expect(r2.content[0].text).toContain("思考强度：low（跟随 TL，模型支持该级别）");
    expect(mockCreateMemberProcess.mock.calls[1][0].thinking).toBe("low");
  });

  it("follow + 成员模型不支持 TL 级别 → spawn 无 flag + 降级附注（fail-open 不 clamp）", async () => {
    const { setSessionSetting } = await import("./settings/session-settings");
    setSessionSetting("memberThinkingLevel", { mode: "follow" });
    // 成员模型 thinkingLevelMap 将 high 映射为 null → 支持集不含 high
    const sessionStart = getHandler("session_start");
    await sessionStart(
      { type: "session_start" },
      createMockContext({
        model: { provider: "anthropic", id: "claude-sonnet-4-5" } as any,
        thinkingLevel: "high" as any,
        modelRegistry: reasoningRegistry({ thinkingLevelMap: { high: null } }) as any,
      })
    );
    await setupDynamicSession();

    mockCreateMemberProcess.mockReturnValue(mockHandle());
    const startMember = getToolDef("start_member");
    const r1 = await startMember.execute("id-3", { name: "coder" });
    expect(r1.content[0].text).toContain("思考强度：跟随 TL，但模型不支持该级别，保持默认");
    expect(mockCreateMemberProcess.mock.calls[0][0].thinking).toBeUndefined();
  });

  it("follow + TL 级别未知（session runtime 未提供）→ spawn 无 flag + 未知附注（fail-open）", async () => {
    const { setSessionSetting } = await import("./settings/session-settings");
    setSessionSetting("memberThinkingLevel", { mode: "follow" });
    // session_start 不提供 thinkingLevel（事件也未到）→ 快照保持 undefined
    const sessionStart = getHandler("session_start");
    await sessionStart(
      { type: "session_start" },
      createMockContext({
        model: { provider: "anthropic", id: "claude-sonnet-4-5" } as any,
        modelRegistry: reasoningRegistry() as any,
      })
    );
    await setupDynamicSession();

    mockCreateMemberProcess.mockReturnValue(mockHandle());
    const startMember = getToolDef("start_member");
    const r1 = await startMember.execute("id-3", { name: "coder" });
    expect(r1.content[0].text).toContain("思考强度：跟随 TL（TL 级别未知，保持默认）");
    expect(mockCreateMemberProcess.mock.calls[0][0].thinking).toBeUndefined();
  });

  // ── 阶段 2：fresh 透传（index → buildMemberConfig → spawn 配置）──
  it("阶段 2：start_member(fresh:true) 经 index 透传到配置层（不续接 + 归档；普通启动的自动续接由配置层用例覆盖）", async () => {
    await setupDynamicSession();
    mockCreateMemberProcess.mockReturnValue(mockHandle());
    const startMember = getToolDef("start_member");
    const { getRootDir } = await import("./config");
    const { getSessionState } = await import("./session/state");
    const { listMemberSessionFiles } = await import("./process/member-session");

    const session = getSessionState();
    const sessionRoot = join(
      getRootDir(),
      "sessions",
      session.teamDefinition!.name,
      session.sessionId!,
    );
    // 模拟「上一次会话」留下的会话文件
    const coderDir = join(sessionRoot, "coder");
    mkdirSync(coderDir, { recursive: true });
    writeFileSync(join(coderDir, "old.jsonl"), "{}\n");

    const freshResult = await startMember.execute("id-fresh", { name: "coder", fresh: true });
    expect(freshResult.content[0].text).toContain("全新会话");
    expect(freshResult.content[0].text).toContain("已归档 1 个");
    expect(freshResult.details.sessionMode).toBe("fresh");
    // fresh → 配置不带续接（即使归档失败也保证这一次干净）
    expect(mockCreateMemberProcess.mock.calls[0][0].resume).toBeUndefined();
    // 真实归档：成员会话目录内不再有 .jsonl
    expect(listMemberSessionFiles(coderDir)).toEqual([]);
  });
});

describe("per-session settings active-period wiring (阶段 3)", () => {
  let pi: ExtensionAPI;
  let sessionSettingsMod: typeof import("./settings/session-settings");

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
    sessionSettingsMod = await import("./settings/session-settings");
  });

  afterEach(() => {
    sessionSettingsMod.resetSessionSettingsState();
  });

  function getTeamCommandHandler() {
    return (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
  }

  it("onSessionStart sets the active session dir — team-active sets write snapshots immediately; onSessionEnd clears it", async () => {
    const setActiveSpy = vi.spyOn(sessionSettingsMod, "setActiveSessionDir");
    const cmdDef = getTeamCommandHandler();

    // /team dynamic → onSessionStart → activeSessionDir = 会话目录
    await cmdDef.handler("dynamic", createMockContext());
    expect(setActiveSpy).toHaveBeenCalled();
    const lastArg = setActiveSpy.mock.calls.at(-1)![0] as string;
    expect(lastArg).toContain(join("sessions", "_dynamic_"));

    // 团队活跃期 set → 即时写盘（文件内容断言）
    sessionSettingsMod.setSessionSetting("waitTimeoutMinutes", 5);
    const snapshotPath = join(lastArg, "session-settings.yaml");
    expect(existsSync(snapshotPath)).toBe(true);
    expect(readFileSync(snapshotPath, "utf-8")).toContain("waitTimeoutMinutes: 5");

    // /team stop → onSessionEnd → 清除活跃目录（此后变更纯内存）
    await cmdDef.handler("stop", createMockContext());
    expect(setActiveSpy).toHaveBeenLastCalledWith(null);
    sessionSettingsMod.setSessionSetting("memberThinkingLevel", { mode: "fixed", level: "low" });
    expect(readFileSync(snapshotPath, "utf-8")).not.toContain("memberThinkingLevel");
  });

  it("wiring lock: snapshot load exists ONLY in the resume path (S4: 非 resume 新团队结构性拿不到快照)", async () => {
    const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf-8");
    expect(indexSource.includes("loadSessionSettingsSnapshot")).toBe(false);
    const resumeSource = readFileSync(
      new URL("./commands/handlers/resume-handler.ts", import.meta.url),
      "utf-8"
    );
    // handleResume 内唯一加载点（startResumedMember 之前）
    expect((resumeSource.match(/loadSessionSettingsSnapshot\(/g) ?? []).length).toBe(1);
  });
});

// ── 阶段 2：TL 亲自分析限制可配置（开关 / 次数 / 回合边界）──────────
// Handlers 只做「按当前配置判定」，配置在回合边界（agent_start）解析一次——
// 所以每个用例都显式跑 agent_start，模拟真实回合开始。

describe("TL self-work guard configurability (阶段 2)", () => {
  let pi: ExtensionAPI;
  let tmpDir: string;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    tmpDir = mkdtempSync(join(tmpdir(), "tl-self-work-guard-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
  });

  afterEach(() => {
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function getHandler(name: string): Function {
    const onCalls = (pi.on as ReturnType<typeof vi.fn>).mock.calls;
    return onCalls.find((c: any) => c[0] === name)![1];
  }

  async function startActiveSession() {
    const { startSession, endSession } = await import("./session/state");
    endSession();
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
  }

  async function enterDesignPhase() {
    const cmdDef = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmdDef.handler("dynamic", createMockContext());
  }

  function writeSettings(yaml: string): void {
    writeFileSync(join(tmpDir, "settings.yaml"), yaml, "utf-8");
  }

  /** 断言：没有任何「警示」类状态栏写入（undefined = 清除，允许）。 */
  function statusWrites(ui: ReturnType<typeof createMockUi>): unknown[][] {
    return ui.setStatus.mock.calls.filter((c: any[]) => c[1] !== undefined);
  }

  it("关闭后连读 6 个代码文件全放行：零通知、零状态栏、零计数（验收 1）", async () => {
    writeSettings("tlSelfWorkGuard:\n  enabled: false\n");
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    agentStart({}, ctx);
    for (let i = 0; i < 6; i++) {
      expect(toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } }, ctx)).toBeUndefined();
    }
    expect(ui.notify).not.toHaveBeenCalled();
    expect(statusWrites(ui)).toEqual([]);
    // 计数为 0 由单元测试锁定（guard 不对外暴露实例）；这里锁「放行 + 无告警」。
  });

  it("关闭后混杂工具也不拦（bash/web_search 同样放行）", async () => {
    writeSettings("tlSelfWorkGuard:\n  enabled: false\n");
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    agentStart({}, undefined);
    for (let i = 0; i < 5; i++) {
      expect(toolCall({ toolName: "bash", input: { command: "grep foo src/" } })).toBeUndefined();
      expect(toolCall({ toolName: "web_search", input: { query: "x" } })).toBeUndefined();
    }
  });

  it("上限 5：前 5 次放行，第 6 次拦截，文案含「5 次/回合」与 write_shared_context（验收 2）", async () => {
    writeSettings("tlSelfWorkGuard:\n  enabled: true\n  threshold: 5\n");
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    agentStart({}, undefined);

    for (let i = 0; i < 5; i++) {
      expect(toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } })).toBeUndefined();
    }
    const blocked = toolCall({ toolName: "read", input: { path: "src/g.ts" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("5 次/回合");
    expect(blocked.reason).toContain("write_shared_context");
    // 仍必须提到解锁方式（既有语义不变）
    expect(blocked.reason).toContain("team_send_and_wait");
    // sticky 保持
    expect(toolCall({ toolName: "read", input: { path: "src/h.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("首次拦截的用户通知带上限与豁免提示（add_dynamic_member）", async () => {
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    agentStart({}, ctx);
    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
      toolCall({ toolName: "read", input: { path: p } }, ctx);
    }
    // 通知必须点出「还有哪些动作合法」，否则被拦的模型只会换个工具继续试
    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("add_dynamic_member"),
      "warning"
    );
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("3 次/回合"), "warning");
    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("write_shared_context"),
      "warning"
    );
  });

  it("坏 YAML：按默认（开启、3）工作，且处理器不抛错（无 Extension failed，验收 4）", async () => {
    writeSettings("tlSelfWorkGuard: {enabled: false\n"); // 故意损坏
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");

    // 事件处理器抛错会被 pi 包成 `Extension failed, blocking execution` ——
    // 直接断言不抛（工具调用事件没有异常兜底，抛错会阻断每一次工具调用）。
    expect(() => agentStart({}, undefined)).not.toThrow();
    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
      expect(() => toolCall({ toolName: "read", input: { path: p } })).not.toThrow();
    }
    // 默认值 = 改造前行为：第 4 次拦截
    expect(toolCall({ toolName: "read", input: { path: "src/d.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("设计阶段关闭：连读 8 个全放行、零通知（验收 3a）", async () => {
    writeSettings("tlSelfWorkGuard:\n  enabled: false\n");
    await enterDesignPhase();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    agentStart({}, ctx);
    for (let i = 0; i < 8; i++) {
      expect(toolCall({ toolName: "read", input: { path: `src/f${i}.ts` } }, ctx)).toBeUndefined();
    }
    expect(ui.notify).not.toHaveBeenCalled();
    expect(statusWrites(ui)).toEqual([]);
  });

  it("设计阶段开启（默认）：第 4 次仍被软提醒（验收 3b，既有行为不变）", async () => {
    await enterDesignPhase();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    agentStart({}, undefined);

    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
      expect(toolCall({ toolName: "read", input: { path: p } })).toBeUndefined();
    }
    const blocked = toolCall({ toolName: "read", input: { path: "src/d.ts" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
    expect(blocked.reason).toContain("再次调用 read");
    // 软提醒：下一次放行
    expect(toolCall({ toolName: "read", input: { path: "src/e.ts" } })).toBeUndefined();
  });

  it("回合边界生效：回合内改设置不改变当前回合，下一回合生效", async () => {
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    agentStart({}, undefined);
    read("src/a.ts");
    read("src/b.ts");
    read("src/c.ts");
    expect(read("src/d.ts")).toEqual(expect.objectContaining({ block: true })); // sticky

    // TL 回答过程中把限制关掉 —— 当前回合仍按旧值（回合内不重读设置）
    writeSettings("tlSelfWorkGuard:\n  enabled: false\n");
    expect(read("src/e.ts")).toEqual(expect.objectContaining({ block: true }));

    // 下一回合边界：新配置生效
    agentStart({}, undefined);
    for (let i = 0; i < 6; i++) {
      expect(read(`src/f${i}.ts`)).toBeUndefined();
    }
  });

  it("把上限从 3 调到 7 后，第 8 次才拦（下一回合生效）", async () => {
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const read = (p: string) => toolCall({ toolName: "read", input: { path: p } });

    writeSettings("tlSelfWorkGuard:\n  enabled: true\n  threshold: 7\n");
    agentStart({}, undefined);
    for (let i = 0; i < 7; i++) {
      expect(read(`src/f${i}.ts`)).toBeUndefined();
    }
    expect(read("src/g.ts")).toEqual(expect.objectContaining({ block: true }));
  });

  it("首次拦截通知的指针逐字对应菜单项名（不是死指针）", async () => {
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    const ui = createMockUi();
    const ctx = { ui };

    agentStart({}, ctx);
    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
      toolCall({ toolName: "read", input: { path: p } }, ctx);
    }
    // 与守卫拦截文案同一指针形态：/team setting →「TL 亲自分析限制」
    expect(ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("可在 /team setting →「TL 亲自分析限制」调整或关闭"),
      "warning"
    );
  });

  it("链式回归：粘滞 → write_shared_context 放行 → start_member 放行 → 派发 → read 放行（验收 5）", async () => {
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");

    agentStart({}, undefined);
    for (const p of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
      toolCall({ toolName: "read", input: { path: p } });
    }
    expect(toolCall({ toolName: "read", input: { path: "src/d.ts" } })).toEqual(
      expect.objectContaining({ block: true })
    );

    // 协议第 1 步：写入共享上下文（否则 start_member 被硬门控拒绝）
    expect(
      toolCall({ toolName: "write_shared_context", input: { content: "# ctx" } })
    ).toBeUndefined();
    // 协议第 2 步：启动成员
    expect(toolCall({ toolName: "start_member", input: { name: "worker" } })).toBeUndefined();
    // 协议第 3 步：派发（解锁）
    expect(
      toolCall({
        toolName: "team_send_and_wait",
        input: { tasks: [{ to: "worker", content: "go" }] },
      })
    ).toBeUndefined();
    // 派发后的读取视为协调/审阅
    expect(toolCall({ toolName: "read", input: { path: "src/after.ts" } })).toBeUndefined();
  });

  it("关闭态下协议工具仍然可用（write_shared_context / start_member / 派发）", async () => {
    writeSettings("tlSelfWorkGuard:\n  enabled: false\n");
    await startActiveSession();
    const agentStart = getHandler("agent_start");
    const toolCall = getHandler("tool_call");
    agentStart({}, undefined);

    expect(
      toolCall({ toolName: "write_shared_context", input: { content: "# ctx" } })
    ).toBeUndefined();
    expect(toolCall({ toolName: "start_member", input: { name: "worker" } })).toBeUndefined();
    expect(
      toolCall({
        toolName: "team_send_and_wait",
        input: { tasks: [{ to: "worker", content: "go" }] },
      })
    ).toBeUndefined();
  });
});
