import type { TeamSettings } from "./settings";

/**
 * 闲置成员自动释放（自动休眠）设置解析。
 *
 * 语义（决策 #53）：
 *  - `enabled` = true 且成员空闲超过 `idleMinutes` 且通过全部安全前置条件 → 结束该成员进程
 *    （「休眠」）；派发任务时自动唤醒。
 *  - 默认开启 + 30 分钟（方案 §4.13，阶段 3 交付）：目标就是「用户不操作也能省内存」；
 *    关闭后行为与升级前完全一致（不释放、不唤醒、不发 RPC、不发消息）。
 *
 * 异常方向：**不释放**（保守）。与 allowPeerMessaging / allowAgentInitiatedSessions
 * 的 fail-open 相反——那是「放开能力」，这里是「结束进程」；读不到设置时维持现状
 * 永远比误杀一个成员安全（方案 §4.13）。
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

export interface ResolvedIdleRelease {
  /** 是否允许自动释放（关闭时扫描器空转：不探测、不 RPC、不发消息）。 */
  enabled: boolean;
  /** 空闲阈值（分钟，[1, 1440]）。非法值回退默认。 */
  idleMinutes: number;
}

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

/**
 * 解析生效的闲置释放配置。`settings` 缺省 / 字段缺省 → 默认（开启 + 30 分钟）；
 * 访问异常 → 关闭（保守方向，见文件头）。
 *
 * `available` 是阶段闸门（默认 IDLE_RELEASE_AVAILABLE = false）。显式传入只用于
 * 测试验证释放算法本身；生产调用点不得传。
 */
export function resolveIdleRelease(
  settings?: TeamSettings,
  available: boolean = IDLE_RELEASE_AVAILABLE
): ResolvedIdleRelease {
  try {
    const configured = settings?.idleRelease;
    const configuredEnabled = configured?.enabled;
    return {
      // 闸门 + 用户意图双与。字段缺失 = 默认值（阶段 3 起 = 开启，与
      // DEFAULT_SETTINGS / loadSettings 的回落一致）；非法非布尔值同样回默认。
      // 读取异常 → 关闭（见上方异常方向说明）。
      enabled:
        available &&
        (typeof configuredEnabled === "boolean"
          ? configuredEnabled
          : DEFAULT_IDLE_RELEASE_ENABLED),
      idleMinutes: normalizeIdleReleaseMinutes(configured?.idleMinutes),
    };
  } catch {
    return { enabled: false, idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES };
  }
}

/**
 * 菜单标签：「开启 · 空闲 30 分钟」/「关闭」。
 * （/team setting 顶层项与子菜单用同一函数，文案与行为同源。）
 * 闸门关闭时显示「关闭」是诚实结果——这个构建确实不会释放任何成员。
 */
export function describeIdleReleaseSetting(
  settings?: TeamSettings,
  available: boolean = IDLE_RELEASE_AVAILABLE
): string {
  const resolved = resolveIdleRelease(settings, available);
  return resolved.enabled ? `开启 · 空闲 ${resolved.idleMinutes} 分钟` : "关闭";
}
