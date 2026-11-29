import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseMemberThinkingSetting, type MemberThinkingSetting } from "./resolve-thinking";
import {
  DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD,
  MIN_TL_SELF_WORK_GUARD_THRESHOLD,
} from "./resolve-tl-self-work-guard";
import {
  DEFAULT_IDLE_RELEASE_ENABLED,
  DEFAULT_IDLE_RELEASE_MINUTES,
  MAX_IDLE_RELEASE_MINUTES,
  MIN_IDLE_RELEASE_MINUTES,
  normalizeIdleReleaseMinutes,
} from "./resolve-idle-release";

/** How the default model for team members is chosen. */
export type MemberModelMode = "follow" | "fixed";

export interface MemberModelSetting {
  /**
   * "follow" — members use the TL's current model at spawn time.
   * "fixed"  — members always use `model` regardless of the TL's model.
   */
  mode: MemberModelMode;
  /** Only meaningful when mode === "fixed". Format: "provider/modelId". */
  model?: string;
}

/** Auto-compaction setting: compact an idle member's context before dispatching a new task. */
export interface AutoCompactSetting {
  /** Master toggle. Default: true. */
  enabled: boolean;
  /** Percent of context window (1–100). Undefined = percent unrestricted. */
  thresholdPercent?: number;
  /** Absolute token threshold (positive integer). Undefined = tokens unrestricted. */
  thresholdTokens?: number;
  /** How long to wait for the compaction RPC before failing open (minutes, >=1). Default: 10. */
  timeoutMinutes: number;
}

/** 成员消息合并（S1 coalescer）设置：member→member 消息在接收方回合边界合并为单条 prompt。 */
export interface MessageCoalescingSetting {
  /** Master toggle. Default: true (缺省即开启；关闭则完全走原逐条路径). */
  enabled: boolean;
  /** 合并包最多条数（>=1）。Undefined = 默认 5. */
  maxBatchSize?: number;
  /** 合并包总字符软上限（>=1）。Undefined = 默认 4000. 硬守卫 MAX_COMMAND_SIZE 恒不超。 */
  maxBatchChars?: number;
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
  idleMinutes?: number;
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
  memberThinkingLevel?: MemberThinkingSetting;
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
  tlSelfWorkGuard?: TlSelfWorkGuardSetting;
  /**
   * 闲置成员自动释放（决策 #53）：缺省/非法值回落为默认（开启 + 30 分钟），
   * **读取异常**方向是不释放（保守，见 resolver 注释）。
   */
  idleRelease?: IdleReleaseSetting;
}

export const DEFAULT_SETTINGS: TeamSettings = {
  memberModel: { mode: "follow" },
  autoCompact: { enabled: true, thresholdPercent: 80, timeoutMinutes: 10 },
  waitTimeoutMinutes: 15,
  messageCoalescing: { enabled: true, maxBatchSize: 5, maxBatchChars: 4000 },
  allowPeerMessaging: true,
  allowAgentInitiatedSessions: true,
  tlSelfWorkGuard: { enabled: true, threshold: DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD },
  idleRelease: { enabled: DEFAULT_IDLE_RELEASE_ENABLED, idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES },
};

const SETTINGS_FILE = "settings.yaml";

/**
 * 纯对象判定（与 session-settings.sanitizeSnapshotData 的 isPlainObject 同语义）：
 * 数组/null 都不算对象。`typeof x === "object"` 会把 `idleRelease: []` 当合法对象
 * 静默忽略且不告警（S7）。
 */
function isPlainSettingsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 近似意图非法值 warn 去重（每文件路径一次；loadSettings 每 dispatch 高频调用，防刷屏）。 */
const warnedApproximatePeerMessaging = new Set<string>();
const warnedApproximateAgentSession = new Set<string>();
/** tlSelfWorkGuard 近似意图 warn 去重。两类问题分开去重（kind 维度）：
 * 同一个 Set 键服务两类会让后出现的那类永久静默——例如进程内首次读到
 * `tlSelfWorkGuard: "off"`（形态错）后，用户改成对象但 enabled 仍写错，
 * 若共用一个键则第二条警告再也不会出现。 */
const warnedSelfWorkShape = new Set<string>();
const warnedSelfWorkEnabled = new Set<string>();
/** tlSelfWorkGuard.threshold 越界/非整数 warn 去重。 */
const warnedSelfWorkThreshold = new Set<string>();
/** idleRelease 近似意图 warn 去重（形态错 / enabled 非布尔 / 阈值越界 三类独立）。 */
const warnedIdleReleaseShape = new Set<string>();
const warnedIdleReleaseEnabled = new Set<string>();
const warnedIdleReleaseMinutes = new Set<string>();

/** settings.yaml 读取/解析失败的 warn 去重（按文件路径：扫描器每 60s 读一次，不能刷屏）。 */
const warnedSettingsReadFailure = new Set<string>();

export function getSettingsPath(rootDir: string): string {
  return join(rootDir, SETTINGS_FILE);
}

/**
 * 读取/解析 settings.yaml 失败时的兜底（**文件存在但不可用**）。
 *
 * 其它设置项维持既有语义（一律回默认；调用方本来就依赖这一点），但
 * `idleRelease` 刻意置为**关闭**：读不到配置时不得结束成员进程（方案 §4.13
 * 的异常方向）。这与 `allowPeerMessaging` / `allowAgentInitiatedSessions`
 * 等「放开能力」开关的 fail-open 方向相反——那些误开只是多一条消息通道，
 * 这里误开是杀进程。
 *
 * **文件缺失不走这里**：那是「尚未配置」，按默认（阶段 3 起 = 开启 + 30 分钟）。
 */
function settingsOnReadFailure(filePath: string, reason: string): TeamSettings {
  if (!warnedSettingsReadFailure.has(filePath)) {
    warnedSettingsReadFailure.add(filePath);
    console.warn(
      `[top-notch-team] settings: 无法读取 ${filePath}（${reason}），全部设置按默认值运行；` +
        `「闲置成员释放」本次按关闭处理（读不到配置时不结束成员进程）。请修复或删除该文件后重试。`
    );
  }
  const fallback = structuredClone(DEFAULT_SETTINGS);
  fallback.idleRelease = { enabled: false, idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES };
  return fallback;
}

/**
 * Load global settings from <rootDir>/settings.yaml.
 * 文件缺失 → DEFAULT_SETTINGS（含默认的闲置释放：开启 + 30 分钟）。
 * 文件存在但损坏/不可读/不是 YAML 映射 → 默认值，且 `idleRelease.enabled = false`
 * （见 `settingsOnReadFailure`），并 warn 一次。
 * Missing fields are back-filled with defaults.
 */
export function loadSettings(rootDir: string): TeamSettings {
  const filePath = getSettingsPath(rootDir);
  if (!existsSync(filePath)) {
    return structuredClone(DEFAULT_SETTINGS);
  }

  try {
    const raw = readFileSync(filePath, "utf-8");
    const data = parseYaml(raw);
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      // 合法 YAML 但不是映射（列表/标量）——配置不可用，按读取失败处理。
      return settingsOnReadFailure(filePath, "内容不是 YAML 映射（应为 key: value）");
    }

    const settings: TeamSettings = structuredClone(DEFAULT_SETTINGS);
    const mm = (data as Record<string, unknown>).memberModel;
    if (typeof mm === "object" && mm !== null) {
      const mmObj = mm as Record<string, unknown>;
      if (mmObj.mode === "follow" || mmObj.mode === "fixed") {
        settings.memberModel.mode = mmObj.mode;
      }
      if (typeof mmObj.model === "string" && mmObj.model.length > 0) {
        settings.memberModel.model = mmObj.model;
      }
    }
    // A "fixed" mode without a model is meaningless — fall back to follow.
    if (settings.memberModel.mode === "fixed" && !settings.memberModel.model) {
      settings.memberModel.mode = "follow";
    }

    const ac = (data as Record<string, unknown>).autoCompact;
    if (typeof ac === "object" && ac !== null) {
      const acObj = ac as Record<string, unknown>;
      if (typeof acObj.enabled === "boolean") {
        settings.autoCompact.enabled = acObj.enabled;
      }
      // Thresholds: absent/undefined = unrestricted. Invalid values are dropped
      // (fall back to unrestricted for that dimension).
      if (acObj.thresholdPercent === null || acObj.thresholdPercent === undefined) {
        settings.autoCompact.thresholdPercent = undefined;
      } else if (
        typeof acObj.thresholdPercent === "number" &&
        Number.isInteger(acObj.thresholdPercent) &&
        acObj.thresholdPercent >= 1 &&
        acObj.thresholdPercent <= 100
      ) {
        settings.autoCompact.thresholdPercent = acObj.thresholdPercent;
      } else {
        settings.autoCompact.thresholdPercent = undefined;
      }
      if (acObj.thresholdTokens === null || acObj.thresholdTokens === undefined) {
        settings.autoCompact.thresholdTokens = undefined;
      } else if (
        typeof acObj.thresholdTokens === "number" &&
        Number.isInteger(acObj.thresholdTokens) &&
        acObj.thresholdTokens > 0
      ) {
        settings.autoCompact.thresholdTokens = acObj.thresholdTokens;
      } else {
        settings.autoCompact.thresholdTokens = undefined;
      }
      if (
        typeof acObj.timeoutMinutes === "number" &&
        Number.isInteger(acObj.timeoutMinutes) &&
        acObj.timeoutMinutes >= 1
      ) {
        settings.autoCompact.timeoutMinutes = acObj.timeoutMinutes;
      }
    }

    // waitTimeoutMinutes (top-level, generic wait budget): 0 = unlimited is
    // meaningful; negative / non-integer values are dropped (default applies).
    const rawData = data as Record<string, unknown>;
    const wt = rawData.waitTimeoutMinutes;
    if (typeof wt === "number" && Number.isInteger(wt) && wt >= 0) {
      settings.waitTimeoutMinutes = wt;
    }

    // memberThinkingLevel (top-level): members' preferred thinking level.
    // 迁移守卫用**原始 YAML 值**（settings 克隆恒带新形态缺省，用克隆判断永不迁移
    // ——决策 #34 教训）；旧字符串形态（7 级别）→ fixed 对象，"follow" 字符串 →
    // follow 对象，新对象形态幂等通过；非法值丢弃（undefined = 用模型 pi 默认）。
    const mtl = rawData.memberThinkingLevel;
    const parsedMtl = parseMemberThinkingSetting(mtl);
    if (parsedMtl) {
      settings.memberThinkingLevel = parsedMtl;
    }

    // messageCoalescing (top-level): member→member message batching. Invalid
    // values are dropped (fall back to defaults); explicit null clears a
    // field (default applies at resolve time).
    const mc = rawData.messageCoalescing;
    if (typeof mc === "object" && mc !== null) {
      const mcObj = mc as Record<string, unknown>;
      if (typeof mcObj.enabled === "boolean") {
        settings.messageCoalescing!.enabled = mcObj.enabled;
      }
      if (mcObj.maxBatchSize === null || mcObj.maxBatchSize === undefined) {
        settings.messageCoalescing!.maxBatchSize = undefined;
      } else if (
        typeof mcObj.maxBatchSize === "number" &&
        Number.isInteger(mcObj.maxBatchSize) &&
        mcObj.maxBatchSize >= 1
      ) {
        settings.messageCoalescing!.maxBatchSize = mcObj.maxBatchSize;
      } else {
        settings.messageCoalescing!.maxBatchSize = undefined;
      }
      if (mcObj.maxBatchChars === null || mcObj.maxBatchChars === undefined) {
        settings.messageCoalescing!.maxBatchChars = undefined;
      } else if (
        typeof mcObj.maxBatchChars === "number" &&
        Number.isInteger(mcObj.maxBatchChars) &&
        mcObj.maxBatchChars >= 1
      ) {
        settings.messageCoalescing!.maxBatchChars = mcObj.maxBatchChars;
      } else {
        settings.messageCoalescing!.maxBatchChars = undefined;
      }
    }

    // allowPeerMessaging (top-level): member-to-member messaging toggle.
    // 严格姿态：仅接受 boolean，其余丢弃回退默认（DEFAULT true = 允许）。
    const apm = rawData.allowPeerMessaging;
    if (typeof apm === "boolean") {
      settings.allowPeerMessaging = apm;
    } else if (apm !== undefined && !warnedApproximatePeerMessaging.has(filePath)) {
      // 近似意图非法值（如 YAML 引号包裹的 "false"、数字 0）被严格丢弃后，
      // 用户的「禁用」意图会静默变回允许——补一次性 console.warn 让意图不被
      // 吞掉（P2 建议，采 adherence：warn 只补信号不改行为；每文件路径一次）。
      warnedApproximatePeerMessaging.add(filePath);
      console.warn(
        `[top-notch-team] settings: allowPeerMessaging 值 ${JSON.stringify(apm)} 非法（需要 true/false），已忽略并按「允许成员互发」处理——请经 /team setting 或编辑 ${filePath} 修正。`
      );
    }

    // allowAgentInitiatedSessions (top-level): agent-initiated session toggle
    // (start_team_session, ADR-0003). 严格姿态与 allowPeerMessaging 一致：仅接受
    // boolean，其余丢弃回退默认（DEFAULT true = 允许，现状行为）。
    const aais = rawData.allowAgentInitiatedSessions;
    if (typeof aais === "boolean") {
      settings.allowAgentInitiatedSessions = aais;
    } else if (aais !== undefined && !warnedApproximateAgentSession.has(filePath)) {
      // 近似意图非法值（如 YAML 引号包裹的 "false"、数字 0）被严格丢弃后，
      // 用户的「禁用」意图会静默变回允许——补一次性 console.warn 让意图不被
      // 吞掉（复刻 allowPeerMessaging 的 warn-once 模式）。
      warnedApproximateAgentSession.add(filePath);
      console.warn(
        `[top-notch-team] settings: allowAgentInitiatedSessions 值 ${JSON.stringify(aais)} 非法（需要 true/false），已忽略并按「允许」处理——请经 /team setting 或编辑 ${filePath} 修正。`
      );
    }

    // tlSelfWorkGuard (top-level): TL 亲自分析限制。严格姿态同 allowPeerMessaging/
    // allowAgentInitiatedSessions：enabled 仅接受 boolean，其余丢弃并回退「开启」
    // （保持约束）；threshold 仅接受 [MIN, MAX_SAFE_INTEGER] 内的整数，其余丢弃并
    // 回退 3。warn-once 按 (filePath, kind) 去重（形态错 / enabled 非法 / threshold
    // 越界三类各自独立），warning 文案均带文件路径与修复建议，避免用户把 0/1 当成
    // 关闭手段、也避免误改后的第二个问题被吞掉。
    const sg = rawData.tlSelfWorkGuard;
    if (typeof sg === "object" && sg !== null) {
      const sgObj = sg as Record<string, unknown>;
      if (typeof sgObj.enabled === "boolean") {
        settings.tlSelfWorkGuard!.enabled = sgObj.enabled;
      } else if (sgObj.enabled !== undefined && !warnedSelfWorkEnabled.has(filePath)) {
        warnedSelfWorkEnabled.add(filePath);
        console.warn(
          `[top-notch-team] settings: tlSelfWorkGuard.enabled 值 ${JSON.stringify(sgObj.enabled)} 非法（需要 true/false），已忽略并按「开启」处理——请经 /team setting 或编辑 ${filePath} 修正。`
        );
      }
      const t = sgObj.threshold;
      if (t === null || t === undefined) {
        // 显式清空/缺省 = 默认次数（3），不是非法值，不 warn
        settings.tlSelfWorkGuard!.threshold = DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD;
      } else if (
        typeof t === "number" &&
        Number.isInteger(t) &&
        t >= MIN_TL_SELF_WORK_GUARD_THRESHOLD &&
        // 上界与 session-settings 的快照区间校验（≤ Number.MAX_SAFE_INTEGER）同语义：
        // 超出安全整数区间的次数不可能是真实配置，静默接受等于静默关闭约束。
        t <= Number.MAX_SAFE_INTEGER
      ) {
        settings.tlSelfWorkGuard!.threshold = t;
      } else {
        settings.tlSelfWorkGuard!.threshold = DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD;
        if (!warnedSelfWorkThreshold.has(filePath)) {
          warnedSelfWorkThreshold.add(filePath);
          console.warn(
            `[top-notch-team] settings: tlSelfWorkGuard.threshold 值 ${JSON.stringify(t)} 非法（需要 ≥ ${MIN_TL_SELF_WORK_GUARD_THRESHOLD} 的整数，默认 ${DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD}）——要关闭限制请用 enabled: false。请编辑 ${filePath} 修正。`
          );
        }
      }
    } else if (sg !== undefined && !warnedSelfWorkShape.has(filePath)) {
      warnedSelfWorkShape.add(filePath);
      console.warn(
        `[top-notch-team] settings: tlSelfWorkGuard 需要对象 { enabled, threshold }，已忽略并按默认（开启、${DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD} 次）处理——请编辑 ${filePath} 修正。`
      );
    }

    // idleRelease (top-level): 闲置成员自动释放。严格姿态同 tlSelfWorkGuard：
    // enabled 仅接受 boolean，其余丢弃并回退默认（阶段 3 起 = 开启）；
    // idleMinutes 仅接受 [1, 1440] 内的整数，其余丢弃回默认 30。warn-once 按
    // (filePath, kind) 去重：形态错 / enabled 非法两类独立，避免后一个问题被吞掉。
    // 文案不引导「用 0 关闭」——关闭只能走 enabled: false（0 不是合法分钟数）。
    const ir = rawData.idleRelease;
    if (isPlainSettingsObject(ir)) {
      const irObj = ir as Record<string, unknown>;
      if (typeof irObj.enabled === "boolean") {
        settings.idleRelease!.enabled = irObj.enabled;
      } else if (
        irObj.enabled !== undefined &&
        irObj.enabled !== null &&
        !warnedIdleReleaseEnabled.has(filePath)
      ) {
        warnedIdleReleaseEnabled.add(filePath);
        console.warn(
          `[top-notch-team] settings: idleRelease.enabled 值 ${JSON.stringify(irObj.enabled)} 非法（需要 true/false），已忽略并按默认（${DEFAULT_IDLE_RELEASE_ENABLED ? "开启" : "关闭"}）处理——请经 /team setting 或编辑 ${filePath} 修正。`
        );
      }
      const minutes = irObj.idleMinutes;
      if (minutes !== null && minutes !== undefined) {
        const normalized = normalizeIdleReleaseMinutes(minutes);
        settings.idleRelease!.idleMinutes = normalized;
        // 越界/非整数阈值回退默认（不 clamp）；但必须留一次信号，否则用户
        // 把 30 写成 0/5000 时会静默按 30 运行（「静默改值不可见」）。
        if (normalized !== minutes && !warnedIdleReleaseMinutes.has(filePath)) {
          warnedIdleReleaseMinutes.add(filePath);
          console.warn(
            `[top-notch-team] settings: idleRelease.idleMinutes 值 ${JSON.stringify(minutes)} 非法（需要 ${MIN_IDLE_RELEASE_MINUTES}–${MAX_IDLE_RELEASE_MINUTES} 的整数），已按默认 ${DEFAULT_IDLE_RELEASE_MINUTES} 分钟处理——请经 /team setting 或编辑 ${filePath} 修正。`
          );
        }
      }
    } else if (ir !== undefined && !warnedIdleReleaseShape.has(filePath)) {
      warnedIdleReleaseShape.add(filePath);
      console.warn(
        `[top-notch-team] settings: idleRelease 需要对象 { enabled, idleMinutes }，已忽略并按默认（${DEFAULT_IDLE_RELEASE_ENABLED ? "开启" : "关闭"}、${DEFAULT_IDLE_RELEASE_MINUTES} 分钟）处理——请编辑 ${filePath} 修正。`
      );
    }

    // Migration (legacy key): batchMaxWaitMinutes used to live inside
    // autoCompact but is actually independent of auto-compaction. Carry the
    // old value over to the top-level waitTimeoutMinutes once when the file
    // has no top-level key (the settings clone always carries the default,
    // so the guard must check the raw file value, not the resolved object).
    const legacyAc = rawData.autoCompact;
    const legacyBatch = (legacyAc as Record<string, unknown> | null)
      ? ((legacyAc as Record<string, unknown>).batchMaxWaitMinutes as unknown)
      : undefined;
    if (
      wt === undefined &&
      typeof legacyBatch === "number" &&
      Number.isInteger(legacyBatch) &&
      legacyBatch >= 0
    ) {
      settings.waitTimeoutMinutes = legacyBatch;
    }
    return settings;
  } catch (err) {
    return settingsOnReadFailure(
      filePath,
      err instanceof Error ? err.message : String(err)
    );
  }
}

/** Persist global settings to <rootDir>/settings.yaml. Creates the directory if needed. */
export function saveSettings(settings: TeamSettings, rootDir: string): void {
  if (!existsSync(rootDir)) {
    mkdirSync(rootDir, { recursive: true });
  }
  const yaml = stringifyYaml(settings, { lineWidth: 120 });
  writeFileSync(getSettingsPath(rootDir), yaml, "utf-8");
}

/** Human-readable label for the member-model setting (used in menus and notices). */
export function describeMemberModelSetting(
  settings: TeamSettings,
  tlCurrentModel?: string
): string {
  if (settings.memberModel.mode === "fixed" && settings.memberModel.model) {
    return `指定模型：${settings.memberModel.model}`;
  }
  return `跟随当前配置${tlCurrentModel ? `（当前：${tlCurrentModel}）` : ""}`;
}
