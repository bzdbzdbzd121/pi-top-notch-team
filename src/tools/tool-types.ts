/**
 * 工具结果与输入 schema 共享类型（阶段 3）。
 *
 * 统一 tl-tools / shared-context-tool / agent-session-tools / goal-tools /
 * register-definition-tool / member.ts 的结果形状与 schema 类型；旧工具模块
 * 保留同名再导出以兼容既有导入方。
 */

/** JSON Schema property descriptor (recursive). */
export interface ToolParameterProperty {
  type: string;
  description?: string;
  items?: ToolParameterProperty;
  properties?: Record<string, ToolParameterProperty | Record<string, unknown>>;
  required?: readonly string[];
  enum?: readonly string[];
  oneOf?: readonly Record<string, unknown>[];
  // Allow additional JSON Schema fields
  [key: string]: unknown;
}

/** JSON Schema for tool parameters (passed to LLM). */
export interface ToolInputSchema {
  type: "object";
  description?: string;
  properties: Record<string, ToolParameterProperty | Record<string, unknown>>;
  required?: readonly string[];
}

/** 工具文本结果形状（pi 工具 execute 返回值）。 */
export interface ToolTextResult {
  details: Record<string, unknown>;
  content: Array<{ type: "text"; text: string }>;
}

/** 兼容别名：统一历史上的 ToolResult 名称。 */
export type ToolResult = ToolTextResult;

/** 构造单段文本工具结果。 */
export function textResult(
  text: string,
  details: Record<string, unknown> = {}
): ToolTextResult {
  return { details, content: [{ type: "text", text }] };
}
