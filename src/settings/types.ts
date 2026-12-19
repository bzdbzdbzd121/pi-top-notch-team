/**
 * 设置类型叶子模块：只含类型定义，不依赖 settings.ts（打破 settings ↔ resolver
 * 的类型级循环）。settings.ts 与各 resolver 都从这里取类型，settings.ts 继续
 * 再导出这些类型以保持既有导入路径兼容。
 */
import type { MemberThinkingSetting } from "./resolve-thinking";

/** How the default model for team members is chosen. */
export type MemberModelMode = "follow" | "fixed";

export interface MemberModelSetting {
  /**
   * "follow" — members use the TL's current model at spawn time.
   * "fixed"  — members always use `model` regardless of the TL's model.
   */
  mode: MemberModelMode;
  /** Only meaningful when mode === "fixed". Format: "provider/modelId". */
  model?: string | undefined;
}

/** Auto-compaction setting: compact an idle member's context before dispatching a new task. */
export interface AutoCompactSetting {
  /** Master toggle. Default: true. */
  enabled: boolean;
  /** Percent of context window (1–100). Undefined = percent unrestricted. */
  thresholdPercent?: number | undefined;
  /** Absolute token threshold (positive integer). Undefined = tokens unrestricted. */
  thresholdTokens?: number | undefined;
  /** How long to wait for the compaction RPC before failing open (minutes, >=1). Default: 10. */
  timeoutMinutes: number;
}

/** 成员消息合并（S1 coalescer）设置：member→member 消息在接收方回合边界合并为单条 prompt。 */
export interface MessageCoalescingSetting {
  /** Master toggle. Default: true (缺省即开启；关闭则完全走原逐条路径). */
  enabled: boolean;
  /** 合并包最多条数（>=1）。Undefined = 默认 5. */
  maxBatchSize?: number | undefined;
  /** 合并包总字符软上限（>=1）。Undefined = 默认 4000. 硬守卫 MAX_COMMAND_SIZE 恒不超。 */
  maxBatchChars?: number | undefined;
}

/**
 * TL「亲自分析限制」设置：一个总开关 + 一个次数，同时覆盖两个按阶段互斥的
 * 运行时限制器（执行阶段派发前拦截 + 动态团队设计阶段 read 频率提醒）。
 * 默认值与改造前行为一致（开启、每回合 3 次），所以不动它时行为零变化。
 */
export interface TlSelfWorkGuardSetting {
  /** 总开关。true（默认）= 与现状一致；false = 两个限制器都不拦。 */
  enabled: boolean;
  /**
   * 每回合允许的非管理工具调用次数（整数 ≥ 2；缺省 3）。第 N+1 次起持续拦截。
   * 设计阶段的提醒节奏固定每 4 次，不随此值变化。
   */
  threshold?: number;
}

/**
 * 闲置成员自动释放（自动休眠）设置。成员空闲超过阈值且通过全部安全前置条件时
 * 结束其进程（休眠），派发任务时自动唤醒。解析见 src/settings/resolve-idle-release.ts。
 */
export interface IdleReleaseSetting {
  /** 主开关。默认 true（阶段 3 起，方案 §4.13）；关闭即完全回到升级前行为。 */
  enabled: boolean;
  /** 空闲阈值（分钟，[1, 1440]）。缺省/非法 → 30。 */
  idleMinutes?: number | undefined;
}

/** Global top-notch-team settings (apply to all team sessions). */
export interface TeamSettings {
  memberModel: MemberModelSetting;
  autoCompact: AutoCompactSetting;
  /**
   * Unified wait budget for team wait operations, in minutes.
   * 0 = unlimited (never time out). Default: 15.
   *
   * Shared by (and fully independent of auto-compaction):
   *  - the all-idle deadline of wait_and_get_member_status /
   *    team_send_and_wait (defense in depth: a member stuck in
   *    working/compacting must not block the wait tools forever), and
   *  - the batch alignment barrier budget (maxWait: when exhausted,
   *    not-yet-started compactions are skipped and the batch dispatches).
   */
  waitTimeoutMinutes?: number;
  /**
   * 成员默认思考强度。undefined = 不指定（member pi 使用该模型的默认思考级别）。
   * 配置后：若成员生效模型支持该级别 → 以 `--thinking <level>` 传给 member 进程；
   * 不支持（或无法判定支持集）→ 不传 flag，保持现状。
   * 仅影响之后启动的成员。支持集语义见 src/settings/resolve-thinking.ts。
   *
   * 形态：对象两态 {mode:"follow"|"fixed", level?}（与 memberModel 同构）。
   * follow = 成员 spawn 时使用 TL 当前思考强度（快照）；fixed = 固定 level；
   * fixed 缺 level 视为默认。旧字符串形态（7 级别）在 loadSettings 迁移。
   */
  memberThinkingLevel?: MemberThinkingSetting | undefined;
  /** 消息合并（S1，阶段 2）。缺省 = 开启（默认 5 条 / 4000 字符）。 */
  messageCoalescing?: MessageCoalescingSetting;
  /**
   * 成员互发开关。true = 允许（默认，现状全互连拓扑）；false = 仅回复 TL
   * （星型拓扑：成员→成员与→all 消息在 TL 路由层被拦截，成员只能回复 TL）。
   * 缺省/非法值回退为 true（允许）。生效时点分层：TL 侧 per-route 动态查询
   * （切换即时生效）；成员侧 spawn 快照（TEAM_PEER_MESSAGING env，仅影响之后启动的成员）。
   * 演进空间：per-member/team 粒度（hub-spoke 语义），以注释/文档承载。
   */
  allowPeerMessaging?: boolean;
  /**
   * 是否允许 agent 自主启动团队会话（start_team_session，ADR-0003）。仅影响启动，
   * 不影响运行中会话的收尾与恢复。缺省/非法值回退为 true（允许 = 现状，向后兼容）。
   * 解析语义见 src/settings/resolve-agent-session.ts（fail-open → 允许）。
   * 演进空间：三态（"confirm" 确认门）见 DESIGN.md 注记——真到三态时新增键 + 迁移
   * （waitTimeoutMinutes 先例），本键不焊死语义。
   */
  allowAgentInitiatedSessions?: boolean;
  /**
   * TL 亲自分析限制：执行阶段派发前拦截 + 设计阶段 read 频率提醒（同开关）。
   * 缺省/非法值回落为「开启 + 每回合 3 次」（= 改造前行为；异常方向是**保持约束**，
   * 见 src/settings/resolve-tl-self-work-guard.ts 的不对称论证）。
   */
  tlSelfWorkGuard?: TlSelfWorkGuardSetting | undefined;
  /**
   * 闲置成员自动释放（决策 #53）：缺省/非法值回落为默认（开启 + 30 分钟），
   * **读取异常**方向是不释放（保守，见 resolver 注释）。
   */
  idleRelease?: IdleReleaseSetting;
}
