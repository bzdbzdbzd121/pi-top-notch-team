/**
 * 共享类型守卫（零依赖叶子模块）。
 *
 * isPlainObject：非 null、非数组的对象（与设置校验 / 快照校验历史语义一致）。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
