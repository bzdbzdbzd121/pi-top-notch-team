/**
 * 闲置成员自动释放（idleRelease）常量与纯归一化函数——零依赖叶子模块。
 *
 * settings.ts（全局读取）与 resolve-idle-release.ts（解析器）都从这里取，
 * 不再让 settings.ts 反向依赖 resolver。resolve-idle-release.ts 继续再导出
 * 这些符号以保持既有导入路径兼容。
 */

/**
 * 阶段闸门：阶段 1 为 false（唤醒尚不存在，释放出去的成员无法被派发重新拉起）；
 * 阶段 2 接入唤醒后改为 true。保留这个常量而不是直接删闸门：它是「唤醒能力是否
 * 就绪」的单一事实来源，未来若出现同类分阶段能力可复用同一模式。
 */
export const IDLE_RELEASE_AVAILABLE = true;

/** 默认阈值（分钟）。方案建议 30 分钟：避开多轮派发节奏、MCP 索引重建与提示缓存窗口。 */
export const DEFAULT_IDLE_RELEASE_MINUTES = 30;
/** 合法区间下限：回合收尾窗口、3 秒自动回复、60 秒去重窗口都在秒级，1 分钟是安全下限。 */
export const MIN_IDLE_RELEASE_MINUTES = 1;
/** 合法区间上限：24 小时。 */
export const MAX_IDLE_RELEASE_MINUTES = 1440;

/**
 * 默认开关（阶段 3 起 true，方案 §4.13）。收敛成常量是为了让 resolver /
 * DEFAULT_SETTINGS / 菜单「恢复默认」三处不漂移。
 * 注意：它不是闸门——闸门是 IDLE_RELEASE_AVAILABLE。
 */
export const DEFAULT_IDLE_RELEASE_ENABLED = true;

/** 阈值归一化：仅接受 [1, 1440] 内的整数，其余回退默认（不 clamp 到边界：静默改值不可见）。 */
export function normalizeIdleReleaseMinutes(value: unknown): number {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_IDLE_RELEASE_MINUTES &&
    value <= MAX_IDLE_RELEASE_MINUTES
  ) {
    return value;
  }
  return DEFAULT_IDLE_RELEASE_MINUTES;
}
