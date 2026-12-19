import { memberSessionDir } from "../session/paths";
import { unrefTimer } from "../shared/timers";
import { errorMessage } from "../shared/errors";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessManager } from "../process/manager";
import type { MemberProcessHandle, MemberProcessConfig } from "../process/member-process";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { MessageQueue } from "../channel/message-queue";
import type { TeamMessage } from "../channel/types";
import type { AutoCompactRuntime } from "../channel/auto-compact";
import type { TlWaitGate } from "../channel/tl-wait-gate";
import type { QuiescenceSignal } from "../channel/quiescence-gate";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import type { TeamSettings } from "../settings/settings";
import { resolveWaitTimeoutMinutes } from "../settings/resolve-wait-timeout";
import type { MemberOperationalState } from "../session/context";
import { getSessionState } from "../session/state";
import { syncActiveManifest } from "../session/manifest";
import { detectDuplicateStart } from "../process/duplicate-start";
import { isHandleDefinitelyNotRunning } from "../channel/event-handler";
import type { MemberDisposition, WakeOutcome } from "../process/member-sleep";
import {
  archiveMemberSessionFiles as archiveMemberSessionFilesImpl,
  listMemberSessionFiles,
  probeResumedSession,
  type ArchiveResult,
  type MemberSessionFile,
  type ResumedSessionProbe,
} from "../process/member-session";
import { getRootDir } from "../config";
import { createMemberProcess } from "../process/member-process";
import { spawn } from "node:child_process";
import { TASK_DISPATCH_GUIDELINES } from "../prompts/task-dispatch-protocol";

export {
  RESULT_INLINE_BYTE_BUDGET,
  clipTextToBytes,
  truncateReplyPart,
} from "./reply-budget";
import {
  WAIT_TIMEOUT_ADVICE,
  resolveWaitIdleDeadlineMs,
  waitForAllMembersStopped,
  waitWithAllIdleCheck,
  generateCorrId,
  type PendingTask,
  type SendAndWaitCtx,
  type WaitForAllIdleResult,
} from "./send-and-wait";

export {
  WAIT_IDLE_CHECK_INTERVAL_MS,
  WAIT_IDLE_REQUIRED_CONSECUTIVE,
  WAIT_TIMEOUT_ADVICE,
  describeUnrepliedReason,
  resolveWaitIdleDeadlineMs,
  waitForAllIdle,
  type WaitForAllIdleResult,
} from "./send-and-wait";
import {
  dedupeExplicitTargets,
  parseTasks,
  prepareTeamSendAndWaitArgs,
  TRUNCATION_CONTENT_THRESHOLD,
} from "./task-args";

export { prepareTeamSendAndWaitArgs, TRUNCATION_CONTENT_THRESHOLD } from "./task-args";

import {
  describePeerMessagingSpawnAnnotation,
  describeSpawnThinkingAnnotation,
  formatDuplicateStartText,
  formatStartSessionAnnotation,
  normalizeFreshParam,
  startSessionDetails,
  tempSourceAnnotation,
  type StartSessionFacts,
} from "./start-annotations";

export {
  describePeerMessagingSpawnAnnotation,
  describeSpawnThinkingAnnotation,
  formatDuplicateStartText,
  formatStartSessionAnnotation,
  normalizeFreshParam,
  startSessionDetails,
  type StartSessionFacts,
} from "./start-annotations";

/**
 * 成员会话目录（与 `buildMemberConfig` 同一布局：
 * `sessions/<团队>[/<sessionId>]/<成员>`）。`stop_member` 的提示要判断「该成员确
 * 有历史」，但 `buildMemberConfig` 会建目录/写共享上下文 stub——停止路径上只算路径。
 */
export function resolveMemberSessionDir(memberName: string): string | undefined {
  const session = getSessionState();
  const team = session.teamDefinition;
  if (!session.active || !team) return undefined;
  return memberSessionDir(getRootDir(), team.name, session.sessionId, memberName);
}

// ── Type aliases ───────────────────────────────────────────

type CreateMemberFn = (config: MemberProcessConfig) => MemberProcessHandle;
type BuildConfigFn = (
  memberName: string,
  options?: { fresh?: boolean }
) => MemberProcessConfig | null;
/** 归档实现（阶段 2）：同步、不抛错（失败只进 result.failed）。 */
type ArchiveMemberSessionFn = (params: {
  sessionDir: string;
  memberName: string;
  files?: MemberSessionFile[];
  now?: Date;
}) => ArchiveResult;
type GetMemberLogFn = (memberName: string, maxLines: number, maxContentLength?: number) => Promise<string>;
// ── TlToolsDeps ────────────────────────────────────────────

export interface TlToolsDeps {
  pi: ExtensionAPI;
  manager: ProcessManager;
  responseWaiter: ResponseWaiter;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  messageQueue: MessageQueue;
  createMember?: CreateMemberFn | undefined;
  buildMemberConfig?: BuildConfigFn | undefined;
  getMemberLog?: GetMemberLogFn | undefined;
  /** Called after a member is successfully started (for dynamic mode phase transitions). */
  onDynamicPhaseTransition?: (() => void) | undefined;
  /**
   * Resolve the effective Auto-Compaction config (per call, so /team setting
   * changes take effect immediately). Absent = feature disabled.
   */
  getAutoCompact?: (() => ResolvedAutoCompact) | undefined;
  /**
   * Resolve global team settings (per call, so /team setting changes take
   * effect immediately). Powers the unified wait budget (`waitTimeoutMinutes`)
   * shared by the all-idle deadline and the batch barrier. Absent = default.
   */
  getSettings?: (() => TeamSettings) | undefined;
  /**
   * TL's current thinking level snapshot (P2 follow 附注用)。
   * Absent = TL 级别未知（follow 附注显示「未知，保持默认」）。
   */
  getTlThinkingLevel?: (() => string | undefined) | undefined;
  /** Resolve a member's process handle by name (batch barrier compact RPC). */
  getHandle?: ((name: string) => MemberProcessHandle | undefined) | undefined;
  /**
   * 事件驱动的「已停」信号（阶段 2，来自 member-run-tracker）。注入后等待门控
   * 由「4 次 × 3 秒轮询」切换为「立即判定 + 订阅翻转 + 1 秒兜底复查」；
   * Absent = 旧轮询路径（既有测试与兜底行为逐字节不变）。
   */
  quiescence?: QuiescenceSignal | undefined;
  /**
   * 取用未回复成员的待发代回复文本（阶段 2）。返回 null = 该成员没有待发
   * 回复（绝不凭空造回答）；非 null 即视为该成员的最终答复并取消其定时器。
   */
  flushAutoReply?: ((name: string) => string | null) | undefined;
  /**
   * 归档实现（阶段 2）：默认 member-session 的同步实现。注入点仅用于测试断言
   * 「未被调用」——生产不必传。
   */
  archiveMemberSessionFiles?: ArchiveMemberSessionFn | undefined;
  /**
   * Shared auto-compaction runtime (from createMessageChannel). The batch
   * barrier and the inline dispatch path share one pending/flush mechanism.
   * Absent = the batch barrier is disabled (legacy path).
   */
  autoCompact?: AutoCompactRuntime | undefined;
  /**
   * TL wait gate (S3, from createMessageChannel): buffers member→TL messages
   * during the wait so they can be steer-delivered at all-idle gate open.
   * Absent = no buffering/flush (member→TL messages always nextTurn).
   */
  tlWaitGate?: TlWaitGate | undefined;
  /**
   * 休眠视角的唯一判定来源（阶段 2，方案 §4.9）：running / released / releasing /
   * waking / dead。三态语义：运行 → 正常派发；休眠（含释放中/唤醒中）→ 唤醒后
   * 派发；其它（用户停止/崩溃）→ 维持原有拒绝。Absent = 全部按旧行为。
   */
  getSleepDisposition?: ((name: string) => MemberDisposition) | undefined;
  /**
   * 唤醒（单飞，tool 层在批屏障前调用）。Absent = 不唤醒（休眠目标按旧行为拒绝）。
   * `manual: true` = 人工显式启动（start_member）：跳过「连续失败耗尽」的自动
   * 唤醒暂停，成功即清零失败计数（阶段 2 审查 M1）。
   */
  ensureAwake?: ((name: string, options?: { manual?: boolean }) => Promise<WakeOutcome>) | undefined;
  /**
   * 人工启动成功后的休眠登记清理（清休眠标记 + 清零连续唤醒失败计数）。
   * 含 start_member 的普通启动路径与 /team resume。
   */
  onMemberStarted?: ((name: string) => void) | undefined;
  /** 人工停止后的休眠登记清理（此后派发不再自动唤醒它）。 */
  onMemberStopped?: ((name: string) => void) | undefined;
  /** 休眠开始时刻（get_member_log 的「空闲 N 分钟」）。 */
  getSleepReleasedAt?: ((name: string) => number | undefined) | undefined;
}

// ── Tool result types ──────────────────────────────

export type { ToolInputSchema, ToolParameterProperty, ToolResult } from "./tool-types";
import type { ToolResult } from "./tool-types";

// ── Register all TL tools ──────────────────────────────────

export function registerTlTools(deps: TlToolsDeps): void {
  const {
    pi,
    manager,
    responseWaiter,
    memberOpsStates,
    lastPendingCorrId,
    messageQueue,
    createMember = (config) => createMemberProcess(config, spawn),
    buildMemberConfig,
    getMemberLog,
    archiveMemberSessionFiles = archiveMemberSessionFilesImpl,
  } = deps;

  // ── start_member ────────────────────────────────────────
  pi.registerTool({
    name: "start_member",
    label: "Start Member",
    description:
      "Launch a Member's pi RPC process, or restart one that was stopped or crashed. " +
      "Restarting ATTEMPTS to continue the member's previous session by default when one is persisted on disk " +
      "(whether it actually resumed is reported in the start result — do not assume the context was kept). " +
      "Pass fresh=true to discard that conversation: the old session files are archived " +
      "(recoverable, not deleted) and the member starts with an empty context. " +
      "fresh does NOT revert files the member edited and does NOT change the team shared context. " +
      "Calling this on a member that is already running is refused (no second process). " +
      "Parameters: name (member identifier from the team definition), fresh (optional boolean).",
    promptGuidelines: [
      "Use start_member to launch a Member RPC process after writing the Shared Context document.",
      "Restarting a member (stop_member then start_member) attempts to continue its context by default — the start result reports whether it actually resumed.",
      "Use fresh=true only when the member's own conversation is the problem (it went off track): it discards that member's history (old session files archived), not the shared context and not its file edits.",
      "start_member on an already-running member is refused; a restart is stop_member followed by start_member.",
    ],
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Member name (as defined in the team)",
        },
        fresh: {
          type: "boolean",
          description:
            "Start this member with an empty context: discard its persisted conversation " +
            "and archive the old session files (not deleted). Omit for the default behavior " +
            "(resume the persisted conversation when one exists).",
        },
      },
      required: ["name"],
    },
    async execute(
      _toolCallId: string,
      params: { name: string; fresh?: boolean | string }
    ): Promise<ToolResult> {
      // fresh 归一化先于一切（方案 §3.2.1 ①）：后续守卫与分支都只看这个布尔。
      const fresh = normalizeFreshParam(params.fresh);

      // ── 休眠成员：start_member 视为唤醒（阶段 2，方案 §4.12）──
      // 走与派发唤醒同一套流程（单飞、配置重建、--session 续接、就绪校验），
      // 不产生第二个进程；成功后休眠标记与连续失败计数都会被清掉。
      // fresh 例外：它要丢弃旧上下文（归档）→ 交给下面的普通启动路径，
      // 由成功后的 onMemberStarted 统一清标记。
      const sleepDisposition = deps.getSleepDisposition?.(params.name);
      const memberAsleep =
        sleepDisposition === "released" ||
        sleepDisposition === "releasing" ||
        sleepDisposition === "waking";
      if (memberAsleep && !fresh && deps.ensureAwake) {
        // manual: true（M1）：人工显式启动不受「自动唤醒已暂停」限制，否则
        // 耗尽后唯一的人工恢复入口会被同一个守卫拦住（提示自相矛盾）。
        const wake = await deps.ensureAwake(params.name, { manual: true });
        if (!wake.ok) {
          return {
            details: { wakeFailed: true },
            content: [
              {
                type: "text" as const,
                text:
                  `成员 "${params.name}" 唤醒失败：${wake.message ?? wake.reason ?? "未知原因"}。\n` +
                  `可再次调用 start_member 重试（手动启动不受自动唤醒暂停限制）。\n` +
                  `若仍失败：用 start_member({name: "${params.name}", fresh: true}) 丢弃其对话重新开始，` +
                  `或先 stop_member("${params.name}") 再 start_member。`,
              },
            ],
          };
        }
        const pid = deps.getHandle?.(params.name)?.getState().pid ?? null;
        const resumeNote = wake.contextLoss
          ? "⚠ 未能续接休眠前的会话（会话文件不匹配或消息条数减少），当前上下文可能不完整。"
          : wake.resume === "session"
            ? "已按休眠前的会话文件续接。"
            : wake.resume === "continue"
              ? "已尝试续接此前的会话（实际条数以成员为准）。"
              : "以全新会话启动（此前无可续接历史）。";
        return {
          details: { woken: true, pid },
          content: [
            {
              type: "text" as const,
              text:
                `成员 "${params.name}" 已唤醒（此前处于休眠，进程已重新拉起${pid ? `，PID: ${pid}` : ""}）。` +
                `${resumeNote}模型、思考强度与互发策略按当前设置重建。` +
                `使用 list_members 查看状态，通过消息通道分配任务。`,
            },
          ],
        };
      }

      // ── 重复启动守卫（阶段 1，方案 §3.1）──
      // 第一步读句柄状态，命中就返回提示且零副作用：buildMemberConfig 才会
      // mkdir 会话目录，不写名册、不触发阶段切换，因此守卫必须在它之前。
      // 刻意放在共享上下文门控之前：被拒绝的启动不该被误报成「请先写共享上下文」
      // （两道检查都是零副作用，顺序只影响错误归因）。
      // 检查→建目录→登记句柄→start() 的同步前缀之间不得插入 await（方案 §3.1.4）
      // ——正是这个同步段让同一条消息里的并行 start_member 无法双重穿过。
      // 句柄查询未接线时 fail-open（老测试/最小装配），结构性兜底仍在
      // createAndRegisterMember 内部。
      const duplicateStart = deps.getHandle
        ? detectDuplicateStart(deps.getHandle(params.name))
        : null;
      if (duplicateStart) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: formatDuplicateStartText(params.name, duplicateStart),
            },
          ],
        };
      }

      // ── Shared context gate ──
      // A member must never start before the TL has written the shared context
      // (members read .shared-context.md at startup). Only the
      // write_shared_context tool lifts this gate.
      const sessionState = getSessionState();
      if (!sessionState.active || !sessionState.sharedContextWritten) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text:
                `无法启动成员 "${params.name}"：共享上下文尚未写入。\n\n` +
                `请先调用 \`write_shared_context\` 工具，将团队共享上下文（项目背景与目标、成员分工、工作流、协作规则、术语表与关键决策）写入 .shared-context.md，然后再调用 start_member。`,
            },
          ],
        };
      }

      const config = buildMemberConfig?.(params.name, { fresh });
      if (!config) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `无法启动成员 "${params.name}"：未找到该成员定义或无活跃团队会话。`,
            },
          ],
        };
      }

      // ── 旧会话归档（阶段 2，方案 §3.2.1 ⑤）──
      // 必须同步且先于启动：启动前快照天然只含旧文件（不需要区分新会话文件），
      // 同步则不给并行的第二个 start_member 留窗口（见上方守卫注释）。
      // 归档失败不阻断（E4）：这一次的干净由配置层的 fresh 保证（不加 --continue），
      // 归档负责「以后的重启不再把旧上下文接回来」。
      // 阶段 4：非 fresh 也要这份快照——它决定「要不要查一次成员状态」与结果附注。
      const memberSessionDir =
        typeof config.sessionDir === "string" ? config.sessionDir : "";
      const sessionFiles = memberSessionDir ? listMemberSessionFiles(memberSessionDir) : [];
      const hadSessionFiles = sessionFiles.length > 0;
      let archive: ArchiveResult | null = null;
      if (fresh && sessionFiles.length > 0) {
        archive = archiveMemberSessionFiles({
          sessionDir: memberSessionDir,
          memberName: params.name,
          files: sessionFiles,
        });
      }

      try {
        const handle = createMember(config);
        await handle.start();
        // Persist started member + pid into the session manifest (/team resume
        // restarts exactly this set and uses pids for orphan cleanup).
        syncActiveManifest({ startedMember: { name: params.name, pid: handle.getState().pid } });
        // 人工启动成功 = 唤醒成功：清休眠标记与连续失败计数（方案 §4.12）。
        deps.onMemberStarted?.(params.name);
        // Notify the host about phase transition (e.g. dynamic mode design → execution)
        deps.onDynamicPhaseTransition?.();
        const thinkingNote = describeSpawnThinkingAnnotation(
          deps.getSettings?.()?.memberThinkingLevel,
          deps.getTlThinkingLevel?.(),
          config.thinking
        );
        // P3：互发策略快照附注（仅 tl-only 出现，避免噪音）
        const peerNote = describePeerMessagingSpawnAnnotation(config.peerMessaging);
        // 阶段 4（D6）：只有「未 fresh 且启动前确有文件」才意味着请求了续接——
        // 此时才向成员进程查询一次实际承载的历史条数（3s 超时，失败不阻断）。
        let probe: ResumedSessionProbe | undefined;
        if (!fresh && hadSessionFiles) {
          probe = await probeResumedSession(handle);
        }
        const facts: StartSessionFacts = {
          memberName: params.name,
          fresh,
          hadSessionFiles,
          archive,
          probe,
          sessionDir: memberSessionDir,
        };
        const annotation = formatStartSessionAnnotation(facts);
        const sessionBlock = annotation.length > 0 ? `\n${annotation.join("\n")}\n` : "";
        return {
          details: startSessionDetails(facts),
          content: [
            {
              type: "text" as const,
              text:
                `成员 "${params.name}" 已启动 (PID: ${handle.getState().pid})。` +
                `模型：${config.model ?? "默认"}；${thinkingNote}${peerNote}。` +
                `${sessionBlock}` +
                `${tempSourceAnnotation()}使用 list_members 查看状态，通过消息通道分配任务。`,
            },
          ],
        };
      } catch (err) {
        // 方案 §3.2.4「归档成功但启动失败」：返回启动失败原文，并附归档路径
        // （可手工移回）。不附的话用户会误以为旧上下文还在原处。
        const failureText = `成员 "${params.name}" 启动失败：${errorMessage(err)}`;
        const archiveNote =
          archive && archive.moved.length > 0
            ? `\n旧会话文件已归档 ${archive.moved.length} 个 → ${archive.archiveDir}` +
              `（可手工移回 ${memberSessionDir} 恢复）。`
            : "";
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `${failureText}${archiveNote}`,
            },
          ],
        };
      }
    },
  });

  // ── stop_member ─────────────────────────────────────────
  pi.registerTool({
    name: "stop_member",
    label: "Stop Member",
    description:
      "Gracefully terminate a Member's pi RPC process. " +
      "Parameters: name (member identifier).",
    promptGuidelines: [
      "Use stop_member to terminate a Member process when its task is complete or when ending the team session.",
    ],
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Member name",
        },
      },
      required: ["name"],
    },
    async execute(_toolCallId: string, params: { name: string }): Promise<ToolResult> {
      const sleepDisposition = deps.getSleepDisposition?.(params.name);
      const memberAsleep =
        sleepDisposition === "released" ||
        sleepDisposition === "releasing" ||
        sleepDisposition === "waking";
      await manager.stop(params.name);
      // Intentional stop: remove from the manifest's started set so a later
      // /team resume does not revive a member the TL deliberately stopped.
      syncActiveManifest({ stoppedMember: params.name });
      if (memberAsleep) {
        // 休眠成员确实没在运行 → 视为成功；清休眠标记后派发不再自动唤醒它
        // （方案 §4.12：用户主动停止的成员不能被「停止」变成「停不住」）。
        deps.onMemberStopped?.(params.name);
      }
      // 阶段 4（方案 §3.4.1 #5）：只有该成员确有会话文件时才说「已保留/尝试续接」——
      // 对没有历史的成员说这句话是假话。
      const sessionDir = resolveMemberSessionDir(params.name);
      const hasHistory = sessionDir ? listMemberSessionFiles(sessionDir).length > 0 : false;
      const hint = hasHistory
        ? "该成员此前的会话已保留；再次 start_member 会尝试续接它（实际是否续接见启动结果；需要全新上下文时传 fresh: true）。"
        : "";
      return {
        details: {},
        content: [
          {
            type: "text" as const,
            text: memberAsleep
              ? `成员 "${params.name}" 处于休眠（进程原本已释放），已清除休眠登记：此后派发不会自动唤醒它，需要时请 start_member。${hint}`
              : `成员 "${params.name}" 已停止。${hint}`,
          },
        ],
      };
    },
  });

  // ── list_members ────────────────────────────────────────
  pi.registerTool({
    name: "list_members",
    label: "List Members",
    description: "Show the current status of all team members.",
    promptGuidelines: [
      "Use list_members to check the status of all team members (running/stopped/error) during a team session.",
    ],
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(): Promise<ToolResult> {
      const statuses = manager.listStatus();
      if (statuses.length === 0) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: "还没有启动任何团队成员。请先使用 start_member 启动成员。",
            },
          ],
        };
      }
      // 休眠词面（阶段 2 验收 10）：休眠是「插件为省内存临时退下、派发会自动
      // 唤醒」，与用户主动停止（stopped）必须区分——否则 TL 会去调 start_member
      // 或误判成员故障。措辞明确「无需 start_member」。
      const lines = statuses.map((s) => {
        const d = deps.getSleepDisposition?.(s.name);
        if (d === "released") {
          return `  - 💤 ${s.name}: 休眠（进程已释放，派发任务时自动唤醒，无需 start_member）`;
        }
        if (d === "releasing") {
          return `  - 💤 ${s.name}: 正在释放（派发任务会自动唤醒）`;
        }
        if (d === "waking") {
          return `  - 💤 ${s.name}: 正在唤醒…`;
        }
        return `  - ${s.name}: ${s.status}${s.pid ? ` (PID: ${s.pid})` : ""}`;
      });
      return {
        details: {},
        content: [
          {
            type: "text" as const,
            text: `团队成员状态：\n${lines.join("\n")}`,
          },
        ],
      };
    },
  });

  // ── get_member_log ──────────────────────────────────────
  pi.registerTool({
    name: "get_member_log",
    label: "Get Member Log",
    description:
      "Retrieve a Member's recent conversation log to check their progress. " +
      "Parameters: name (member identifier), lines (number of recent lines, default 3).",
    promptGuidelines: [
      "Use wait_and_get_member_status FIRST for a quick status check (idle/working/crashed/stopped).",
      "Only use get_member_log when you need the detailed conversation content — it is heavier than wait_and_get_member_status.",
    ],
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Member name",
        },
        lines: {
          type: "number",
          description: "Number of recent lines to fetch (default: 3)",
        },
        maxContentLength: {
          type: "number",
          description: "每条消息内容最大字符数（UTF-16 code units，默认 200），超出截断保留 effectiveMaxLen-3 字符 + '...'",
        },
      },
      required: ["name"],
    },
    async execute(
      _toolCallId: string,
      params: { name: string; lines?: number; maxContentLength?: number }
    ): Promise<ToolResult> {
      const maxLines = params.lines ?? 3;
      // 休眠成员不唤醒（方案 §4.12）：为看日志拉起进程成本不划算，会话记录仍在磁盘。
      const sleepDisposition = deps.getSleepDisposition?.(params.name);
      if (
        sleepDisposition === "released" ||
        sleepDisposition === "releasing" ||
        sleepDisposition === "waking"
      ) {
        const releasedAt = deps.getSleepReleasedAt?.(params.name);
        const idleMinutes =
          typeof releasedAt === "number"
            ? Math.max(0, Math.round((Date.now() - releasedAt) / 60_000))
            : undefined;
        const idleNote = idleMinutes !== undefined ? `，空闲约 ${idleMinutes} 分钟` : "";
        return {
          details: { sleeping: true },
          content: [
            {
              type: "text" as const,
              text:
                `成员 "${params.name}" 处于休眠（进程已释放${idleNote}）。` +
                `本工具不唤醒它（为看日志拉起进程成本不划算），会话记录完整保留在磁盘上。` +
                `派发任务会自动唤醒；需要立刻查看内容时可先派发任务，或用成员检视浮窗（alt+t）查看缓存的最近记录。`,
            },
          ],
        };
      }
      const status = manager.getStatus(params.name);
      if (!status || status.status !== "running") {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `成员 "${params.name}" 未在运行中，无法获取日志。`,
            },
          ],
        };
      }

      if (!getMemberLog) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `成员 "${params.name}" 日志查询功能不可用：未配置日志获取函数。`,
            },
          ],
        };
      }

      try {
        const logText = await getMemberLog(params.name, maxLines, params.maxContentLength);
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `成员 "${params.name}" 最近对话：\n\n${logText}`,
            },
          ],
        };
      } catch (err) {
        return {
          details: {},
          content: [
            {
              type: "text" as const,
              text: `读取成员 "${params.name}" 日志失败：${errorMessage(err)}`,
            },
          ],
        };
      }
    },
  });

  // ── team_send_and_wait ─────────────────────────────────
  pi.registerTool({
    name: "team_send_and_wait",
    label: "Send Message and Wait",
    description:
      "Send message(s) to one or more team members and WAIT until ALL members are idle. "
      + "Use instead of team_send_message when you need the member result.\n"
      + "The wait does NOT end when replies arrive — it ends ONLY when every member is idle "
      + "(same all-idle detection as wait_and_get_member_status). Replies are collected as they arrive "
      + "and returned when the wait ends; a member that replied mid-turn may still be finishing its work. "
      + "Non-reply messages members sent to you during the wait are included in the same result.\n"
      + "Params: tasks (array of {to, content}), nextSteps (下一步计划，wait 结束后返回给 TL 以强调工作流程).\n"
      + "For a single member: tasks: [{to: \"name\", content: \"...\"}].\n"
      + "For multiple concurrent members: tasks: [{to: \"a\", content: \"...\"}, {to: \"b\", content: \"...\"}]",
    promptGuidelines: [
      "Use team_send_and_wait when you need a member result before continuing.",
      ...TASK_DISPATCH_GUIDELINES,
      "⚠ CRITICAL — tasks MUST be a raw JSON array, NOT a JSON-string-encoded array.",
      '   CORRECT: "tasks": [{ "to": "planner", "content": "..." }]',
      '   WRONG:   "tasks": "[{\"to\": \"planner\", ...}]"  ← Do NOT stringify. If you do, the system will auto-recover via JSON.parse.',
      // P3 防截断协议（长 content 是 team_send_and_wait 校验失败的首要诱因：
      // 流式输出被截断 → partial-json 补全成"缺 to 的合法对象" → 校验/丢弃）。
      // 定位为引导性 best practice（γ）：从源头降低截断概率。
      // 注意：~800 是预防阈值（事前建议拆分），与运行时诊断阈值
      // TRUNCATION_CONTENT_THRESHOLD=500（事后判定疑似截断）独立。
      "TRUNCATION PREVENTION — 防截断协议：",
      "  • content 超 ~800 字符时：拆分为多次调用，或指示成员读取文件路径——任务详情不要写入 .shared-context.md（全员共享 + 全量覆盖会污染其他成员上下文，批处理并发覆盖有竞态），引用成员私有或独立文件路径。",
      "  • tasks 条目键顺序：先写 to 再写 content（键序决定截断后幸存字段——输出被截断时靠后的字段丢失）。",
      "  • 每回合 tool call 数量控制在 1-2 个：同批多个 tool call 会挤占输出预算，后面的 tool call 更容易被截断。",
      "  • 收到'任务条目无效已被丢弃'（缺 to/content）或'0 个任务'错误 → 立即用更短的 content 重试，不要原样重发（原样重发 → 再截断 → 再失败）。",
      '  • 收到"未知成员"错误 → 先怀疑 to 被截断（常见截半形态如 "c"），重发完整成员名。',
      "DECISION RULE — Batch vs Sequential:",
      "  • BATCH (multiple tasks[] entries) when: tasks are INDEPENDENT — no task's output is needed to craft another task's instructions. Example: concurrent code reviews of different files by different reviewers. Batch = parallel execution: all members work simultaneously.",
      "  • SEQUENTIAL (one team_send_and_wait per task) when: task B's instructions DEPEND on task A's result. Example: analyzer identifies issues → need that report to construct mover's refactoring task. Sequential = each task waits for the previous one.",
      "  • MIXED strategy: batch A+B for parallel discovery, then use their combined outputs to craft C's single-thread task. This is often the most efficient pattern.",
      "BATCH ADVANTAGE: concurrent execution — total wall-clock time ≈ slowest single task rather than sum of all tasks.",
      "SEQUENTIAL COST: total wall-clock time = sum of all task durations; every pause between tasks adds latency.",
      "BATCH ALIGNMENT (自动压缩): in a multi-task batch, if a member needs auto-compaction, ALL prompts of the batch wait until the LAST needed compaction finishes, then dispatch together — no member starts early (unified start). The barrier is internal and fully silent — the TL only experiences a longer wait, bounded by the batch budget (default 15 min, /team setting).",
      "team_send_and_wait ends ONLY when ALL members are idle — same all-idle detection as wait_and_get_member_status. Replies arriving early do NOT end the wait: a member that replied may still be finishing its turn, and other members may still be working. Do not re-dispatch to a member while a wait is running. Non-reply messages members sent you during the wait come back inside the same result ([from message] sections).",
      "Returns PARTIAL results if some members went idle/crashed without replying — in batch mode, one member's failure does not block the other members' results from being returned.",
      "Always fill in nextSteps with what you plan to do after the wait ends — it will be returned to you to keep the workflow on track.",
    ],
    parameters: {
      type: "object",
      properties: {
        tasks: {
          // `as any` on the closing brace: TypeBox's Static<> cannot infer
          // the JSON-schema `oneOf` keyword (tasks collapses to `undefined`),
          // which breaks the execute param variance check. Runtime schema
          // and validation are unaffected.
          oneOf: [
            {
              type: "array",
              description: "正确格式：原始 JSON 数组，条目为 {to, content} 对象",
              // P1（schema 放宽）：items 有意放宽为 {}，不再要求 type/required。
              // 流式输出截断时框架 partial-json 会把缺字段条目静默补全成
              // "合法但缺 to"的对象——若 items 带硬约束，TypeBox oneOf 在
              // execute 之前短路，parseTasks 的防御性恢复被完全架空，且框架
              // 错误文本误导 TL 反复原样重试。放宽后所有条目形态（null/标量/
              // 缺字段对象）都进入 execute，由 isValidTask 统一过滤并逐条提示。
              items: {},
            },
            {
              type: "object",
              // P1：单对象形态（LLM 幻觉）激活 parseTasks 的包裹路径。
              // 刻意不设 required：设了会让缺字段单对象同时命中 array+object+
              // string 三分支失败，oneOf 噪音不减反增（D4 裁决）——与 array
              // 分支同策略，由 execute 的 isValidTask 统一判定。
              description: "自动修复：单个任务对象会被 parseTasks 自动包裹为数组",
            },
            {
              type: "string",
              description: "自动修复：JSON 字符串编码的数组会被 parseTasks 自动恢复",
            },
          ],
          description:
            "⚠ 必须传原始 JSON 数组，不能传 JSON 编码过的字符串。"
            + "正确示例: tasks: [{to: \"planner\", content: \"...\"}]\n"
            + "错误示例: tasks: \"[{to: 'planner', content: '...'}]\"（这是字符串，框架会自动放行并修复）\n"
            + "要发送的任务列表。单个成员也使用 tasks 数组（如 [{to: \"name\", content: \"...\"}]）。多个成员同时发送时并发执行。",
        } as any,
        nextSteps: { type: "string", description: "基于工作流程，wait 结束后下一步计划是什么。该信息会在工具返回时一并发送给你，用于强调工作流程方向。" },
      },
      required: ["tasks", "nextSteps"],
    },
    // P2：校验前规范化（prepareArguments，agent-loop 在 validateToolArguments
    // 之前调用）——string 解码 / 单对象包裹等确定性修复在框架校验前完成，
    // 减少 execute 内 parseTasks 的兜底面。契约见 prepareTeamSendAndWaitArgs。
    // 豁免（TypeBox 豁免清单）：prepareArguments 的入参是未知原始 JSON（校验前修复层），
    // 与 TypeBox Static<typeof parameters> 的宽松推导无法兼容；运行时行为不变。
    prepareArguments: prepareTeamSendAndWaitArgs as any,
    async execute(
      _toolCallId: string,
      params: { tasks: unknown; nextSteps: string }
    ): Promise<ToolResult> {
      return sendAndWaitExecute(params as Parameters<typeof sendAndWaitExecute>[0], {
        responseWaiter,
        memberOpsStates,
        lastPendingCorrId,
        messageQueue,
        autoCompact: deps.autoCompact,
        tlWaitGate: deps.tlWaitGate,
        getAutoCompact: deps.getAutoCompact,
        getSettings: deps.getSettings,
        getHandle: deps.getHandle,
        getSleepDisposition: deps.getSleepDisposition,
        ensureAwake: deps.ensureAwake,
        quiescence: deps.quiescence,
        flushAutoReply: deps.flushAutoReply,
      });
    },
  });

    // ── wait_and_get_member_status ───────────────────────────────────
  pi.registerTool({
    name: "wait_and_get_member_status",
    label: "Get Member Operational Status",
    description:
      "等待所有 member 空闲后查看所有 Member 的运行状态 (idle/working/crashed/stopped)。" +
      "No parameters. 如果任何 member 仍在工作中，该工具会阻塞直到所有 member 变为 idle。" +
      "和 team_send_and_wait 的 all-idle 检测方式完全相同（team_send_and_wait 现在也必须等到全员空闲才结束等待）。",
    promptGuidelines: [
      "Use wait_and_get_member_status FIRST to quickly check if members are idle, working, or crashed.",
      "wait_and_get_member_status now WAITS until all members are idle before returning.",
      "If no members started, returns immediately.",
      "Only use get_member_log when you need detailed conversation content.",
    ],
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolResult> {
      const entries = Array.from(memberOpsStates.entries());
      if (entries.length === 0) {
        return {
          details: {},
          content: [{ type: "text" as const, text: "还没有启动任何团队成员。请先使用 start_member 启动成员。" }],
        };
      }

      // Quick check: if nothing is running, skip waiting.
      // "stopped" and "crashed" members won't transition to "idle" on their own.
      // 阶段 2：注入运行生命周期信号后，“状态表空闲”不再等于“已停”——成员可能
      // 处于 agent_end 与 agent_settled 之间（重试/压缩收尾）。只有状态表不忙且
      // 全员已停时才跳过等待；其余走与 team_send_and_wait 相同的门控。
      const quiescence = deps.quiescence;
      const anyBusy = quiescence
        ? entries.some(
            ([name, s]) =>
              s === "working" || s === "compacting" || !quiescence.isQuiescent(name)
          )
        : entries.some(([, s]) => s === "working" || s === "compacting");
      let waitDiag: WaitForAllIdleResult | null = null;
      if (anyBusy) {
        // Wait until all members are stopped (same gate as team_send_and_wait).
        // Phase 1: bounded by the deadline (default 15 min / batch budget) —
        // the user's final exit when a member is stuck (e.g. the compaction-
        // timeout black hole). 0 = unlimited (status quo).
        waitDiag = await waitForAllMembersStopped(
          memberOpsStates,
          quiescence,
          resolveWaitIdleDeadlineMs(deps.getSettings)
        );
      }

      // Re-read the CURRENT state after the wait — the status output must
      // reflect post-wait reality (members may have transitioned while we
      // waited; a pre-wait snapshot would show stale states, e.g. a member
      // that just finished compacting).
      const finalEntries = Array.from(memberOpsStates.entries());
      const lines = finalEntries.map(([name, state]) => {
        // 休眠词面（阶段 2）：休眠成员的运行状态是 stopped（物理事实），但对用户
        // 与 TL 的语义是「可自动唤醒的休眠」，不能显示成「已停止」。
        const d = deps.getSleepDisposition?.(name);
        if (d === "released" || d === "releasing" || d === "waking") {
          const label =
            d === "released"
              ? "休眠（进程已释放，派发任务时自动唤醒，无需 start_member）"
              : d === "releasing"
                ? "正在释放（派发任务会自动唤醒）"
                : "正在唤醒…";
          return `  💤 ${name}: ${label}`;
        }
        // working 在 list_members 文本输出用 💦（D5 裁决，独立于状态栏——
        // v2.2 起状态栏 working 兜底为 💭，浮窗同步；此处保持 💦 不改）。
        const icon = state === "working" ? "💦"
                   : state === "compacting" ? "🗜"
                   : state === "idle" ? "✅"
                   : state === "crashed" ? "💥"
                   : "⏹";
        return `  ${icon} ${name}: ${state}`;
      });
      let text = `团队成员操作状态：\n${lines.join("\n")}`;
      if (waitDiag?.timedOut) {
        // Deadline expiry diagnostic — the user gets actionable advice
        // instead of an infinite hang.
        text +=
          `\n\n⚠ 等待超时（默认 15 分钟，可在 /team setting 的等待上限调整）：` +
          `以下成员在超时后仍处于活跃状态：${waitDiag.stuckMembers.join("、")}\n` +
          WAIT_TIMEOUT_ADVICE;
      }
      return {
        details: {},
        content: [{ type: "text" as const, text }],
      };
    },
  });
}

// ── Batch alignment barrier (phase 3) ──────────────────────
// Unified-start semantics: when a batch (tasks.length > 1) needs
// auto-compaction, EVERY prompt in the batch is sent only after the LAST
// needed compaction completes — none may start early. Compactions run
// STRICTLY SERIAL (one compact RPC at a time): without PD separation,
// concurrent compactions are concurrent prefill bursts — the exact problem
// the user reported.
//
// Scope: only the tasks[] explicit targets participate (to:"all" broadcasts
// are excluded, E13). Member-to-member messages and Inspector direct
// messages never participate (manual intervention wins).
//
// Architecture invariant E1: the WHOLE barrier runs BEFORE any corrId
// registration / enqueue, so no wait detection can fire early. This order
// is locked by tests (messageQueue stays empty until all compactions end).

/** Poll interval for waiting on compacting members (WAIT phase). */
const BARRIER_WAIT_POLL_MS = 1000;

/**
 * Pure decision for the batch alignment barrier.
 *
 * Classifies the deduped explicit target set by operational state:
 *   - idle → toQuery: stats decide whether compaction is needed
 *   - compacting → toWait: a compaction is already in flight (inline path /
 *     previous batch after Esc) — never send a second compact (D3); wait
 *     until it ends instead
 *   - working/crashed/stopped → skip: messages go through the existing
 *     followUp / undeliverable paths, nothing to align (E6/E16)
 *
 * `cfg` is retained in the signature for future policy extensions (e.g. a
 * parallel-compaction switch); classification itself only depends on state.
 */
export function planBatchCompaction(
  targets: string[],
  getState: (name: string) => MemberOperationalState,
  _cfg: ResolvedAutoCompact
): BatchCompactionPlan {
  const plan: BatchCompactionPlan = { toQuery: [], toWait: [], skip: [] };
  for (const name of targets) {
    const state = getState(name);
    if (state === "idle") {
      plan.toQuery.push(name);
    } else if (state === "compacting") {
      plan.toWait.push(name);
    } else {
      plan.skip.push(name);
    }
  }
  return plan;
}

export interface BatchCompactionPlan {
  /** Idle members — the barrier queries their stats in parallel. */
  toQuery: string[];
  /** Members already compacting — wait for them instead of re-compacting (E3). */
  toWait: string[];
  /** working/crashed/stopped members — not part of the barrier. */
  skip: string[];
}

/**
 * Wait until all given members are out of `compacting`, or the deadline
 * passes. 1s poll (BARRIER_WAIT_POLL_MS); deadline = batch budget
 * (0 = unlimited).
 *
 * Release condition is "not compacting" (idle / crashed / stopped all
 * release): a toWait member that crashes mid-compaction or is stopped via
 * /team stop would otherwise never reach idle and the poll would hang until
 * the deadline (or forever with an unlimited budget). Once the compaction is
 * no longer running, alignment is meaningless — the batch proceeds and the
 * member's messages take the existing undeliverable/followUp paths.
 */
function waitForMembersIdle(
  names: string[],
  memberOpsStates: Map<string, MemberOperationalState>,
  deadline: number
): Promise<void> {
  return new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      const allReleased = names.every((n) => memberOpsStates.get(n) !== "compacting");
      if (allReleased || Date.now() >= deadline) {
        clearInterval(poll);
        resolve();
      }
    }, BARRIER_WAIT_POLL_MS);
    // Do not keep the process alive just for the poll if the tool call is
    // abandoned (e.g. session teardown while the barrier waits).
    unrefTimer(poll);
  });
}

/**
 * Run the batch alignment barrier for the deduped explicit targets.
 *
 * Returns the set of members that actually received a compaction ATTEMPT
 * (success OR failure — "at most one compaction per dispatch"). Only those
 * members' messages carry skipAutoCompact in the commit phase; members
 * skipped by maxWait budget, missing handles, or non-S classification get
 * no marker, so the inline path naturally gives them a second chance.
 *
 * Fail-open everywhere: stats failures, compaction failures, timeouts and
 * budget overruns all end with the batch dispatched as-is.
 *
 * The barrier is FULLY SILENT to the TL — it is an internal mechanism; the
 * TL only experiences a longer wait inside team_send_and_wait. No [批屏障]
 * notices are sent (they were removed: the TL does not need to perceive
 * the compaction barrier).
 */
async function runBatchCompactionBarrier(
  targets: string[],
  ctx: SendAndWaitCtx
): Promise<Set<string>> {
  const cfg = ctx.getAutoCompact?.();
  const runtime = ctx.autoCompact;
  const getHandle = ctx.getHandle;
  if (!cfg?.enabled || !runtime || !getHandle) {
    return new Set<string>();
  }

  const plan = planBatchCompaction(
    targets,
    (name) => ctx.memberOpsStates.get(name) ?? "idle",
    cfg
  );

  // Total batch budget: WAIT phase + all compactions share it (D1 maxWait).
  // Comes from the top-level unified wait budget (`waitTimeoutMinutes`) —
  // independent of auto-compaction, shared with the all-idle deadline.
  // 0 = unlimited (never time out).
  const budgetMinutes = resolveWaitTimeoutMinutes(ctx.getSettings?.());
  const budgetMs = budgetMinutes > 0 ? budgetMinutes * 60_000 : Infinity;
  const deadline = Date.now() + budgetMs;

  // Phase 2 attempted 语义 (alpha P2): a member is attempted ONLY when its
  // compaction SETTLED — via the compact response (ok / non-timeout failure)
  // OR via a compaction_end event processed during the barrier. A lease
  // TIMEOUT leaves the member-side compaction unsettled: no endCompaction,
  // no marker — the waiting flow (compaction_end / poll fallback) takes
  // over and no longer skips the compaction check.
  const attempted = new Set<string>();

  // 1. WAIT: members already compacting (E3 — never re-compact). Silent —
  //    the barrier is internal; the TL only experiences a longer wait.
  //    Releases as soon as a member is out of compacting (crashed/stopped
  //    included — no hang).
  if (plan.toWait.length > 0) {
    const waitBaseline = new Map(
      plan.toWait.map((n) => [n, runtime.getCompactionEndCount(n)] as const)
    );
    await waitForMembersIdle(plan.toWait, ctx.memberOpsStates, deadline);
    if (Date.now() >= deadline) {
      return new Set<string>();
    }
    // 「或 compaction_end」: a toWait member whose compaction ENDED via the
    // event during the wait has settled — mark it so its batch messages skip
    // the redundant inline check (the compaction just ran).
    for (const n of plan.toWait) {
      if (runtime.getCompactionEndCount(n) > (waitBaseline.get(n) ?? 0)) {
        attempted.add(n);
      }
    }
  }

  // 2. PREPARE: parallel stats query (local RPC, no model calls — safe to
  //    parallelize). Per-member fail-open: failures count as "no compaction".
  const statsResults = await Promise.all(
    plan.toQuery.map(async (name): Promise<{ name: string; needs: boolean }> => {
      const handle = getHandle(name);
      if (!handle) return { name, needs: false }; // no handle → not part of barrier
      const result = await runtime.queryStats(name, handle);
      return { name, needs: result.ok && runtime.shouldCompact(result.stats, cfg) };
    })
  );
  const toCompact = statsResults.filter((r) => r.needs).map((r) => r.name);

  // 3. COMPACT: strictly serial (at most one compact RPC at a time). A
  //    compaction already in flight when the budget runs out is left to run
  //    to its own timeout — "stop remaining" means stop NOT-YET-STARTED
  //    compactions only. `attempted` is declared before the WAIT phase (the
  //    toWait settlement marking writes it too).
  // Phase 2 attempted 语义 (alpha P2): a member is attempted ONLY when its
  // compaction SETTLED — via the compact response (ok / non-timeout failure)
  // OR via a compaction_end event processed during the barrier. A lease
  // TIMEOUT leaves the member-side compaction unsettled: no endCompaction,
  // no marker — the batch messages queue into the stuck compaction at the
  // commit phase and are flushed by the waiting flow (compaction_end / poll
  // fallback), which no longer skips the compaction check.
  const compactionEndBaseline = new Map(
    toCompact.map((n) => [n, runtime.getCompactionEndCount(n)] as const)
  );
  for (const name of toCompact) {
    if (Date.now() >= deadline) {
      // Budget exhausted — stop the not-yet-started compactions (D1:
      // maxWait fallback). Silent: the batch still dispatches as-is.
      break;
    }
    // Re-check state: the member may have left idle between stats and here
    // (gap race, E15). Non-idle members are skipped WITHOUT the marker — the
    // inline path handles them naturally.
    if (ctx.memberOpsStates.get(name) !== "idle") continue;
    const handle = getHandle(name);
    if (!handle) continue;

    // Synchronous state set before any await (race-free, F2 pattern);
    // endCompaction on every SETTLED path (F3 / E8: Esc-safe). Success and
    // non-timeout failure are both silent — the batch dispatches as-is
    // either way (fail-open).
    runtime.beginCompaction(name);
    const compactResult = await runtime.compactNow(name, handle, cfg);
    if (compactResult.ok || !compactResult.timedOut || compactResult.settledByHeartbeat) {
      // Settled via the compact response (success or member-side failure)
      // OR via a compaction_end heartbeat processed during the lease
      // (审查建议 3 near-miss: the response is merely delayed — the heartbeat
      // proves the compaction finished; close in-loop instead of leaving the
      // state compacting for the fallback watcher's first poll).
      runtime.endCompaction(name);
      attempted.add(name);
    }
    // Timeout: keep compacting (no endCompaction), no attempt — the waiting
    // flow takes over. The wait counts against the waitTimeoutMinutes
    // budget (the compact consumed its own timeout from it); the eventual
    // flush is bounded by the compaction_end event + the poll fallback.
  }
  // Phase 2 (「或 compaction_end」): a timed-out compaction whose heartbeat
  // was processed during the barrier has actually SETTLED (the event arrived
  // while the lease was in flight — deferred, not closed). Mark it: its
  // messages then skip the inline check at the commit phase — no second
  // compaction (E12).
  for (const name of toCompact) {
    if (runtime.getCompactionEndCount(name) > (compactionEndBaseline.get(name) ?? 0)) {
      attempted.add(name);
    }
  }

  return attempted;
}

/**
 * 有上限的并发执行（唤醒最多同时 3 个，方案 §3.3）。结果顺序与输入一致，
 * 单个任务抛错不影响其它任务（抛错记为 rejected 结果，由调用方决定）。
 */
async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<Array<{ item: T; result?: R; error?: unknown }>> {
  const effectiveLimit = Math.max(1, Math.floor(limit));
  const results: Array<{ item: T; result?: R; error?: unknown }> = new Array(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      const item = items[index];
      try {
        results[index] = { item, result: await run(item) };
      } catch (error) {
        results[index] = { item, error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(effectiveLimit, items.length) }, () => worker())
  );
  return results;
}

function collectNotRunningTargets(
  tasks: Array<{ to: string }>,
  getHandle?: (name: string) => MemberProcessHandle | undefined
): string[] {
  if (!getHandle) return [];
  const seen = new Set<string>();
  const blocked: string[] = [];
  for (const task of tasks) {
    if (task.to === "all" || seen.has(task.to)) continue;
    seen.add(task.to);
    const handle = getHandle(task.to);
    if (!handle) continue;
    if (isHandleDefinitelyNotRunning(handle)) blocked.push(task.to);
  }
  return blocked;
}

async function sendAndWaitExecute(
  params: { tasks: unknown; nextSteps: string },
  ctx: SendAndWaitCtx
): Promise<ToolResult> {
  const { lastPendingCorrId, messageQueue, memberOpsStates } = ctx;

  const { tasks, recoveryNote, droppedDetails } = parseTasks(params.tasks);

  // Validate: at least one task
  if (tasks.length === 0) {
    const receivedType = typeof params.tasks;
    const receivedPreview = typeof params.tasks === "string"
      ? params.tasks.slice(0, 300)
      : JSON.stringify(params.tasks)?.slice(0, 300);
    let parseHint = "";
    if (receivedType === "string") {
      try {
        JSON.parse(params.tasks as string);
      } catch (e) {
        parseHint = `\nJSON.parse 失败原因：${errorMessage(e)}`;
      }
    }
    // 截断启发式（P1，D8）：间接推断——被丢弃条目缺 to（missingTo，结构化
    // 判据）且 content 超长。不做"未闭合引号"检测：execute 层拿到的是
    // partial-json 修复后的对象，截断痕迹在修复层已丢失，无法直接检测。
    // 命中时显式给出截断指引，打断 TL "原样重试 → 再截断 → 再失败"的
    // 死循环（β 死循环机制）。
    const truncationSuspect = droppedDetails.some(
      (d) => d.missingTo && d.contentLength > TRUNCATION_CONTENT_THRESHOLD
    );
    const truncationHint = truncationSuspect
      ? "\n\n⚠ 参数疑似在输出传输中被截断（常见于 content 过长）。请精简 content、拆分为多次调用，或将长文本写入共享上下文后引用。"
      : "";
    // S2：把逐条字段原因（recoveryNote）也拼入错误文本——仅 receivedPreview
    // 展示原始值无法让 TL 定位"为什么无效"。
    const recoveryBlock = recoveryNote ? `\n\n${recoveryNote}` : "";
    return {
      details: {},
      content: [{
        type: "text" as const,
        text: "tasks 无效。需要原始 JSON 数组（如 [{to: \"name\", content: \"...\"}]），"
          + `但收到了 ${receivedType} 类型的值：${receivedPreview}${parseHint}。${recoveryBlock}\n\n`
          + "💡 提示：content 很长或包含换行时，二次序列化成字符串容易出错（超长输出还可能被截断导致 JSON 未闭合）。"
          + "请直接传原始数组，或拆分为多次调用。\n"
          + "正确：\"tasks\": [{ \"to\": \"planner\", \"content\": \"...\" }]\n"
          + "错误：\"tasks\": \"[{...}]\"  ← 不要额外序列化成字符串"
          + truncationHint,
      }],
    };
  }

  // Validate: at least one member is started
  if (memberOpsStates.size === 0) {
    return {
      details: {},
      content: [{
        type: "text" as const,
        text: "还没有启动任何团队成员。请先使用 start_member 启动成员后再发送任务。",
      }],
    };
  }

  // Validate: all target members exist in memberOpsStates
  const unknownTargets = tasks.filter(t => !memberOpsStates.has(t.to));
  if (unknownTargets.length > 0) {
    const names = unknownTargets.map(t => `"${t.to}"`).join(", ");
    const validNames = Array.from(memberOpsStates.keys());
    // 截半形态（P1，γ 实测：`{"content":"abc","to":"c"}` 过校验进 execute）：
    // to 是某个有效成员名的严格前缀且更短 → 高度疑似 to 被截断（长 content
    // 把 to 挤出输出预算），提示重发完整成员名而不是让 TL 怀疑自己传错。
    const truncationSuspects = unknownTargets.filter(
      (t) => validNames.some((n) => n.startsWith(t.to) && n.length > t.to.length)
    );
    const truncationHint = truncationSuspects.length > 0
      ? `\n\n⚠ ${truncationSuspects.map((t) => `"${t.to}"`).join(", ")} 的 to 值可能被截断（内容不完整），请重发完整成员名。`
      : "";
    return {
      details: {},
      content: [{
        type: "text" as const,
        text: `目标成员 ${names} 不存在或未启动。请先使用 start_member 启动这些成员。\n有效成员：${validNames.join(", ")}。${truncationHint}`,
      }],
    };
  }

  // ── 休眠目标前置唤醒（阶段 2，方案 §4.6 / B.1）──
  // 顺序不变式：唤醒 → 批压缩屏障 → 注册 corrId → 入队 → 等待。
  // 唤醒必须在屏障之前：屏障只对 idle 成员查 stats，休眠成员必须先拉起来。
  // 任何一个唤醒失败 → 整批拒绝、零副作用（不入队、不注册等待），与现有
  // 「目标未运行就整体拒绝」语义一致。并发上限 3（方案 §3.3）。
  const explicitSleepTargets = dedupeExplicitTargets(tasks)
    .filter((name) => {
      const disposition = ctx.getSleepDisposition?.(name);
      return disposition === "released" || disposition === "releasing" || disposition === "waking";
    });
  if (explicitSleepTargets.length > 0) {
    if (!ctx.ensureAwake) {
      // 依赖未接线：维持旧行为（下面的「未运行」校验会给出明确拒绝）。
    } else {
      const wakeResults = await runWithConcurrency(explicitSleepTargets, 3, async (name) => {
        try {
          return await ctx.ensureAwake!(name);
        } catch (err) {
          // 唤醒实现已内部兜底；这里再保一层，绝不让单个成员的异常炸掉整批。
          return { ok: false, message: errorMessage(err) } as WakeOutcome;
        }
      });
      const failed = wakeResults.filter((r) => !r.result?.ok);
      if (failed.length > 0) {
        const lines = failed.map(
          (r) => `  - "${r.item}"：${r.result?.message ?? r.result?.reason ?? "唤醒失败"}`
        );
        const wokeCount = wakeResults.length - failed.length;
        // S4：部分成功时已唤醒的成员确实被拉起（进程/清单 pid/休眠标记都变了），
        // 不能说「零副作用」——否则 TL 会误判并重复操作。
        const wokeNote =
          wokeCount > 0
            ? `（已唤醒 ${wokeCount} 个成员，它们保持运行；只有唤醒失败的成员未派发）`
            : "";
        return {
          details: { wakeFailed: failed.map((r) => r.item) },
          content: [
            {
              type: "text" as const,
              text:
                `无法派发：目标成员自动唤醒失败。\n${lines.join("\n")}\n` +
                `本次没有发送任何任务${wokeNote}。` +
                `可先 start_member 手动启动后再派发（手动启动不受自动唤醒暂停限制，成功即恢复）；` +
                `仍不行时用 fresh: true 或先 stop_member 再 start_member。`,
            },
          ],
        };
      }
    }
  }

  // ── 派发前目标校验（阶段 5，方案 §3.5.2 ①）──
  // 目标句柄**明确**未在运行 → 立即拒绝，零副作用（不入队、不注册等待、不写状态）。
  // 这是最早的一层：真正的发送层还有一层检查（覆盖广播 / 合并包 flush / 压缩补发）。
  // 休眠目标已在上面唤醒（成功即 running，不会被这一层误判为「未运行」）。
  const notRunningTargets = collectNotRunningTargets(tasks, ctx.getHandle);
  if (notRunningTargets.length > 0) {
    const quoted = notRunningTargets.map((name) => `"${name}"`).join("、");
    const starts = notRunningTargets.map((name) => `start_member("${name}")`).join("、");
    return {
      details: { notRunning: notRunningTargets },
      content: [{
        type: "text" as const,
        text:
          `无法派发：目标成员 ${quoted} 当前未在运行（已停止或崩溃）。` +
          `请先 ${starts} 后再派发；本次没有发送任何任务。`,
      }],
    };
  }

  // ── Batch alignment barrier (phase 3) ──
  // Runs BEFORE corrId registration and enqueue (invariant E1). Only for
  // batches (tasks.length > 1); to:"all" entries are excluded from the
  // barrier (E13); single tasks / disabled auto-compaction take the legacy
  // path unchanged (E9). The barrier returns the set of members that got a
  // compaction attempt — the commit phase marks exactly those messages.
  const explicitTargets = tasks
    .filter((t) => t.to !== "all")
    .map((t) => t.to);
  const attempted =
    tasks.length > 1 &&
    explicitTargets.length > 0 &&
    ctx.autoCompact &&
    ctx.getAutoCompact &&
    ctx.getHandle
      ? await runBatchCompactionBarrier([...new Set(explicitTargets)], ctx)
      : new Set<string>();

  // Generate corr IDs for each task and enqueue messages
  const pendingTasks: PendingTask[] = [];
  const now = Date.now();

  for (const task of tasks) {
    const corrId = generateCorrId();
    lastPendingCorrId.set(task.to, corrId);

    pendingTasks.push({ to: task.to, content: task.content, corrId });

    const messagePayload = {
      id: `msg-${now}-${Math.random().toString(36).slice(2, 8)}`,
      from: "tl" as const,
      to: task.to,
      content: task.content + "\n\n<corr:" + corrId + ">",
      timestamp: now,
      correlationId: corrId,
      // Phase 3 skip rule: the marker is added ONLY to members that actually
      // received a compaction attempt in this barrier (success or failure —
      // at most one per dispatch). Members skipped by the maxWait budget or
      // not over threshold carry NO marker, so the inline path naturally
      // gets its second chance.
      ...(attempted.has(task.to) ? { skipAutoCompact: true } : {}),
    };
    messageQueue.enqueue(messagePayload as TeamMessage);
  }

  return waitWithAllIdleCheck(pendingTasks, params.nextSteps, ctx, recoveryNote);
}
