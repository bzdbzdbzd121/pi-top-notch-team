import { describe, it, expect, vi } from "vitest";
import {
  buildTeamModeSnapshot,
  createTeamGateway,
  latestTeamModeHash,
  latestTeamModeStateHash,
  TEAM_GATEWAY,
} from "./team-gateway";

/**
 * 网关把「状态变化」追加进工具结果，但工具结果有字节预算（宿主的上下文压缩
 * 会把超阈值的工具结果整段换成指针，完整快照动辄几十 KB）。因此：
 * - 放得下 → 带完整快照，记完整哈希（本回合后续请求不再补快照，下一回合也不补）；
 * - 放不下 → 只带紧凑状态行，记紧凑哈希（本回合不再补；下一回合由
 *   before_agent_start 把完整快照作为**消息**补上）。
 */

function createMockPi() {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => {
      tools.push(def);
    }),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
  } as any;
}

describe("team gateway snapshot budget", () => {
  it("renders a compact action table with parameter names only", () => {
    const pi = createMockPi();
    const owned = new Set(["start_member", "list_members"]);
    const gateway = createTeamGateway(pi, owned, () => true, () => buildTeamModeSnapshot(null, "full"));
    // Register the virtual definitions through the gateway proxy.
    gateway.api.registerTool({
      name: "start_member",
      label: "Start",
      description: "Start a member",
      parameters: { type: "object", properties: { name: { type: "string" }, fresh: { type: "boolean" } }, required: ["name"] },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    } as any);
    gateway.api.registerTool({
      name: "list_members",
      label: "List",
      description: "List members",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    } as any);
    const compact = gateway.describeActionsCompact();
    expect(compact).toContain("- start_member(name, fresh?)");
    expect(compact).toContain("- list_members()");
    expect(compact).not.toContain("参数定义");
  });

  it("appends the full snapshot when it fits the tool-result budget", async () => {
    const pi = createMockPi();
    const owned = new Set(["list_members"]);
    let current = buildTeamModeSnapshot("sess-1", "状态 A");
    const gateway = createTeamGateway(pi, owned, () => true, () => current);
    gateway.api.registerTool({
      name: "list_members",
      label: "List",
      description: "List members",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "短结果" }], details: { keep: 1 } }),
    } as any);
    const teamTool = (pi.registerTool as any).mock.calls.find((c: any[]) => c[0].name === TEAM_GATEWAY)![0];

    // Resolve once with the current state (no change), then change it during the call.
    current = buildTeamModeSnapshot("sess-1", "状态 A");
    const same = await teamTool.execute("id-1", { action: "list_members", args: {} });
    expect(same.details.experimentalTeamModeHash).toBeUndefined();

    // State change during the call → full snapshot appended and hash recorded.
    const before = buildTeamModeSnapshot("sess-1", "状态 A");
    let phase = 0;
    const gateway2 = createTeamGateway(pi, owned, () => true, () => (phase === 0 ? before : buildTeamModeSnapshot("sess-1", "状态 B")));
    gateway2.api.registerTool({
      name: "list_members",
      label: "List",
      description: "List members",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        phase = 1;
        return { content: [{ type: "text", text: "短结果" }], details: { keep: 1 } };
      },
    } as any);
    const teamTool2 = (pi.registerTool as any).mock.calls.filter((c: any[]) => c[0].name === TEAM_GATEWAY).at(-1)![0];
    const result = await teamTool2.execute("id-2", { action: "list_members", args: {} });
    expect(result.details.keep).toBe(1);
    expect(result.details.experimentalTeamModeHash).toBeTruthy();
    expect(result.content.at(-1).text).toBe("状态 B");
  });


  it("skips the compact append when the action result is already near the budget", async () => {
    const pi = createMockPi();
    const owned = new Set(["list_members"]);
    const big = "团".repeat(3000);
    let phase = 0;
    const gateway = createTeamGateway(pi, owned, () => true, () =>
      phase === 0
        ? buildTeamModeSnapshot("sess-1", "状态 A", "紧凑 A")
        : buildTeamModeSnapshot("sess-1", big, "【团队状态】紧凑 B")
    );
    gateway.api.registerTool({
      name: "list_members",
      label: "List",
      description: "List members",
      parameters: { type: "object", properties: {} },
      // 动作自身结果已 ~3.58 KB：再拼状态行（~26 B）必然越预算。
      execute: async () => {
        phase = 1;
        return { content: [{ type: "text", text: "日".repeat(1195) }], details: {} };
      },
    } as any);
    const teamTool = (pi.registerTool as any).mock.calls.find((c: any[]) => c[0].name === TEAM_GATEWAY)![0];
    const result = await teamTool.execute("id-4", { action: "list_members", args: {} });

    expect(result.content).toHaveLength(1);
    expect(Buffer.byteLength(result.content[0].text, "utf8")).toBeLessThan(3600);
    // 状态仍被记为「已知」（本回合不再临时补快照），完整快照下一回合补。
    expect(result.details.teamModeCompactHash).toBeTruthy();
  });

  it("switches to a compact state line when the full snapshot does not fit", async () => {
    const pi = createMockPi();
    const owned = new Set(["list_members"]);
    const big = "团".repeat(3000); // ~9 KB
    let phase = 0;
    const gateway = createTeamGateway(pi, owned, () => true, () =>
      phase === 0
        ? buildTeamModeSnapshot("sess-1", "状态 A", "紧凑 A")
        : buildTeamModeSnapshot("sess-1", big, "【团队状态】紧凑 B：- list_members()")
    );
    gateway.api.registerTool({
      name: "list_members",
      label: "List",
      description: "List members",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        phase = 1;
        return { content: [{ type: "text", text: "结果" }], details: {} };
      },
    } as any);
    const teamTool = (pi.registerTool as any).mock.calls.find((c: any[]) => c[0].name === TEAM_GATEWAY)![0];
    const result = await teamTool.execute("id-3", { action: "list_members", args: {} });

    const text = result.content.at(-1).text as string;
    expect(text).toContain("紧凑 B");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(4096);
    // 只记紧凑哈希：本回合不再临时补快照，下一回合仍会补完整快照消息。
    expect(result.details.experimentalTeamModeHash).toBeUndefined();
    expect(result.details.teamModeCompactHash).toBeTruthy();

    const toolResultEntry = { role: "toolResult", toolName: TEAM_GATEWAY, details: result.details };
    const currentHash = buildTeamModeSnapshot("sess-1", big, "").hash;
    expect(latestTeamModeHash([toolResultEntry])).toBeUndefined();
    expect(latestTeamModeStateHash([toolResultEntry])).toBe(currentHash);
  });
});

/**
 * 可发现性（2026-12-08）。
 *
 * 现场：网关把 12 个团队工具藏进一个固定入口后，模型要「创建独立子会话」时只看
 * 得到一个说“Run a team operation”的黑盒，于是去 grep 源码找 start_team_session，
 * 或干脆不用团队。修复靠**描述**：固定文本里点名这个入口承载「启动子 agent」的
 * 能力，让能力回到模型扫工具列表时就能看到的地方。
 *
 * 关键约束（决策 #54）：这段文本模式无关——模式相关的操作表只能进追加的消息
 * 快照（describeActions），否则进出团队会改写系统提示词、打断前缀缓存。
 */
describe("team gateway 工具表面的可发现性", () => {
  /**
   * 夹具必须**真的**产生授权差异，否则「描述恒定」会变成空断言：上一版此处没注册
   * 任何虚拟工具，`definitions` 为空 → 授权全开与全关的 `describeActions()` 都是空串，
   * 一个把**操作表**拼进 description（读 `definitions`）的实现也能通过（复核 P4；
   * 已用两种注入反例验证：字面量随授权变 → 红，惰性 getter 读操作表 → 红）。
   */
  const gatewayTool = (allowed: (name: string) => boolean) => {
    const pi = createMockPi();
    const gateway = createTeamGateway(pi, new Set(["start_member"]), allowed, () => buildTeamModeSnapshot(null, "snapshot"));
    gateway.api.registerTool({
      name: "start_member",
      label: "Start",
      description: "MARKER_ACTION_TABLE",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    } as any);
    const tool = (pi.registerTool as any).mock.calls.find((c: any[]) => c[0].name === TEAM_GATEWAY)![0];
    return { tool, gateway };
  };

  it("描述与 snippet 点名 start_team_session（启动子 agent 的网关入口）", () => {
    const { tool } = gatewayTool(() => false);
    expect(tool.description).toContain("start_team_session");
    expect(tool.description).toContain("sub-agent");
    expect(tool.promptSnippet).toContain("sub-agent team session");
  });

  it("描述与授权无关地恒定（模式差异只走快照，不改工具定义）", () => {
    const disabled = gatewayTool(() => false);
    const enabled = gatewayTool(() => true);
    // 夹具自检：授权差异确实产生不同的操作表，下面三条等值断言才有意义。
    expect(enabled.gateway.describeActions()).toContain("MARKER_ACTION_TABLE");
    expect(disabled.gateway.describeActions()).toBe("");
    expect(disabled.tool.description).toBe(enabled.tool.description);
    expect(disabled.tool.promptSnippet).toBe(enabled.tool.promptSnippet);
    expect(disabled.tool.promptGuidelines).toEqual(enabled.tool.promptGuidelines);
    // 且操作表内容绝不能渗进工具定义（那会随模式切换改写系统提示词）。
    expect(enabled.tool.description).not.toContain("MARKER_ACTION_TABLE");
    expect(enabled.tool.promptSnippet).not.toContain("MARKER_ACTION_TABLE");
  });
});
