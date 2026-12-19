import { SET_TEAM_NAME_TOOL_NAME } from "../tools/team-name-tool-names";
import { SHARED_CONTEXT_TOOL_NAME } from "../tools/shared-context-tool";
import {
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
} from "../tools/agent-session-tool-names";

// ── Helper: safely extract path from tool input ─────────
export function extractPathFromInput(input: unknown): string | undefined {
  if (typeof input === "object" && input !== null) {
    const obj = input as Record<string, unknown>;
    return typeof obj.path === "string" ? obj.path : undefined;
  }
  return undefined;
}

// ── Helper: redirect direct write/edit of .shared-context.md ──
// Shared between the user-origin whitelist path and the agent-origin early
// exit: .shared-context.md must be written via write_shared_context — the
// start_member hard gate depends on that tool setting the
// sharedContextWritten flag. A mechanism contract, not a file-type
// restriction: applies to ALL origins in both phases.
export function blockSharedContextWrite(
  toolName: string,
  input: unknown,
): { block: true; reason: string } | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;
  const filePath = extractPathFromInput(input) ?? "";
  if (!filePath.endsWith(".shared-context.md")) return undefined;
  return {
    block: true,
    reason:
      `共享上下文必须通过 \`write_shared_context\` 工具写入（该工具会记录写入状态，未写入前 start_member 会被拦截）。` +
      `请调用 write_shared_context 工具，而不是用 ${toolName} 直接写 .shared-context.md。`,
  };
}

// ── Tool whitelists for team sessions ───────────────────
//
// Instead of blacklisting specific tools (which always misses something),
// we define a whitelist of tools that are safe during team sessions.
// Any tool not on the whitelist is blocked.

/** Tools allowed during design phase (dynamic mode only). */
export const DESIGN_PHASE_WHITELIST = new Set([
  // Team management
  "add_dynamic_member",
  SET_TEAM_NAME_TOOL_NAME,
  "start_member", "stop_member", "list_members", "get_member_log",
  "wait_and_get_member_status", "team_send_and_wait",
  "set_goal", "finish_goal", SHARED_CONTEXT_TOOL_NAME,
  // Agent-initiated session lifecycle (ADR-0003): start → clean re-entry error; stop → abort delegation
  START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
  // read/write: read unrestricted, write restricted to .md files (checked separately)
  "read",
  "write",
  // codemode（pi 内置的 JS 脚本工具，决策 #58）：脚本里每一次工具调用都会再走
  // 一遍本 tool_call 处理器——pi 1.7+（1.8.0 实读）的 ctx.executeTool →
  // _beforeToolCall(context, parentToolCallId)，与直接调用同一条管线
  // （dist/core/nested-tool-calls.js 注释与 dist/extensions/codemode/tool.js 均明写
  // 「tool_call/tool_result hooks … apply exactly as for direct calls」）。所以白名单
  // 对嵌套调用依然生效：设计阶段脚本里 tools.bash / tools.edit 照样被拦，执行阶段
  // tools.ctx_execute / mcp 照样被拦。
  // 沙箱本身没有 fs、网络、定时器，脚本也不能再启动别的脚本，因此它不新增能力，
  // 只是把「本阶段已允许的工具」按脚本组合（过滤/汇总输出、减少往返）。
  // 注意：被拦的嵌套调用在脚本侧是抛错（codemode 的 toScriptValue 把 isError
  // 转成 throw），未捕获即中断整个脚本——脚本内不能假定「拦了还能继续」。
  "codemode",
  // Third-party orchestration aids (rpiv-ask-user-question / rpiv-todo):
  // structured user questionnaire + in-memory task list. Neither writes
  // project files, so both stay available in the design phase as well.
  // Deliberately NOT advertised in our prompts — each third-party tool's own
  // promptSnippet/promptGuidelines (auto-injected by pi from activeTools)
  // covers discoverability (decision #44).
  "ask_user_question", "todo",
]);

/** Tools allowed during execution phase (normal session + dynamic execution). */
export const EXECUTION_PHASE_WHITELIST = new Set([
  // Team management
  "start_member", "stop_member", "list_members", "get_member_log",
  "wait_and_get_member_status", "team_send_and_wait",
  "set_goal", "finish_goal", "add_dynamic_member", SHARED_CONTEXT_TOOL_NAME,
  // Naming stays callable in the execution phase on purpose: the tool itself
  // rejects it with a clear reason (frozen name) instead of the generic
  // whitelist error (decision: naming window = design phase).
  SET_TEAM_NAME_TOOL_NAME,
  // Agent-initiated session lifecycle (ADR-0003)
  START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
  // Read-only exploration & monitoring
  "read", "bash",
  "web_search", "fetch_content", "get_search_content",
  // write/edit: restricted to .md files (checked separately)
  "write", "edit",
  // Third-party orchestration aids (see design-phase note, decision #44).
  "ask_user_question", "todo",
  // codemode（决策 #58）：嵌套调用的白名单语义见设计阶段白名单处的说明。
  // 它不计入管理工具豁免——脚本里读代码/跑命令就是「亲自分析」，与直接调用
  // 同等消耗 TL 亲自分析预算（嵌套调用同样逐次计数）。
  "codemode",
  // Context-mode read-only / indexing
  "ctx_search", "ctx_stats", "ctx_doctor", "ctx_insight",
  "ctx_index", "ctx_fetch_and_index",
  // True-sight knowledge base (read-only safe)
  "true_sight_search", "true_sight_get_facts", "true_sight_filter",
  "true_sight_related", "true_sight_graph_viz", "true_sight_report",
  "true_sight_coverage", "true_sight_validate", "true_sight_review",
  "true_sight_synthesize", "true_sight_ingest",
  "true_sight_diff_impact", "true_sight_verify_evidence",
]);

/**
 * .md 扩展名检查：用户来源会话中，write/edit 只允许写 .md 文档。
 * 返回 block 结果或 undefined（放行）；共享上下文重定向在调用方先行处理。
 */
export function blockNonMarkdownWrite(
  toolName: string,
  input: unknown,
  isDesignPhase: boolean,
): { block: true; reason: string } | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;
  const filePath = extractPathFromInput(input) ?? "";
  if (filePath.endsWith(".md")) return undefined;
  const phaseLabel = isDesignPhase ? "设计阶段" : "团队会话";
  return {
    block: true,
    reason: `${phaseLabel}期间不得使用 ${toolName} 写代码文件。请委派给 Member 执行。你可以编写 .md 文档（如 .shared-context.md、ADR 等）。`,
  };
}
