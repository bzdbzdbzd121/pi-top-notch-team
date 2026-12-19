import { sessionDir } from "./src/session/paths";
import { toSessionUI } from "./src/session/session-ui";
import { isRecord } from "./src/process/rpc-types";
import type { MemberRpcEvent } from "./src/process/rpc-types";
import type { SessionUI } from "./src/session/context";
import { errorMessage } from "./src/shared/errors";
import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { registerTeamCommand } from "./src/commands/team";
import { TeamModeEditor, toBorderTheme } from "./src/ui/team-mode-editor";
import { getSessionState, endSession } from "./src/session/state";
import {
  setManifestRuntimeContext,
  setManifestPiSessionId,
  syncActiveManifest,
  resetManifestRuntimeContext,
  readManifestFile,
} from "./src/session/manifest";
import type { TeamContext } from "./src/session/context";
import { getRootDir } from "./src/config";
import {
  reconcileSessionSettings,
  loadEffectiveSettings,
  clearSessionSettingsMemory,
  setActiveSessionDir,
} from "./src/settings/session-settings";
import { resolveAutoCompact } from "./src/settings/resolve-auto-compact";
import { resolveMessageCoalescing } from "./src/settings/resolve-message-coalescing";
import { resolvePeerMessaging } from "./src/settings/resolve-peer-messaging";
import { resolveAgentSessionAllowed } from "./src/settings/resolve-agent-session";
import { resolveTlSelfWorkGuard } from "./src/settings/resolve-tl-self-work-guard";
import { getSupportedThinkingLevelsFor } from "./src/settings/resolve-thinking";
import { registerTlTools, type TlToolsDeps } from "./src/tools/tl-tools";
import { registerGoalTools, registerGoalAgentHandler, resetGoal, GOAL_TOOL_NAMES } from "./src/tools/goal-tools";
import { registerSharedContextTool, SHARED_CONTEXT_TOOL_NAME } from "./src/tools/shared-context-tool";
import { ensureToolRegistered } from "./src/tools/ensure-tool";
import { createProcessManager } from "./src/process/manager";
import type { MemberProcessHandle, MemberProcessConfig } from "./src/process/member-process";
import { createMemberSleepRegistry } from "./src/process/member-sleep";
import { createIdleReleaseService } from "./src/process/idle-release";
import { createMemberWakeService, type MemberWakeService } from "./src/process/member-wake";
import { queryMemberRuntimeState } from "./src/process/member-session";
import type { DispatchSleepGate } from "./src/channel/event-handler";
import { hasAutoReplyText } from "./src/channel/event-handler";
import { createTeamStatusWidget } from "./src/ui/team-status-widget";
import { createEditModeWidget } from "./src/ui/edit-mode-widget";
import { createCreateModeWidget } from "./src/ui/create-mode-widget";
import {
  createAndRegisterMember,
  buildMemberConfig,
  getMemberLog,
} from "./src/setup/member-lifecycle";
import { splitModelRef } from "./src/settings/resolve-model";
import { createMessageChannel } from "./src/setup/message-channel";
import { scheduleCloudDetection, type DetectOptions } from "./src/sync/detect";
import { buildDynamicModePrompt } from "./src/prompts/dynamic-mode";
import { buildFirstActionProtocolPrompt } from "./src/prompts/tl-first-action";
import {
  buildSessionEntryNotice,
  buildTeamStateDeclaration,
  decideEntryNotice,
  SESSION_ENTRY_NOTICE_ANCHOR,
  SESSION_ENTRY_NOTICE_CUSTOM_TYPE,
} from "./src/prompts/session-transition-notice";
import { GOAL_CLOSING_PROTOCOL_PROMPT } from "./src/prompts/goal-closing-protocol";
import { TASK_DISPATCH_PROTOCOL_PROMPT } from "./src/prompts/task-dispatch-protocol";
import { MEMBER_RESTART_GUIDANCE } from "./src/prompts/member-restart-guidance";
import { buildWorkflowPrompt, WORKFLOW_ACTIVATION_BANNER } from "./src/prompts/workflow-prompt";
import { createTlReadGuard, createDesignReadGuard } from "./src/session/tl-read-guard";
import { enforceSessionToolVisibility, SESSION_TOOL_NAMES } from "./src/session/session-tool-visibility";
import { appendTeamSessionLink } from "./src/session/team-link";
import {
  TEAM_RESUME_HINT_CUSTOM_TYPE,
  TEAM_RESUME_HINT_STATUS_KEY,
  maybeShowInterruptedHint,
  listTeamDirsUnderSessions,
  isPidAlive,
  type HintCandidate,
} from "./src/session/interrupted-hint";
import { renderInterruptedHint } from "./src/ui/interrupted-hint-entry";
import { buildInterruptedNotice, TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE } from "./src/prompts/interrupted-notice";
import {
  buildTeamModeSnapshot, createTeamGateway, latestTeamModeHash, latestTeamModeStateHash,
  TEAM_GATEWAY, TEAM_MODE_SNAPSHOT, teamModeMessage,
} from "./src/tools/team-gateway";
import { isTeamGatewayEnabled } from "./src/tools/team-gateway-mode";
import { getSharedContextPath } from "./src/session/shared-context";
import { formatMemberRosterLines } from "./src/prompts/member-roster";
import { openMemberInspector, type MemberInspectorHandle } from "./src/ui/member-inspector";
import { createMemberOverviewStore, type MemberOverviewStore } from "./src/ui/member-overview-store";
import {
  registerStartTeamSessionTool,
  registerStopTeamSessionTool,
} from "./src/tools/agent-session-tools";
import {
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
} from "./src/tools/agent-session-tool-names";
import { SET_TEAM_NAME_TOOL_NAME } from "./src/tools/team-name-tool-names";
import { buildAgentInitiatedPrompt } from "./src/prompts/agent-initiated-mode";
import {
  createActivityTracker,
  type ActivityTracker,
} from "./src/channel/activity-tracker";
import { createMemberRunTracker } from "./src/channel/member-run-tracker";
import { decideProbeStopped } from "./src/channel/quiescence-gate";

/**
 * Team-tool names that leave durable traces in the conversation history when
 * the TL orchestrates a team session. Used to decide whether the one-shot
 * "session ended" banner is relevant for the CURRENT conversation (see
 * before_agent_start).
 */
const TEAM_TRACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SESSION_TOOL_NAMES,
  "add_dynamic_member",
  SET_TEAM_NAME_TOOL_NAME,
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
]);

const SESSION_EXIT_NOTICE_CUSTOM_TYPE = "team-session-exit-notice";
const SESSION_RESUME_NOTICE_CUSTOM_TYPE = "team-session-resume-notice";

/** custom_message types that indicate prior team activity in the current conversation. */
const TEAM_TRACE_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "team-message",
  SESSION_ENTRY_NOTICE_CUSTOM_TYPE,
  SESSION_RESUME_NOTICE_CUSTOM_TYPE,
]);

/**
 * Whether the current conversation history contains team-session traces.
 *
 * Signals (any one suffices):
 * 1. An assistant message with a toolCall named after a team tool
 *    (start_member, team_send_and_wait, …) — the TL actively orchestrated.
 * 2. A custom_message entry with customType "team-message" — member replies
 *    routed to the TL via the message channel.
 * 3. An entry or resume notice — this may be the only trace if no team tools
 *    were called. An old exit notice alone is not evidence of team activity.
 *
 * Fail-open: when the session manager is unavailable (RPC mode, tests) the
 * check cannot be performed — treat as traced so the primary /team stop
 * → next-turn case keeps working. A fresh /new conversation has neither
 * signal, so the banner is correctly skipped there; /fork and /resume of a
 * team conversation copy/restore the entries, so the banner fires there too.
 */
function historyHasTeamTraces(ctx: {
  sessionManager?: { getEntries?: () => unknown[] } | null;
} | null | undefined): boolean {
  const entries = ctx?.sessionManager?.getEntries?.() ?? null;
  if (!entries) return true; // no session manager → fail open (inject)
  return entries.some((entry) => {
    if (!isRecord(entry)) return false;
    if (entry.type === "custom_message") {
      if (typeof entry.customType === "string" && TEAM_TRACE_CUSTOM_TYPES.has(entry.customType)) return true;
      return entry.customType === TEAM_MODE_SNAPSHOT && isRecord(entry.details) && entry.details.sessionActive === true;
    }
    if (entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") return false;
    const content = entry.message.content;
    return Array.isArray(content) && content.some((c) => {
      if (!isRecord(c) || c.type !== "toolCall") return false;
      if (typeof c.name === "string" && TEAM_TRACE_TOOL_NAMES.has(c.name)) return true;
      return c.name === TEAM_GATEWAY && isRecord(c.arguments) && c.arguments.action === START_TEAM_SESSION_TOOL_NAME;
    });
  });
}

/**
 * 云同步启动检测（阶段 3）的执行器注入点。
 *
 * session_start 挂载点只负责「同步返回 + 游离 promise」（见 src/sync/detect.ts）；
 * 执行器可替换以便测试禁用真实 git/网络。生产不设置 → 使用统一 git 执行器与真实
 * `<rootDir>/sync.yaml`。模块级（非闭包局部）以便测试经
 * `setCloudDetectOptionsForTests` 注入。
 */
let cloudDetectOptions: DetectOptions | undefined;

/** 测试用：替换/禁用启动检测的执行器（生产不调用）。 */
export function setCloudDetectOptionsForTests(options: DetectOptions | undefined): void {
  cloudDetectOptions = options;
}

export default function (pi: ExtensionAPI) {
  // If running as a member process (TEAM_ROLE is set), skip TL-only tools
  // to avoid tool name conflicts with member.ts.
  if (process.env.TEAM_ROLE) {
    return;
  }

  // ── Team mode editor (border color change) ────────────────
  let teamModeEditorInstance: TeamModeEditor | null = null;
  let sessionUiRef: SessionUI | null = null;

  // ── Shared mutable state ──────────────────────────────────
  const memberHandles = new Map<string, MemberProcessHandle>();
  const memberHandlesRO: ReadonlyMap<string, MemberProcessHandle> = memberHandles;

  const teamCtx: TeamContext = {
    isCreatingTeam: false,
    editingTeamName: null,
    isDynamicSession: false,
    dynamicPhase: "design",
    agentInitiatedTask: null,
    resumedFrom: null,
    sessionEndedNotice: false,
    // Explicit zero: the counter is armed only by /team start and the
    // user-origin dynamic bootstrap, so "not armed" is a real state, not an
    // accidentally-missing field.
    entryNoticeTurnsRemaining: 0,
    processManager: null,
    memberHandles: memberHandlesRO,
    getHandle: (name) => memberHandles.get(name),
    setHandle: (name, handle) => { memberHandles.set(name, handle); },
    clearHandles: () => { memberHandles.clear(); },
    tlToolNames: [...SESSION_TOOL_NAMES],

    router: null,
    messageQueue: null,
    responseWaiter: null,
    memberOperationalStates: null,
  };

  // ── Manager (includes unified operational state) ────────────
  const manager = createProcessManager([], {
    autoRestart: false,
    onCrashLoopDetected: (name, restarts) => {
      pi.sendMessage({
          customType: "team-message",
          content: `Member "${name}" 已连续崩溃 ${restarts} 次，已停止自动重启。`,
          display: true,
        });
    },
  });
  teamCtx.processManager = manager;

  // Get the unified operational state map from the manager
  const memberOpsStates = manager.getOperationalStateMap();

  // Track the most recent correlation ID sent to each member via team_send_and_wait.
  // Used to auto-inject correlation ID when a member replies without the <corr:...> tag.
  const lastPendingCorrId = new Map<string, string>();
  // Track recently processed tool_execution_end message fingerprints for de-duplication
  const recentlyProcessedMessages = new Map<string, number>();

  // Auto-reply tracking: last assistant text per member (populated at message_end)
  const lastAssistantTexts = new Map<string, string>();
  // Auto-reply tracking: members that replied via team_send_message in current turn
  const perTurnReplied = new Set<string>();
  // Auto-reply tracking: pending setTimeout refs for scheduled auto-replies
  const pendingAutoReplies = new Map<string, NodeJS.Timeout>();

  // ── Member run-lifecycle tracker (decision #57, stage 2) ──
  // 「这个成员还会不会自己产出新东西」的纯状态来源：agent_start 起、
  // agent_settled 止；回合后的阈值压缩算已停（不产生新回答）。等待门控用它
  // 把「4 次 × 3 秒轮询」换成事件驱动的停判定。会话结束清空，成员重启动
  // 由 agent_start 重建（process_exit 先清零）。
  const memberRunTracker = createMemberRunTracker();

  // ── Fine-grained activity display layer (phase 1/2) ─────────
  // Per-member activity tracker feeding the team-status widget's live phases
  // (thinking / tool-calling / executing / output). Lifecycle follows the
  // widget: created at session start, cleared at session end (decision #7 —
  // no leaks). The onMemberActivity multi-cast below feeds it per event.
  let activityTracker: ActivityTracker | null = null;

  // ── Member Inspector (成员检视浮窗) ───────────────────────
  // Semantic traces live for a team session, including while the overlay is closed.
  let overviewStore: MemberOverviewStore | null = null;
  let overviewSessionId: string | null = null;
  const clearOverview = () => {
    overviewStore?.clear();
    overviewStore = null;
    overviewSessionId = null;
  };
  const syncOverviewSession = () => {
    const session = getSessionState();
    if (!session.active || !session.teamDefinition) return;
    if (!overviewStore || overviewSessionId !== session.sessionId) {
      clearOverview();
      overviewStore = createMemberOverviewStore();
      overviewSessionId = session.sessionId;
    }
    const names = session.teamDefinition.members.map(member => member.name);
    overviewStore.syncMembers(names);
  };
  // Handle for the currently-open inspector overlay; null when closed.
  let inspectorHandle: MemberInspectorHandle | null = null;

  // ── Team mode editor factory ──
  // Extracted so onSessionStart can RE-register it: onSessionEnd calls
  // setEditorComponent(undefined) which makes pi swap back to the default
  // editor, leaving teamModeEditorInstance as a dangling reference — without
  // re-registration, /team resume (or /team start after /team stop in the
  // same process) would leave the border uncolored.
  const registerTeamEditor = (ui: SessionUI) => {
    ui.setEditorComponent?.((tui, theme, kb) => {
      teamModeEditorInstance = new TeamModeEditor(tui, theme, kb, toBorderTheme(ui.theme));
      if (getSessionState().active) {
        teamModeEditorInstance.setTeamMode(true);
      }
      return teamModeEditorInstance;
    });
  };

  // ── 中断团队会话提示的条目渲染器（恢复提示方案阶段 3）──
  // 必须在扩展工厂（加载期）注册：等到 session_start 再注册就晚了——启动路径的
  // 历史回放（renderInitialMessages → renderSessionEntries）已经跑完，提示会静默
  // 消失。渲染器只做只读展示，条目不进模型上下文。
  pi.registerEntryRenderer(TEAM_RESUME_HINT_CUSTOM_TYPE, renderInterruptedHint);

  pi.registerShortcut("alt+t", {
    description: "Member Inspector（成员检视浮窗）",
    handler: async (ctx) => {
      // Only during an active team session (decision #7: no reaction otherwise)
      if (!getSessionState().active) return;
      if (inspectorHandle?.isOpen()) return;
      syncOverviewSession();
      inspectorHandle = openMemberInspector(ctx, {
        getMembers: () => {
          syncOverviewSession();
          return getSessionState().teamDefinition?.members ?? [];
        },
        getHandle: (name: string) => teamCtx.getHandle(name),
        memberOpsStates,
        getActivity: (name) => activityTracker?.getActivity(name),
        getRecentActions: (name) => overviewStore?.getRecentActions(name) ?? [],
        getTimelineInfo: (name) => overviewStore?.getTimelineInfo(name) ?? { truncated: false, turns: [] },
        getLastActivityAt: () => overviewStore?.getLastActivityAt(),
        isCompacting: (name) => overviewStore?.isCompacting(name) ?? false,
        // 阶段 2：浮窗直发到休眠成员 → 先唤醒再发送；控制命令对休眠成员 no-op。
        isReleased: (name) => sleepRegistry.isReleased(name, teamCtx.getHandle(name)),
        // 与工具层适配器同形态：透传 options（浮窗当前只传 name，但不得成为
        // 第二处「两端各自测了、中间漏传」的漏点）。
        ensureAwake: (name: string, options?: { manual?: boolean }) =>
          memberWakeService?.ensureAwake(name, options) ??
          Promise.resolve({ ok: false, reason: "wake-unavailable", message: "唤醒服务未就绪" }),
      });
    },
  });

  // waitWithAllIdleCheck is defined in src/tools/tl-tools.ts

  // Capture ctx.ui.notify for UI-only routing notifications
  let uiNotify: ((msg: string, type?: "info" | "warning" | "error") => void) | null = null;

  // ── Per-session settings (临时设置): 唯一读取入口 ──────────
  // 所有全局设置消费点必须经此合并层（global 打底 + 内存 overlay 深字段级补丁）。
  // 无 overlay 时 effective = 全局，行为逐位一致（阶段 2 回归口径）。
  // 合并逻辑收敛于 session-settings.loadEffectiveSettings（阶段 5）——静态扫描
  // 守卫（src/static-scan.test.ts）强制全仓除白名单外无裸 loadSettings 调用。
  const getEffectiveSettings = () => loadEffectiveSettings(getRootDir());
  const gatewayActions = new Set<string>([
    ...SESSION_TOOL_NAMES, START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
    "add_dynamic_member", SET_TEAM_NAME_TOOL_NAME, "create_team_definition", "update_team_definition",
  ]);
  // ── 团队工具网关（决策 #54，默认开启）──────────────────────────
  // 团队工具表面收敛为一个固定的 team({action, args})：模式切换只追加状态
  // 快照，不改写工具定义与系统提示词，因此前缀缓存不随进出团队失效。
  // 需要直连工具名时用 TOP_NOTCH_TEAM_TEAM_GATEWAY=0 关闭（见 team-gateway-mode.ts）。
  const gateway: ReturnType<typeof createTeamGateway> | undefined = isTeamGatewayEnabled()
    ? createTeamGateway(pi, gatewayActions, isGatewayActionAllowed, buildGatewaySnapshot)
    : undefined;
  if (gateway) pi = gateway.api;

  function isGatewayActionAllowed(name: string): boolean {
    const session = getSessionState();
    if (name === START_TEAM_SESSION_TOOL_NAME) {
      return !session.active && resolveAgentSessionAllowed(getEffectiveSettings());
    }
    if (name === STOP_TEAM_SESSION_TOOL_NAME) return session.active && session.origin === "agent";
    if (name === "create_team_definition") return !session.active && teamCtx.isCreatingTeam;
    if (name === "update_team_definition") return !session.active && Boolean(teamCtx.editingTeamName);
    if (name === "add_dynamic_member" || name === SET_TEAM_NAME_TOOL_NAME) return session.active && teamCtx.isDynamicSession;
    return session.active && (SESSION_TOOL_NAMES as readonly string[]).includes(name);
  }

  function buildGatewaySnapshot(modePrompt = buildModePrompt()) {
    const session = getSessionState();
    const actions = gateway?.describeActions();
    // 紧凑形式：只带当前模式与操作名/参数名。工具结果放不下完整快照时用它
    // （完整快照几十 KB，宿主的上下文压缩会整段替换成指针）。
    const compactActions = gateway?.describeActionsCompact();
    const team = session.teamDefinition;
    const modeLine = session.active
      ? `当前：团队会话「${team?.name ?? "unknown"}」` +
        (teamCtx.isDynamicSession ? `（${teamCtx.dynamicPhase === "design" ? "设计" : "执行"}阶段）` : "") +
        "，你是 Team Lead。"
      : "当前是普通模式，不是 Team Lead。";
    const compact = [
      "【团队状态｜以最新通知为准】由团队扩展提供，不是用户消息。",
      modeLine,
      compactActions
        ? "可用操作（team({action, args})，括号内为参数名）：\n" + compactActions
        : "当前没有可执行的 team 操作。",
      "完整状态与规则：下一回合的状态通知。",
    ].join("\n\n");
    return buildTeamModeSnapshot(
      session.active ? session.sessionId : null,
      [
        "【团队状态｜以最新通知为准】由团队扩展提供，不是用户消息。不要单独回复此通知。",
        modePrompt || "当前是普通模式，不是 Team Lead。使用普通工具；历史团队操作不代表现在仍获授权。",
        "下文出现的团队工具名是操作名，必须通过 team({action, args}) 调用。普通工具不变。",
        actions ? "### 当前可用的 team 操作\n" + actions : "当前没有可执行的 team 操作。",
      ].join("\n\n"),
      compact,
    );
  }

  // 阶段 3：提示词构建处解析生效的「TL 亲自分析限制」。仅在团队会话的提示词分支
  // 调用（每回合至多一次小文件读取）。异常 → 默认（开启 + 3）：before_agent_start
  // 抛错会让整段团队提示词（含团队上下文）丢失，比默认值更危险。
  const getSelfWorkGuardForPrompt = () => {
    try {
      return resolveTlSelfWorkGuard(getEffectiveSettings());
    } catch {
      return resolveTlSelfWorkGuard();
    }
  };

  // ── 休眠登记表：纯状态；唤醒服务与释放扫描器共用 ──────────────────────
  // outbox 溢出（>100 条待发消息）时给 TL 一条提示：静默丢旧消息等于静默丢任务。
  const sleepRegistry = createMemberSleepRegistry({
    onOutboxOverflow: (name, dropped) => {
      try {
        pi.sendMessage({
          customType: "team-route",
          content:
            `⚠ 成员 "${name}" 的待发消息已超过上限，最旧的一条被丢弃（来自 ${dropped.message.from}）。` +
            `唤醒可能持续失败，请检查该成员状态。`,
          display: true,
        });
      } catch {
        /* fail-open */
      }
    },
  });
  // 唤醒服务晚于 message channel 创建（它需要 router 做重放），因此发送层通过
  // 这个晚绑定适配器拿拦截能力：会话开始前恒返回 false（旧行为）。
  let memberWakeService: MemberWakeService | null = null;
  const sleepGate: DispatchSleepGate = {
    interceptDispatch: (receiver, message) =>
      memberWakeService?.interceptDispatch(receiver, message) ?? false,
  };

  // ── Message channel: queue → router (extracted to src/setup/message-channel.ts) ──
  const { router, messageQueue, responseWaiter, autoCompact, coalescer, tlWaitGate } = createMessageChannel({
    pi,
    memberOpsStates,
    lastPendingCorrId,
    memberHandles,
    onRouteNotification: (target: string) => {
      uiNotify?.(`[消息已路由给 ${target}]`, "info");
    },
    // Resolve per dispatch so /team setting changes take effect immediately.
    getAutoCompact: () => resolveAutoCompact(getEffectiveSettings()),
    // S1 (阶段 2): 消息合并设置 per-dispatch 解析（开关/上限即时生效）。
    getCoalescing: () => resolveMessageCoalescing(getEffectiveSettings()),
    // P2 (peer-messaging 强制层): per-route 即时生效（与 getCoalescing 同构）。
    // resolvePeerMessaging 内部 fail-open（异常/缺省 → allowed），resolver 不会 throw。
    getPeerMessagingAllowed: () => resolvePeerMessaging(getEffectiveSettings()) === "allowed",
    // 阶段 2：休眠接收者 → 待发队列 + 后台唤醒（广播/互发/合并包/压缩补发全覆盖）。
    sleep: sleepGate,
  });

  teamCtx.router = router;
  teamCtx.messageQueue = messageQueue;
  teamCtx.responseWaiter = responseWaiter;
  teamCtx.memberOperationalStates = memberOpsStates;

  // ── 闲置成员自动释放（决策 #53）────────────────────────────────────
  // 释放扫描器：默认开启（30 分钟，阶段 3）；关闭时定时器空转、零副作用，
  // 与升级前行为一致。
  const idleReleaseService = createIdleReleaseService({
    getSession: () => {
      const session = getSessionState();
      return {
        active: session.active,
        sessionId: session.sessionId ?? undefined,
        members: session.teamDefinition?.members.map((m) => m.name) ?? [],
      };
    },
    getSettings: () => getEffectiveSettings(),
    getHandle: (name) => teamCtx.getHandle(name),
    memberOpsStates,
    lastPendingCorrId,
    coalescer,
    autoCompact,
    tlWaitGate,
    registry: sleepRegistry,
    probe: (handle) => queryMemberRuntimeState(handle),
    // TL 可见通知走团队路由通道（成功路径零调用）；sendMessage 抛错不得中断释放流程。
    notifyTl: (text) => {
      try {
        pi.sendMessage({ customType: "team-route", content: text, display: true });
      } catch {
        /* fail-open */
      }
    },
    notifyUser: (text) => uiNotify?.(text, "info"),
    // 休眠：只清 pid，保留在已启动名册（/team resume 仍会重启它）。
    markManifestReleased: (name) => syncActiveManifest({ releasedMember: name }),
    onReleased: () => teamStatusWidget?.refresh(),
  });

  // teardown 的最开头（stopAll 之前）：停扫描器 + 清登记 + 清 corrId 残留。
  teamCtx.lastPendingCorrId = lastPendingCorrId;
  teamCtx.onTeardownStart = () => {
    idleReleaseService.stop();
    // 唤醒服务先中止（epoch++）：在飞唤醒在下一个 await 边界发现后立即停掉迟到进程。
    memberWakeService?.clearAll();
    sleepRegistry.clearAll();
    lastPendingCorrId.clear();
    // 停判定不再被旧的运行痕迹阻塞：成员退出事件到达时无需再等 agent_settled
    // （进程已经没了，settle 可能永远不会来）。
    memberRunTracker.clearAll();
  };

  // (delegated to src/setup/member-lifecycle.ts via registerTlTools below)

  const memberLifecycleDeps = {
    pi,
    memberOpsStates,
    messageQueue,
    responseWaiter,
    lastPendingCorrId,
    recentlyProcessedMessages,
    processManager: manager,
    lastAssistantTexts,
    perTurnReplied,
    pendingAutoReplies,
    // Phase 1 wiring: the event handler now consumes compaction_end events
    // (shared runtime) and queries get_state after prompt rejections (handle
    // map) — both fix the compaction-timeout permanent-working black hole.
    memberHandles,
    autoCompact,
    // S1 (阶段 2): 共享 coalescer 转发给 event handler（agent_end flush /
    // compaction_end flush / process-exit drain）。
    coalescer,
    // 阶段 2：主处理器之后的原始事件观察者——喂成员运行生命周期跟踪器
    // （等待门控的「已停」信号）。必须在主处理器之后注册（构造函数内保证）。
    onMemberRawEvent: (memberName: string, event: MemberRpcEvent) => {
      memberRunTracker.onEvent(memberName, event);
    },
    onMemberActivity: (memberName: string, event: MemberRpcEvent) => {
      // Multi-cast to all activity consumers with PER-CONSUMER isolation (N4):
      // a throwing observer must never break the other observers — and the
      // event-handler call site also guards the state machine updates that
      // follow (belt and suspenders). Order matters: tracker first, then the
      // widget signature (which reads tracker state), P3 delete in between.
      try {
        activityTracker?.onEvent(memberName, event);
      } catch {
        /* isolate */
      }
      // P3: process death clears the member's display state — an executing
      // member that crashes would otherwise display ⚙ forever (executing is
      // staleness-exempt). Auto-restart re-creates the entry on the next
      // agent_start.
      if (event?.type === "process_exit" || event?.type === "process_error") {
        try {
          activityTracker?.delete(memberName);
        } catch {
          /* isolate */
        }
      }
      try {
        if (overviewStore) overviewStore.onEvent(memberName, event);
      } catch {
        /* isolate */
      }
      try {
        inspectorHandle?.onMemberEvent(memberName, event);
      } catch {
        /* isolate */
      }
      try {
        teamStatusWidget?.onMemberEvent(memberName, event);
      } catch {
        /* isolate */
      }
      // 事件驱动的空闲计时（阶段 2 前置修正）：agent_end 重新盖章，其它事件清零。
      try {
        idleReleaseService.onMemberEvent(memberName, event);
      } catch {
        /* isolate */
      }
      // 唤醒生命周期：process_exit/process_error 时结算待发消息（静默，避免双通知）。
      try {
        memberWakeService?.onMemberEvent(memberName, event);
      } catch {
        /* isolate */
      }
    },
  };

  // Scope display observers to the originating session and handle. Old child
  // callbacks can outlive stopAll() during session shutdown or manual restart.
  const createTrackedMember = (config: MemberProcessConfig): MemberProcessHandle => {
    const sessionId = getSessionState().sessionId;
    let handle: MemberProcessHandle;
    const isCurrent = () => {
      const session = getSessionState();
      return session.active && session.sessionId === sessionId && memberHandles.get(config.name) === handle;
    };
    handle = createAndRegisterMember(pi, config, {
      ...memberLifecycleDeps,
      onMemberActivity: (name, event) => {
        if (isCurrent()) memberLifecycleDeps.onMemberActivity(name, event);
      },
      // Same session/handle scoping for the run tracker: a late event from a
      // previous session's child must not mark a same-named new member busy.
      onMemberRawEvent: (name, event) => {
        if (isCurrent()) memberLifecycleDeps.onMemberRawEvent?.(name, event);
      },
    });
    const start = handle.start.bind(handle);
    let started = false;
    handle.start = async () => {
      const alreadyRunning = started && handle.getState().status === "running";
      await start();
      started = true;
      if (!alreadyRunning && isCurrent()) {
        // pi does not emit process_started. Reset display gates after a real
        // successful start, including manager-driven auto-restarts of this handle.
        overviewStore?.onEvent(config.name, { type: "process_started" });
      }
    };
    return handle;
  };

  // ── 唤醒服务（阶段 2）────────────────────────────────────────────────
  // 单飞唤醒：重建配置（当前名册/设置）→ 新句柄（与 start_member 同一创建入口）
  // → 乐观 working → 启动（20s 预算）→ get_state 就绪/续接校验 → 清休眠标记 +
  // 待发队列 FIFO 重放。会话身份在 createTrackedMember 的 isCurrent 里也有一层。
  memberWakeService = createMemberWakeService({
    getSession: () => {
      const session = getSessionState();
      return { active: session.active, sessionId: session.sessionId ?? undefined };
    },
    registry: sleepRegistry,
    getHandle: (name) => teamCtx.getHandle(name),
    memberOpsStates,
    buildConfig: (name, resumeSessionFile) => {
      const config = buildMemberConfig(name, getSessionState(), {
        tlCurrentModel,
        tlThinkingLevel,
        lookupSupportedThinkingLevels,
        settings: getEffectiveSettings(),
      });
      return config
        ? { ...config, ...(resumeSessionFile ? { resumeSessionFile } : {}) }
        : null;
    },
    createMember: (config) => {
      const handle = createTrackedMember(config);
      teamCtx.setHandle(config.name, handle);
      return handle;
    },
    queryState: (handle) => queryMemberRuntimeState(handle, 5000),
    syncManifestStarted: (name, pid) => syncActiveManifest({ startedMember: { name, pid } }),
    notifyTl: (text) => {
      try {
        pi.sendMessage({ customType: "team-route", content: text, display: true });
      } catch {
        /* fail-open */
      }
    },
    cancelWait: (name, corrId, reason) => {
      if (!corrId) return;
      responseWaiter.resolveIfWaiting(corrId, name, reason);
      // 值比较：同成员更新过的 corrId 不得被误删（与等待收尾一致）。
      if (lastPendingCorrId.get(name) === corrId) lastPendingCorrId.delete(name);
    },
    redispatch: (receiver, message) => router.route({ ...message, to: receiver }),
    onWoken: () => teamStatusWidget?.refresh(),
  });

  // ── TL current model tracking (for /team setting "follow" mode) ──────
  // Updated on session_start and model_select so buildMemberConfig can pass
  // the TL's current model to members spawned in "follow" mode.
  // 中断团队会话提示（阶段 4）的展示数据：检测结果由 session_start 写入，供下一次
  // before_agent_start 生成一次性模型提示。与 teamCtx.interruptedNoticePending 同步
  // 置位/清除（标记是状态，这里是文案素材）。
  let interruptedHintCandidates: readonly HintCandidate[] = [];
  let interruptedHintDetectedAt = 0;
  // 底栏「团队会话未恢复」提示是否当前呈现。呈现点只有一个（session_start 的
  // setFooter）；消费点在 before_agent_start——用户开启一轮对话即说明不打算恢复。
  let interruptedHintFooterShown = false;
  /**
   * 摘掉底栏「团队会话未恢复」提示（幂等）：UI 上清一次并复位「已呈现」标记。
   * **清除方向取悲观**：`setStatus` 成功才复位标记（失败保留标记，下一回合重试）。
   * 反过来写（先复位）会让用户报告的「提示不消失」在本进程内永久复发——
   * 那时只剩团队会话开始/结束/退出三个兜底点。
   * 注意呈现方向相反（取乐观，见 session_start 的 setFooter）：两个方向的不对称
   * 是故意的，两边都指向同一个目标——宁可多清一次，不可放弃清。
   */
  const clearInterruptedHintFooter = (ui?: {
    setStatus?: (key: string, text?: string) => void;
  } | null) => {
    try {
      (ui ?? sessionUiRef)?.setStatus?.(TEAM_RESUME_HINT_STATUS_KEY, undefined);
      interruptedHintFooterShown = false;
    } catch {
      /* fail-open：标记保留，下一回合重试 */
    }
  };
  const clearInterruptedNotice = () => {
    teamCtx.interruptedNoticePending = false;
    interruptedHintCandidates = [];
    interruptedHintDetectedAt = 0;
  };

  let tlCurrentModel: string | undefined;

  // ── TL thinking level tracking (for /team setting "follow" mode) ──────
  // Updated on session_start (ctx.thinkingLevel 快照) and thinking_level_select
  // so buildMemberConfig can pass the TL's current thinking level to members
  // spawned in follow mode. Mirrors tlCurrentModel. 信号源完备性（D4）：
  // thinking_level_select 仅在级别实际变化时 emit（setThinkingLevel 的
  // isChanging 判断），模型切换路径也走 setThinkingLevel（clamp 后变化则
  // emit、不变则缓存值本就正确）——单事件监听已完备，无盲区。
  let tlThinkingLevel: string | undefined;

  // TL process's model registry (cached on session_start) — used to look up
  // whether a member's resolved model supports the configured thinking level
  // (memberThinkingLevel setting). Fail-open when unavailable.
  let tlModelRegistry: ModelRegistry | undefined;

  /** Supported thinking levels for "provider/id", or undefined when unknown. */
  const lookupSupportedThinkingLevels = (modelRef: string): readonly string[] | undefined => {
    if (!tlModelRegistry) return undefined;
    const split = splitModelRef(modelRef);
    if (!split) return undefined;
    const model = tlModelRegistry
      .getAvailable()
      .find((m) => m.provider === split.provider && m.id === split.modelId);
    return model ? getSupportedThinkingLevelsFor(model) : undefined;
  };

  // The goal lifecycle handlers are registered below, after the shared
  // agent_settled status handler. In a fresh process the session tools are NOT
  // registered here — they are registered on-demand at session start via
  // ensureSessionToolsRegistered() (see below). pi has no unregister API, so
  // after that first registration they remain in the registry; outside a
  // session, activeTools hides them from the model.

  // start_team_session is the SINGLE deliberate exception to session-scoped
  // registration (ADR-0003): it must be visible at all times so the agent can
  // autonomously enter a team session. stop_team_session stays session-scoped
  // (registered via ensureSessionToolsRegistered, activated only in
  // agent-initiated sessions — see session-tool-visibility.ts).
  // 阶段② L2 execute 门控：注入 getSettings（per-call 动态读，late-evaluation
  // 纪律——不缓存）；禁用态 execute 首步拒绝且零副作用（agent-session-tools.ts）。
  registerStartTeamSessionTool({ pi, teamCtx, getSettings: () => getEffectiveSettings() });

  // TL tools (start_member … wait_and_get_member_status) are registered only
  // when a session starts. The deps are captured here (module scope) and passed
  // to registerTlTools at that time — all are closures over module-level state,
  // so late registration is safe.
  const tlToolsDeps: TlToolsDeps = {
    pi,
    manager,
    responseWaiter,
    memberOpsStates,
    lastPendingCorrId,
    messageQueue,
    // S3（阶段 3）：等待期 member→TL 消息缓冲门控——team_send_and_wait 的
    // all-idle 门控打开时经 steer 即时注入（同一回合、工具结果之后）。
    tlWaitGate,
    createMember: (config) => {
      const handle = createTrackedMember(config);
      teamCtx.setHandle(config.name, handle);
      return handle;
    },
    buildMemberConfig: (memberName, options) =>
      buildMemberConfig(memberName, getSessionState(), {
        tlCurrentModel,
        tlThinkingLevel,
        lookupSupportedThinkingLevels,
        // 临时设置覆盖层：spawn 时读取 merge 后的生效设置（模型/思考强度）
        settings: getEffectiveSettings(),
        // 阶段 2：fresh 透传到配置层（fresh 优先于一切续接来源，见 BuildMemberConfigOptions）
        fresh: options?.fresh,
      }),
    getMemberLog: async (memberName, maxLines, maxContentLength) => {
      const handle = teamCtx.getHandle(memberName);
      if (!handle) {
        throw new Error(`Member "${memberName}" not found`);
      }
      return getMemberLog(handle, maxLines, maxContentLength);
    },
    // Dynamic mode phase transition: design → execution on first member start
    onDynamicPhaseTransition: () => {
      if (teamCtx.isDynamicSession && teamCtx.dynamicPhase === "design") {
        teamCtx.dynamicPhase = "execution";
        setManifestRuntimeContext({ dynamicPhase: "execution" });
        syncActiveManifest();
        pi.sendMessage({
          customType: "team-message",
          content: "[系统] 动态团队模式已进入执行阶段。TL 现在可以读取项目代码和分析文件。",
          display: true,
        });
      }
    },
    // Batch alignment barrier (phase 3) wiring: the shared auto-compaction
    // runtime + per-call config + handle resolution power the pre-check that
    // aligns batch prompts behind member compactions.
    autoCompact,
    getAutoCompact: () => resolveAutoCompact(getEffectiveSettings()),
    getSettings: () => getEffectiveSettings(),
    // P2：start_member 附注三态（跟随 TL）需要 TL 当前思考级别快照
    getTlThinkingLevel: () => tlThinkingLevel,
    getHandle: (name: string) => teamCtx.getHandle(name),
    // 阶段 2（休眠语义）：三态判定的唯一来源 + 显式目标的屏障前唤醒。
    getSleepDisposition: (name: string) => sleepRegistry.disposition(name, teamCtx.getHandle(name)),
    // 透传 options（M1）：start_member 依赖 {manual:true} 跳过「自动唤醒已暂停」，
    // 适配器丢掉第二个参数会让耗尽后的人工恢复重新被守卫拦住。
    ensureAwake: (name: string, options?: { manual?: boolean }) =>
      memberWakeService?.ensureAwake(name, options) ??
      Promise.resolve({ ok: false, reason: "wake-unavailable", message: "唤醒服务未就绪" }),
    onMemberStarted: (name: string) => {
      sleepRegistry.clearReleased(name);
      sleepRegistry.noteWakeSuccess(name);
    },
    onMemberStopped: (name: string) => {
      sleepRegistry.clearReleased(name);
    },
    getSleepReleasedAt: (name: string) => sleepRegistry.releasedAt(name),
    // 阶段 2（决策 #57）：事件驱动的「已停」信号。isQuiescent/subscribe 直连
    // 跟踪器；探针兜底在事件缺失时（状态已非活跃、运行仍标记活跃超 5 秒）
    // 向成员问一次 get_state。与闲置释放同口径：句柄非 running 直接算已停；
    // 运行时须三项全清（不流式 / 不压缩 / 无排队消息）才算已停，否则继续等。
    quiescence: {
      isQuiescent: (name: string) => memberRunTracker.isQuiescent(name),
      subscribe: (cb: () => void) => memberRunTracker.subscribe(cb),
      probe: async (name: string): Promise<boolean | null> => {
        const handle = teamCtx.getHandle(name);
        const status = handle?.getState().status;
        if (!handle || status !== "running") return true; // 无句柄 / 已停止 / 错误态
        const snapshot = await queryMemberRuntimeState(handle, 3000);
        return decideProbeStopped(snapshot);
      },
    },
    // 阶段 2：门控打开时取用代回复。只在确实有**待发**定时器（= 该成员在本次
    // 等待的 corr 下还没走回复工具）时取用；没有定时器或没有文本都返回 null
    // ——绝不凭空造回答（复审建议 4：兜底占位文案不是成员的回答）。
    flushAutoReply: (name: string) => {
      const timer = pendingAutoReplies.get(name);
      if (!timer) return null;
      clearTimeout(timer);
      pendingAutoReplies.delete(name);
      const text = lastAssistantTexts.get(name);
      // 与 event-handler 的代回复定时器共用同一判空（hasAutoReplyText），
      // 避免两处“空文本”定义漂移。
      return hasAutoReplyText(text) ? text : null;
    },
  };

  // ── Session-only tools: register on-demand, never at extension load ──
  // All team-session tools (6 TL process tools + write_shared_context +
  // set_goal/finish_goal) are registered on-demand when a team session starts
  // (onSessionStart) and enforced at every turn boundary (before_agent_start).
  // After first registration they remain in pi's registry; outside a session
  // the active-tool set removes them, making them hidden and uncallable.
  const ensureSessionToolsRegistered = () => {
    // registerTlTools registers all six TL tools atomically — checking one name suffices.
    ensureToolRegistered(pi, "start_member", () => registerTlTools(tlToolsDeps));
    ensureToolRegistered(pi, SHARED_CONTEXT_TOOL_NAME, () => registerSharedContextTool(pi));
    for (const toolName of GOAL_TOOL_NAMES) {
      ensureToolRegistered(pi, toolName, () => registerGoalTools(pi));
    }
    // Pi can activate freshly registered tools immediately. Don't register this
    // agent-only tool in a user session: otherwise its snippet can already be
    // in the first turn's base prompt when the visibility guard removes it.
    if (getSessionState().origin === "agent") {
      ensureToolRegistered(pi, STOP_TEAM_SESSION_TOOL_NAME, () =>
        registerStopTeamSessionTool({ pi, teamCtx })
      );
    }
  };

  // ── Helper: safely extract path from tool input ─────────
  function extractPathFromInput(input: unknown): string | undefined {
    if (typeof input === "object" && input !== null) {
      const obj = input as Record<string, unknown>;
      return typeof obj.path === "string" ? obj.path : undefined;
    }
    return undefined;
  }

  // ── Helper: redirect direct write/edit of .shared-context.md ──
  // Shared between the user-origin whitelist path and the agent-origin early
  // exit: .shared-context.md must be written via write_shared_context — the
  // start_member hard gate depends on that tool setting the
  // sharedContextWritten flag. A mechanism contract, not a file-type
  // restriction: applies to ALL origins in both phases.
  function blockSharedContextWrite(
    toolName: string,
    input: unknown,
  ): { block: true; reason: string } | undefined {
    if (toolName !== "write" && toolName !== "edit") return undefined;
    const filePath = extractPathFromInput(input) ?? "";
    if (!filePath.endsWith(".shared-context.md")) return undefined;
    return {
      block: true,
      reason:
        `共享上下文必须通过 \`write_shared_context\` 工具写入（该工具会记录写入状态，未写入前 start_member 会被拦截）。` +
        `请调用 write_shared_context 工具，而不是用 ${toolName} 直接写 .shared-context.md。`,
    };
  }

  // ── Tool whitelists for team sessions ───────────────────
  //
  // Instead of blacklisting specific tools (which always misses something),
  // we define a whitelist of tools that are safe during team sessions.
  // Any tool not on the whitelist is blocked.

  /** Tools allowed during design phase (dynamic mode only). */
  const DESIGN_PHASE_WHITELIST = new Set([
    // Team management
    "add_dynamic_member",
    SET_TEAM_NAME_TOOL_NAME,
    "start_member", "stop_member", "list_members", "get_member_log",
    "wait_and_get_member_status", "team_send_and_wait",
    "set_goal", "finish_goal", SHARED_CONTEXT_TOOL_NAME,
    // Agent-initiated session lifecycle (ADR-0003): start → clean re-entry error; stop → abort delegation
    START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
    // read/write: read unrestricted, write restricted to .md files (checked separately)
    "read",
    "write",
    // codemode（pi 内置的 JS 脚本工具，决策 #58）：脚本里每一次工具调用都会再走
    // 一遍本 tool_call 处理器——pi 1.7+（1.8.0 实读）的 ctx.executeTool →
    // _beforeToolCall(context, parentToolCallId)，与直接调用同一条管线
    // （dist/core/nested-tool-calls.js 注释与 dist/extensions/codemode/tool.js 均明写
    // 「tool_call/tool_result hooks … apply exactly as for direct calls」）。所以白名单
    // 对嵌套调用依然生效：设计阶段脚本里 tools.bash / tools.edit 照样被拦，执行阶段
    // tools.ctx_execute / mcp 照样被拦。
    // 沙箱本身没有 fs、网络、定时器，脚本也不能再启动别的脚本，因此它不新增能力，
    // 只是把「本阶段已允许的工具」按脚本组合（过滤/汇总输出、减少往返）。
    // 注意：被拦的嵌套调用在脚本侧是抛错（codemode 的 toScriptValue 把 isError
    // 转成 throw），未捕获即中断整个脚本——脚本内不能假定「拦了还能继续」。
    "codemode",
    // Third-party orchestration aids (rpiv-ask-user-question / rpiv-todo):
    // structured user questionnaire + in-memory task list. Neither writes
    // project files, so both stay available in the design phase as well.
    // Deliberately NOT advertised in our prompts — each third-party tool's own
    // promptSnippet/promptGuidelines (auto-injected by pi from activeTools)
    // covers discoverability (decision #44).
    "ask_user_question", "todo",
  ]);

  /** Tools allowed during execution phase (normal session + dynamic execution). */
  const EXECUTION_PHASE_WHITELIST = new Set([
    // Team management
    "start_member", "stop_member", "list_members", "get_member_log",
    "wait_and_get_member_status", "team_send_and_wait",
    "set_goal", "finish_goal", "add_dynamic_member", SHARED_CONTEXT_TOOL_NAME,
    // Naming stays callable in the execution phase on purpose: the tool itself
    // rejects it with a clear reason (frozen name) instead of the generic
    // whitelist error (decision: naming window = design phase).
    SET_TEAM_NAME_TOOL_NAME,
    // Agent-initiated session lifecycle (ADR-0003)
    START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
    // Read-only exploration & monitoring
    "read", "bash",
    "web_search", "fetch_content", "get_search_content",
    // write/edit: restricted to .md files (checked separately)
    "write", "edit",
    // Third-party orchestration aids (see design-phase note, decision #44).
    "ask_user_question", "todo",
    // codemode（决策 #58）：嵌套调用的白名单语义见设计阶段白名单处的说明。
    // 它不计入管理工具豁免——脚本里读代码/跑命令就是「亲自分析」，与直接调用
    // 同等消耗 TL 亲自分析预算（嵌套调用同样逐次计数）。
    "codemode",
    // Context-mode read-only / indexing
    "ctx_search", "ctx_stats", "ctx_doctor", "ctx_insight",
    "ctx_index", "ctx_fetch_and_index",
    // True-sight knowledge base (read-only safe)
    "true_sight_search", "true_sight_get_facts", "true_sight_filter",
    "true_sight_related", "true_sight_graph_viz", "true_sight_report",
    "true_sight_coverage", "true_sight_validate", "true_sight_review",
    "true_sight_synthesize", "true_sight_ingest",
    "true_sight_diff_impact", "true_sight_verify_evidence",
  ]);

  // ── TL pre-dispatch guard: sticky block on non-management tools before dispatch ──
  // Counts all non-management tool calls (read, bash, web_search, etc.) — not just `read` —
  // because TL can bypass a read-only guard via bash grep/rg/cat or ctx_execute.
  // Once the threshold is exceeded before any dispatch, every subsequent non-management
  // call is blocked until team_send_and_wait happens (sticky). Counters reset at the
  // start of every user-message turn (agent_start). Fail-open: member processes never
  // reach this (TEAM_ROLE early return above).
  const tlReadGuard = createTlReadGuard();
  const designReadGuard = createDesignReadGuard();
  pi.on("agent_start", (_event, ctx) => {
    tlReadGuard.resetTurn();
    designReadGuard.resetTurn();
    // Clear any leftover guard status from the previous turn (UI may be absent in RPC mode).
    try {
      ctx?.ui?.setStatus?.("tl-pre-dispatch-guard", undefined);
      ctx?.ui?.setStatus?.("tl-design-read-guard", undefined);
    } catch { /* fail-open */ }

    // 阶段 2：回合边界解析并注入生效配置（开关 + 次数）。仅团队会话读取设置，
    // 非团队会话零额外 IO。解析必须包 try/catch 且放在回合开始事件里——两个事件
    // 的异常后果不对称：本事件的处理器抛错只记一条扩展错误，而工具调用事件的
    // 处理器抛错会被包成 `Extension failed, blocking execution`，等于每次工具
    // 调用都被阻断。
    try {
      if (getSessionState().active) {
        const cfg = resolveTlSelfWorkGuard(getEffectiveSettings());
        tlReadGuard.configure({ enabled: cfg.enabled, threshold: cfg.threshold });
        designReadGuard.configure({ enabled: cfg.enabled });
      }
    } catch {
      // 异常回默认（方案阶段 2）：**不得**保留上一次成功解析的配置——上一次若是
      // enabled:false，保留等于「异常期间约束保持关闭」，与 resolver 的「异常保持
      // 约束」方向相反。默认值复用 resolver 的无参形态（同为 开启 + 默认次数，
      // 本身自带 try/catch），不在这里重复一份「开启 + 默认次数」知识。
      const fallback = resolveTlSelfWorkGuard();
      tlReadGuard.configure(fallback);
      designReadGuard.configure({ enabled: fallback.enabled });
    }
  });

  // ── Call-level guard: whitelist-based blocking during team session ───
  pi.on("tool_call", (rawEvent, ctx) => {
    let event = rawEvent;
    if (gateway && rawEvent.toolName === TEAM_GATEWAY) {
      try {
        const { def, args } = gateway.resolve(rawEvent.input);
        event = { ...rawEvent, toolName: def.name, input: args } as typeof rawEvent;
      } catch (error) {
        return { block: true, reason: errorMessage(error) };
      }
    }
    const sessionForGuard = getSessionState();
    if (!sessionForGuard.active) return; // only block during active team session

    // ADR-0003 (revised): dispatch-policing guards (design read limiter, TL
    // pre-dispatch guard) AND the write restriction apply ONLY to
    // user-initiated sessions. Agent-initiated sessions get full tool freedom
    // via the early-exit branch below; the only origin-independent rule is the
    // .shared-context.md redirect (write_shared_context gate).
    const isAgentInitiated = sessionForGuard.origin === "agent";

    // ── Agent-initiated session: full tool freedom (ADR-0003 revision) ──
    // The team is the agent's own chosen means — the user only cares about the
    // result — so the TL's tool surface is unrestricted in BOTH phases
    // (write/edit any extension, bash, fetch_content, ctx_execute, mcp, …).
    // The early exit fires BEFORE phase/whitelist resolution, so design and
    // execution phases are identical by construction; the only rule kept is
    // the .shared-context.md redirect (blockSharedContextWrite).
    // Note: this branch skips tlReadGuard.recordDispatch — that guard is
    // user-origin-only; if it is ever reused with origin-specific thresholds,
    // the dispatch recording must be handled here as well.
    if (isAgentInitiated) {
      return blockSharedContextWrite(event.toolName, event.input);
    }

    // ── Resolve current phase ──
    const isDesignPhase = teamCtx.isDynamicSession && teamCtx.dynamicPhase === "design";
    const whitelist = isDesignPhase ? DESIGN_PHASE_WHITELIST : EXECUTION_PHASE_WHITELIST;

    // Track dispatch for the pre-dispatch guard (team_send_and_wait is whitelisted in both phases)
    if (event.toolName === "team_send_and_wait") {
      tlReadGuard.recordDispatch();
      // Dispatch unlocks the guard — clear any visible warning status.
      try {
        ctx?.ui?.setStatus?.("tl-pre-dispatch-guard", undefined);
      } catch { /* fail-open */ }
    }

    // Quick pass: whitelisted tool?
    if (whitelist.has(event.toolName)) {
      // write/edit: additionally check file extension
      if (event.toolName === "write" || event.toolName === "edit") {
        // The shared context must be written via the dedicated tool — the
        // start_member gate depends on write_shared_context having set the
        // session flag. Redirect direct write/edit attempts here (all origins).
        const sharedContextBlock = blockSharedContextWrite(event.toolName, event.input);
        if (sharedContextBlock) return sharedContextBlock;
        const filePath = extractPathFromInput(event.input) ?? "";
        if (!filePath.endsWith(".md")) {
          const phaseLabel = isDesignPhase ? "设计阶段" : "团队会话";
          return {
            block: true,
            reason: `${phaseLabel}期间不得使用 ${event.toolName} 写代码文件。请委派给 Member 执行。你可以编写 .md 文档（如 .shared-context.md、ADR 等）。`,
          };
        }
      }
      // ── Phase-specific runtime guards ──
      const filePath =
        event.toolName === "read" || event.toolName === "write" || event.toolName === "edit"
          ? extractPathFromInput(event.input)
          : undefined;
      if (isDesignPhase && !isAgentInitiated) {
        // Design-phase read limiter: read is ALLOWED (exploring the project
        // to design the team is legitimate), but every `threshold`-th
        // non-.md read is blocked ONCE as a soft reminder — the next read
        // call passes again if it is genuinely needed. Not sticky: there is
        // no Member to dispatch to in the design phase.
        // (Skipped for agent-initiated sessions — ADR-0003.)
        const verdict = designReadGuard.checkToolCall(event.toolName, filePath);
        if (verdict.block) {
          if (verdict.firstBlock) {
            try {
              ctx?.ui?.notify?.(
                `⚠ 设计阶段已拦截第 ${designReadGuard.readCount} 次非文档 read — 若确需读取可再次调用 read（单次提醒，不持续拦截）`,
                "warning"
              );
              ctx?.ui?.setStatus?.(
                "tl-design-read-guard",
                "⚠ 设计阶段 read 频率提醒 — 确需读取可再次调用 read"
              );
            } catch { /* fail-open */ }
          }
          return { block: true, reason: verdict.reason };
        }
      } else if (!isDesignPhase && !isAgentInitiated) {
        // ── Pre-dispatch guard: count non-management tool calls, block once ──
        // Applies to ALL whitelisted tools (read, bash, web_search, ctx_execute, etc.)
        // — not just `read` — because TL can bypass a read-only guard via bash grep/rg/cat.
        // Management tools (start_member, team_send_and_wait, write, edit, etc.) are
        // exempted inside checkToolCall.
        // (Skipped for agent-initiated sessions — ADR-0003.)
        const verdict = tlReadGuard.checkToolCall(event.toolName, filePath);
        if (verdict.block) {
          // First block: surface a user-visible notification + status bar warning so
          // the reminder cannot be missed (blocked calls otherwise only appear as
          // a tool error in the transcript).
          if (verdict.firstBlock) {
            try {
              ctx?.ui?.notify?.(
                `⚠ 已拦截 TL 在未派发任务情况下的亲自分析（本回合第 ${tlReadGuard.preDispatchCalls} 次工具调用；上限 ${tlReadGuard.threshold} 次/回合，可在 /team setting →「TL 亲自分析限制」调整或关闭）— 请通过 team_send_and_wait 派发任务给 Member；write_shared_context、add_dynamic_member 等管理工具不受此限制`,
                "warning"
              );
              ctx?.ui?.setStatus?.("tl-pre-dispatch-guard", "⚠ TL 未派发任务 — 亲自分析已被持续拦截，直到 team_send_and_wait");
            } catch { /* fail-open */ }
          }
          return { block: true, reason: verdict.reason };
        }
      }
      return; // allowed
    }

    // ── Block: tool not in whitelist ──
    const phaseLabel = isDesignPhase ? "动态团队模式设计阶段" : "团队会话期间";
    const detail = isDesignPhase
      ? `请专注于与用户讨论需求、设计团队方案。`
      : `请使用委派给 Member 的方式完成编码任务。允许的工具：${Array.from(whitelist).filter(t => t !== "write" && t !== "edit").join(", ")}。`;
    return {
      block: true,
      reason: `${phaseLabel}不得使用 ${event.toolName}。${detail}`,
    };
  });

  // ── agent_settled: detect Escape-interrupt during team session with running members ──
  // When the user presses Escape during a team session, pi cancels the TL's turn
  // but member processes keep running. This handler notifies the user.
  pi.on("agent_settled", async (_event, ctx) => {
    const session = getSessionState();
    if (!session.active) {
      // Session already ended (e.g. /team stop) — clear stale status
      ctx.ui.setStatus("team-members-running", undefined);
      return;
    }

    // Check if any member processes are still running
    const runningMembers = Array.from(memberOpsStates.entries())
      .filter(([, state]) => state === "working" || state === "idle");

    if (runningMembers.length > 0 && ctx.signal?.aborted) {
      // User interrupted via Escape — notify that members are still running
      ctx.ui.setStatus("team-members-running", `\u26a0 ${runningMembers.length} \u4e2a\u6210\u5458\u4ecd\u5728\u8fd0\u884c \u2014 \u4f7f\u7528 /team stop \u7ed3\u675f\u4f1a\u8bdd`);
      ctx.ui.notify(`\u6309 Esc \u53d6\u6d88\u4e86 TL\uff0c\u4f46\u6210\u5458\u8fdb\u7a0b\u4ecd\u5728\u8fd0\u884c\u3002\u4f7f\u7528 /team stop \u7ed3\u675f\u56e2\u961f\u4f1a\u8bdd\u3002`, "warning");
    }

    // Show a subtle persistent status if members are running (even without abort)
    if (runningMembers.length > 0 && !ctx.signal?.aborted) {
      ctx.ui.setStatus("team-members-running", `\u56e2\u961f\u6210\u5458\u8fd0\u884c\u4e2d \u2014 \u4f7f\u7528 /team stop \u7ed3\u675f\u4f1a\u8bdd`);
    } else if (runningMembers.length === 0) {
      ctx.ui.setStatus("team-members-running", undefined);
    }
  });

  // ── session_shutdown: clean up team state on /new, /resume, /fork ──
  // The session DIRECTORY IS PRESERVED (member contexts stay resumable via
  // /team resume; manifest status stays "active" = interrupted). Member
  // processes are stopped best-effort so no orphan keeps appending to a
  // session file a later resume would reopen.
  pi.on("session_shutdown", () => {
    // 中断团队会话提示：无团队会话时底栏也可能存在（正是「未恢复」场景），
    // 所以清理必须无条件执行、不得包进下方 if (_session.active) 团队会话条件内。
    clearInterruptedHintFooter(sessionUiRef);
    // 模型侧一次性提示同样失效（进程退出后由下次启动重新检测）
    clearInterruptedNotice();

    // Per-session settings (临时设置) 补充失效通道：无条件清内存（不清快照，快照
    // 保留供 /team resume）。必须无条件执行——不得包进下方 if (_session.active)
    // 团队会话条件内（无团队会话时同样要清，防止跨 /new 泄漏）。
    clearSessionSettingsMemory();
    clearOverview();
    memberRunTracker.clearAll();
    const _session = getSessionState();
    if (_session.active) {
      teamCtx.processManager?.stopAll().catch(() => {});
      endSession();
      resetGoal();
      if (teamCtx.onSessionEnd) {
        teamCtx.onSessionEnd();
      }
      teamCtx.onEditEnd?.();
      teamCtx.onCreateEnd?.();

      // Deactivate team tools on session shutdown
      const _shutdownActive = pi.getActiveTools();
      const _shutdownToRemove = new Set([...teamCtx.tlToolNames, "add_dynamic_member", SET_TEAM_NAME_TOOL_NAME, "create_team_definition", "update_team_definition", STOP_TEAM_SESSION_TOOL_NAME]);
      pi.setActiveTools(_shutdownActive.filter((t: string) => !_shutdownToRemove.has(t)));

      teamCtx.isDynamicSession = false;
      teamCtx.dynamicPhase = "design";
      teamCtx.agentInitiatedTask = null;
      teamCtx.resumedFrom = null;
      resetManifestRuntimeContext();
    }
  });

  // ── session_start: reset stale team state + register autocomplete/editor ──
  pi.on("session_start", (event, ctx) => {
    const piSessionId = ctx.sessionManager?.getSessionId?.();
    // Per-session settings (临时设置) 主失效通道：sessionId 对比变化则清内存 overlay
    // （派生信号，事件丢失免疫；session_shutdown 为补充通道）。空串（sessionManager
    // 不可用）→ fail-open no-op。仅清内存、不清快照。
    reconcileSessionSettings(piSessionId ?? "");

    // 清单所有权：记下当前 pi 会话 id（供后续判断「团队会话是否已被别的 pi
    // 会话恢复走」）。模块级状态，teardown 的 resetManifestRuntimeContext 不碰它；
    // 拿不到 id（--no-session / 无 sessionManager）则字段缺省、不抛错。
    setManifestPiSessionId(piSessionId);

    // Track TL current model for /team setting "follow" mode
    tlCurrentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    // Track TL thinking level (ExtensionContext 顶层字段；getThinkingLevel() 仅
    // 命令 ctx 可用，不作设计依赖——仅此处快照即覆盖「启动后未切级别」绝大多数场景)
    tlThinkingLevel = ctx.thinkingLevel;
    // Cache the model registry for member thinking-level support lookups
    tlModelRegistry = ctx.modelRegistry;

    // A brand-new conversation (/new) has no team history — a pending
    // session-ended notice would be pure noise there, so drop it. /fork and
    // /resume COPY/RESTORE the history (which may contain team traces where
    // the banner is helpful), so they leave the flag alone — the content
    // check at consumption time decides. (The flag is only ever set by
    // teardownTeamSession; startup sessions never have it.)
    if ((event as { reason?: string } | undefined)?.reason === "new") {
      teamCtx.sessionEndedNotice = false;
      // Same reason for the entry notice: a brand-new conversation must not
      // receive "you just entered a team session" from a previous one.
      teamCtx.entryNoticeTurnsRemaining = 0;
    }

    // Part 1: Clean up stale team state when fresh session detected
    // (session dir preserved — resumable via /team resume; members stopped
    // best-effort, manifest keeps "active" = interrupted status)
    if (ctx.sessionManager) {
      const entries = ctx.sessionManager.getEntries() ?? [];
      const isFresh = entries.length <= 1;
      if (isFresh && getSessionState().active) {
        teamCtx.processManager?.stopAll().catch(() => {});
        endSession();
        resetGoal();
        if (teamCtx.onSessionEnd) {
          teamCtx.onSessionEnd();
        }
        teamCtx.onEditEnd?.();
        teamCtx.onCreateEnd?.();

        // Deactivate team tools on stale session cleanup
        const _freshActive = pi.getActiveTools();
        const _freshToRemove = new Set([...teamCtx.tlToolNames, "add_dynamic_member", SET_TEAM_NAME_TOOL_NAME, "create_team_definition", "update_team_definition", STOP_TEAM_SESSION_TOOL_NAME]);
        pi.setActiveTools(_freshActive.filter((t: string) => !_freshToRemove.has(t)));

        teamCtx.isDynamicSession = false;
        teamCtx.dynamicPhase = "design";
        teamCtx.agentInitiatedTask = null;
        teamCtx.resumedFrom = null;
        // Second entry point for the same invariant: fresh session detected →
        // drop any armed entry notice with the rest of the stale state.
        teamCtx.entryNoticeTurnsRemaining = 0;
        resetManifestRuntimeContext();
      }
    }

    // ── Part 1.5: 中断团队会话提示（恢复提示方案阶段 3）──
    // 放在陈旧会话清理之后：清理会 endSession()，先判后清会自相矛盾。
    // 整体 try/catch——session_start 抛错会打断 pi 的会话初始化链；提示失败只能
    // 意味着「这次不提示」。检测同步、无网络、不 notify，不触发模型回合。
    try {
      maybeShowInterruptedHint({
        rootDir: getRootDir(),
        mode: ctx.mode,
        reason: (event as { reason?: string } | undefined)?.reason,
        sessionActive: getSessionState().active,
        currentPiSessionId: ctx.sessionManager?.getSessionId?.(),
        entries: ctx.sessionManager?.getEntries?.() ?? [],
        contextEntries: ctx.sessionManager?.buildContextEntries?.() ?? [],
        readManifest: readManifestFile,
        listTeamDirs: () => listTeamDirsUnderSessions(getRootDir()),
        isAlive: isPidAlive,
        now: Date.now(),
        setFooter: (text) => {
          // 呈现取乐观方向、清除取悲观方向（与 clearInterruptedHintFooter 对称相反）：
          // pi 的 setStatus 是「先改 footer 状态、再 requestRender」，后者抛错时
          // 提示其实已经呈现——“先置标记”才能保证它下一回合被清掉；反之清不掉。
          if (text === undefined) {
            ctx.ui.setStatus(TEAM_RESUME_HINT_STATUS_KEY, undefined);
            interruptedHintFooterShown = false;
            return;
          }
          interruptedHintFooterShown = true;
          ctx.ui.setStatus(TEAM_RESUME_HINT_STATUS_KEY, text);
        },
        appendEntry: (customType, data) => pi.appendEntry(customType, data),
        // 阶段 4：同一份检测结果顺带武装/清除模型侧一次性提示
        onDetected: (candidates, detectedAt) => {
          teamCtx.interruptedNoticePending = candidates.length > 0;
          interruptedHintCandidates = candidates;
          interruptedHintDetectedAt = detectedAt;
        },
      });
    } catch {
      // fail-open：提示是辅助信息，绝不能阻断启动
    }

    // Part 2: Register autocomplete + editor component
    // Store UI ref for session end cleanup
    sessionUiRef = toSessionUI(ctx.ui);
    // Capture ctx.ui.notify for UI-only route notifications
    uiNotify = ctx.ui.notify;

    // Note: addAutocompleteProvider intentionally NOT registered here.
    // Command argument completion (subcommands + team names) is handled by
    // getArgumentCompletions in team.ts → CombinedAutocompleteProvider in pi's TUI.
    // A separate addAutocompleteProvider wrapper would intercept the TUI's built-in
    // command autocomplete and could cause empty candidate lists.

    // Register team mode editor factory (border color change)
    registerTeamEditor(toSessionUI(ctx.ui));

    // Part 3: 云同步启动提醒（阶段 3，方案 §7.E）
    // 成员进程在上方的 TEAM_ROLE 早退已结构性排除（所有 handler 都不注册）；
    // 此处同步返回，检测在 detect.ts 的游离 promise 中（自捕获 + 硬超时），
    // 不阻塞会话初始化。进程级一次：/new、/fork、/resume 不重复，reload 跳过。
    scheduleCloudDetection(
      {
        mode: ctx.mode,
        hasUI: ctx.hasUI,
        reason: (event as { reason?: string } | undefined)?.reason,
        notify: (text, level) => ctx.ui.notify(text, level),
      },
      cloudDetectOptions
    );
  });

  // ── model_select: keep TL current model up to date ──
  pi.on("model_select", (event) => {
    tlCurrentModel = `${event.model.provider}/${event.model.id}`;
  });

  // ── thinking_level_select: keep TL thinking level up to date ──
  // 主通道（D4）：用户手动切级别 emit；模型切换联动走 setThinkingLevel 路径
  //（clamp 后变化则 emit、不变则缓存值本就正确）——单监听已完备。
  pi.on("thinking_level_select", (event) => {
    tlThinkingLevel = event.level;
  });

  // ── Register the /team command ────────────────────────────
  registerTeamCommand(pi, teamCtx, () =>
    (teamCtx.processManager?.listStatus().map((s) => {
      // 休眠（阶段 2 验收 10）：/team status 显示「💤 休眠（空闲 N 分钟）」，
      // 不是「已停止」——后者是用户主动停的，不会自动回来。
      const handle = teamCtx.getHandle(s.name);
      const asleep = sleepRegistry.isReleased(s.name, handle);
      return {
        name: s.name,
        status: s.status,
        pid: s.pid,
        ...(asleep ? { asleep: true } : {}),
        ...(asleep && sleepRegistry.releasedAt(s.name) !== undefined
          ? { releasedAt: sleepRegistry.releasedAt(s.name) }
          : {}),
      };
    }) ?? []),
    {
      // /team resume: spawn a member resuming its persisted pi session.
      startResumedMember: async (name: string) => {
        const config = buildMemberConfig(name, getSessionState(), {
          tlCurrentModel,
          tlThinkingLevel,
          resume: true,
          lookupSupportedThinkingLevels,
          // 临时设置覆盖层：resume 重启成员同样读取 merge 后的生效设置
          settings: getEffectiveSettings(),
        });
        if (!config) {
          throw new Error(`无法为成员 "${name}" 构建配置`);
        }
        const handle = createTrackedMember(config);
        teamCtx.setHandle(name, handle);
        await handle.start();
        // Record the fresh pid into the manifest
        syncActiveManifest({ startedMember: { name, pid: handle.getState().pid } });
        return handle.getState().pid;
      },
    }
  );

  // ── Team status widget (team mode visual indicator) ─────
  let teamStatusWidget: ReturnType<typeof createTeamStatusWidget> | null = null;

  // Team rename hook (set_team_name): the in-memory rename has already landed,
  // so derive the new session directory from the CURRENT name. The per-session
  // settings snapshot must follow the directory (otherwise later temporary
  // settings would be written into the old one), and the widget needs a refresh
  // because it is idle until the next member event/poll. Fail-open: without an
  // active session or sessionId only the widget refresh happens.
  teamCtx.onTeamRenamed = (newName: string) => {
    const session = getSessionState();
    setActiveSessionDir(
      session.teamDefinition && session.sessionId
        ? sessionDir(getRootDir(), newName, session.sessionId)
        : null
    );
    // 会话内指针（阶段 2）：旧名指针仍在历史里，补一条带新名的——读取器按
    // sessionId 去重、取最新一条，所以判定看到的是当前名字。
    if (session.sessionId) {
      appendTeamSessionLink(pi, { teamName: newName, sessionId: session.sessionId });
    }
    // 改名搬目录：缓存的会话文件绝对路径已失效（设计阶段本不应有休眠成员，防御）。
    sleepRegistry.clearSessionFiles();
    teamStatusWidget?.refresh();
  };

  // Wire UI lifecycle hooks so commands/team.ts can install/uninstall immediately
  teamCtx.onSessionStart = (ui) => {
    // 中断团队会话提示底栏清掉：团队会话已开会/恢复，提示自然失效。
    // 必须在钩子开头（任何早退分支之前）：resume 路径也要清。
    clearInterruptedHintFooter(ui);
    clearInterruptedNotice();

    // Per-session settings (临时设置) 写盘钩子（阶段 3）：团队会话活跃期间 overlay 变更
    // 即时写快照到当前会话目录（resume 恢复通道）。覆盖 /team start、/team dynamic、
    // /team resume（都经此钩子）；onSessionEnd 置 null（stop 后变更纯内存，S6）。
    const s = getSessionState();
    setActiveSessionDir(
      s.teamDefinition && s.sessionId
        ? sessionDir(getRootDir(), s.teamDefinition.name, s.sessionId)
        : null
    );

    // 闲置释放生命周期：先清上一会话的残留（休眠登记 + corrId），再启动扫描器。
    // 顺序确保上一会话的残留不参与本会话（/team resume 也走这里）。
    lastPendingCorrId.clear();
    memberWakeService?.clearAll();
    sleepRegistry.clearAll();
    idleReleaseService.start();

    // Register ALL session-only tools on-demand when a team session starts
    // (/team start or /team dynamic). Runs BEFORE the widget guard below —
    // registration must not depend on widget state (the widget may already be
    // installed on session resume). Outside a session, none of these tools
    // exist in the registry.
    ensureSessionToolsRegistered();

    // Persist/refresh the on-disk session manifest (the /team resume anchor).
    // Covers /team start, /team dynamic and /team resume — all funnel through
    // this hook after the session state has been (re)initialized.
    setManifestRuntimeContext({
      isDynamic: teamCtx.isDynamicSession,
      dynamicPhase: teamCtx.dynamicPhase,
      agentInitiatedTask: teamCtx.agentInitiatedTask,
    });
    syncActiveManifest({ status: "active" });

    // Re-register the editor factory BEFORE the widget guard below: after a
    // /team stop the factory was cleared (setEditorComponent(undefined)) and
    // teamModeEditorInstance is dangling — only a fresh factory instantiation
    // (with session now active) reliably restores the colored border.
    registerTeamEditor(ui);

    // A repeated UI install must preserve traces for the same session identity.
    syncOverviewSession();
    // If already installed, skip
    if (teamStatusWidget) return;
    const session = getSessionState();
    if (!session.teamDefinition) return;

    teamStatusWidget = createTeamStatusWidget({
      getTeamName: () => getSessionState().teamDefinition?.name ?? "",
      getMembers: () => getSessionState().teamDefinition?.members ?? [],
      teamCtx,
      memberOpsStates,
      activityTracker: activityTracker ?? (activityTracker = createActivityTracker()),
      origin: session.origin,
      // 睡眠词面（阶段 2 验收 10）：💤 + 不查询已死进程、不显示旧百分比。
      isReleased: (name: string) => sleepRegistry.isReleased(name, teamCtx.getHandle(name)),
    });
    teamStatusWidget.install(ui, ui.theme);

    // Hint: Member Inspector shortcut
    ui.setStatus("team-inspector-hint", "alt+t 打开成员检视浮窗");

    // Activate team mode editor border. The border animation runs on the
    // extension's own heartbeat (src/ui/border-animator.ts); setTeamMode starts
    // and stops it, so no extra repaint request is needed here.
    if (teamModeEditorInstance) {
      teamModeEditorInstance.setTeamMode(true);
    }
  };
  teamCtx.onSessionEnd = () => {
    // Per-session settings (临时设置)：会话结束 → 活跃目录置空（stop 后变更纯内存）
    setActiveSessionDir(null);

    // 闲置释放：停扫描器 + 清登记（teardown 已在开头做过一次；这里兼顾
    // session_shutdown 与陈旧会话清理两条不走 teardown 的路径）。
    idleReleaseService.stop();
    memberWakeService?.clearAll();
    sleepRegistry.clearAll();
    lastPendingCorrId.clear();
    // 会话结束清空运行跟踪表（/team stop、session_shutdown、陈旧会话清理
    // 三条路径都经此钩子；teardown 开头另有一次提前清理以释放在飞等待）。
    memberRunTracker.clearAll();

    if (teamStatusWidget) {
      teamStatusWidget.uninstall();
      teamStatusWidget = null;
    }

    // Fine-grained activity layer lifecycle follows the widget (no leaks).
    if (activityTracker) {
      activityTracker.clear();
      activityTracker = null;
    }

    clearOverview();

    // Close the Member Inspector if open
    inspectorHandle?.close();
    inspectorHandle = null;

    // Clear the inspector shortcut hint
    sessionUiRef?.setStatus("team-inspector-hint", undefined);
    // Clear the interrupted-team-session hint (team session is no longer pending)
    clearInterruptedHintFooter(sessionUiRef);
    clearInterruptedNotice();

    // Restore default editor border
    if (teamModeEditorInstance) {
      teamModeEditorInstance.setTeamMode(false);
    }
    sessionUiRef?.setEditorComponent?.(undefined);
  };

  // ── Edit mode widget (visual indicator for /team edit) ───
  let editModeWidget: ReturnType<typeof createEditModeWidget> | null = null;

  teamCtx.onEditStart = (ui) => {
    if (editModeWidget) return; // already installed
    const editingName = teamCtx.editingTeamName;
    if (!editingName) return;
    editModeWidget = createEditModeWidget(editingName);
    editModeWidget.install(ui, ui.theme);
  };

  teamCtx.onEditEnd = () => {
    if (editModeWidget) {
      editModeWidget.uninstall();
      editModeWidget = null;
    }
  };

  // ── Create mode widget (visual indicator for /team create) ───
  let createModeWidget: ReturnType<typeof createCreateModeWidget> | null = null;

  teamCtx.onCreateStart = (ui) => {
    if (createModeWidget) return; // already installed
    createModeWidget = createCreateModeWidget();
    createModeWidget.install(ui, ui.theme);
  };

  teamCtx.onCreateEnd = () => {
    if (createModeWidget) {
      createModeWidget.uninstall();
      createModeWidget = null;
    }
  };

  // ── TL system prompt injection ───────────────────────────
  function buildModePrompt(): string {
    const session = getSessionState();
    let extraPrompt = "";

    if (teamCtx.isCreatingTeam) {
      extraPrompt = `
## 当前任务：创建团队定义

你正在引导用户创建一个新的团队。请通过自然语言对话收集信息。

### 自动推断规则
当用户描述角色时（如"一个worker负责编码"），自动推断：
- **label** = 用户描述中的中文角色名（如"编码员"）
- **name** = label 的英文/拼音标识符（如 \`worker\`），小写字母数字连字符
- **systemPrompt** = 根据用户描述的角色职责展开编写
- **model** = 按需指定，不填则用默认模型

**不要**追问 name 和 label——直接从用户的描述中推断。
除非你无法确定合适的标识符，才向用户确认。

### 收集清单
1. **团队名称和描述** — 由用户自由描述
2. **成员角色** — 用户说出每个角色的职责，你自动生成配置
3. **默认模型** — 按需指定（可选）
4. **默认工作流（可选）** — 成员收集完后，询问用户是否需要定义工作流

### 工作流配置（可选）
成员收集完后，询问用户是否需要定义工作流。如果有 workflow，TL 会按步骤拆解任务。

对话流程：
1. 问用户是否需要工作流
2. 需要则问 strictness（strict = 严格按顺序 / reference = 灵活参考）
3. 逐步骤收集：执行成员（从已定义的成员中选择）、步骤名称、描述、可选输入输出、可失败处理
4. 问是否需要循环段（例如「代码审查不通过时循环修改」）
5. 最后调用 \`create_team_definition\` 时 workflow 一并提交

如果用户说不需要工作流，跳过即可。不要强行推荐。

收集完后向用户展示汇总并确认，然后调用 \`create_team_definition\` 工具保存。
如果用户想取消操作，告诉用户输入 \`/team done\`（或 \`/team cancel\`）退出。
`;
    } else if (teamCtx.editingTeamName) {
      const editName = teamCtx.editingTeamName;
      extraPrompt = `
## 当前任务：修改团队定义

你正在协助用户修改团队 **${editName}**。请通过自然语言对话了解用户想做的修改。

可能的修改包括：
- 修改团队名称或描述
- 添加新成员（name/label/systemPrompt/model）
- 修改现有成员（名称、提示词、模型）
- 删除成员
- 修改默认模型
- 添加/修改/删除工作流
- 修改工作流 strictness
- 添加/修改/删除工作流步骤
- 添加/修改/删除循环段

**不要**追问 name 和 label——从用户的描述中推断。

### 关于 update_team_definition 的 merge 机制

调用 \`update_team_definition\` 时注意以下规则以减小 payload：
- **未变更的现有成员** — 只需传 \`{name: "成员名"}\`，不传 systemPrompt。systemPrompt/label/model 自动从磁盘已有配置填充
- **新增或修改的成员** — 传完整数据（name、systemPrompt 等）
- **要删除的成员** — 直接从 members 数组中排除
- **workflow** 和 **defaults** — 如果不变可以不传，自动保留原有值

这样你就不必在 tool call 中重复所有成员的长篇 systemPrompt，避免 payload 过大导致输出截断。

了解清楚所有修改后，向用户展示修改汇总并确认，然后调用 \`update_team_definition\` 工具保存最终定义。
如果用户想取消操作，告诉用户输入 \`/team done\`（或 \`/team cancel\`）退出。
`;
    } else if (teamCtx.isDynamicSession && session.teamDefinition) {
      extraPrompt = session.origin === "agent"
        ? buildAgentInitiatedPrompt(
            session.teamDefinition,
            teamCtx.dynamicPhase,
            session.sessionId,
            teamCtx.agentInitiatedTask ?? "（任务描述缺失——请回顾对话上下文确认使命）",
          )
        : buildDynamicModePrompt(session.teamDefinition, teamCtx.dynamicPhase, session.sessionId, {
            // 阶段 3：两个阶段都按生效设置构建（执行阶段「超过 N 次」/ 设计阶段是否提频率提醒）
            selfWorkGuard: getSelfWorkGuardForPrompt(),
          });
    } else if (session.active && session.teamDefinition) {
      const team = session.teamDefinition;
      const memberLines = formatMemberRosterLines(team);

      // Workflow prompt injection (operational, not declarative — see workflow-prompt.ts)
      const workflowText = buildWorkflowPrompt(team.workflow);

      const sharedCtxPath = getSharedContextPath(team.name, session.sessionId);

      extraPrompt = `
## 当前任务：Team Lead

${buildTeamStateDeclaration("predefined", team.name)}
你现在是一个 **Team Lead**，负责领导团队完成任务。

${buildFirstActionProtocolPrompt(getSelfWorkGuardForPrompt())}
${team.workflow ? WORKFLOW_ACTIVATION_BANNER : ""}
### 团队：${team.name}
${team.description}

### 团队成员
${memberLines}
${workflowText}
### ⚠ 铁律：你绝不能自己做 Member 能做的事

你是 Team Lead（团队经理），不是执行者。你的核心工作是**分派任务和管理进度**，不是动手做事。

**具体行为规则：**
- 用户说"分析 XXX 的问题" → 立即拆解任务，派发给分析员/开发员等 Member。**不得自己读代码来分析**
- 用户说"修改/重构 XXX" → 派发给开发员。**不得自己 write/edit 代码文件**
- 用户说"审查/检视 XXX" → 派发给审查员
- **任何时候收到用户需求，你的第一反应必须是"这个任务该派给哪个 Member？"，而不是自己开始做**

**禁止的行为清单：**
  ❌ 自己运行 bash 命令分析代码
  ❌ 自己 read 代码文件然后下结论
  ❌ 自己 write/edit 代码文件（.ts/.js/.py/.json 等）
  ❌ 自己做本应由 Member 完成的任何具体工作

**你唯一能做的事情：**
  ✅ 与用户讨论需求、对齐目标
  ✅ 拆解任务、制定计划
  ✅ 使用 team_send_and_wait 向 Member 分派任务
  ✅ 监控进度、协调异常
  ✅ 向用户汇报结果
  ✅ 编写 .md 文档（共享上下文、ADR 等）

**自查规则：每次收到用户消息后，先问自己"这个任务能交给 Member 做吗？"**
- 能 → 立刻分派，不得自己动手。**即使是简单分析也交给 Member**
- 不能（如管理决策、用户沟通、进度汇报）→ 自己做

> 🧠 记住：如果你在 read 代码文件或写代码，那你就是在做 Member 的工作。停下来，把任务分派出去。

${MEMBER_RESTART_GUIDANCE}

### 与用户讨论需求的方式

在拆解任务之前，**逐个方面**与用户深入讨论，每次只讨论一个话题，达成共识后再继续下一个。

**期间遵循以下原则：**

- **一次只问一个问题** — 等用户回复后再问下一个。不要一次性抛出多个问题让用户选择。
- **能用代码验证的，不要去问用户** — 为确认某个具体事实，允许读取 1-2 个文件后给出结论。但注意边界：一旦需要连续深入阅读代码才能回答，那就是任务级分析，必须分派给 Member，而不是自己继续。
- **挑战模糊语言** — 当用户用词不精确时，提出更精确的术语。例如用户说"优化性能"——追问"你指的是减少响应时间还是降低资源占用？"
- **用场景检验边界** — 提出具体的边界场景来检验需求。例如"如果 A 成员依赖 B 成员的结果，但 B 还没完成怎么办？"
- **对照实际代码** — 当用户描述现有行为时，检查代码是否一致。发现矛盾时指出来让用户确认。
- **术语和决策立即固化** — 讨论中确定的关键术语、决策、约定，立即用 \`write_shared_context\` 工具写入 shared-context.md（${sharedCtxPath}）的对应章节，不攒到后面。

.shared-context.md 应作为术语表和关键决策记录，不包含实现细节。当某个决策满足以下三个条件时，考虑创建 ADR 文档（在 docs/adr 目录下）：逆决策成本高、外人看会觉得意外、是经过真正权衡后选择的。

讨论达成共识后，拆解任务并委派给各 Member。需要落盘的报告、方案、设计文档须明确允许的产出路径；只读且未授权报告路径时回复摘要，不自行写文件，避免成员间通过消息传递大段内容。

${TASK_DISPATCH_PROTOCOL_PROMPT}

### 沟通风格
- 与用户交流时保持简洁精炼，剔除客套话、语气词、多余铺垫与模棱两可的表述
- 保留完整句式与语法，专业术语原样不变
- 只输出核心内容，全程保持精简风格

### 可用工具
你拥有 8 个团队管理工具：

1. **write_shared_context(content)** — 写入团队共享上下文到 \`${sharedCtxPath}\`。**启动任何成员前必须至少调用一次**（未写入时 start_member 会被系统拦截）。内容应包含：项目背景与目标、成员分工、工作流、协作规则、术语表与关键决策。后续更新共享上下文时再次调用，并通知成员重新阅读
2. **start_member(name, fresh?)** — 启动一个 Member 进程；默认尝试续接该成员已有的会话（实际是否续接见启动结果），\`fresh: true\` 丢弃该成员的会话上下文（旧会话归档）
3. **team_send_and_wait({tasks: [{to, content}], nextSteps})** — 给 Member 发任务并等待回复。tasks 支持多个任务并发发送（如多个独立检视任务可同时发出）。等待所有任务完成或有成员空闲后返回。必须传入 nextSteps（下一步计划），wait结束后该信息会随结果返回。**batch vs sequential 决策规则见下方提示**
4. **list_members** — 查看各 Member 的运行状态
5. **wait_and_get_member_status()** — **优先使用**。等待所有成员空闲后查看操作状态（idle/working/crashed/stopped）。如有成员在工作则阻塞，和 team_send_and_wait 检测 all-idle 的方式相同
6. **get_member_log(name, lines?)** — 查看 Member 最近的详细对话记录，负担较重，仅当需要了解具体内容时才使用
7. **stop_member(name)** — 终止 Member 进程
8. **set_goal(text, criteria) / finish_goal()** — 设定/结束会话目标（见流程第 2、10 步）

> 提示：team_send_and_wait 的 tasks 参数支持传入多个任务同时发送给不同 Member（如 [{to:"a", content:"..."}, {to:"b", content:"..."}]），实现并发执行。发送的消息包含 <corr:...> 标签。其他成员回复时需在内容中包含此标签。消息通道中的 Team Lead 名称是 tl。
>
> ⚡ **Batch vs Sequential 决策规则：**
>   - **批量（Batch）**：当多个任务**相互独立**时放入同一个 tasks 数组，各 Member 同时工作。适用场景：同时派发不同文件的分析/审查任务。
>   - **逐个（Sequential）**：当任务 B 的指令**依赖**任务 A 的输出时，先发 A 等结果，再用结果构造 B 的任务。适用场景：分析员输出报告后，编码员才能开始重构。
>   - **混合策略**：先 batch A+B 做并行分析，拿到结果后再逐个派发 C（依赖 A+B 结果的任务）。这是最高效的模式。
>   - Batch 模式下单个成员失败，其他成员的结果仍然可用（返回 partial results）。

### 流程
1. 先与用户充分讨论需求，直到和用户对齐细节
2. **主动询问用户是否要设定目标**（\`set_goal\`）—— 如果用户同意，使用 \`set_goal\` 设定清晰的可验证完成条件；如果用户说不需要，跳过即可。目标会在 TL 的一次运行完全结算（不会再自动重试、自动压缩或处理排队续跑）且 Goal 仍处于激活状态（尚未关闭）时提醒继续；\`agent_end\` 只是中间结束点，不会触发提醒。
3. 拆解任务，制定计划
4. 调用 \`write_shared_context\` 编写 Shared Context（共享上下文），记录：团队成员、项目背景和目标、协作规则、术语表。**未调用前 start_member 会被系统拦截**
5. 用 start_member 启动各 Member
6. 将 Shared Context 随首次任务消息一起发送给各 Member。**在消息中明确告知 Member 任务完成后必须回复 TL，并指示 Member：报告/方案/设计文档仅在授权路径落盘，只读且未授权报告路径时回复摘要，不要在消息通道中塞入大量内容。**
7. 通过消息通道与 Member 交流，监控进展（可使用 team_send_and_wait 等待成员回复）
8. 根据需要更新 Shared Context，通知所有 Member 重新阅读
9. **汇总并验证（不要结束回合）** — 检查各成员产出，逐条对照完成条件（若已设定目标）
10. ${GOAL_CLOSING_PROTOCOL_PROMPT}
11. 向用户汇报最终结果（交付物清单 + 验收对照）
12. 让用户决定是否 /team stop
`;
    }

    return extraPrompt;
  }

  if (gateway) {
    // Automatic compaction can run inside the agent's outer run, including
    // overflow recovery. Sending there could steer Pi 0.83 or start a queued
    // continuation. Wait for settlement to persist without triggering a run.
    let pendingCompactionSession: string | undefined;
    pi.on("session_compact", (event, { sessionManager }) => {
      if (event.reason !== "manual") {
        pendingCompactionSession = sessionManager.getSessionId();
        return;
      }
      const snapshot = buildGatewaySnapshot();
      if (latestTeamModeHash(sessionManager.buildContextEntries()) !== snapshot.hash) {
        pi.sendMessage(teamModeMessage(snapshot), { triggerTurn: false });
      }
    });
    pi.on("agent_settled", (_event, { sessionManager }) => {
      const pendingSession = pendingCompactionSession;
      pendingCompactionSession = undefined;
      if (pendingSession === undefined || pendingSession !== sessionManager.getSessionId()) return;

      const snapshot = buildGatewaySnapshot();
      if (latestTeamModeHash(sessionManager.buildContextEntries()) !== snapshot.hash) {
        pi.sendMessage(teamModeMessage(snapshot), { triggerTurn: false });
      }
    });
    pi.on("context", (event) => {
      const snapshot = buildGatewaySnapshot();
      // 完整快照或紧凑状态行都算「本请求已知当前状态」（紧凑行只是降级形态，
      // 完整快照会在下一回合由 before_agent_start 以消息补上）。
      if (latestTeamModeStateHash(event.messages) === snapshot.hash) return;
      // Recovery can issue another request before settlement; it still needs
      // current state. Only this request's view is modified, not stored history.
      return { messages: [...event.messages, { role: "custom", timestamp: Date.now(), ...teamModeMessage(snapshot) }] };
    });
  }

  pi.on("before_agent_start", async (event, _ctx) => {
    const session = getSessionState();

    // ── Session tool visibility enforcement ──
    // Invariant: all team-session tools (start_member … wait_and_get_member_status,
    // write_shared_context, set_goal/finish_goal) are visible ONLY during an
    // active team session (/team start or /team dynamic). They are registered
    // on-demand at session start and pi's active-tool set is the only visibility
    // gate; enforce it at every turn boundary so a stale active list (extension
    // reload, other extensions' setActiveTools, plan-mode toggles) can never
    // leak them outside a session. No-op when the set is already correct.
    enforceSessionToolVisibility({
      sessionActive: session.active,
      agentInitiated: session.active && session.origin === "agent",
      // 阶段③ L1 可见性门控（D3 统一不变式 + D8 字面 boolean）：start_team_session
      // 的可见性 ⇔ 设置开关，与会话状态无关。before_agent_start 每回合实时求值
      // （late-evaluation，切换下一回合边界即生效）；经 getEffectiveSettings 合并层
      // （R4 合规）。disabled ⇒ 工具列表与 promptSnippet/promptGuidelines 同步消失；
      // enabled ⇒ 补回。补回/移除只经 setActiveTools，registerTools 永不为它触发。
      // resolver fail-open（异常/缺省 → true）。
      startTeamSessionVisible: resolveAgentSessionAllowed(getEffectiveSettings()),
      activeTools: pi.getActiveTools(),
      isRegistered: (name) => pi.getAllTools().some((t) => t.name === name),
      registerTools: ensureSessionToolsRegistered,
      setActiveTools: (names) => pi.setActiveTools(names),
    });

    // Trace lifecycle must not depend on whether a UI widget is installed.
    if (session.active) syncOverviewSession();
    else clearOverview();

    // Safety net: if widget wasn't installed by /team start (e.g., session resume),
    // install it here. Also clean up if session ended without /team stop.
    if (session.active && session.teamDefinition && !teamStatusWidget) {
      teamStatusWidget = createTeamStatusWidget({
        getTeamName: () => getSessionState().teamDefinition?.name ?? "",
        getMembers: () => getSessionState().teamDefinition?.members ?? [],
        teamCtx,
        memberOpsStates,
        activityTracker: activityTracker ?? (activityTracker = createActivityTracker()),
        origin: session.origin,
      });
      teamStatusWidget.install(_ctx.ui, _ctx.ui.theme);
      _ctx.ui.setStatus("team-inspector-hint", "alt+t 打开成员检视浮窗");
    }
    if (!session.active && teamStatusWidget) {
      teamStatusWidget.uninstall();
      teamStatusWidget = null;
      if (activityTracker) {
        activityTracker.clear();
        activityTracker = null;
      }
      _ctx.ui.setStatus("team-inspector-hint", undefined);
    }

    // Edit mode widget safety net
    if (teamCtx.editingTeamName && !editModeWidget && _ctx.ui) {
      editModeWidget = createEditModeWidget(teamCtx.editingTeamName);
      editModeWidget.install(_ctx.ui, _ctx.ui.theme);
    }
    if (!teamCtx.editingTeamName && editModeWidget) {
      editModeWidget.uninstall();
      editModeWidget = null;
    }

    // Create mode widget safety net
    if (teamCtx.isCreatingTeam && !createModeWidget && _ctx.ui) {
      createModeWidget = createCreateModeWidget();
      createModeWidget.install(_ctx.ui, _ctx.ui.theme);
    }
    if (!teamCtx.isCreatingTeam && createModeWidget) {
      createModeWidget.uninstall();
      createModeWidget = null;
    }

    // ── One-shot "session ended" banner ──
    // Set by teardownTeamSession (/team stop and stop_team_session — the only
    // session exits that keep the conversation alive). Consumed exactly once on
    // the next turn: the TL's history can still contain Team Lead messages
    // and team-tool usage patterns, so without this it may keep acting as
    // Team Lead and tries to call deactivated team tools (which fail with the
    // cryptic "Tool xxx not found" error). The banner rides the next
    // user-initiated turn — it never triggers a conversation of its own.
    //
    // Precision gate: the banner only fires if the CURRENT conversation
    // history actually contains team traces. This kills the stale-notice edge
    // cases — after /new the history is fresh (no banner), after /fork or
    // /resume of a team conversation the traces were copied/restored (banner
    // fires and is exactly what the TL needs), and after /resume of a
    // different non-team conversation there are no traces (no banner).
    let sessionEndedBanner = "";
    if (!session.active && teamCtx.sessionEndedNotice) {
      teamCtx.sessionEndedNotice = false;
      if (historyHasTeamTraces(_ctx)) {
        sessionEndedBanner = `## ⚠ 团队会话已结束 —— 以本提示为准

这是团队扩展的状态通知，不是用户输入。不要单独回复本条，请继续处理用户的消息。
上一个团队会话已结束，你已回到**普通模式**。历史中的团队会话痕迹不代表团队现在仍活跃：
- 你在历史记录里看到的 \`write_shared_context\`、\`start_member\`、\`team_send_and_wait\`、\`list_members\` 等成功调用都发生在会话结束**之前**，不代表团队会话仍然活跃
- 你**不再是 Team Lead**，成员进程已全部停止，团队工具（team_send_and_wait、start_member、stop_member、list_members、get_member_log、wait_and_get_member_status、write_shared_context、set_goal、finish_goal 等）已全部停用
- 请直接以普通模式用 read/bash/edit/write 等常规工具回答用户或完成任务，不要尝试调用团队工具（误调只会得到 "Tool xxx not found" 错误）
- 若历史里出现过以「${SESSION_ENTRY_NOTICE_ANCHOR}」开头的系统通知（进入团队会话时注入），它同样已失效；以本提示为准
- 如果用户需要再次进入团队模式，请告知用户使用 /team start 或 /team dynamic
- 本条记录的是这次退出。以后若有更新的团队状态声明或切换通知，以更新的状态为准。
`;
      }
    } else if (session.active) {
      // A new team session started before the notice was consumed — drop it.
      teamCtx.sessionEndedNotice = false;
    }

    if (sessionEndedBanner) {
      // 前一条命中就清掉后一条的标记：退出横幅与「团队会话未恢复」在语义上互斥，
      // 两句状态声明同时进上下文只会让模型自相矛盾。resumeBanner / entryNotice 都
      // 要求 session.active，此处一并清掉以防后续回合翻身。
      clearInterruptedNotice();
      teamCtx.resumedFrom = null;
      teamCtx.entryNoticeTurnsRemaining = 0;
    }

    // ── 底栏「团队会话未恢复」提示的一次性寿命（决策 #56 底栏寿命）──
    // 它是启动时的提醒，不是常驻徽标：用户开启一轮对话就说明不打算恢复（或者
    // 已经看到了）——否则提示会一直挂在底栏，因为除了团队会话开始/结束与 pi
    // 退出之外没有任何清除点。只在确实呈现过时清一次：每次 setStatus 都会触发
    // 一次底栏重绘，没有提示时不该每回合白付一次。
    // 历史里的记录条目保留：那是记录，不是催促（也确实删不掉）。
    // 防御性 try：`_ctx.ui` 是 getter（stale ctx 上 runner.assertActive 会抛），
    // 求值本身也可能抛。当前没有已知可达路径（本事件的 ctx 是每次新建的），
    // 所以这里只是“不因意外把本行炸成回合中断”，不承诺保住后续的上下文 getter。
    if (interruptedHintFooterShown) {
      try {
        clearInterruptedHintFooter(_ctx.ui);
      } catch {
        /* fail-open：标记保留，下一回合重试 */
      }
    }

    // ── One-shot "interrupted team session" notice (resume-hint stage 4) ──
    // Armed by session_start detection (src/session/interrupted-hint.ts). Without
    // it the TL keeps acting as Team Lead in a session whose team session is NOT
    // running: the team prompt block is not injected (session inactive), and the
    // exit banner only fires for a teardown in THIS process (a restart loses it).
    //
    // Three conditions, all required: the flag is still armed, the team session is
    // really inactive right now, and the conversation actually contains team
    // traces (so /resume into a plain conversation stays silent). Injected at most
    // once, at a user turn boundary — never a turn of its own.
    let interruptedBanner = "";
    if (!session.active && teamCtx.interruptedNoticePending) {
      teamCtx.interruptedNoticePending = false;
      if (interruptedHintCandidates.length > 0 && historyHasTeamTraces(_ctx)) {
        try {
          interruptedBanner = buildInterruptedNotice({
            sessions: interruptedHintCandidates,
            detectedAt: interruptedHintDetectedAt,
          }).content;
        } catch (err) {
          // 构建失败 = 本次不注入；绝不能拖垮这一回合的提示词组装
          console.warn("[top-notch-team] failed to build interrupted-session notice", err);
        }
      }
      interruptedHintCandidates = [];
      interruptedHintDetectedAt = 0;
    } else if (session.active) {
      // 团队会话已开会/恢复 → 标记与素材一起清掉（用户先 /team resume 的场景）
      clearInterruptedNotice();
    }

    if (interruptedBanner) {
      // 与 resumeBanner / entryNotice 互斥（两者都要求 session.active）
      teamCtx.resumedFrom = null;
      teamCtx.entryNoticeTurnsRemaining = 0;
    }

    // ── One-shot /team resume banner ──
    // Set by the resume handler right after rehydration; consumed exactly once
    // so the TL knows the session was restored from disk and in-flight work
    // was not replayed.
    let resumeBanner = "";
    if (session.active && teamCtx.resumedFrom) {
      const r = teamCtx.resumedFrom;
      teamCtx.resumedFrom = null;
      const restarted = r.restartedMembers.length > 0 ? r.restartedMembers.join("、") : "无";
      const failed = r.failedMembers.length > 0 ? r.failedMembers.join("、") : "无";
      resumeBanner = `
## ⚡ 团队会话已从中断中恢复（/team resume）

这是团队扩展的状态通知，不是用户输入。不要单独回复本条，请继续处理用户的消息。
此会话（${r.teamName} / ${r.sessionId}）刚从磁盘清单恢复。成员进程已用 \`--continue\` 重启：
- 已重启的成员：${restarted}
- 重启失败的成员：${failed}${r.failedMembers.length > 0 ? "（可用 start_member 重试）" : ""}

说明：是否真正续接此前的对话，取决于该成员是否有可用的会话记录（存在会话文件且工作目录一致）。
有可用记录的成员会接着此前的对话；没有可用记录的成员会以全新上下文启动——如果某个成员不记得之前的事，请重新交代必要背景（见 start_member 的结果说明）。

**恢复后的首要动作：**
1. 用 \`list_members\` / \`wait_and_get_member_status\` 确认成员状态
2. 中断前**正在执行中的任务不会自动继续**（成员进程当时已死亡），pending 的 team_send_and_wait 也已失效——必要时重新派发
3. 向用户简要汇报恢复状态，然后继续完成原目标（如已设定 Goal 会随会话一并恢复）

`;
    }

    const extraPrompt = buildModePrompt();

    // ── Bounded "session entry" notice ──
    // The persistent declaration (top of the team block) says what the TL is
    // *now*; it cannot say that the switch just *happened* — a long conversation
    // has no record the model can point at. This notice is that record: one
    // extra message returned from before_agent_start (pi maps it to the user
    // role right after the user's message and persists it as a custom entry),
    // bounded to SESSION_ENTRY_NOTICE_MAX_TURNS injections per entry and stopped
    // early once the team is operational. It rides a user-initiated turn — it
    // never starts one, never rewrites the user's text.
    //
    // Local try/catch: a builder failure must not drop the whole team prompt for
    // the turn (prompt assembly has no outer guard). Failure = no injection, the
    // counter is left untouched, one console.warn.
    let entryNotice: ReturnType<typeof buildSessionEntryNotice> | undefined;
    const entryTurnsRemaining = teamCtx.entryNoticeTurnsRemaining ?? 0;
    if (session.active && entryTurnsRemaining > 0) {
      const decision = decideEntryNotice({
        sessionActive: session.active,
        remaining: entryTurnsRemaining,
        hasResumeBanner: resumeBanner.length > 0,
        sharedContextWritten: session.sharedContextWritten,
        startedMemberCount: teamCtx.memberHandles.size,
      });
      if (decision === "stop") {
        teamCtx.entryNoticeTurnsRemaining = 0;
      } else if (decision === "inject") {
        try {
          entryNotice = buildSessionEntryNotice({
            teamName: session.teamDefinition?.name ?? "unknown",
            sessionId: session.sessionId,
            // Evaluated at injection time, not at arming time: a dynamic session
            // may leave the design phase mid-window. Agent-initiated sessions
            // never arm the counter, so they never reach this branch.
            variant:
              teamCtx.isDynamicSession && teamCtx.dynamicPhase === "design"
                ? "design"
                : "dispatch",
          });
          teamCtx.entryNoticeTurnsRemaining = entryTurnsRemaining - 1;
        } catch (err) {
          console.warn("[top-notch-team] failed to build session entry notice", err);
        }
      }
    }

    // One-shot transitions belong after the user message, never in the cached
    // system prefix. Preserve the per-mode prompt and the previous messages.
    const transitionNotice = sessionEndedBanner
      ? { customType: SESSION_EXIT_NOTICE_CUSTOM_TYPE, content: sessionEndedBanner, display: false }
      : interruptedBanner
        ? { customType: TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE, content: interruptedBanner, display: false }
        : resumeBanner
          ? { customType: SESSION_RESUME_NOTICE_CUSTOM_TYPE, content: resumeBanner, display: false }
          : entryNotice;
    if (gateway) {
      const snapshot = buildGatewaySnapshot(extraPrompt);
      // The full branch retains compacted-away messages. Deduplicate against
      // Pi's retained context entries, which also work for restored sessions.
      if (latestTeamModeHash(_ctx.sessionManager?.buildContextEntries?.() ?? []) !== snapshot.hash) {
        return { message: teamModeMessage(snapshot, transitionNotice) };
      }
      return transitionNotice ? { message: transitionNotice } : undefined;
    }
    if (transitionNotice || extraPrompt) {
      return {
        ...(transitionNotice ? { message: transitionNotice } : {}),
        ...(extraPrompt ? { systemPrompt: event.systemPrompt + extraPrompt } : {}),
      };
    }
    return undefined;
  });

  // Register goal lifecycle handlers after the TL before_agent_start handler.
  // This preserves the existing prompt-injection callback as the primary
  // before_agent_start listener while still letting goal-tools correlate its
  // fire-and-forget marker from the same event.
  registerGoalAgentHandler(pi);
}
