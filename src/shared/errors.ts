/**
 * 错误消息提取共享工具（零依赖叶子模块）。
 * 语义：Error → message；其它值 → String(value)。
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
