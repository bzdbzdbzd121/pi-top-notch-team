import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createMockContext } from "./test/fixtures/mock-extension-api";
import { endSession } from "./session/state";
import { TEAM_RESUME_HINT_CUSTOM_TYPE, TEAM_RESUME_HINT_STATUS_KEY } from "./session/interrupted-hint";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "./session/team-link";

/**
 * 恢复提示的请求级断言（阶段 3 验收 11）。
 *
 * 单元与接线测试用 mock pi 钉住了判定与返回值；这里要证明的是 pi 实际怎么处理：
 * 1. 恢复一个「带指针 + 清单 active」的会话时**零模型请求**——提示不得触发回合；
 * 2. 提示条目**不出现在下一次出站请求的 messages 里**（`type:"custom"` 不进上下文）。
 *
 * 夹具与 `index-session-entry.agent-session.test.ts` 同构：真实 AgentSession +
 * ExtensionRunner，只有 provider 传输是进程内确定性的，不需要凭据与网络。
 */

const TEAM = "hint-request-team";
const TEAM_SESSION_ID = "hint-req-1";

const MODEL_CONFIG = {
  id: "hint-request-model",
  name: "Hint request model",
  api: "openai-completions" as const,
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 256,
};

function usage() {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function responseStream(text: string): any {
  const pending = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "hint-request",
    model: MODEL_CONFIG.id,
    usage: usage(),
    stopReason: "pending",
    timestamp: Date.now(),
  };
  const final = { ...pending, stopReason: "stop" };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: pending };
      yield { type: "done", reason: "stop", message: final };
    },
    result: async () => final,
  };
}

interface Harness {
  session: any;
  sessionManager: SessionManager;
  requests: any[][];
  streamCalls: () => number;
  ui: any;
  dispose: () => void;
}

async function createHarness(options: { withPointer: boolean }): Promise<Harness> {
  const rootDir = process.env.TOP_NOTCH_TEAM_ROOT!;
  const agentDir = mkdtempSync(join(tmpdir(), "pi-hint-request-"));
  const sessionManager = SessionManager.inMemory(process.cwd());
  const requests: any[][] = [];
  let streamCalls = 0;

  // 会话里先有一条团队会话指针（阶段 2 的产物）——恢复后检测才有据可依
  if (options.withPointer) {
    sessionManager.appendCustomEntry(TEAM_SESSION_LINK_CUSTOM_TYPE, {
      v: 1,
      teamName: TEAM,
      sessionId: TEAM_SESSION_ID,
      at: Date.now(),
    });
  }

  // 清单：active + 所有权 = 当前 pi 会话（可恢复）
  const dir = join(rootDir, "sessions", TEAM, TEAM_SESSION_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "session.json"),
    JSON.stringify({
      version: 1,
      teamName: TEAM,
      sessionId: TEAM_SESSION_ID,
      origin: "user",
      isDynamic: false,
      dynamicPhase: "execution",
      status: "active",
      startedAt: 1,
      lastActiveAt: 2,
      sharedContent: undefined,
      sharedContextWritten: true,
      goal: null,
      agentInitiatedTask: null,
      members: [],
      startedMembers: [],
      memberPids: {},
      piSessionId: sessionManager.getSessionId(),
    })
  );

  const ui = createMockContext().ui;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } }, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      {
        name: "hint-request-test",
        factory: async (pi: ExtensionAPI) => {
          const mod = await import("../index");
          mod.default(pi);
        },
      },
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({
    authPath: `${agentDir}/auth.json`,
    modelsPath: null,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider("hint-request", {
    name: "Hint request provider",
    api: "openai-completions",
    baseUrl: "http://hint-request.invalid",
    apiKey: "in-process-test-key",
    models: [MODEL_CONFIG],
    streamSimple: (_model: any, context: any) => {
      streamCalls += 1;
      requests.push(context.messages ?? []);
      return responseStream("ok");
    },
  });
  const model = modelRuntime.getModel("hint-request", MODEL_CONFIG.id);
  if (!model) throw new Error("Failed to create fake test model");

  const session = (
    await createAgentSession({
      cwd: process.cwd(),
      agentDir,
      modelRuntime,
      model,
      resourceLoader,
      sessionManager,
      settingsManager,
    })
  ).session;
  // mode:"tui" + 一个 mock UI：检测只在 TUI 模式呈现底栏/条目
  await session.bindExtensions({ mode: "tui", uiContext: ui });

  return {
    session,
    sessionManager,
    requests,
    streamCalls: () => streamCalls,
    ui,
    dispose: () => {
      session.dispose();
      rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

describe("中断团队会话提示 — 请求级（真实 AgentSession）", () => {
  let rootDir: string;
  let harness: Harness;
  let savedTeamRole: string | undefined;

  beforeEach(() => {
    savedTeamRole = process.env.TEAM_ROLE;
    delete process.env.TEAM_ROLE;
    rootDir = mkdtempSync(join(tmpdir(), "pi-hint-request-root-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
  });

  afterEach(() => {
    endSession();
    harness?.dispose();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
    if (savedTeamRole === undefined) delete process.env.TEAM_ROLE;
    else process.env.TEAM_ROLE = savedTeamRole;
  });

  it("restoring an interrupted session makes zero model requests and hides the hint from the next request", { timeout: 20_000 }, async () => {
    harness = await createHarness({ withPointer: true });

    // ① 提示不触发回合
    expect(harness.streamCalls()).toBe(0);

    // ② 底栏出现 + 条目写进会话文件（运行的只剩渲染）
    const statusCalls = (harness.ui.setStatus as any).mock.calls.filter(
      ([key]: any[]) => key === TEAM_RESUME_HINT_STATUS_KEY
    );
    expect(statusCalls).toEqual([
      [TEAM_RESUME_HINT_STATUS_KEY, "⚠️ 团队会话未恢复 — /team resume --all"],
    ]);
    const hintEntries = harness.sessionManager
      .getEntries()
      .filter((e: any) => e.type === "custom" && e.customType === TEAM_RESUME_HINT_CUSTOM_TYPE);
    expect(hintEntries).toHaveLength(1);
    expect((hintEntries[0] as any).data.signature).toBe(TEAM_SESSION_ID);

    // ③ 用户正常发一条消息：出站请求里没有任何提示文本
    await harness.session.prompt("接着干");
    expect(harness.streamCalls()).toBe(1);
    const outbound = JSON.stringify(harness.requests[0]);
    expect(outbound).not.toContain("团队会话没有正常结束");
    expect(outbound).not.toContain(`/team resume ${TEAM_SESSION_ID} --all`);
    expect(outbound).not.toContain(TEAM_RESUME_HINT_CUSTOM_TYPE);
    expect(outbound).toContain("接着干");
  });

  it("a session without a pointer neither prompts nor reads manifests", { timeout: 20_000 }, async () => {
    harness = await createHarness({ withPointer: false });

    expect(harness.streamCalls()).toBe(0);
    const statusCalls = (harness.ui.setStatus as any).mock.calls.filter(
      ([key]: any[]) => key === TEAM_RESUME_HINT_STATUS_KEY
    );
    // 只清底栏，不给提示
    expect(statusCalls).toEqual([[TEAM_RESUME_HINT_STATUS_KEY, undefined]]);
    expect(
      harness.sessionManager
        .getEntries()
        .filter((e: any) => e.customType === TEAM_RESUME_HINT_CUSTOM_TYPE)
    ).toHaveLength(0);
  });
});
