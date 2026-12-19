import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { MemberOperationalState, TeamContext } from "../session/context";
import {
  endSession,
  getSessionState,
} from "../session/state";
import {
  clearSessionSettingsMemory,
  reconcileSessionSettings,
} from "../settings/session-settings";
import {
  resetManifestRuntimeContext,
  setManifestPiSessionId,
} from "../session/manifest";
import {
  maybeShowInterruptedHint,
  listTeamDirsUnderSessions,
  isPidAlive,
  TEAM_RESUME_HINT_STATUS_KEY,
  type HintCandidate,
} from "../session/interrupted-hint";
import { readManifestFile } from "../session/manifest";
import { getRootDir } from "../config";
import { toSessionUI } from "../session/session-ui";
import type { SessionUI } from "../session/context";
import { scheduleCloudDetection, type DetectOptions } from "../sync/detect";
import { STOP_TEAM_SESSION_TOOL_NAME } from "../tools/agent-session-tool-names";
import { SET_TEAM_NAME_TOOL_NAME } from "../tools/team-name-tool-names";

export interface SessionLifecycleDeps {
  pi: ExtensionAPI;
  teamCtx: TeamContext;
  memberOpsStates: Map<string, MemberOperationalState>;
  clearInterruptedHintFooter(): void;
  clearInterruptedNotice(): void;
  clearOverview(): void;
  clearRunTracker(): void;
  resetGoal(): void;
  setTlCurrentModel(model: string | undefined): void;
  setTlThinkingLevel(level: string | undefined): void;
  setTlModelRegistry(registry: ModelRegistry | undefined): void;
  setSessionUiRef(ui: SessionUI | null): void;
  setUiNotify(notify: ((msg: string, type?: "info" | "warning" | "error") => void) | null): void;
  registerTeamEditor(ui: SessionUI): void;
  getCloudDetectOptions(): DetectOptions | undefined;
  setInterruptedHintFooterShown(shown: boolean): void;
  setInterruptedNoticeData(candidates: readonly HintCandidate[], detectedAt: number): void;
}

export interface SessionLifecycleHandlers {
  onAgentSettled: (event: unknown, ctx: ExtensionContext) => Promise<void>;
  onSessionShutdown: () => void;
  onSessionStart: (event: unknown, ctx: ExtensionContext) => void;
}

/**
 * 会话生命周期处理器（阶段 6 从 index.ts 拆出）：agent_settled 状态提示、
 * session_shutdown 清理、session_start 初始化。pi.on 注册顺序与闭包共享状态
 * 仍由 index 组合根持有，处理器通过依赖回写。
 */
export function createSessionLifecycleHandlers(
  deps: SessionLifecycleDeps
): SessionLifecycleHandlers {
  const { pi, teamCtx, memberOpsStates } = deps;

  const stopAndResetTeamSession = (): void => {
    teamCtx.processManager?.stopAll().catch(() => {});
    endSession();
    deps.resetGoal();
    if (teamCtx.onSessionEnd) {
      teamCtx.onSessionEnd();
    }
    teamCtx.onEditEnd?.();
    teamCtx.onCreateEnd?.();

    const active = pi.getActiveTools();
    const toRemove = new Set([
      ...teamCtx.tlToolNames,
      "add_dynamic_member",
      SET_TEAM_NAME_TOOL_NAME,
      "create_team_definition",
      "update_team_definition",
      STOP_TEAM_SESSION_TOOL_NAME,
    ]);
    pi.setActiveTools(active.filter((t: string) => !toRemove.has(t)));

    teamCtx.isDynamicSession = false;
    teamCtx.dynamicPhase = "design";
    teamCtx.agentInitiatedTask = null;
    teamCtx.resumedFrom = null;
    resetManifestRuntimeContext();
  };

  const onAgentSettled: SessionLifecycleHandlers["onAgentSettled"] = async (_event, ctx) => {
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
  };

  const onSessionShutdown: SessionLifecycleHandlers["onSessionShutdown"] = () => {
    // 中断团队会话提示：无团队会话时底栏也可能存在（正是「未恢复」场景），
    // 所以清理必须无条件执行、不得包进下方 if (_session.active) 团队会话条件内。
    deps.clearInterruptedHintFooter();
    // 模型侧一次性提示同样失效（进程退出后由下次启动重新检测）
    deps.clearInterruptedNotice();

    // Per-session settings (临时设置) 补充失效通道：无条件清内存（不清快照，快照
    // 保留供 /team resume）。必须无条件执行——不得包进下方 if (_session.active)
    // 团队会话条件内（无团队会话时同样要清，防止跨 /new 泄漏）。
    clearSessionSettingsMemory();
    deps.clearOverview();
    deps.clearRunTracker();
    const session = getSessionState();
    if (session.active) {
      stopAndResetTeamSession();
    }
  };

  const onSessionStart: SessionLifecycleHandlers["onSessionStart"] = (event, ctx) => {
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
    deps.setTlCurrentModel(ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    // Track TL thinking level (ExtensionContext 顶层字段；getThinkingLevel() 仅
    // 命令 ctx 可用，不作设计依赖——仅此处快照即覆盖「启动后未切级别」绝大多数场景)
    deps.setTlThinkingLevel(ctx.thinkingLevel);
    // Cache the model registry for member thinking-level support lookups
    deps.setTlModelRegistry(ctx.modelRegistry);

    const reason = (event as { reason?: string } | undefined)?.reason;
    // A brand-new conversation (/new) has no team history — a pending
    // session-ended notice would be pure noise there, so drop it. /fork and
    // /resume COPY/RESTORE the history (which may contain team traces where
    // the banner is helpful), so they leave the flag alone — the content
    // check at consumption time decides. (The flag is only ever set by
    // teardownTeamSession; startup sessions never have it.)
    if (reason === "new") {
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
        stopAndResetTeamSession();
        // Second entry point for the same invariant: fresh session detected →
        // drop any armed entry notice with the rest of the stale state.
        teamCtx.entryNoticeTurnsRemaining = 0;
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
        reason,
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
            deps.setInterruptedHintFooterShown(false);
            return;
          }
          deps.setInterruptedHintFooterShown(true);
          ctx.ui.setStatus(TEAM_RESUME_HINT_STATUS_KEY, text);
        },
        appendEntry: (customType, data) => pi.appendEntry(customType, data),
        // 阶段 4：同一份检测结果顺带武装/清除模型侧一次性提示
        onDetected: (candidates, detectedAt) => {
          teamCtx.interruptedNoticePending = candidates.length > 0;
          deps.setInterruptedNoticeData(candidates, detectedAt);
        },
      });
    } catch {
      // fail-open：提示是辅助信息，绝不能阻断启动
    }

    // Part 2: Register autocomplete + editor component
    // Store UI ref for session end cleanup
    deps.setSessionUiRef(toSessionUI(ctx.ui));
    // Capture ctx.ui.notify for UI-only route notifications
    deps.setUiNotify(ctx.ui.notify);

    // Note: addAutocompleteProvider intentionally NOT registered here.
    // Command argument completion (subcommands + team names) is handled by
    // getArgumentCompletions in team.ts → CombinedAutocompleteProvider in pi's TUI.
    // A separate addAutocompleteProvider wrapper would intercept the TUI's built-in
    // command autocomplete and could cause empty candidate lists.

    // Register team mode editor factory (border color change)
    deps.registerTeamEditor(toSessionUI(ctx.ui));

    // Part 3: 云同步启动提醒（阶段 3，方案 §7.E）
    // 成员进程在上方的 TEAM_ROLE 早退已结构性排除（所有 handler 都不注册）；
    // 此处同步返回，检测在 detect.ts 的游离 promise 中（自捕获 + 硬超时），
    // 不阻塞会话初始化。进程级一次：/new、/fork、/resume 不重复，reload 跳过。
    scheduleCloudDetection(
      {
        mode: ctx.mode,
        hasUI: ctx.hasUI,
        reason,
        notify: (text, level) => ctx.ui.notify(text, level),
      },
      deps.getCloudDetectOptions()
    );
  };

  return { onAgentSettled, onSessionShutdown, onSessionStart };
}
