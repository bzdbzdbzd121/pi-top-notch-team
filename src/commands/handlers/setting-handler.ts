import { errorMessage } from "../../shared/errors";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getRootDir } from "../../config";
import {
  loadSettings,
  saveSettings,
  describeMemberModelSetting,
  type TeamSettings,
} from "../../settings/settings";
import {
  DEFAULT_THRESHOLD_PERCENT,
  describeAutoCompactSetting,
} from "../../settings/resolve-auto-compact";
import {
  describeMessageCoalescingSetting,
  resolveMessageCoalescing,
} from "../../settings/resolve-message-coalescing";
import {
  describeWaitTimeoutSetting,
  resolveWaitTimeoutMinutes,
} from "../../settings/resolve-wait-timeout";
import {
  DEFAULT_IDLE_RELEASE_MINUTES,
  MAX_IDLE_RELEASE_MINUTES,
  MIN_IDLE_RELEASE_MINUTES,
  describeIdleReleaseSetting,
  resolveIdleRelease,
} from "../../settings/resolve-idle-release";
import {
  MEMBER_THINKING_LEVELS,
  describeMemberThinkingSetting,
} from "../../settings/resolve-thinking";
import {
  describePeerMessagingSetting,
  resolvePeerMessaging,
} from "../../settings/resolve-peer-messaging";
import {
  describeAgentSessionSetting,
  resolveAgentSessionAllowed,
} from "../../settings/resolve-agent-session";
import {
  describeTlSelfWorkGuardSetting,
  resolveTlSelfWorkGuard,
} from "../../settings/resolve-tl-self-work-guard";
import {
  DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD,
  DESIGN_READ_GUARD_THRESHOLD,
  MIN_TL_SELF_WORK_GUARD_THRESHOLD,
} from "../../settings/tl-self-work-guard-constants";
import {
  getSessionSettings,
  setSessionSetting,
  clearSessionSetting,
  clearAllSessionSettings,
  resolveEffectiveSettings,
  type DeepPartial,
} from "../../settings/session-settings";
import { getSessionState } from "../../session/state";
import { scrollSelect } from "../../ui/scroll-select";
import {
  loadSyncConfig,
  maskRemoteUrl,
  saveSyncConfig,
  validateRemoteUrl,
  type SyncConfig,
} from "../../sync/config";

/** Menu option identifiers (suffix after the emoji prefix is matched loosely). */
const OPT_SCOPE = "设置作用域";
const OPT_MEMBER_MODEL = "成员默认模型";
const OPT_MEMBER_THINKING = "成员思考强度";
const OPT_AUTO_COMPACT = "自动压缩";
const OPT_WAIT_TIMEOUT = "等待上限";
const OPT_IDLE_RELEASE = "闲置成员释放";
const OPT_COALESCE = "消息合并";
/**
 * 顶层项名称必须保留「TL 亲自分析限制」字样：守卫的拦截文案与用户通知里已有
 * 指针「/team setting →「TL 亲自分析限制」」，改名字会把它变成死指针。
 * 因此**导出**该常量：`setting-handler.test.ts` 的「指针契约」用例把它与
 * `EXEMPT_ACTIONS_LINE`、`index.ts` 首次拦截通知的文案对齐——任何一处改字都会变红。
 */
export const OPT_SELF_WORK = "TL 亲自分析限制";
const OPT_PEER = "成员互发消息";
const OPT_AGENT_SESSION = "Agent 自主团队会话";
const OPT_CLOUD_SYNC = "云同步（机器级）";
const OPT_CLEAR_ALL = "清除全部临时设置";
const OPT_FOLLOW = "跟随当前配置";
const OPT_FIXED = "指定模型";

// Peer-messaging submenu options（P4 标量两段式：DEFAULT 显式 true，「当前值」恒有值）
const PEER_ALLOW_LABEL = "允许（成员间可互发消息）";
const PEER_TL_ONLY_LABEL = "仅限回复 TL（互发禁用，消息在 TL 路由层被拦截）";
const AGENT_ALLOW_LABEL = "允许（agent 可自主启动团队会话）";
const AGENT_DISABLE_LABEL = "禁止（agent 不可自主启动；可经 /team start、/team dynamic 手动开会）";

// Auto-compaction submenu options
const AC_TOGGLE = "开关切换";
const AC_SET_PERCENT = "设置百分比阈值";
const AC_SET_TOKENS = "设置 token 阈值";
const AC_CLEAR_PERCENT = "清除百分比阈值";
const AC_CLEAR_TOKENS = "清除 token 阈值";
const AC_SET_TIMEOUT = "设置超时（分钟）";

// Message-coalescing submenu options (S1, 阶段 2)
const COALESCE_TOGGLE = "开关切换";
const COALESCE_SET_SIZE = "设置批量上限（条数）";
const COALESCE_SET_CHARS = "设置总字符上限";

// TL 亲自分析限制子菜单选项（阶段 4）
const SELF_WORK_TOGGLE = "开关";
const SELF_WORK_THRESHOLD = "每回合允许次数";
const SELF_WORK_RESTORE = "恢复默认次数";

/** 设置作用域：仅当前会话（临时 overlay）/ 全局（settings.yaml）。 */
type SettingScope = "temp" | "global";
const SCOPE_LABEL: Record<SettingScope, string> = {
  temp: "仅当前会话（临时）",
  global: "全局",
};

/**
 * 团队 YAML 指定 model 时（成员 model 或 defaults.model），全局/临时模型设置对
 * 这些成员不生效——菜单项透明附注（阶段 4）。
 */
function teamYamlSpecifiesModel(): boolean {
  const s = getSessionState();
  if (!s.active || !s.teamDefinition) return false;
  if (s.teamDefinition.defaults?.model) return true;
  return s.teamDefinition.members.some((m) => !!m.model);
}

function formatModel(m: { provider: string; id: string; name?: string }): string {
  return `${m.provider}/${m.id}`;
}

function currentModelRef(ctx: ExtensionCommandContext): string | undefined {
  return ctx.model ? formatModel(ctx.model) : undefined;
}

/**
 * /team setting — 团队设置交互菜单（阶段 4：作用域改造）。
 *
 * 顶层菜单：
 *   ① 设置作用域（●仅当前会话（临时）/ 全局）——一次 select 往返切换，切换后
 *      重新显示菜单；临时入口在 sessionManager 不可用/空 sessionId 时禁用（fail-open）。
 *   ②-⑥ 五项设置——「当前值」恒显示 merge 后生效值（global + overlay 深合并），
 *      有覆盖的键带 [临时] 徽标；模型项在团队 YAML 指定 model 时附注「此设置不生效」。
 *   ⑦ 清除全部临时设置（仅 overlay 非空时显示）——内存 + 绑定快照双清（S7）。
 *
 * 子菜单路由：作用域=临时 → 工作对象为 effective（显示与编辑一致），每次变更
 * 经 persist 做字段级 diff 写入 overlay（仅写与全局不同的字段，undefined =
 * 跟随全局；diff 为空 → 解除该键 pin，不留幻影）；作用域=全局 → 工作对象
 * 为磁盘全局，persist 直写 settings.yaml。
 * 复用既有 configure* 函数，仅 save 目标参数化（零重复逻辑）。
 *
 * 通知文案按场景：团队活跃期「（仅当前 pi 会话生效；/team resume 本团队会话时将
 * 恢复）」；会话外「（仅当前 pi 会话生效，重启后失效）」；全局作用域无后缀。
 */
export async function handleSetting(
  ctx: ExtensionCommandContext,
): Promise<void> {
  const rootDir = getRootDir();
  const global = loadSettings(rootDir);
  // 临时入口可用性：需要当前 pi 会话标识（fail-open：不可用则强制全局）
  const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
  const tempAvailable = sessionId !== "";
  const activeTeamSession = getSessionState().active;
  const teamYamlNote = teamYamlSpecifiesModel()
    ? "团队 YAML 指定了 model，此设置不生效"
    : "";

  let scope: SettingScope = tempAvailable ? "temp" : "global";

  for (;;) {
    // 每轮重读 overlay：badge/⑦ 可见性绝不读过期快照（审查 #2）
    const overlay = getSessionSettings();
    // 每次显示菜单时重算生效值（overlay 可能被子菜单/⑦/外部通道变更）
    const effective = resolveEffectiveSettings(global, overlay);
    const badge = (key: keyof TeamSettings) =>
      overlay[key] !== undefined ? " [临时]" : "";

    const scopeItem = tempAvailable
      ? `${OPT_SCOPE}：${scope === "temp" ? "●" : ""}${SCOPE_LABEL.temp} / ${
          scope === "global" ? "●" : ""
        }${SCOPE_LABEL.global}`
      : `${OPT_SCOPE}：全局（临时设置不可用：无法获取当前 pi 会话）`;

    // 尺寸测量：顶层 11 项（有临时设置时 12 项），最长标签约 74 列（成员默认模型
    // 带 model ref 时），含标题/提示的整屏高度约 14 行——在常规终端（≥ 80×24）内
    // 完整可见，故仍用 ctx.ui.select。**决策 #53 已记录：本项是第 11 项、暂不迁移
    // scrollSelect；但这是最后一项——之后再新增任何顶层项必须先迁
    // src/ui/scroll-select.ts 的 scrollSelect**（内置 select 不滚动，短终端会截断）。
    const items = [
      scopeItem,
      `${OPT_MEMBER_MODEL}（当前：${describeMemberModelSetting(effective, currentModelRef(ctx))}）${badge("memberModel")}${teamYamlNote ? `（${teamYamlNote}）` : ""}`,
      `${OPT_MEMBER_THINKING}（当前：${describeMemberThinkingSetting(effective, ctx.thinkingLevel)}）${badge("memberThinkingLevel")}`,
      `${OPT_AUTO_COMPACT}（当前：${describeAutoCompactSetting(effective)}）${badge("autoCompact")}`,
      `${OPT_WAIT_TIMEOUT}（当前：${describeWaitTimeoutSetting(effective)}）${badge("waitTimeoutMinutes")}`,
      // 阶段 3（决策 #53）：位置固定在「等待上限」之后（方案 §4.14）。
      `${OPT_IDLE_RELEASE}（当前：${describeIdleReleaseSetting(effective)}）${badge("idleRelease")}`,
      `${OPT_COALESCE}（当前：${describeMessageCoalescingSetting(effective)}）${badge("messageCoalescing")}`,
      // 阶段 4：TL 亲自分析限制（插在消息合并之后、成员互发之前）。
      // 关闭态只显示「关闭」，不输出次数（避免「关闭 · 每回合 5 次」这种自相矛盾标签）。
      `${OPT_SELF_WORK}（当前：${describeTlSelfWorkGuardSetting(effective)}）${badge("tlSelfWorkGuard")}`,
      `${OPT_PEER}（当前：${describePeerMessagingSetting(effective)}）${badge("allowPeerMessaging")}`,
      `${OPT_AGENT_SESSION}（当前：${describeAgentSessionSetting(effective)}）${badge("allowAgentInitiatedSessions")}`,
      `${OPT_CLOUD_SYNC}（当前：${describeCloudSync(loadSyncConfig(rootDir))}）`,
      ...(Object.keys(overlay).length > 0 ? [`${OPT_CLEAR_ALL}（恢复全局）`] : []),
    ];

    const topChoice = await ctx.ui.select("团队设置（Esc 退出）", items);
    if (topChoice === undefined) return; // Esc

    if (topChoice.startsWith(OPT_SCOPE)) {
      if (!tempAvailable) {
        ctx.ui.notify(
          "临时设置不可用：无法获取当前 pi 会话（sessionManager 缺失或会话标识为空）。已使用全局设置。",
          "warning"
        );
        continue;
      }
      // 一次 select 往返切换，重新显示菜单
      scope = scope === "temp" ? "global" : "temp";
      ctx.ui.notify(`设置作用域已切换为「${SCOPE_LABEL[scope]}」。`, "info");
      continue;
    }

    if (topChoice.startsWith(OPT_CLEAR_ALL)) {
      // 内存 + 绑定快照双清（防「清了又复活」；活跃期快照随 clearAll 删除）
      clearAllSessionSettings();
      ctx.ui.notify("已清除全部临时设置，恢复全局设置生效。", "info");
      return;
    }

    if (topChoice.startsWith(OPT_CLOUD_SYNC)) {
      // 机器级配置：恒写 sync.yaml，不受作用域开关/临时设置/快照影响（方案 §4.5）
      await configureCloudSync(ctx, rootDir);
      continue;
    }

    // ── 子菜单：工作对象 + persist 按作用域分流 ──
    // 临时 → working = effective（显示 merge 后生效值，变更写 overlay，逐键 pin）；
    // 全局 → working = 磁盘全局对象（直改，persist 落盘）。仅 save 目标参数化。
    const working = scope === "temp" ? effective : global;
    const noticeSuffix =
      scope === "temp"
        ? activeTeamSession
          ? "（仅当前 pi 会话生效；/team resume 本团队会话时将恢复）"
          : "（仅当前 pi 会话生效，重启后失效）"
        : "";
    const persistFor = (key: keyof TeamSettings): (() => void) =>
      scope === "temp"
        ? () => {
            // 逐键 pin（审查 #1）：字段级 diff——仅写与 global 不同且非
            // undefined 的字段（undefined = 跟随全局）；diff 为空 → 解除 pin。
            const patch = diffOverlayPatch(key, working, global);
            if (patch === undefined) {
              clearSessionSetting(key);
            } else {
              setSessionSetting(key, patch as DeepPartial<TeamSettings[typeof key]>);
            }
          }
        : () => saveSettings(working, rootDir);

    if (topChoice.startsWith(OPT_MEMBER_MODEL)) {
      await configureMemberModel(ctx, working, persistFor("memberModel"), noticeSuffix, teamYamlNote);
    } else if (topChoice.startsWith(OPT_MEMBER_THINKING)) {
      await configureMemberThinking(ctx, working, persistFor("memberThinkingLevel"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_AUTO_COMPACT)) {
      await configureAutoCompact(ctx, working, persistFor("autoCompact"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_WAIT_TIMEOUT)) {
      await configureWaitTimeout(ctx, working, persistFor("waitTimeoutMinutes"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_IDLE_RELEASE)) {
      await configureIdleRelease(ctx, working, persistFor("idleRelease"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_COALESCE)) {
      await configureMessageCoalescing(ctx, working, persistFor("messageCoalescing"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_SELF_WORK)) {
      await configureTlSelfWorkGuard(ctx, working, persistFor("tlSelfWorkGuard"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_PEER)) {
      await configurePeerMessaging(ctx, working, persistFor("allowPeerMessaging"), noticeSuffix);
    } else if (topChoice.startsWith(OPT_AGENT_SESSION)) {
      await configureAgentSession(ctx, working, persistFor("allowAgentInitiatedSessions"), noticeSuffix);
    }
    return;
  }
}

/**
 * 字段级 diff（审查 #1 修复）：生成只含「用户实际变更字段」的 overlay 补丁。
 * - 标量键（memberThinkingLevel / waitTimeoutMinutes）：仅当 working 值 ≠
 *   global 值且非 undefined 时 pin；undefined（思考强度「默认」）→ 返回
 *   undefined（调用方 clearSessionSetting 解除 pin）。
 * - 对象键（memberModel / autoCompact / messageCoalescing）：逐子字段比较，
 *   仅不同且非 undefined 的字段入 patch（undefined = 跟随全局，兄弟 pin
 *   不受影响）；patch 为空 → 返回 undefined。
 * 返回 undefined 表示「无需 pin」，调用方负责 clearSessionSetting。
 * 效果：临时作用域只 pin 用户改动的字段——未触及字段不烘焙（全局后续变更
 * 仍可传播）；清除操作若与全局一致则不留下幻影 pin（[临时] 徽标不常驻）。
 */
function diffOverlayPatch(
  key: keyof TeamSettings,
  working: TeamSettings,
  global: TeamSettings,
): DeepPartial<TeamSettings[typeof key]> | undefined {
  const w = working[key];
  const g = global[key];
  if (w === undefined) return undefined;
  if (typeof w !== "object" || w === null) {
    return w !== g ? (w as DeepPartial<TeamSettings[typeof key]>) : undefined;
  }
  const patch: Record<string, unknown> = {};
  const wObj: Record<string, unknown> = Object.fromEntries(Object.entries(w));
  const gObj: Record<string, unknown> =
    g !== undefined && typeof g === "object" && g !== null
      ? Object.fromEntries(Object.entries(g))
      : {};
  for (const [f, wv] of Object.entries(wObj)) {
    if (wv === undefined) continue; // undefined 字段不写（= 跟随全局）
    if (wv !== gObj[f]) patch[f] = wv;
  }
  return Object.keys(patch).length > 0
    ? (patch as DeepPartial<TeamSettings[typeof key]>)
    : undefined;
}

/** Parse a positive integer input; returns undefined on invalid input. */function parsePositiveInt(text: string): number | undefined {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n < 1) return undefined;
  return n;
}

/** Parse a non-negative integer input (0 = unlimited is meaningful); undefined on invalid. */
function parseNonNegativeInt(text: string): number | undefined {
  const n = Number(text.trim());
  if (!Number.isInteger(n) || n < 0) return undefined;
  return n;
}

/**
 * Auto-compaction submenu. Loops until Esc so multiple items can be
 * configured in one visit. Persists (overlay or disk, per scope) after every
 * change and surfaces the effective configuration (including the
 * default-fallback state).
 */
async function configureAutoCompact(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  // Track whether the user has been told about the default fallback,
  // so the notice appears at most once per menu visit.
  let fallbackNotified = false;

  const saveAndMaybeNotifyFallback = (): void => {
    persist();
    const ac = settings.autoCompact;
    if (
      ac.enabled &&
      ac.thresholdPercent === undefined &&
      ac.thresholdTokens === undefined &&
      !fallbackNotified
    ) {
      fallbackNotified = true;
      ctx.ui.notify(
        `未配置任何阈值，自动压缩将使用默认阈值 ${DEFAULT_THRESHOLD_PERCENT}% 生效。${noticeSuffix}`,
        "info"
      );
    }
  };

  for (;;) {
    const ac = settings.autoCompact;
    const items = [
      `${AC_TOGGLE}（当前：${ac.enabled ? "开启" : "关闭"}）`,
      `${AC_SET_PERCENT}（当前：${ac.thresholdPercent !== undefined ? `${ac.thresholdPercent}%` : "未配置"}）`,
      `${AC_SET_TOKENS}（当前：${ac.thresholdTokens !== undefined ? `${ac.thresholdTokens}` : "未配置"}）`,
      `${AC_CLEAR_PERCENT}`,
      `${AC_CLEAR_TOKENS}`,
      `${AC_SET_TIMEOUT}（当前：${ac.timeoutMinutes} 分钟）`,
    ];
    const choice = await ctx.ui.select(
      `自动压缩 — 生效中：${describeAutoCompactSetting(settings)}（Esc 返回）`,
      items
    );
    if (choice === undefined) return; // Esc

    if (choice.startsWith(AC_TOGGLE)) {
      ac.enabled = !ac.enabled;
      saveAndMaybeNotifyFallback();
    } else if (choice.startsWith(AC_SET_PERCENT)) {
      const text = await ctx.ui.input("百分比阈值（1–100 的整数）", String(DEFAULT_THRESHOLD_PERCENT));
      if (text === undefined) continue; // Esc — no change
      const n = parsePositiveInt(text);
      if (n === undefined || n > 100) {
        ctx.ui.notify("无效输入：请输入 1–100 的整数。", "warning");
        continue;
      }
      ac.thresholdPercent = n;
      saveAndMaybeNotifyFallback();
    } else if (choice.startsWith(AC_SET_TOKENS)) {
      const text = await ctx.ui.input("token 阈值（正整数，如 150000）", "150000");
      if (text === undefined) continue;
      const n = parsePositiveInt(text);
      if (n === undefined) {
        ctx.ui.notify("无效输入：请输入正整数。", "warning");
        continue;
      }
      ac.thresholdTokens = n;
      saveAndMaybeNotifyFallback();
    } else if (choice.startsWith(AC_CLEAR_PERCENT)) {
      ac.thresholdPercent = undefined;
      saveAndMaybeNotifyFallback();
    } else if (choice.startsWith(AC_CLEAR_TOKENS)) {
      ac.thresholdTokens = undefined;
      saveAndMaybeNotifyFallback();
    } else if (choice.startsWith(AC_SET_TIMEOUT)) {
      const text = await ctx.ui.input("压缩等待超时（分钟，≥1）", String(ac.timeoutMinutes));
      if (text === undefined) continue;
      const n = parsePositiveInt(text);
      if (n === undefined) {
        ctx.ui.notify("无效输入：请输入 ≥1 的整数分钟数。", "warning");
        continue;
      }
      ac.timeoutMinutes = n;
      saveAndMaybeNotifyFallback();
    }
  }
}

/**
 * 消息合并子菜单（S1，阶段 2）：开关 + 批量上限 + 总字符上限。
 * 循环直至 Esc；每次变更即持久化（按作用域）。关闭时派发层完全走原逐条路径（fail-open）。
 * P4 注记（beta F7）：成员互发禁用时 member→member 消息在路由层被拦截，合并的
 * 输入源近乎枯竭、机制自动退化为 no-op——注记防「设置了却无效果」困惑。
 */
async function configureMessageCoalescing(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  for (;;) {
    const mc = resolveMessageCoalescing(settings);
    const items = [
      `${COALESCE_TOGGLE}（当前：${mc.enabled ? "开启" : "关闭"}）`,
      `${COALESCE_SET_SIZE}（当前：${mc.maxBatchSize} 条）`,
      `${COALESCE_SET_CHARS}（当前：${mc.maxBatchChars} 字符）`,
    ];
    const choice = await ctx.ui.select(
      `消息合并 — 生效中：${describeMessageCoalescingSetting(settings)}${resolvePeerMessaging(settings) === "tl-only" ? "（注：成员互发已禁用，合并输入源近乎枯竭，机制自动退化为 no-op）" : ""}（Esc 返回）`,
      items
    );
    if (choice === undefined) return; // Esc

    if (choice.startsWith(COALESCE_TOGGLE)) {
      settings.messageCoalescing = {
        ...(settings.messageCoalescing ?? { enabled: true }),
        enabled: !mc.enabled,
      };
      persist();
      ctx.ui.notify(
        (mc.enabled
          ? "消息合并已关闭：成员消息恢复逐条立即派发。"
          : "消息合并已开启：接收方回合结束时积压消息合并为单条派发。") + noticeSuffix,
        "info"
      );
    } else if (choice.startsWith(COALESCE_SET_SIZE)) {
      const text = await ctx.ui.input("合并包最多条数（≥1 的整数）", String(mc.maxBatchSize));
      if (text === undefined) continue;
      const n = parsePositiveInt(text);
      if (n === undefined) {
        ctx.ui.notify("无效输入：请输入 ≥1 的整数。", "warning");
        continue;
      }
      settings.messageCoalescing = {
        ...(settings.messageCoalescing ?? { enabled: true }),
        maxBatchSize: n,
      };
      persist();
    } else if (choice.startsWith(COALESCE_SET_CHARS)) {
      const text = await ctx.ui.input("合并包总字符软上限（≥1 的整数）", String(mc.maxBatchChars));
      if (text === undefined) continue;
      const n = parsePositiveInt(text);
      if (n === undefined) {
        ctx.ui.notify("无效输入：请输入 ≥1 的整数。", "warning");
        continue;
      }
      settings.messageCoalescing = {
        ...(settings.messageCoalescing ?? { enabled: true }),
        maxBatchChars: n,
      };
      persist();
    }
  }
}

/**
 * 成员互发消息子菜单（P4，标量两段式）：DEFAULT 显式 true，「当前值」恒有值，
 * 标量 diff-pin 走现成泛型分支（无 R8 三段式问题——不存在「缺省无态」差异）。
 * 语义：tl-only 态 → TL 路由层拦截成员→成员 / →all（即时生效，fail-closed）；
 * 成员侧提示词/工具面为 spawn 快照（仅影响之后启动的成员，memberModel 先例）。
 */
async function configurePeerMessaging(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  const mode = resolvePeerMessaging(settings);
  const allowItem = `${mode === "allowed" ? "●" : "  "}${PEER_ALLOW_LABEL}`;
  const tlOnlyItem = `${mode === "tl-only" ? "●" : "  "}${PEER_TL_ONLY_LABEL}`;
  const choice = await ctx.ui.select(
    `成员互发消息（当前：${describePeerMessagingSetting(settings)}）— TL 侧拦截即时生效；成员侧仅影响之后启动的成员（Esc 返回）`,
    [allowItem, tlOnlyItem]
  );
  if (choice === undefined) return; // Esc

  if (choice.includes(PEER_ALLOW_LABEL)) {
    settings.allowPeerMessaging = true;
    persist();
    ctx.ui.notify(
      `成员互发消息已设为「允许」：成员间互发恢复（全互连拓扑）。TL 侧路由策略即时生效；成员侧仅影响之后启动的成员。${noticeSuffix}`,
      "info"
    );
    return;
  }
  settings.allowPeerMessaging = false;
  persist();
  ctx.ui.notify(
    `成员互发消息已设为「仅限回复 TL」：成员→成员 / →all 消息将在 TL 路由层被拦截（成员收到改道回执）。TL 侧立即生效（per-route）；仅影响之后启动的成员的提示词与工具面。${noticeSuffix}`,
    "info"
  );
}

/**
 * Agent 自主团队会话子菜单（阶段④，标量两段式，复刻 configurePeerMessaging）：
 * DEFAULT 显式 true，「当前值」恒有值，标量 diff-pin 走现成泛型分支。
 * 语义边界（子菜单标题与通知明示）：仅影响 agent 自主启动相（start_team_session）——
 * 运行中的团队会话不终止（收尾/恢复不受影响）；手动入口 /team start、
 * /team dynamic 不受影响。消费点 per-call 动态读 → 下一回合边界即时生效，无需重启。
 */
async function configureAgentSession(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  const allowed = resolveAgentSessionAllowed(settings);
  const allowItem = `${allowed ? "●" : "  "}${AGENT_ALLOW_LABEL}`;
  const disableItem = `${allowed ? "  " : "●"}${AGENT_DISABLE_LABEL}`;
  const choice = await ctx.ui.select(
    `Agent 自主团队会话（当前：${describeAgentSessionSetting(settings)}）— 仅影响 agent 自主启动；运行中的团队会话不终止，手动 /team start、/team dynamic 不受影响（Esc 返回）`,
    [allowItem, disableItem]
  );
  if (choice === undefined) return; // Esc

  if (choice.includes(AGENT_ALLOW_LABEL)) {
    settings.allowAgentInitiatedSessions = true;
    persist();
    ctx.ui.notify(
      `Agent 自主团队会话已设为「允许」：agent 可经 start_team_session 自主启动团队会话。下一回合边界即生效，无需重启。${noticeSuffix}`,
      "info"
    );
    return;
  }
  settings.allowAgentInitiatedSessions = false;
  persist();
  ctx.ui.notify(
    `Agent 自主团队会话已设为「禁止」：agent 调用 start_team_session 将被拒绝（下一回合边界即生效）。仅影响启动——运行中的团队会话不终止；手动 /team start、/team dynamic 不受影响。${noticeSuffix}`,
    "info"
  );
}

/**
 * TL 亲自分析限制子菜单（阶段 4，循环式，仿自动压缩）。
 *
 * 三项：开关 / 每回合允许次数 / 恢复默认次数。语义边界（标题与通知如实说明）：
 *  - 总开关同时覆盖两个按阶段互斥的限制器（执行阶段派发前拦截 + 设计阶段
 *    read 频率提醒），因为它们按阶段互斥，共用一个开关不会出现「两套阈值打架」；
 *  - 次数**只**作用于执行阶段；设计阶段节奏固定为 DESIGN_READ_GUARD_THRESHOLD；
 *  - 生效时点：下一回合边界（回合内改设置不影响当前回合）——必须在通知里明说。
 *
 * 次数校验：整数 ≥ MIN（默认 3）。0/1 不接受（0 与同菜单「等待上限 0 = 不限」的
 * 约定方向相反；1 会让提示词里「允许读取 1-2 个文件」的例外当场失效），要关闭请用开关。
 */
async function configureTlSelfWorkGuard(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  for (;;) {
    const r = resolveTlSelfWorkGuard(settings);
    const items = [
      `${SELF_WORK_TOGGLE}：${r.enabled ? "开启" : "关闭"}（● 当前，选中切换）`,
      `${SELF_WORK_THRESHOLD}（当前：${r.threshold} 次，最小 ${MIN_TL_SELF_WORK_GUARD_THRESHOLD}）`,
      `${SELF_WORK_RESTORE}（${DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD} 次）`,
    ];
    const choice = await ctx.ui.select(
      `TL 亲自分析限制（当前：${describeTlSelfWorkGuardSetting(settings)}）— 开关同时作用于执行阶段拦截与设计阶段 read 提醒；设计阶段节奏固定为每 ${DESIGN_READ_GUARD_THRESHOLD} 次（Esc 返回）`,
      items
    );
    if (choice === undefined) return; // Esc — no change

    if (choice.startsWith(SELF_WORK_TOGGLE)) {
      const nextEnabled = !r.enabled;
      settings.tlSelfWorkGuard = {
        ...(settings.tlSelfWorkGuard ?? {}),
        enabled: nextEnabled,
        threshold: settings.tlSelfWorkGuard?.threshold ?? r.threshold,
      };
      persist();
      ctx.ui.notify(
        nextEnabled
          ? `已开启「TL 亲自分析限制」：下一回合生效（当前回合仍按旧值）。执行阶段的派发前拦截恢复；设计阶段的 read 频率提醒（每 ${DESIGN_READ_GUARD_THRESHOLD} 次）同时恢复。${noticeSuffix}`
          : `已关闭「TL 亲自分析限制」：下一回合生效（当前回合仍按旧值）。执行阶段的派发前拦截与设计阶段的 read 频率提醒同时关闭。${noticeSuffix}`,
        "info"
      );
      continue;
    }

    if (choice.startsWith(SELF_WORK_THRESHOLD)) {
      const text = await ctx.ui.input(
        `每回合允许的非团队工具调用次数（整数 ≥ ${MIN_TL_SELF_WORK_GUARD_THRESHOLD}；要关闭请用开关）`,
        String(r.threshold)
      );
      if (text === undefined) continue; // Esc
      const n = Number(text.trim());
      // 上界与 settings.ts 解析、session-settings 快照 sanitize 同一区间
      // （[MIN, Number.MAX_SAFE_INTEGER]）：超出安全整数区间的数字不可能是真实
      // 配置，静默接受等于静默关闭约束（1e30 实际等价于永不拦截）。
      if (
        !Number.isInteger(n) ||
        n < MIN_TL_SELF_WORK_GUARD_THRESHOLD ||
        n > Number.MAX_SAFE_INTEGER
      ) {
        ctx.ui.notify(
          `无效输入：请输入 ≥ ${MIN_TL_SELF_WORK_GUARD_THRESHOLD} 且不超过 ${Number.MAX_SAFE_INTEGER} 的整数（下限 ${MIN_TL_SELF_WORK_GUARD_THRESHOLD}；要关闭请用开关）。未保存。`,
          "warning"
        );
        continue;
      }
      settings.tlSelfWorkGuard = {
        ...(settings.tlSelfWorkGuard ?? {}),
        enabled: settings.tlSelfWorkGuard?.enabled ?? r.enabled,
        threshold: n,
      };
      persist();
      ctx.ui.notify(
        `已设为每回合 ${n} 次：下一回合生效（当前回合仍按旧值）。仅影响执行阶段的派发前拦截，设计阶段提醒节奏固定每 ${DESIGN_READ_GUARD_THRESHOLD} 次。${noticeSuffix}`,
        "info"
      );
      continue;
    }

    // 恢复默认次数：只改次数，**保留开关状态**（关闭态的「恢复默认」不得顺手开启）
    settings.tlSelfWorkGuard = {
      ...(settings.tlSelfWorkGuard ?? {}),
      enabled: settings.tlSelfWorkGuard?.enabled ?? r.enabled,
      threshold: DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD,
    };
    persist();
    ctx.ui.notify(
      `已恢复默认次数（${DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD} 次）：下一回合生效（当前回合仍按旧值）。开关状态保持「${r.enabled ? "开启" : "关闭"}」。${noticeSuffix}`,
      "info"
    );
  }
}

/**
 * 成员思考强度子菜单（三段式，P3）：
 *   1. 默认（不指定）——首项必须保留（两态对象无 default 态，R8：勿照抄
 *      memberModel 的两段式而漏掉默认入口）
 *   2. 跟随 TL（当前：<ctx.thinkingLevel>；未知时显示「TL 级别未知」）
 *   3. 指定级别…（二级进 7 级别选择）
 *
 * 语义：配置后，成员启动时若其生效模型支持该级别 → 以 `--thinking` 传给
 * member 进程；不支持（或无法判定支持集）→ 不传 flag，保持 pi 默认。
 * 仅影响之后启动的成员。保存后 settings.yaml / overlay 为新对象形态
 * （{mode:"follow"|"fixed", level?}）。
 */
const THINKING_DEFAULT_LABEL = "默认（不指定 — 使用 pi 对该模型的默认思考级别）";
const THINKING_SPECIFY_LABEL = "指定级别…";

async function configureMemberThinking(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  // TL 当前思考级别：ExtensionContext 顶层字段（命令 ctx 实时值，0.83.0 types 确认）
  const tlLevel = ctx.thinkingLevel;
  const followLabel = tlLevel ? `跟随 TL（当前：${tlLevel}）` : "跟随 TL（TL 级别未知）";
  const items = [
    THINKING_DEFAULT_LABEL,
    `${followLabel}${settings.memberThinkingLevel?.mode === "follow" ? "（当前选中）" : ""}`,
    THINKING_SPECIFY_LABEL,
  ];
  const choice = await ctx.ui.select(
    `成员思考强度（当前：${describeMemberThinkingSetting(settings, tlLevel)}）— 仅对之后启动的成员生效（Esc 返回）`,
    items
  );
  if (choice === undefined) return; // Esc

  if (choice === THINKING_DEFAULT_LABEL) {
    settings.memberThinkingLevel = undefined;
    persist();
    ctx.ui.notify(
      `成员思考强度已设为「默认（不指定）」。\n仅对之后启动的成员生效。${noticeSuffix}`,
      "info"
    );
    return;
  }

  if (choice === items[1]) {
    settings.memberThinkingLevel = { mode: "follow" };
    persist();
    ctx.ui.notify(
      `成员思考强度已设为「跟随 TL（当前：${tlLevel ?? "未知"}）」。\n模型不支持该级别的成员保持默认；仅对之后启动的成员生效。${noticeSuffix}`,
      "info"
    );
    return;
  }

  // 指定级别…：二级 7 级别选择（当前 fixed 级别带 ● 标记）
  const levelItems = MEMBER_THINKING_LEVELS.map((l) =>
    settings.memberThinkingLevel?.mode === "fixed" && settings.memberThinkingLevel.level === l
      ? `● ${l}`
      : l
  );
  const levelChoice = await ctx.ui.select("指定思考级别（Esc 返回）", levelItems);
  if (levelChoice === undefined) return; // Esc

  // Strip the "● " current-marker prefix before matching
  const level = levelChoice.replace(/^● /, "");
  if (!(MEMBER_THINKING_LEVELS as readonly string[]).includes(level)) return;
  settings.memberThinkingLevel = {
    mode: "fixed",
    level: level as (typeof MEMBER_THINKING_LEVELS)[number],
  };
  persist();
  ctx.ui.notify(
    `成员思考强度已设为「${level}」。\n模型不支持该级别的成员保持默认；仅对之后启动的成员生效。${noticeSuffix}`,
    "info"
  );
}

async function configureWaitTimeout(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  const current = resolveWaitTimeoutMinutes(settings);
  const text = await ctx.ui.input(
    "等待上限（分钟，0 = 永不超时）",
    String(current)
  );
  if (text === undefined) return; // Esc — no change
  const n = parseNonNegativeInt(text);
  if (n === undefined) {
    ctx.ui.notify("无效输入：请输入 ≥0 的整数分钟数（0 = 永不超时）。", "warning");
    return;
  }
  settings.waitTimeoutMinutes = n;
  persist();
  ctx.ui.notify(
    (n === 0
      ? "等待上限已设为「不限」：wait 工具与批屏障永不超时（恢复原始语义）。"
      : `等待上限已设为 ${n} 分钟：wait 工具在超时后返回诊断，批屏障在超预算后直接派发。`) + noticeSuffix,
    "info"
  );
}

/**
 * 闲置成员释放子菜单（阶段 3，决策 #53）：开关 / 空闲阈值（1–1440 分钟）/
 * 恢复默认（30 分钟，保留开关状态）。
 *
 * 字段级 pin 语义（决策 #40）：临时作用域只把与全局不同的字段写进 overlay
 * （开关与阈值各自独立 pin，未触及的字段继续跟随全局）。
 */
async function configureIdleRelease(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
): Promise<void> {
  const base = () =>
    settings.idleRelease ?? {
      enabled: false,
      idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES,
    };

  for (;;) {
    const resolved = resolveIdleRelease(settings);
    const toggleLabel = `开关（当前：${resolved.enabled ? "开启" : "关闭"}）`;
    const thresholdLabel = `空闲阈值（当前：${resolved.idleMinutes} 分钟，允许 ${MIN_IDLE_RELEASE_MINUTES}–${MAX_IDLE_RELEASE_MINUTES}）`;
    const restoreLabel = `恢复默认（${DEFAULT_IDLE_RELEASE_MINUTES} 分钟）`;

    const choice = await ctx.ui.select(
      `闲置成员释放 — 成员空闲超过阈值且无在途工作时结束其进程，派发任务时自动唤醒（当前：${describeIdleReleaseSetting(settings)}，Esc 返回）`,
      [toggleLabel, thresholdLabel, restoreLabel]
    );
    if (choice === undefined) return; // Esc

    if (choice.startsWith("开关")) {
      const next = !resolved.enabled;
      // 保留兄弟字段：字段级 diff 只把真正变化的字段写进 overlay。
      settings.idleRelease = { ...base(), enabled: next };
      persist();
      ctx.ui.notify(
        (next
          ? `闲置成员释放已开启：成员空闲超过 ${resolveIdleRelease(settings).idleMinutes} 分钟且无在途工作时自动休眠（进程释放），派发任务时自动唤醒。`
          : "闲置成员释放已关闭：不再自动释放成员进程（行为与升级前一致）。") + noticeSuffix,
        "info"
      );
      continue;
    }

    if (choice.startsWith("空闲阈值")) {
      const text = await ctx.ui.input(
        `空闲阈值（分钟，${MIN_IDLE_RELEASE_MINUTES}–${MAX_IDLE_RELEASE_MINUTES}）`,
        String(resolved.idleMinutes)
      );
      if (text === undefined) continue; // Esc — no change
      const n = Number(text.trim());
      if (
        !Number.isInteger(n) ||
        n < MIN_IDLE_RELEASE_MINUTES ||
        n > MAX_IDLE_RELEASE_MINUTES
      ) {
        ctx.ui.notify(
          `无效输入：空闲阈值需为 ${MIN_IDLE_RELEASE_MINUTES}–${MAX_IDLE_RELEASE_MINUTES} 的整数分钟（0 与小数不接受；要关闭请用开关）。`,
          "warning"
        );
        continue;
      }
      settings.idleRelease = { ...base(), idleMinutes: n };
      persist();
      ctx.ui.notify(
        `空闲阈值已设为 ${n} 分钟：成员空闲超过该时长且无在途工作时自动休眠。` + noticeSuffix,
        "info"
      );
      continue;
    }

    // 恢复默认（30 分钟）：只重置阈值，保留开关状态（同 tlSelfWorkGuard 的先例）。
    settings.idleRelease = { ...base(), idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES };
    persist();
    ctx.ui.notify(
      `空闲阈值已恢复默认（${DEFAULT_IDLE_RELEASE_MINUTES} 分钟），开关状态保持不变（当前：${resolveIdleRelease(settings).enabled ? "开启" : "关闭"}）。` +
        noticeSuffix,
      "info"
    );
  }
}

async function configureMemberModel(
  ctx: ExtensionCommandContext,
  settings: TeamSettings,
  persist: () => void,
  noticeSuffix: string,
  teamYamlNote: string,
): Promise<void> {
  const tlModel = currentModelRef(ctx);

  // ── Mode selection ──────────────────────────────────────
  const tlSuffix = tlModel ? `，当前：${tlModel}` : "（TL 当前模型未设置）";
  const followLabel =
    (settings.memberModel.mode === "follow" ? "● " : "") +
    `${OPT_FOLLOW}${tlModel ? `（成员启动时使用 TL 当前模型：${tlModel}）` : "（成员启动时使用 TL 当前模型）"}`;
  const fixedLabel = settings.memberModel.mode === "fixed" && settings.memberModel.model
    ? `● ${OPT_FIXED}（当前：${settings.memberModel.model}）`
    : `${OPT_FIXED}…`;

  const modeChoice = await ctx.ui.select(
    `成员默认模型 — 仅对之后启动的成员生效${teamYamlNote ? `（${teamYamlNote}）` : ""}（Esc 返回）`,
    [followLabel, fixedLabel]
  );
  if (modeChoice === undefined) return; // Esc

  // ── Follow mode ─────────────────────────────────────────
  if (modeChoice.includes(OPT_FOLLOW)) {
    settings.memberModel = { mode: "follow" };
    persist();
    ctx.ui.notify(
      `成员默认模型已设为「跟随当前配置」${tlSuffix}。\n仅对之后启动的成员生效。${noticeSuffix}`,
      "info"
    );
    return;
  }

  // ── Fixed mode: pick from available (logged-in) models ──
  const available = ctx.modelRegistry.getAvailable();
  if (available.length === 0) {
    ctx.ui.notify("没有可用的已登录模型。请先在 pi 中登录模型提供商。", "warning");
    return;
  }

  const currentFixed = settings.memberModel.mode === "fixed" ? settings.memberModel.model : undefined;
  const items = available.map((m) => {
    const ref = formatModel(m);
    const isCurrent = ref === currentFixed;
    const isTl = ctx.model && ref === formatModel(ctx.model);
    return {
      value: ref,
      label: (isCurrent ? "● " : "") + ref,
      description: `${m.name}${isTl ? " · TL 当前" : ""}`,
      searchText: `${m.provider} ${m.id} ${m.name}`,
    };
  });

  // Scrollable + filterable picker (built-in ctx.ui.select renders ALL options
  // without scrolling — unusable for 100+ models)
  const pickedRef = await scrollSelect(ctx, {
    title: "指定成员默认模型（Esc 返回）",
    items,
    maxVisible: 10,
    initialValue: currentFixed,
  });
  if (pickedRef === undefined) return; // Esc

  const picked = available.find((m) => formatModel(m) === pickedRef);
  if (!picked) return;

  settings.memberModel = { mode: "fixed", model: formatModel(picked) };
  persist();
  ctx.ui.notify(
    `成员默认模型已设为「${formatModel(picked)}」。\n仅对之后启动的成员生效；团队成员 YAML 中的 model/defaults.model 优先级更高。${noticeSuffix}`,
    "info"
  );
}

/** 云同步（机器级）当前值描述（菜单显示用）。 */
function describeCloudSync(config: SyncConfig | null): string {
  if (!config) return "未配置";
  const address = config.remoteUrl ? maskRemoteUrl(config.remoteUrl) : "未设置地址";
  const branch = config.branch ? `分支 ${config.branch}` : "分支自动探测";
  return `${config.enabled ? "已启用" : "已停用"} — ${address}（${branch}）`;
}

/**
 * 云同步（机器级）子菜单（方案 §7.A 改动点 / §4.5）：
 * 读写独立文件 `<rootDir>/sync.yaml`，**不进入作用域分流**（不受临时/全局
 * 开关影响、不进 `/team resume` 快照），因为仓库地址是机器级配置。
 */
async function configureCloudSync(ctx: ExtensionCommandContext, rootDir: string): Promise<void> {
  for (;;) {
    const config = loadSyncConfig(rootDir);
    const base: SyncConfig = config ?? { enabled: false, remoteUrl: "", branch: "" };
    const choice = await ctx.ui.select(
      `云同步（机器级；不受「临时/全局」作用域影响、不进团队会话快照）\n当前：${describeCloudSync(config)}`,
      [
        base.enabled ? "停用云同步" : "启用云同步",
        "设置仓库地址",
        "设置分支（留空 = 自动探测）",
        "返回",
      ]
    );
    if (choice === undefined || choice.startsWith("返回")) return;

    if (choice.startsWith("启用") || choice.startsWith("停用")) {
      if (!base.remoteUrl) {
        ctx.ui.notify("请先设置仓库地址（私有 git 仓库）。", "warning");
        continue;
      }
      persistCloudSync(ctx, { ...base, enabled: !base.enabled }, rootDir);
      continue;
    }

    if (choice.startsWith("设置仓库地址")) {
      ctx.ui.notify(
        "该仓库必须为私有：团队定义包含 systemPrompt，公开仓库等于公开它们；插件不保存任何凭据。",
        "info"
      );
      const input = await ctx.ui.input(
        "云同步仓库地址（支持 ssh://、git@host:path、https://（不含凭据）、file:// 或本地绝对路径；Esc 取消）",
        "git@github.com:me/team-defs.git"
      );
      if (input === undefined) continue;
      const url = input.trim();
      if (url.length === 0) {
        ctx.ui.notify("仓库地址不能为空（如需停用请选「停用云同步」）。", "warning");
        continue;
      }
      const error = validateRemoteUrl(url);
      if (error) {
        ctx.ui.notify(`仓库地址不可用：${error}`, "warning");
        continue;
      }
      persistCloudSync(ctx, { ...base, remoteUrl: url }, rootDir);
      continue;
    }

    if (choice.startsWith("设置分支")) {
      const input = await ctx.ui.input("同步分支（留空 = 自动探测；Esc 取消）", base.branch || "main");
      if (input === undefined) continue;
      persistCloudSync(ctx, { ...base, branch: input.trim() }, rootDir);
      continue;
    }
  }
}

function persistCloudSync(
  ctx: ExtensionCommandContext,
  config: SyncConfig,
  rootDir: string
): void {
  try {
    saveSyncConfig(config, rootDir);
    ctx.ui.notify(
      `云同步设置已保存：${describeCloudSync(config)}。\n该设置为机器级，不受「临时/全局」作用域影响；运行 /team sync 执行同步。`,
      "info"
    );
  } catch (err) {
    ctx.ui.notify(`保存云同步设置失败：${errorMessage(err)}`, "error");
  }
}
