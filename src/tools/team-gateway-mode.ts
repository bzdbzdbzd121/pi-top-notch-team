/**
 * 团队工具网关开关（决策 #54）。
 *
 * 网关把团队工具表面收敛成**一个固定的 `team({action, args})` 入口**，
 * 状态变化以追加消息传递（见 `team-gateway.ts`）。这样普通模式与团队模式
 * 的 tools / systemPrompt 逐字节相同，模式切换不再打断模型服务端的提示词
 * 前缀缓存。实测（真实 pi AgentSession 夹具，一次完整自主团队会话：
 * 进入 → 注册成员 → 改名 → 退出）默认直连形态断 6 次前缀，网关形态 0 次。
 *
 * 默认开启；需要直连工具名（第三方按工具名过滤、或排查旧行为）时用环境变量
 * 关闭。变量解析放在叶子模块里（零依赖、零 IO），生产与测试共用同一实现。
 */

/** 当前开关变量：`0|false|off` 关闭网关（大小写与首尾空白不敏感）。 */
export const TEAM_GATEWAY_DISABLE_ENV = "TOP_NOTCH_TEAM_TEAM_GATEWAY";

/**
 * 旧变量（网关曾是可选项时使用）。保留兼容：
 * `1|true|on` 强制开启，`0|false|off` 关闭，其它值忽略。
 */
export const PREFIX_CACHE_LEGACY_ENV = "TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE";

const OFF_VALUES = new Set(["0", "false", "off"]);
const ON_VALUES = new Set(["1", "true", "on"]);

function normalize(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/**
 * 是否启用团队工具网关。优先级：新变量 > 旧变量 > 默认（开启）。
 * 未识别的值一律不改变默认——关闭必须显式，避免拼写错误静默退化成旧形态。
 */
export function isTeamGatewayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = normalize(env[TEAM_GATEWAY_DISABLE_ENV]);
  if (explicit) return !OFF_VALUES.has(explicit);

  const legacy = normalize(env[PREFIX_CACHE_LEGACY_ENV]);
  if (OFF_VALUES.has(legacy)) return false;
  if (ON_VALUES.has(legacy)) return true;

  return true;
}
