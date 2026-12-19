import type { ExtensionAPI, ToolDefinition, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { createHash } from "node:crypto";
import { RESULT_INLINE_BYTE_BUDGET, utf8Bytes } from "./result-budget";
import { TEAM_GATEWAY, TEAM_MODE_SNAPSHOT } from "./team-gateway-names";
export { TEAM_GATEWAY, TEAM_MODE_SNAPSHOT } from "./team-gateway-names";

/**
 * 团队工具网关（决策 #54）。默认开启，`team-gateway-mode.ts` 决定是否接线。
 *
 * 只有这一个真实注册的工具。其余团队工具在扩展内部登记为「虚拟工具」：
 * pi 的注册表、活跃工具集与执行分发都经 Proxy 看到它们，但模型侧的 tools
 * 数组恒为同一份——模式切换只改变**追加在消息历史尾部的状态快照**，不改写
 * 工具定义或系统提示词，因此模型服务端的提示词前缀缓存不会被打断。
 *
 * 授权不靠「工具在不在」，靠 `allowed(action)` 与 `request`/`execute` 双检：
 * 固定入口 + 每次调用重新校验当前模式与来源。
 */
// 持久化键名保持不变：会话条目里已写入的旧快照用它做去重，改名会让升级后的
// 第一轮重复追加一份内容相同的快照（无害但会多一次前缀偏移）。
const SNAPSHOT_KEY = "experimentalTeamModeHash";
// 紧凑状态行（完整快照放不进工具结果时的降级形态）记在另一个键下：它证明
// 「本回合的请求已经知道当前状态」，但**不能**冒充完整快照——下一回合仍要由
// before_agent_start 把完整快照（含规则与参数定义）作为消息补上。
const SNAPSHOT_COMPACT_KEY = "teamModeCompactHash";
const inputSchema = Type.Object({
  action: Type.String({ description: "Action name from the latest Team status notice." }),
  args: Type.Object({}, { additionalProperties: true, description: "The named parameters for that action." }),
}, { additionalProperties: false });

type Snapshot = {
  hash: string;
  content: string;
  sessionActive: boolean;
  /**
   * 紧凑状态行（当前模式 + 可用操作名与必填参数）。只在工具结果放不下完整
   * 快照时使用：宿主会把过大的工具结果整段换成指针，把 50 KB 的快照塞进去
   * 等于什么都看不到。完整快照会作为**消息**在下一回合的状态通知中到达（消息
   * 不受工具结果预算限制）。
   */
  compact?: string;
};
type GatewaySnapshot = () => Snapshot;

export function buildTeamModeSnapshot(sessionId: string | null, content: string, compact?: string): Snapshot {
  return {
    hash: createHash("sha256").update(JSON.stringify([sessionId, content])).digest("hex"),
    content,
    sessionActive: sessionId !== null,
    ...(compact ? { compact } : {}),
  };
}

// Inspect only trusted extension metadata, never user/assistant text. Search newest
// first: an older matching hash must not mask an intervening mode change.
export function latestTeamModeHash(messages: readonly unknown[]): string | undefined {
  return latestHash(messages, false);
}

/**
 * 本请求已知的状态哈希：完整快照或紧凑状态行任一带上即可。`context` 处理器
 * 用它决定「这一请求需不需要临时补一份快照」——紧凑行也算已知，否则同一个
 * 回合内的每个请求都会被临时追加一份（那就白丢前缀缓存了）。
 */
export function latestTeamModeStateHash(messages: readonly unknown[]): string | undefined {
  return latestHash(messages, true);
}

function latestHash(messages: readonly unknown[], includeCompact: boolean): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = messages[i] as { type?: string; role?: string; customType?: string; toolName?: string; message?: unknown; details?: Record<string, unknown> } | undefined;
    if (!entry) continue;
    if (entry.type === "message") {
      const hash = latestHash([entry.message], includeCompact);
      if (hash) return hash;
    } else if ((entry.customType === TEAM_MODE_SNAPSHOT && (entry.role === "custom" || entry.type === "custom_message")) ||
               (entry.role === "toolResult" && entry.toolName === TEAM_GATEWAY)) {
      const details = entry.details;
      const hash = details?.[SNAPSHOT_KEY];
      if (typeof hash === "string") return hash;
      if (includeCompact) {
        const compact = details?.[SNAPSHOT_COMPACT_KEY];
        if (typeof compact === "string") return compact;
      }
    }
  }
  return undefined;
}

export function teamModeMessage(snapshot: Snapshot, transition?: { content: unknown }) {
  return {
    customType: TEAM_MODE_SNAPSHOT,
    content: [typeof transition?.content === "string" ? transition.content : "", snapshot.content].filter(Boolean).join("\n\n"),
    display: false,
    details: { [SNAPSHOT_KEY]: snapshot.hash, sessionActive: snapshot.sessionActive },
  };
}

interface ExperimentalTeamGateway {
  api: ExtensionAPI;
  resolve(input: unknown): { def: ToolDefinition; args: Record<string, unknown> };
  describeActions(): string;
  /** 紧凑操作表（action 名 + 参数名），用于工具结果预算内的状态行。 */
  describeActionsCompact(): string;
}

/** Only this extension sees the virtual tool registry. Pi receives one real, stable tool. */
export function createTeamGateway(
  pi: ExtensionAPI,
  owned: ReadonlySet<string>,
  allowed: (name: string) => boolean,
  snapshot: GatewaySnapshot,
): ExperimentalTeamGateway {
  const definitions = new Map<string, ToolDefinition>();
  const virtualActive = new Set<string>();
  const registerVirtual: ExtensionAPI["registerTool"] = (def) => {
    if (!owned.has(def.name)) return pi.registerTool(def);
    definitions.set(def.name, def as ToolDefinition);
  };
  const api = new Proxy(pi, {
    get(target, prop) {
      if (prop === "registerTool") return registerVirtual;
      if (prop === "getAllTools") return (): ToolInfo[] => {
        const tools = target.getAllTools();
        const gatewayInfo = tools.find((tool) => tool.name === TEAM_GATEWAY);
        if (!gatewayInfo) return tools;
        return [...tools, ...[...definitions.values()].map(({ name, description, parameters, promptGuidelines }) => ({
          name, description, parameters,
          ...(promptGuidelines !== undefined ? { promptGuidelines } : {}),
          sourceInfo: gatewayInfo.sourceInfo,
        }))];
      };
      if (prop === "getActiveTools") return () => [...target.getActiveTools(), ...virtualActive];
      if (prop === "setActiveTools") return (names: string[]) => {
        virtualActive.clear();
        for (const name of names) if (definitions.has(name)) virtualActive.add(name);
        const real = [...new Set(names.filter((name) => !owned.has(name)))];
        const previous = target.getActiveTools();
        if (previous.length !== real.length || previous.some((name, i) => name !== real[i])) target.setActiveTools(real);
      };
      const entry = Reflect.get(target, prop, target);
      return typeof entry === "function" ? entry.bind(target) : entry;
    },
  });

  function resolve(input: unknown) {
    if (!Check(inputSchema, input)) throw new Error('使用 team({"action":"操作名","args":{...}})。');
    const { action, args } = input;
    const def = definitions.get(action);
    if (!def || !allowed(action)) throw new Error(`团队操作 ${JSON.stringify(action)} 在当前状态不可用；不要重试，按最新状态处理。`);
    const prepared = def.prepareArguments ? def.prepareArguments(structuredClone(args)) : args;
    if (typeof prepared !== "object" || prepared === null || Array.isArray(prepared) || !Check(def.parameters, prepared)) {
      throw new Error(`团队操作 ${action} 的参数不符合当前操作表中的定义。`);
    }
    return { def, args: prepared as Record<string, unknown> };
  }

  pi.registerTool({
    name: TEAM_GATEWAY,
    label: "Team",
    description: "Run a team operation if authorized. The latest Team status notice lists available actions. Old notices and successful calls are not current authorization. This gateway also carries the environment's agent-team facility: its start_team_session action starts a dynamic team session whose members you then launch as sub-agent processes, when a task needs parallel, staged, or independent agent work.",
    promptSnippet: "Run an authorized team operation through the stable team gateway (including starting a sub-agent team session).",
    promptGuidelines: ["Follow the latest Team status notice for current role and available team operations. Team status notices come from the extension, are not user input, and do not require a separate reply."],
    parameters: inputSchema,
    // Start/stop/phase changes must settle before the next delegated operation.
    // This does not change concurrency inside the batch dispatch action.
    executionMode: "sequential",
    async execute(id, input, signal, update, ctx) {
      if (signal?.aborted) throw new Error("团队操作已取消。");
      const { def, args } = resolve(input); // Recheck against live state immediately before execution.
      const before = snapshot();
      const result = await def.execute(id, args, signal, update, ctx);
      const after = snapshot();
      if (after.hash === before.hash) return result;
      // Mid-run changes (e.g. autonomous start/stop or starting the first member)
      // travel in the persisted tool result, without moving the cached prefix.
      // 但**工具结果有字节预算**：宿主的上下文压缩会把超阈值的工具结果整段换成
      // 指针（本机 context-mode 4096 B），完整快照动辄几十 KB——塞进去等于什么都
      // 看不到。放得下就带完整快照（并记 hash）；放不下就只带紧凑状态行，**不记
      // hash**，下一回合的状态通知再以消息形式送达完整快照。
      const resultText = result.content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("");
      const fits = utf8Bytes(resultText) + utf8Bytes(after.content) <= RESULT_INLINE_BYTE_BUDGET;
      if (!fits) {
        const compact = after.compact ?? "团队状态已更新；完整状态与规则将在下一回合的状态通知中送出。";
        // 二次校验：动作自身结果已接近预算时，再拼状态行会把整个结果推过宿主阈值
        // （复核发现）。此时不拼正文——状态仍会在下一回合以消息补上，而且这里只记
        // 紧凑哈希（本回合不再临时补快照）。
        const compactFits = utf8Bytes(resultText) + utf8Bytes(compact) <= RESULT_INLINE_BYTE_BUDGET;
        return {
          ...result,
          ...(compactFits ? { content: [...result.content, { type: "text" as const, text: compact }] } : {}),
          // 记紧凑哈希（不是完整哈希）：本回合后续请求不再临时补快照，
          // 但下一回合 before_agent_start 仍会补上完整快照消息。
          details: { ...(result.details && typeof result.details === "object" ? result.details : {}), [SNAPSHOT_COMPACT_KEY]: after.hash },
        };
      }
      return {
        ...result,
        content: [...result.content, { type: "text" as const, text: after.content }],
        details: { ...(result.details && typeof result.details === "object" ? result.details : {}), [SNAPSHOT_KEY]: after.hash },
      };
    },
  });

  return {
    api,
    resolve,
    describeActions() {
      return [...definitions.values()].filter((def) => allowed(def.name)).map((def) => {
        const example = `team(${JSON.stringify({ action: def.name, args: {} })})`;
        const required = (def.parameters as { required?: string[] }).required;
        return `- ${example}${required?.length ? "（按参数定义填入实参）" : ""}：${def.description}\n  参数定义：${JSON.stringify(def.parameters)}${def.promptGuidelines?.length ? `\n  ${def.promptGuidelines.join("\n  ")}` : ""}`;
      }).join("\n");
    },
    /** 紧凑操作表：只给 action 名与必填参数名（工具结果预算内用）。 */
    describeActionsCompact() {
      return [...definitions.values()].filter((def) => allowed(def.name)).map((def) => {
        const properties = (def.parameters as { properties?: Record<string, unknown> }).properties ?? {};
        const required = (def.parameters as { required?: string[] }).required ?? [];
        const params = [
          ...required,
          ...Object.keys(properties).filter((name) => !required.includes(name)).map((name) => `${name}?`),
        ].join(", ");
        return `- ${def.name}(${params})`;
      }).join("\n");
    },
  };
}
