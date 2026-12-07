import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMockContext } from "./test/fixtures/mock-extension-api";
import {
  TEAM_RESUME_HINT_CUSTOM_TYPE,
  TEAM_RESUME_HINT_STATUS_KEY,
} from "./session/interrupted-hint";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "./session/team-link";

// Spy on the manifest primitives while keeping their real behaviour: the
// "no pointer ⇒ zero manifest reads" acceptance criterion names these two
// functions, so the assertion has to observe them directly.
vi.mock("./session/manifest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session/manifest")>();
  return {
    ...actual,
    readManifestFile: vi.fn(actual.readManifestFile),
    listSessionManifests: vi.fn(actual.listSessionManifests),
  };
});

import { readManifestFile, listSessionManifests } from "./session/manifest";

// Members spawn is not exercised here, but index.ts imports the module.
vi.mock("./process/member-process", () => ({
  createMemberProcess: vi.fn(),
  hasSessionFiles: () => false,
}));

const readManifestSpy = readManifestFile as unknown as ReturnType<typeof vi.fn>;
const listManifestsSpy = listSessionManifests as unknown as ReturnType<typeof vi.fn>;

const SESSION_ID = "mx4zzc6x-z5rn";
const TEAM = "hint-team";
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
    getCommands: vi.fn(() => []),
    sendUserMessage: vi.fn(),
    appendEntry: vi.fn(),
    setSessionName: vi.fn(),
    getSessionName: vi.fn(() => undefined),
    setLabel: vi.fn(),
    setModel: vi.fn(async () => true),
    getThinkingLevel: vi.fn(() => "off"),
    setThinkingLevel: vi.fn(),
    exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 0 })),
    events: { on: vi.fn(), emit: vi.fn() },
    registerProvider: vi.fn(),
    unregisterProvider: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
  } as any;
}

function writeManifest(overrides: Record<string, unknown> = {}, teamName = TEAM, sessionId = SESSION_ID) {
  const dir = join(process.env.TOP_NOTCH_TEAM_ROOT!, "sessions", teamName, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "session.json"),
    JSON.stringify({
      version: 1,
      teamName,
      sessionId,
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
      startedMembers: ["analyst", "coder"],
      memberPids: {},
      ...overrides,
    })
  );
}

function linkEntry(sessionId = SESSION_ID, teamName = TEAM) {
  return { type: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE, data: { v: 1, teamName, sessionId, at: LAST_ACTIVE } };
}

function hintEntry(signature = SESSION_ID) {
  return {
    type: "custom",
    customType: TEAM_RESUME_HINT_CUSTOM_TYPE,
    data: { v: 1, detectedAt: LAST_ACTIVE, signature, sessions: [] },
  };
}

function ctxFor(opts: {
  sessionId?: string | null;
  entries?: unknown[];
  contextEntries?: unknown[];
  mode?: string;
} = {}) {
  const entries = opts.entries ?? [];
  return createMockContext({
    mode: (opts.mode ?? "tui") as any,
    sessionManager: {
      getEntries: vi.fn(() => entries),
      buildContextEntries: vi.fn(() => opts.contextEntries ?? entries),
      getSessionId:
        opts.sessionId === null ? undefined : vi.fn(() => (opts.sessionId === undefined ? PI_SESSION : opts.sessionId)),
      getBranch: vi.fn(() => []),
      getLeafId: vi.fn(() => "leaf-1"),
    } as any,
  } as any);
}

describe("中断团队会话提示 — 启动接线（阶段 3）", () => {
  let rootDir: string;
  let pi: ExtensionAPI;

  async function loadExtension(createPi = createMockPi) {
    vi.resetModules();
    delete process.env.TEAM_ROLE;
    pi = createPi();
    const mod = await import("../index");
    mod.default(pi);
    return pi;
  }

  function getHandler(name: string): Function {
    const call = (pi.on as ReturnType<typeof vi.fn>).mock.calls.find((c: any) => c[0] === name);
    if (!call) throw new Error(`handler ${name} not registered`);
    return call[1];
  }

  function srcCall(arg: Function, args: any[]) {
    void arg;
    void args;
  }
  void srcCall;

  function statusCalls(ctx: any) {
    return (ctx.ui.setStatus as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([key]: any[]) => key === TEAM_RESUME_HINT_STATUS_KEY
    );
  }

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "index-resume-hint-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    readManifestSpy.mockClear();
    listManifestsSpy.mockClear();
    await loadExtension();
  });

  afterEach(async () => {
    // reset team state between cases (dynamic sessions mutate module state)
    const state = await import("./session/state");
    state.endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("registers the entry renderer at load time (not inside session_start)", () => {
    const call = (pi.registerEntryRenderer as ReturnType<typeof vi.fn>).mock.calls.find(
      ([type]: any[]) => type === TEAM_RESUME_HINT_CUSTOM_TYPE
    );
    expect(call).toBeDefined();
    expect(typeof call![1]).toBe("function");
  });

  it("startup with a pointer → footer + exactly one entry", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(statusCalls(ctx)).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, "⚠️ 团队会话未恢复 — /team resume --all"]]);
    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    const [customType, data] = appendEntry.mock.calls[0];
    expect(customType).toBe(TEAM_RESUME_HINT_CUSTOM_TYPE);
    expect(data).toMatchObject({ v: 1, signature: SESSION_ID });
    expect(data.sessions).toEqual([
      {
        sessionId: SESSION_ID,
        displayName: TEAM,
        lastActiveAt: LAST_ACTIVE,
        startedMembers: 2,
        liveMemberPids: 0,
      },
    ]);
  });

  it("process /resume (reason resume) behaves the same", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });

    await sessionStart({ type: "session_start", reason: "resume" }, ctx);

    expect(statusCalls(ctx)).toHaveLength(1);
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["new", { reason: "new" }],
    ["fork", { reason: "fork" }],
    ["reload", { reason: "reload" }],
  ])("reason %s → zero hint", async (_label, event) => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });

    await sessionStart({ type: "session_start", ...event }, ctx);

    expect(statusCalls(ctx)).toHaveLength(0);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("non-TUI mode (-p / json / rpc) → silent", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()], mode: "json" });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(statusCalls(ctx)).toHaveLength(0);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("does nothing when a team session is already active", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const cmd = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    const cmdCtx = createMockContext() as any;
    await cmd.handler("dynamic", cmdCtx);
    // 开会本身会写一条会话指针（阶段 2），与本用例无关
    (pi.appendEntry as ReturnType<typeof vi.fn>).mockClear();

    const sessionStart = getHandler("session_start");
    // entries > 1：否则会走「全新 pi 会话」陈旧清理，先把团队会话 endSession() 掉
    const ctx = ctxFor({
      entries: [{ type: "message", message: { role: "user", content: "hi" } }, linkEntry()],
    });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(pi.appendEntry).not.toHaveBeenCalled();
    expect(statusCalls(ctx)).toHaveLength(0);
  });

  it("without a pointer it reads no manifest at all (no fallback scan)", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [{ type: "message", message: { role: "user", content: "你好" } }] });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(readManifestSpy).not.toHaveBeenCalled();
    expect(listManifestsSpy).not.toHaveBeenCalled();
    expect(pi.appendEntry).not.toHaveBeenCalled();
    // 依旧清底栏（可能是上一会话的残留）
    expect(statusCalls(ctx)).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, undefined]]);
  });

  it("stopped or missing manifests produce no hint", async () => {
    writeManifest({ status: "stopped", piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    expect(pi.appendEntry).not.toHaveBeenCalled();

    rmSync(join(rootDir, "sessions"), { recursive: true, force: true });
    const ctx2 = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx2);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("回归：A 中断 → B /team resume → 再打开 A 不提示（所有权不匹配）", async () => {
    // B 会话 resume 之后，清单所有权是 B
    writeManifest({ piSessionId: "pi-session-B" });
    const sessionStart = getHandler("session_start");
    // A 的历史里仍有自己的指针
    const ctx = ctxFor({ sessionId: PI_SESSION, entries: [linkEntry()] });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(statusCalls(ctx)).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, undefined]]);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("生产路径可达：「另有 N 个」出现在多会话时的渲染结果里（读取窗口 5 → 列 3 + 另有 2 个）", async () => {
    // 5 个都是 active 且归当前 pi 会话
    const ids = ["cs-1", "cs-2", "cs-3", "cs-4", "cs-5"];
    ids.forEach((id, i) => writeManifest({ piSessionId: PI_SESSION, lastActiveAt: LAST_ACTIVE + i }, TEAM, id));

    const sessionStart = getHandler("session_start");
    // 最新在前：指针按历史顺序写入，最新的在末尾
    const ctx = ctxFor({ entries: ids.map((id) => linkEntry(id, TEAM)) });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    const [, data] = appendEntry.mock.calls[0];
    expect(data.sessions).toHaveLength(5);
    // 渲染器用同一函数生成正文 → 截断行必须真的出现
    const renderMod = await import("./session/interrupted-hint");
    const rendered = renderMod.formatHintEntryText(data.sessions, data.detectedAt);
    expect(rendered).toContain("另有 2 个更早的会话");
    expect(rendered).toContain("/team resume --all");
    // 底栏仍是「N 个未恢复 + 最短命令」
    expect(statusCalls(ctx)).toEqual([
      [TEAM_RESUME_HINT_STATUS_KEY, "⚠️ 5 个团队会话未恢复 — /team resume --all"],
    ]);
  });

  it("dedupes by signature against compaction-visible entries (footer still shows)", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry(), hintEntry()], contextEntries: [hintEntry()] });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(statusCalls(ctx)).toHaveLength(1);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("appends again after compaction dropped the previous entry", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry(), hintEntry()], contextEntries: [] });

    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
  });

  it("任何抛错都不影响启动（appendEntry / getEntries 失败）", () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");

    (pi.appendEntry as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("session file unavailable");
    });
    const ctx = ctxFor({ entries: [linkEntry()] });
    expect(() => sessionStart({ type: "session_start", reason: "startup" }, ctx)).not.toThrow();

    const brokenCtx = ctxFor({ entries: [linkEntry()] });
    (brokenCtx.sessionManager as any).buildContextEntries = vi.fn(() => {
      throw new Error("session manager exploded");
    });
    expect(() => sessionStart({ type: "session_start", reason: "startup" }, brokenCtx)).not.toThrow();
  });

  it("启动路径有界：只读按指针定位的清单，不扫全量列表（性能护栏）", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");

    const samples: number[] = [];
    for (let i = 0; i < 15; i++) {
      const ctx = ctxFor({ entries: [linkEntry()] });
      const t0 = performance.now();
      await sessionStart({ type: "session_start", reason: "startup" }, ctx);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    // 断言不靠墙钟苛刻度：一个「误入全量扫描（≈8720 个清单 / 143 ms）」
    // 的回归会远超此阈值；正常路径是单次小 json 读取。
    expect(median).toBeLessThan(20);
    // 每次启动至多按指针读 1 次（本例 1 个指针，无改名回退）
    expect(readManifestSpy.mock.calls.length / 15).toBeLessThanOrEqual(1);
    expect(listManifestsSpy).not.toHaveBeenCalled();
  });

  it("clears the footer when a team session starts, ends, or pi shuts down", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    expect(statusCalls(ctx)).toHaveLength(1); // 先出现提示

    // ① /team dynamic (onSessionStart)
    const cmd = (pi.registerCommand as ReturnType<typeof vi.fn>).mock.calls[0][1];
    const cmdCtx = createMockContext() as any;
    await cmd.handler("dynamic", cmdCtx);
    expect(
      (cmdCtx.ui.setStatus as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([key]: any[]) => key === TEAM_RESUME_HINT_STATUS_KEY
      )
    ).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, undefined]]);

    // ② /team stop (onSessionEnd via teardown) —— 清理走 sessionUiRef（即 ctx）
    const clearsBefore = statusCalls(ctx).filter(([, text]: any[]) => text === undefined).length;
    await cmd.handler("stop", cmdCtx);
    expect(statusCalls(ctx).filter(([, text]: any[]) => text === undefined).length).toBeGreaterThan(clearsBefore);

    // ③ session_shutdown（无团队会话时也要清）
    const shutdown = getHandler("session_shutdown");
    const shutdownCtx = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, shutdownCtx);
    expect(statusCalls(shutdownCtx)).toHaveLength(1);
    shutdown();
    expect(statusCalls(shutdownCtx).at(-1)).toEqual([TEAM_RESUME_HINT_STATUS_KEY, undefined]);
  });

  // 用户现场：团队会话中断后重开 pi，底栏提示会一直挂着——用户既不恢复、也没有
  // 任何事件去清它。提示是启动时的一次性提醒，不是常驻徽标：用户开启一轮对话
  // 就说明不打算恢复（或已经看过），此时必须消失。
  it("first user turn drops the footer hint (once, and the history entry stays)", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    expect(statusCalls(ctx)).toHaveLength(1); // 启动时呈现

    // 用户发起一轮对话 → 底栏提示消失
    const beforeAgentStart = getHandler("before_agent_start");
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);
    expect(statusCalls(ctx).at(-1)).toEqual([TEAM_RESUME_HINT_STATUS_KEY, undefined]);

    // 只在「呈现过」时清一次：后续回合不再重复发 setStatus（每次都会重绘底栏）
    const callsAfterFirstTurn = statusCalls(ctx).length;
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);
    expect(statusCalls(ctx)).toHaveLength(callsAfterFirstTurn);

    // 历史里的记录条目是记录而不是催促，保留
    const hintEntries = (pi.appendEntry as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([type]: any[]) => type === TEAM_RESUME_HINT_CUSTOM_TYPE
    );
    expect(hintEntries).toHaveLength(1);
  });

  it("a throwing footer render still flags the hint so the next turn clears it", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });

    // 呈现时渲染抛错（pi 的 setStatus 先改 footer 状态、再 requestRender）：
    // 提示实际上已经呈现，标记必须为 true，下一回合才能清掉。
    let threw = false;
    (ctx.ui.setStatus as ReturnType<typeof vi.fn>).mockImplementation(
      (key: string, text?: string) => {
        if (key === TEAM_RESUME_HINT_STATUS_KEY && text !== undefined && !threw) {
          threw = true;
          throw new Error("render failed");
        }
      }
    );
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);

    const beforeAgentStart = getHandler("before_agent_start");
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);
    expect(statusCalls(ctx).at(-1)).toEqual([TEAM_RESUME_HINT_STATUS_KEY, undefined]);
  });

  it("a throwing footer clear keeps the hint flagged and retries next turn", async () => {
    writeManifest({ piSessionId: PI_SESSION });
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [linkEntry()] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    expect(statusCalls(ctx)).toHaveLength(1);

    // UI 瞬时故障：第一次清除抛错 → 标记不得复位，下一回合必须重试。
    // 反向实现（先复位标记再清 UI）会让提示在本进程内永久留在底栏。
    let threw = false;
    (ctx.ui.setStatus as ReturnType<typeof vi.fn>).mockImplementation((key: string) => {
      if (key === TEAM_RESUME_HINT_STATUS_KEY && !threw) {
        threw = true;
        throw new Error("ui gone");
      }
    });
    const beforeAgentStart = getHandler("before_agent_start");
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);

    // 呈现 1 次 + 失败清除 1 次（调用仍被 mock 记录）+ 重试成功 1 次
    expect(statusCalls(ctx)).toEqual([
      [TEAM_RESUME_HINT_STATUS_KEY, "⚠️ 团队会话未恢复 — /team resume --all"],
      [TEAM_RESUME_HINT_STATUS_KEY, undefined],
      [TEAM_RESUME_HINT_STATUS_KEY, undefined],
    ]);
  });

  it("a turn without the hint emits no footer clear (zero extra UI work)", async () => {
    // 无指针 → session_start 只做残留清理（不再呈现），随后回合不应再发清除
    const sessionStart = getHandler("session_start");
    const ctx = ctxFor({ entries: [] });
    await sessionStart({ type: "session_start", reason: "startup" }, ctx);
    expect(statusCalls(ctx)).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, undefined]]);
    const beforeAgentStart = getHandler("before_agent_start");
    await beforeAgentStart({ systemPrompt: "BASE" }, ctx);
    expect(statusCalls(ctx)).toHaveLength(1);
  });
});
