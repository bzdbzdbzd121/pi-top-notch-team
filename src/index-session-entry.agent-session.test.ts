import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { endSession, getSessionState } from "./session/state";
import { writeTeam } from "./team/store";
import {
  SESSION_ENTRY_NOTICE_ANCHOR,
  SESSION_ENTRY_NOTICE_MAX_TURNS,
} from "./prompts/session-transition-notice";

/**
 * Request-level assertion for the session entry notice (stage 1, acceptance 10).
 *
 * The unit tests pin our decision logic and return shape against a mocked
 * ExtensionAPI. What they cannot prove is what pi actually does with it: the
 * notice has to appear in the OUTBOUND REQUEST as a custom message positioned
 * AFTER the user's message (closest position to generation, mapped to the user
 * role), and it has to be persisted as a `custom_message` session entry so
 * later turns can point at the switch. A mocked pi would just echo back
 * whatever we returned.
 *
 * The harness is the real installed AgentSession + ExtensionRunner; only the
 * provider transport is deterministic and in-process, so no credentials or
 * network are needed. Everything else (command invocation, before_agent_start,
 * prompt assembly, persistence) is production code.
 */

type FakeCall = { name: string; arguments: Record<string, unknown> };
type FakeResponse = { text: string; tool?: FakeCall | undefined; inputTokens?: number | undefined };

interface CapturedRequest {
  systemPrompt: string;
  messages: any[];
  tools: Array<{ name: string }>;
}

interface HarnessState {
  streamCalls: number;
  requests: CapturedRequest[];
  nextTool?: FakeCall | undefined;
}

const TEAM_NAME = "entry-request-team";

const MODEL_CONFIG = {
  id: "entry-request-model",
  name: "Entry request model",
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

/** Minimal provider stream implementing the pi-ai AssistantMessageEventStream contract. */
function responseStream(response: FakeResponse): any {
  const pending = {
    role: "assistant",
    content: [{ type: "text", text: response.text }],
    api: "openai-completions",
    provider: "entry-request",
    model: MODEL_CONFIG.id,
    usage: { ...usage(), ...(response.inputTokens ? { input: response.inputTokens, totalTokens: response.inputTokens + 1 } : {}) },
    stopReason: "pending",
    timestamp: Date.now(),
  };
  const stopReason = response.tool ? "toolUse" : "stop";
  const final = {
    ...pending,
    stopReason,
    content: response.tool ? [{ type: "toolCall", id: "call_test", ...response.tool }] : pending.content,
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: pending };
      yield { type: "done", reason: stopReason, message: final };
    },
    result: async () => final,
  };
}

interface Harness {
  session: any;
  sessionManager: SessionManager;
  state: HarnessState;
  runTeamCommand: (args: string) => Promise<void>;
  dispose: () => void;
}

async function createHarness(options: { keepPrompt?: string; autoCompact?: boolean } = {}): Promise<Harness> {
  const state: HarnessState = { streamCalls: 0, requests: [] };
  const agentDir = mkdtempSync(join(tmpdir(), "pi-entry-request-"));
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: options.autoCompact ?? false, keepRecentTokens: 1, reserveTokens: 0 },
  }, { projectTrusted: true });
  const sessionManager = SessionManager.inMemory(process.cwd());
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();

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
        name: "entry-request-test",
        factory: async (pi: ExtensionAPI) => {
          // Capture command definitions, then register them for real. A Proxy is
          // required because the API instance's methods are not writable.
          const proxied = new Proxy(pi, {
            get(target, prop) {
              if (prop === "registerCommand") {
                return (name: string, def: any) => {
                  commands.set(name, def);
                  return target.registerCommand(name, def);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }) as ExtensionAPI;
          const mod = await import("../index");
          mod.default(proxied);
          if (options.keepPrompt) {
            pi.on("session_before_compact", (event) => {
              const keep = event.branchEntries.find((entry) => entry.type === "message" &&
                entry.message.role === "user" && messageText(entry.message) === options.keepPrompt);
              if (!keep) throw new Error("Missing compaction fixture keep point");
              return { compaction: { ...event.preparation, summary: "fixture summary", firstKeptEntryId: keep.id } };
            });
            if (options.autoCompact) pi.on("session_compact", () => settingsManager.setCompactionEnabled(false));
          }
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
  modelRuntime.registerProvider("entry-request", {
    name: "Entry request provider",
    api: "openai-completions",
    baseUrl: "http://entry-request.invalid",
    apiKey: "in-process-test-key",
    models: [MODEL_CONFIG],
    streamSimple: (_model: any, context: any) => {
      state.streamCalls += 1;
      // Captured AFTER pi's convertToLlm: this is what the model would see.
      // The system prompt travels alongside (not inside) the message list.
      state.requests.push({
        systemPrompt: String(context.systemPrompt ?? ""),
        messages: context.messages ?? [],
        tools: (context.tools ?? []).map(({ name, description, parameters }: any) => ({
          name, description, parameters,
        })),
      });
      const tool = state.nextTool;
      state.nextTool = undefined;
      return responseStream({ text: "ok", tool, inputTokens: options.autoCompact && state.streamCalls === 2 ? 1_000_000 : undefined });
    },
  });
  const model = modelRuntime.getModel("entry-request", MODEL_CONFIG.id);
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
  await session.bindExtensions({ mode: "print" });

  return {
    session,
    sessionManager,
    state,
    runTeamCommand: async (args: string) => {
      const def = commands.get("team");
      if (!def) throw new Error("/team command was not registered");
      await def.handler(args, { ...createMockContext({ cwd: process.cwd() }), sessionManager });
    },
    dispose: () => {
      session.dispose();
      rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

/** How many notice messages a request carries (each one is a separate user-role part). */
function countNotices(messages: any[]): number {
  return messages.filter(
    (m: any) => m?.role === "user" && messageText(m).startsWith(SESSION_ENTRY_NOTICE_ANCHOR),
  ).length;
}

/**
 * 默认网关（决策 #54）：vitest 的全局 setup 把 `TOP_NOTCH_TEAM_TEAM_GATEWAY`
 * 固定为 "0"（既有套件覆盖直连路径），网关用例在这里清除它，走真实默认值。
 */
async function withDefaultGateway(fn: () => Promise<void>): Promise<void> {
  const previous = process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;
  delete process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY;
    else process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY = previous;
  }
}

function messageText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part: any) => (part?.type === "text" ? String(part.text ?? "") : ""))
      .join("");
  }
  return "";
}

describe("session entry notice — request-level (real AgentSession)", () => {
  let rootDir: string;
  let harness: Harness;
  let savedTeamRole: string | undefined;

  beforeEach(async () => {
    // This test suite must behave like a normal TL session. When the suite
    // itself runs inside a team member process, TEAM_ROLE makes index.ts exit
    // early (member mode) and nothing gets registered.
    savedTeamRole = process.env.TEAM_ROLE;
    delete process.env.TEAM_ROLE;
    rootDir = mkdtempSync(join(tmpdir(), "pi-entry-request-root-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    writeTeam(
      {
        name: TEAM_NAME,
        description: "Request-level test team",
        members: [{ name: "worker", systemPrompt: "do work" }],
      } as any,
      rootDir,
    );
    harness = await createHarness();
  });

  afterEach(() => {
    endSession();
    harness.dispose();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
    if (savedTeamRole === undefined) delete process.env.TEAM_ROLE;
    else process.env.TEAM_ROLE = savedTeamRole;
  });

  it.each([`start ${TEAM_NAME}`, "dynamic"])("keeps the prompt and tool definitions stable after opening via /team %s", { timeout: 20_000 }, async (command) => {
    await harness.runTeamCommand(command);
    await harness.session.prompt("团队首轮");
    await harness.session.prompt("团队第二轮");

    const [first, second] = harness.state.requests;
    expect(first.systemPrompt).toContain("当前任务：Team Lead");
    expect(first.systemPrompt).not.toContain("- stop_team_session:");
    expect(first.tools.map((tool) => tool.name)).toContain("write_shared_context");
    expect(first.tools.map((tool) => tool.name)).not.toContain("stop_team_session");
    expect(first.systemPrompt).toBe(second.systemPrompt);
    expect(first.tools).toEqual(second.tools);
  });

  it("appends the exit and resume notices once without changing the system prompt in either mode", { timeout: 20_000 }, async () => {
    const exitText = "团队会话已结束";
    const resumeText = "团队会话已从中断中恢复";
    const exitUser = "我还在团队会话吗？";
    const resumeUser = "恢复后要先做什么？";
    await harness.session.prompt("普通模式");
    await harness.runTeamCommand(`start ${TEAM_NAME}`);
    await harness.session.prompt("进入团队");
    await harness.runTeamCommand("stop");
    expect(harness.state.streamCalls).toBe(2);
    await harness.session.prompt(exitUser);
    await harness.session.prompt("退出后的第二轮");
    await harness.runTeamCommand(`resume ${TEAM_NAME}`);
    expect(harness.state.streamCalls).toBe(4);
    await harness.session.prompt(resumeUser);
    await harness.session.prompt("恢复后的第二轮");

    expect(harness.state.requests).toHaveLength(6);
    const [ordinary, team, exited, afterExit, resumed, afterResume] = harness.state.requests;
    expect(exited.systemPrompt).toBe(ordinary.systemPrompt);
    expect(exited.systemPrompt).toBe(afterExit.systemPrompt);
    expect(exited.tools).toEqual(ordinary.tools);
    expect(exited.tools).toEqual(afterExit.tools);
    expect(resumed.systemPrompt).toBe(team.systemPrompt);
    expect(resumed.systemPrompt).toBe(afterResume.systemPrompt);
    expect(resumed.tools).toEqual(team.tools);
    expect(resumed.tools).toEqual(afterResume.tools);

    for (const [first, next, user, notice] of [
      [exited, afterExit, exitUser, exitText],
      [resumed, afterResume, resumeUser, resumeText],
    ] as const) {
      expect(messageText(first.messages.at(-2))).toBe(user);
      expect(first.messages.at(-1)?.role).toBe("user");
      expect(messageText(first.messages.at(-1))).toContain(notice);
      // Later requests replay the original notice without editing the cached history or adding another copy.
      expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
      expect(next.messages.filter((m) => m.role === "user" && messageText(m).includes(notice))).toHaveLength(1);
      expect(harness.sessionManager.getEntries().filter((entry) =>
        entry.type === "custom_message" && !entry.display && String(entry.content).includes(notice),
      )).toHaveLength(1);
    }
    // The resume notice replaces (rather than duplicates) a new entry notice.
    expect(countNotices(resumed.messages)).toBe(countNotices(team.messages));
  });

  it("keeps an identical system prompt and tool schema across modes with the default team gateway", { timeout: 20_000 }, async () => {
    await withDefaultGateway(async () => {
      harness.dispose();
      harness = await createHarness();
      await harness.session.prompt("普通模式");
      await harness.runTeamCommand(`start ${TEAM_NAME}`);
      await harness.session.prompt("团队模式");
      await harness.session.prompt("继续团队模式");
      await harness.runTeamCommand("stop");
      await harness.session.prompt("回到普通模式");
      await harness.runTeamCommand(`resume ${TEAM_NAME}`);
      await harness.session.prompt("恢复团队模式");
      const requests = harness.state.requests;
      expect(requests).toHaveLength(5);
      const [ordinary, entered, continued, exited, resumed] = requests;
      expect(ordinary.tools.map((t) => t.name)).toContain("team");
      expect(ordinary.tools.map((t) => t.name)).not.toContain("start_team_session");
      expect(ordinary.tools.map((t) => t.name)).not.toContain("start_member");
      for (const [i, request] of requests.entries()) {
        expect(request.tools).toEqual(ordinary.tools);
        expect(request.systemPrompt).toBe(ordinary.systemPrompt);
        if (i) {
          const older = requests[i - 1].messages;
          expect(request.messages.slice(0, older.length)).toEqual(older);
        }
      }
      expect(entered.messages.at(-1)).toMatchObject({ role: "user" });
      expect(messageText(entered.messages.at(-1))).toContain("当前任务：Team Lead");
      expect(messageText(entered.messages.at(-1))).toContain('team({"action":"list_members","args":{}})');
      expect(messageText(continued.messages.at(-1))).not.toContain("当前任务：Team Lead");
      expect(messageText(exited.messages.at(-1))).toContain("回到**普通模式**");
      expect(messageText(resumed.messages.at(-1))).toContain("团队会话已从中断中恢复");
      expect(messageText(resumed.messages.at(-1))).toContain("当前任务：Team Lead");
    });
  });

  it.each(["manual", "threshold", "retained", "restored"] as const)("keeps one visible persisted gateway snapshot after %s compaction", { timeout: 20_000 }, async (reason) => {
    await withDefaultGateway(async () => {
      const initial = "first team turn";
      const keep = "retained user turn";
      const keepPrompt = reason === "retained" ? initial : keep;
      harness.dispose();
      harness = await createHarness({ keepPrompt, autoCompact: reason === "threshold" });
      await harness.runTeamCommand(`start ${TEAM_NAME}`);
      await harness.session.prompt(initial);
      await harness.session.prompt(keep);
      const countSnapshots = (entries: ReturnType<SessionManager["getEntries"]>) => entries.filter(
        (entry) => entry.type === "custom_message" && entry.customType === "team-mode-snapshot",
      ).length;
      if (reason === "manual" || reason === "retained") await harness.session.compact();
      if (reason === "restored") {
        // A session with a compaction entry saved before this hook was installed.
        const keepEntry = harness.sessionManager.getEntries().find((entry) =>
          entry.type === "message" && messageText(entry.message) === keep);
        expect(keepEntry).toBeDefined();
        harness.sessionManager.appendCompaction("fixture summary", keepEntry!.id, 1000);
        harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
        expect(countSnapshots(harness.sessionManager.buildContextEntries())).toBe(0);
      }
      expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
      expect(harness.state.streamCalls).toBe(2); // Neither compaction bookkeeping nor snapshot delivery starts a model turn.
      if (reason !== "restored") expect(countSnapshots(harness.sessionManager.buildContextEntries())).toBe(1);
      await harness.session.prompt("first after compaction");
      await harness.session.prompt("second after compaction");
      expect(countSnapshots(harness.sessionManager.getEntries())).toBe(reason === "retained" ? 1 : 2);
      expect(countSnapshots(harness.sessionManager.buildContextEntries())).toBe(1);
      const first = harness.state.requests[2];
      const second = harness.state.requests[3];
      const isSnapshot = (message: any) => messageText(message).includes("【团队状态｜以最新通知为准】");
      expect(first.messages.filter(isSnapshot)).toHaveLength(1);
      expect(second.messages.filter(isSnapshot)).toHaveLength(1);
      expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
      expect(first.systemPrompt).toBe(second.systemPrompt);
      expect(first.tools).toEqual(second.tools);
    });
  });

  it("checks gateway permissions and argument schemas before delegating to the original tools", { timeout: 20_000 }, async () => {
    await withDefaultGateway(async () => {
      harness.dispose();
      harness = await createHarness();
      const call = async (action: string, args: Record<string, unknown> = {}) => {
        harness.state.nextTool = { name: "team", arguments: { action, args } };
        await harness.session.prompt(`运行测试操作 ${action}`);
        const result = harness.state.requests.at(-1)?.messages.filter((m) => m.role === "toolResult").at(-1);
        expect(result?.toolName).toBe("team");
        return result;
      };
      const unavailable = async (action: string, args?: Record<string, unknown>) => {
        const result = await call(action, args);
        expect(result.isError).toBe(true);
        expect(messageText(result)).toContain("在当前状态不可用");
      };
      await unavailable("list_members");
      await unavailable("__proto__");
      // L1 策略门控在网关形态下的可见面：普通模式首轮快照列出 start_team_session；
      // 关闭自主开团后的新快照只说明「当前没有可执行的 team 操作」（与 execute
      // 拒绝用同一个 allowed() 判定，不靠工具是否在 activeTools 里）。
      const initialSnapshot = messageText(harness.state.requests[0].messages.at(-1));
      expect(initialSnapshot).toContain("当前可用的 team 操作");
      expect(initialSnapshot).toContain('"action":"start_team_session"');
      writeFileSync(join(rootDir, "settings.yaml"), "allowAgentInitiatedSessions: false\n");
      await harness.session.prompt("自主开团权限已关闭");
      const flippedSnapshot = messageText(harness.state.requests.at(-1)?.messages.at(-1));
      expect(flippedSnapshot).toContain("当前没有可执行的 team 操作");
      expect(flippedSnapshot).not.toContain('"action":"start_team_session"');
      await unavailable("start_team_session", { task: "Should never start" });
      expect(getSessionState().active).toBe(false);

      await harness.runTeamCommand(`start ${TEAM_NAME}`);
      await unavailable("stop_team_session");
      await unavailable("add_dynamic_member");
      expect(getSessionState().active).toBe(true);
      const invalid = await call("start_member", { name: 42 });
      expect(invalid.isError).toBe(true);
      expect(messageText(invalid)).toContain("参数不符合");
      const blockedByOriginalTool = await call("start_member", { name: "worker" });
      expect(messageText(blockedByOriginalTool)).toContain("write_shared_context");
      expect(getSessionState().sharedContextWritten).toBe(false);
      const allowed = await call("write_shared_context", { content: "synthetic fixture" });
      expect(allowed.isError).toBe(false);
      expect(getSessionState().sharedContextWritten).toBe(true);
      await harness.runTeamCommand("stop");
      await unavailable("write_shared_context", { content: "stale operation" });
      expect(getSessionState().active).toBe(false);

      writeFileSync(join(rootDir, "settings.yaml"), "allowAgentInitiatedSessions: true\n");
      const started = await call("start_team_session", { task: "Synthetic autonomous fixture" });
      expect(started.isError).toBe(false);
      expect(getSessionState().origin).toBe("agent");
      expect(messageText(started)).toContain("【团队状态｜以最新通知为准】");
      expect(messageText(started)).toContain("- stop_team_session()");
      await unavailable("start_team_session", { task: "Must not create a nested session" });
      const stopped = await call("stop_team_session");
      expect(stopped.isError).toBe(false);
      expect(messageText(stopped)).toContain("当前是普通模式");
      expect(getSessionState().active).toBe(false);
    });
  });

  // Explicit timeout: this case drives THREE real prompts through the installed
  // AgentSession; the 5s default is fine on an idle machine and flaky on a loaded
  // CI box.
  it("puts the notice after the user message in the outbound request and persists it as a custom entry", { timeout: 20_000 }, async () => {
    // /team start itself must not call the model — it only flips state.
    await harness.runTeamCommand(`start ${TEAM_NAME}`);
    expect(harness.state.streamCalls).toBe(0);

    const userPrompt = "分析下 billing 模块有什么问题";
    await harness.session.prompt(userPrompt);

    expect(harness.state.requests).toHaveLength(1);
    const { messages, systemPrompt } = harness.state.requests[0];

    const userIndex = messages.findIndex(
      (m: any) => m?.role === "user" && messageText(m).includes(userPrompt),
    );
    const noticeIndex = messages.findIndex(
      (m: any) => m?.role === "user" && messageText(m).includes("系统通知｜团队会话状态"),
    );

    expect(userIndex).toBeGreaterThan(-1);
    expect(noticeIndex).toBeGreaterThan(-1);
    // The notice rides AFTER the user's message: the last user-role content
    // before generation, without rewriting what the user typed.
    expect(noticeIndex).toBeGreaterThan(userIndex);
    expect(messageText(messages[userIndex])).toBe(userPrompt);
    expect(messageText(messages[noticeIndex])).toContain("不要回复本条");
    expect(SESSION_ENTRY_NOTICE_MAX_TURNS).toBe(2);

    // The team prompt is still active in the same request.
    expect(systemPrompt).toContain("当前任务：Team Lead");
    expect(systemPrompt).toContain("状态：你正在团队会话中（Team Lead）");

    // Persisted as a custom message entry, so later turns can point at the switch.
    const entries = harness.sessionManager.getEntries();
    const noticeEntry = entries.find(
      (e: any) => e.type === "custom_message" && e.customType === "team-session-notice",
    ) as any;
    expect(noticeEntry).toBeDefined();
    // display:false keeps it out of the TUI, but persistence is unconditional —
    // this entry is exactly what historyHasTeamTraces reads for the exit banner.
    expect(noticeEntry.display).toBe(false);
    expect(String(noticeEntry.content)).toContain("不要回复本条");
    expect(noticeEntry.details?.kind).toBe("session-entry");
    expect(noticeEntry.details?.teamName).toBe(TEAM_NAME);

    // ── Replay path ──
    // Turn 2: the persisted entry is re-read through
    // sessionEntryToContextMessages → convertToLlm and sent again. display:false
    // is not a filter on that path either.
    // Turn 1 carried exactly one notice (the fresh injection).
    expect(countNotices(harness.state.requests[0].messages)).toBe(1);

    // Turn 2 injects once more and replays the first one → two.
    await harness.session.prompt("第二轮用户消息");
    expect(harness.state.requests).toHaveLength(2);
    expect(countNotices(harness.state.requests[1].messages)).toBe(2);

    // Turn 3 closes the window (SESSION_ENTRY_NOTICE_MAX_TURNS = 2 injections),
    // so the count must stay at two: both occurrences can ONLY come from replay
    // (a third injection would make it three). This is the assertion that fails
    // if display:false ever suppresses the replay path.
    await harness.session.prompt("第三轮用户消息");
    expect(harness.state.requests).toHaveLength(3);
    expect(countNotices(harness.state.requests[2].messages)).toBe(2);
  });

  // 决策 #54 的验收：自主团队会话的完整生命周期里，出站请求的 tools 与
  // systemPrompt 必须逐字节不变，messages 必须严格追加。这是提示词前缀缓存
  // 能被服务端命中的充要条件。默认直连形态在同样序列上断 6 次（进入时工具+
  // 提示词、自主模式提示词落地、名册变化、改名、退出时工具、回普通模式）。
  it("keeps one prefix across an agent-initiated lifecycle (entry → roster → rename → exit)", { timeout: 30_000 }, async () => {
    await withDefaultGateway(async () => {
      harness.dispose();
      harness = await createHarness();

      await harness.session.prompt("普通模式基线");
      const callAction = async (action: string, args: Record<string, unknown>, userPrompt: string) => {
        harness.state.nextTool = { name: "team", arguments: { action, args } };
        await harness.session.prompt(userPrompt);
        return harness.state.requests.at(-1)?.messages.filter((m) => m.role === "toolResult").at(-1);
      };

      // 进入（agent 自主发起）
      const started = await callAction(
        "start_team_session",
        { task: "lifecycle fixture", teamName: "lifecycle-team" },
        "用团队做这件事",
      );
      expect(started?.isError).toBe(false);
      // 完整快照（含整段团队提示词）远超工具结果预算，工具结果只带紧凑状态行；
      // 完整快照在下一回合以状态通知送达。
      expect(messageText(started)).toContain("【团队状态｜以最新通知为准】");
      expect(messageText(started)).toContain("你是 Team Lead");
      expect(messageText(started)).toContain("- add_dynamic_member(name, label, systemPrompt, model?)");
      await harness.session.prompt("团队第二轮");

      // 名册变化
      await callAction(
        "add_dynamic_member",
        { name: "coder", label: "编码员", systemPrompt: "写代码" },
        "注册成员",
      );
      await harness.session.prompt("成员注册后的回合");

      // 团队名变化（设计阶段、无成员运行 → 允许）
      await callAction("set_team_name", { name: "renamed-team" }, "给团队改名");
      await harness.session.prompt("改名后的回合");

      // 退出
      const stopped = await callAction("stop_team_session", {}, "结束团队会话");
      expect(stopped?.isError).toBe(false);
      expect(messageText(stopped)).toContain("当前是普通模式");
      await harness.session.prompt("回到普通模式");

      const requests = harness.state.requests;
      // 5 个普通回合 + 4 个带工具调用的回合（每次工具调用额外产生一个「工具结果后」
      // 的请求）= 13 个出站请求。
      expect(requests.length).toBe(13);
      const base = requests[0];

      // 工具面固定：只有 team 一个团队入口，任何时刻都不出现直连团队工具名。
      expect(base.tools.map((t) => t.name)).toContain("team");
      expect(base.tools.map((t) => t.name)).not.toContain("start_member");
      expect(base.tools.map((t) => t.name)).not.toContain("stop_team_session");

      for (const [index, request] of requests.entries()) {
        // 0 次前缀断裂：tools 与 systemPrompt 全程逐字节相同。
        expect(request.tools).toEqual(base.tools);
        expect(request.systemPrompt).toBe(base.systemPrompt);
        // 团队提示词不进系统提示词（否则模式切换就改写了前缀）。
        expect(request.systemPrompt).not.toContain("当前任务：Team Lead");
        if (index > 0) {
          const previous = requests[index - 1];
          // 严格追加：上一请求的全部消息原样保留在这一请求的前缀里。
          expect(request.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
        }
      }

      // 状态确实变了（快照是追加的消息/工具结果，不是前缀改写）：进入后的
      // 「工具结果后」请求 #2 携带紧凑状态行（完整快照在下一回合以消息送达），
      // 退出后的 #11 携带普通模式状态行。
      expect(messageText(requests[2].messages.at(-1))).toContain("你是 Team Lead");
      expect(messageText(requests[3].messages.at(-1))).toContain("当前任务：Team Lead");
      expect(messageText(requests[requests.length - 2].messages.at(-1))).toContain("当前是普通模式");

      // 每个状态变化各存一份完整快照消息。这里只锁与快照**大小**无关的事实：
      //   · 改名后的团队状态有自己的一份，且只一份（名册与团队名都是状态的一部分）；
      //   · 相邻两份 hash 互不相同（同一状态不会被连续追加两次）；
      //   · 退出后模型拿得到**完整**普通状态（含参数定义），且它在改名状态之后。
      // 不锁「退出后不再追加快照」：那取决于普通模式快照是否放得进工具结果的
      // 字节预算（RESULT_INLINE_BYTE_BUDGET，决策 #55）。放得下时 hash 随
      // stop_team_session 的工具结果回来，退场横幅单独作为消息；放不下时（团队
      // 模式一直如此，普通模式描述变长后也会如此）完整快照改由下一回合的消息送达。
      // 两条路都只追加消息，前缀不变——2026-12-08 加长 start_team_session 描述
      // 时才发现旧断言锁的是尺寸而非契约（旧断言：最后一份快照必然是改名后的）。
      const snapshotEntries = harness.sessionManager
        .buildContextEntries()
        .filter((entry: any) => entry.type === "custom_message" && entry.customType === "team-mode-snapshot");
      expect(snapshotEntries.length).toBeGreaterThanOrEqual(2);
      const snapshotTexts = snapshotEntries.map((entry: any) => String(entry.content));
      expect(snapshotTexts.filter((text: string) => text.includes("当前团队：renamed-team")).length).toBe(1);
      // 相邻不重复：同一状态连续两轮不会各存一份（复核 P8 的守卫，按相邻而非全局
      // 比较——A→B→A 时必须再声明一次 A，否则历史里最新的状态是 B）。
      const hashes = snapshotEntries.map((entry: any) => entry.details?.experimentalTeamModeHash);
      for (let i = 1; i < hashes.length; i++) {
        expect(hashes[i]).not.toBe(hashes[i - 1]);
      }
      // 退出后的权威状态是普通模式：它在最后一个请求里必须出现在改名状态之后。
      const finalTexts = requests[requests.length - 1].messages.map((m: any) => messageText(m));
      const lastRenamed = finalTexts.map((t: string) => t.includes("当前团队：renamed-team")).lastIndexOf(true);
      // 只“看到普通模式”还不够：紧凑状态行也含这句话。模型真正需要的是**完整**状态
      // （完整快照独有「参数定义：」，紧凑行只有参数名）——否则它只知道模式变了，
      // 却不知道普通模式下还能调什么、参数怎么填。
      const lastNormalFull = finalTexts
        .map((t: string) => t.includes("当前是普通模式") && t.includes("参数定义："))
        .lastIndexOf(true);
      expect(lastNormalFull).toBeGreaterThan(lastRenamed);
      // 完整状态走哪条通道是尺寸相关的：放得下随 stop_team_session 的工具结果回来
      // （details.experimentalTeamModeHash），放不下必须由下一回合的快照消息送达。
      // 后者若不成立，退场后模型只剩紧凑操作表 —— 那就是下面这条断言要抓的回归
      // （复核 P3：只断言“普通模式出现”时，即使把退场快照消息整段丢掉也仍然全绿）。
      const stopDetails = (stopped as any)?.details as Record<string, unknown> | undefined;
      const carriedByToolResult = typeof stopDetails?.experimentalTeamModeHash === "string";
      if (!carriedByToolResult) {
        expect(snapshotTexts.at(-1)).toContain("当前是普通模式");
        expect(snapshotTexts.at(-1)).toContain("参数定义：");
      }
      // 退场横幅必须真的送到模型（而不是只写进会话记录）。
      expect(messageText(requests[requests.length - 1].messages.at(-1))).toContain("团队会话已结束");
    });
  });
});
