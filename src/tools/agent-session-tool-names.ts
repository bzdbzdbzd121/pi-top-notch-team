/**
 * Tool name constants for agent-initiated team sessions (ADR-0003).
 *
 * 兼容门面：常量已集中到 src/tools/tool-names.ts（零依赖叶子），旧路径保留
 * 再导出。既有的 session/teardown.ts / tools/agent-session-tools.ts 等导入不变。
 */
export {
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
} from "./tool-names";
