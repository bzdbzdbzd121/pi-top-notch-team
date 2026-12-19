import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMockContext } from "./test/fixtures/mock-extension-api";
import { SESSION_ENTRY_NOTICE_CUSTOM_TYPE } from "./prompts/session-transition-notice";
import {
  INTERRUPTED_NOTICE_ANCHOR,
  TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE,
} from "./prompts/interrupted-notice";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "./session/team-link";

vi.mock("./process/member-process", () => ({
  createMemberProcess: vi.fn(),
  hasSessionFiles: () => false,
}));

const SESSION_ID = "mx4zzc6x-z5rn";
const TEAM = "notice-team";
const PI_SESSION = "pi-session-A";
const LAST_ACTIVE = new Date(2026, 11, 2, 3, 10).getTime();

function createMockPi(): ExtensionAPI {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => tools.push(def)),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerMessageRenderer: vi.fn(),
    on: vi.fn(),
    sendMessage: vi.fn(),
    getAllTools: vi.fn(() => tools),
    getActiveTools: vi.fn(() => tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
    appendEntry: vi.fn(),
    setSessionName: vi.fn(),
    getSessionName: vi.fn(() => undefined),
    setLabel: vi.fn(),
    setModel: vi.fn(async () => true),
    getThinkingLevel: vi.fn(() => "off"),
    setThinkingLevel: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    events: { on: vi.fn(), emit: vi.fn() },
    exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
  } as any;
}

/** 团队痕迹：本会话里进过团队（进场通知是 custom_message + trace 类型）。 */
function teamTraceEntry() {
  return {
    type: "custom_message",
    customType: SESSION_ENTRY_NOTICE_CUSTOM_TYPE,
    content: "【系统通知｜团队会话状态】…",
    display: false,
    details: { kind: "session-entry", teamName: TEAM, sessionId: SESSION_ID, variant: "dispatch" },
  };
}

function pointerEntry() {
  return { type: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE, data: { v: 1, teamName: TEAM, sessionId: SESSION_ID } };
}

describe("模型侧一次性提示（恢复提示阶段 4）", () => {
  let rootDir: string;
  let pi: ExtensionAPI;

  async function load() {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createMockPi();
    const mod = await import("../index");
    mod.default(pi);
    return pi;
  }

  function handler(name: string): Function {
    const call = (pi.on as ReturnType<typeof vi.fn>).mock.calls.find((c: any) => c[0] === name);
    if (!call) throw new Error(`${name} not registered`);
    return call[1];
  }

  function writeManifest(overrides: Record<string, unknown> = {}) {
    const dir = join(rootDir, "sessions", TEAM, SESSION_ID);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "session.json"),
      JSON.stringify({
        version: 1,
        teamName: TEAM,
        sessionId: SESSION_ID,
        origin: "user",
        isDynamic: false,
        dynamicPhase: "execution",
        status: "active",
        startedAt: LAST_ACTIVE,
        lastActiveAt: LAST_ACTIVE,
        sharedContextWritten: true,
        goal: null,
        agentInitiatedTask: null,
        members: [],
        startedMembers: ["analyst"],
        memberPids: {},
        piSessionId: PI_SESSION,
        ...overrides,
      })
    );
  }

  function ctxWith(entries: unknown[]) {
    return createMockContext({
      sessionManager: {
        getEntries: vi.fn(() => entries),
        buildContextEntries: vi.fn(() => entries),
        getSessionId: vi.fn(() => PI_SESSION),
        getBranch: vi.fn(() => []),
        getLeafId: vi.fn(() => "leaf-1"),
      } as any,
    } as any);
  }

  /** 返回本回合 before_agent_start 注入的 notice（若命中）。 */
  async function beforeAgentStart(ctx: any): Promise<any> {
    return await handler("before_agent_start")({ systemPrompt: "BASE" }, ctx);
  }

  function injectedCustomType(result: any): string | undefined {
    return result?.message?.customType;
  }

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "index-interrupted-notice-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    await load();
  });

  afterEach(async () => {
    const state = await import("./session/state");
    state.endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("arms on startup detection and injects exactly once, at the user turn boundary", async () => {
    writeManifest();
    const entries = [teamTraceEntry(), pointerEntry()];
    const ctx = ctxWith(entries);

    handler("session_start")({ type: "session_start", reason: "startup" }, ctx);

    // 第一回合：注入
    const first = await beforeAgentStart(ctx);
    expect(injectedCustomType(first)).toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
    expect(first.message.display).toBe(false);
    expect(first.message.content).toContain(INTERRUPTED_NOTICE_ANCHOR);
    expect(first.message.content).toContain(`/team resume ${SESSION_ID} --all`);
    // 一次性通知只搭 message，不改写系统提示词（否则缓存前缀会断）
    expect(first.systemPrompt).toBeUndefined();

    // 第二回合：不再出现
    const second = await beforeAgentStart(ctx);
    expect(injectedCustomType(second)).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
  });

  it("先 /team resume 则不注入，标记一并清除", async () => {
    writeManifest();
    const entries = [teamTraceEntry(), pointerEntry()];
    const ctx = ctxWith(entries);
    handler("session_start")({ type: "session_start", reason: "startup" }, ctx);

    // 用户在下一回合前恢复了团队会话
    const cmd = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    // --all：manifest 的 cwd 是写入时的进程目录，mock ctx 的 cwd 与它不同
    await cmd.handler("resume --all", ctx);
    const state = await import("./session/state");
    expect(state.getSessionState().active).toBe(true);

    const result = await beforeAgentStart(ctx);
    expect(injectedCustomType(result)).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
    // 标记已清：再走一回合也不会补发（一次性语义）
    const again = await beforeAgentStart(ctx);
    expect(injectedCustomType(again)).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
  });

  it("与退场横幅互斥：两者同时就绪时只注入退场横幅，并清掉中断标记", async () => {
    // ① 本进程内先 /team stop：退场横幅标记就位
    const ctx = ctxWith([teamTraceEntry()]);
    const cmd = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmd.handler("dynamic", ctx);
    await cmd.handler("stop", ctx);

    // ② 随后 /resume 到另一条（中断的）会话：中断标记也被武装 —— 两个标记同时存在
    writeManifest();
    handler("session_start")({ type: "session_start", reason: "resume" }, ctx);

    // ③ 优先级：退场横幅胜出，中断提示不出现
    const first = await beforeAgentStart(ctx);
    expect(first.message.content).toContain("团队会话已结束");
    expect(first.message.content).not.toContain("没有在运行");

    // ④ 下一回合也不会补发中断提示（标记已被前一条清掉）
    const second = await beforeAgentStart(ctx);
    expect(injectedCustomType(second)).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
  });

  it("无团队痕迹的会话不注入（/resume 到普通对话）", async () => {
    writeManifest();
    const entries = [{ type: "message", message: { role: "user", content: "随便聊聊" } }, pointerEntry()];
    const ctx = ctxWith(entries);

    handler("session_start")({ type: "session_start", reason: "startup" }, ctx);
    const result = await beforeAgentStart(ctx);

    expect(injectedCustomType(result)).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
  });

  it("清点：团队会话开始 / session_shutdown / 检测为空 都会清掉标记", async () => {
    writeManifest();
    const trace = teamTraceEntry();

    // ① /team dynamic 开局 → onSessionStart 清标记
    const startCtx = ctxWith([trace, pointerEntry()]);
    handler("session_start")({ type: "session_start", reason: "startup" }, startCtx);
    const cmd = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    await cmd.handler("dynamic", startCtx);
    expect(injectedCustomType(await beforeAgentStart(startCtx))).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
    await cmd.handler("stop", startCtx);

    // ② session_shutdown 清标记
    handler("session_start")({ type: "session_start", reason: "startup" }, startCtx);
    handler("session_shutdown")();
    expect(injectedCustomType(await beforeAgentStart(startCtx))).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);

    // ③ 检测为空（清单被删除）→ 标记不武装
    rmSync(join(rootDir, "sessions"), { recursive: true, force: true });
    const emptyCtx = ctxWith([trace, pointerEntry()]);
    handler("session_start")({ type: "session_start", reason: "startup" }, emptyCtx);
    expect(injectedCustomType(await beforeAgentStart(emptyCtx))).not.toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
  });

  it("不把新 customType 加进退场横幅的痕迹判定（否则退场横幅会多一个触发源）", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./session/team-traces.ts", import.meta.url), "utf-8");
    const start = source.indexOf("const TEAM_TRACE_CUSTOM_TYPES: ReadonlySet<string> = new Set([");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf("]);", start));
    expect(block).toContain("SESSION_ENTRY_NOTICE_CUSTOM_TYPE");
    expect(block).not.toContain("TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE");
  });
});
