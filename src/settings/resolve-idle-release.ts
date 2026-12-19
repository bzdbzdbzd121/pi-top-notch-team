import type { TeamSettings } from "./types";
import {
  IDLE_RELEASE_AVAILABLE,
  DEFAULT_IDLE_RELEASE_MINUTES,
  DEFAULT_IDLE_RELEASE_ENABLED,
  normalizeIdleReleaseMinutes,
} from "./idle-release-constants";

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
 *
 * 常量与 normalizeIdleReleaseMinutes 已下沉到 idle-release-constants.ts（零依赖
 * 叶子）；这里再导出以保持既有导入路径与签名不变。
 */

export {
  IDLE_RELEASE_AVAILABLE,
  DEFAULT_IDLE_RELEASE_MINUTES,
  MIN_IDLE_RELEASE_MINUTES,
  MAX_IDLE_RELEASE_MINUTES,
  DEFAULT_IDLE_RELEASE_ENABLED,
  normalizeIdleReleaseMinutes,
} from "./idle-release-constants";

export interface ResolvedIdleRelease {
  /** 是否允许自动释放（关闭时扫描器空转：不探测、不 RPC、不发消息）。 */
  enabled: boolean;
  /** 空闲阈值（分钟，[1, 1440]）。非法值回退默认。 */
  idleMinutes: number;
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
