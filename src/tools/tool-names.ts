/**
 * 团队工具名常量叶子模块（零依赖）。
 *
 * session-tool-visibility.ts 与 session/teardown.ts 只需名称，不应拉入工具实现
 * 模块（那会形成 session → tools 的反向运行时依赖）。既有工具模块保留同名
 * 再导出（goal-tools / shared-context-tool / agent-session-tool-names /
 * team-name-tool-names），旧导入路径继续可用。
 */

/** Registered at extension load — the single deliberate exception to decision #21. */
export const START_TEAM_SESSION_TOOL_NAME = "start_team_session";

/**
 * Registered on-demand at session start (like the 9 session tools) but
 * ACTIVATED only in agent-initiated sessions — user-initiated sessions keep
 * their lifecycle user-owned (/team stop).
 */
export const STOP_TEAM_SESSION_TOOL_NAME = "stop_team_session";

/** 动态/自主团队命名工具名（模式工具，见 team-name-tool.ts）。 */
export const SET_TEAM_NAME_TOOL_NAME = "set_team_name";

/** 共享上下文写入工具名（write_shared_context，start_member 硬门控依赖）。 */
export const SHARED_CONTEXT_TOOL_NAME = "write_shared_context";

/** Goal 会话工具名（set_goal / finish_goal）。 */
export const GOAL_TOOL_NAMES = ["set_goal", "finish_goal"];
