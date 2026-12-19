import { isMemberRpcEvent, type MemberRpcEvent } from "../process/rpc-types";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberProcessHandle } from "../process/member-process";
import { transitionState } from "../session/state-machine";
import type { MemberOperationalState } from "../session/context";
import type { MessageQueue } from "../channel/message-queue";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { ProcessManager } from "../process/manager";
import type { AutoCompactRuntime } from "./auto-compact";
import type { MessageCoalescer } from "./message-coalescer";
import { markDedupProcessed, wasDedupProcessed } from "./dedup";
import { parseTeamMessageTag } from "./team-message-tag";
import type { DispatchSleepGate } from "./prompt-dispatch";
import {
  closeCompactionAndFlush,
  correctStateAfterPromptRejection,
  drainCoalescerOnProcessExit,
  drainPendingOnProcessExit,
} from "./compaction-cleanup";
import {
  cancelPendingAutoReply,
  extractAssistantText,
  scheduleAutoReply,
  shouldScheduleAutoReply,
} from "./auto-reply";

export { createSendToMember, type SendToMemberDeps } from "./send-to-member";
export { closeCompactionAndFlush } from "./compaction-cleanup";
export {
  dispatchPromptToMember,
  dispatchPromptTextToMember,
  isHandleDefinitelyNotRunning,
  type DispatchSleepGate,
  type PromptDispatchDeps,
} from "./prompt-dispatch";
export { hasAutoReplyText, shouldScheduleAutoReply } from "./auto-reply";
export { parseTeamMessageTag } from "./team-message-tag";
export { markDedupProcessed, wasDedupProcessed } from "./dedup";

// ── Constants ──────────────────────────────────────────────

// ── EventHandlerDeps ──────────────────────────────────────

export interface EventHandlerDeps {
  pi: ExtensionAPI;
  memberOpsStates: Map<string, MemberOperationalState>;
  messageQueue: MessageQueue;
  responseWaiter: ResponseWaiter;
  lastPendingCorrId: Map<string, string>;
  /** Map<dedupKey, timestamp> — replaces Set<string> + individual setTimeout pattern. */
  recentlyProcessedMessages: Map<string, number>;
  /** Optional ProcessManager for auto-restart handling on process exit. */
  processManager?: ProcessManager;
  /**
   * Track per-member last assistant text for auto-reply fallback.
   * Populated at message_end, consumed at agent_end auto-reply.
   */
  lastAssistantTexts?: Map<string, string>;
  /**
   * Members that sent team_send_message to TL in the current turn.
   * Cleared at agent_start, set at tool_execution_end for team_send_message to "tl".
   * Used to distinguish "member replied properly" from "member forgot to reply".
   */
  perTurnReplied?: Set<string>;
  /**
   * Pending auto-reply setTimeout references per member.
   * Set at agent_end when auto-reply is needed, cleared at agent_start or on tool reply.
   */
  pendingAutoReplies?: Map<string, NodeJS.Timeout>;
  /**
   * Optional activity hook for the Member Inspector (成员检视浮窗).
   * Called at the top of every member RPC event so UI observers can mark
   * tabs dirty and throttle a get_messages refetch — or, for streaming
   * deltas (message_start / message_update / message_end), assemble the
   * live partial message locally. Must be cheap — it fires on
   * high-frequency events like message_update.
   */
  onMemberActivity?: (memberName: string, event: MemberRpcEvent) => void;
  /**
   * Member process handles by name (Phase 1). Powers the get_state query
   * after prompt rejections and the compaction_end flush dispatch. Absent =
   * the corresponding branches are inert (legacy minimal setups).
   */
  memberHandles?: Map<string, MemberProcessHandle>;
  /**
   * Shared auto-compaction runtime (from createMessageChannel). Powers the
   * compaction_end consumption branch (endCompaction + flushPending + the
   * timeout mark) and the get_state state-correction query. Absent = the
   * corresponding branches are inert.
   */
  autoCompact?: AutoCompactRuntime | undefined;
  /**
   * Shared message coalescer (S1, 阶段 2, from createMessageChannel). The
   * agent_end branch flushes the receiver's merge bucket (batch boundary),
   * the compaction_end branch flushes defensively and process_exit/error
   * drains it. Absent = the corresponding branches are inert (no S1
   * behavior in legacy minimal setups).
   */
  coalescer?: MessageCoalescer | undefined;
  /**
   * 休眠拦截（阶段 2）：压缩结束后补发的积压消息同样走发送层——目标是休眠
   * 成员时进待发队列并唤醒（结构上罕见：释放前置条件要求压缩积压为空）。
   * Absent = 旧行为。
   */
  sleep?: DispatchSleepGate | undefined;
}

// ── createMemberEventHandler ───────────────────────────────
// Creates the onEvent callback for a member process handle.
// Handles: agent_start, agent_end, tool_execution_end (team_send_message),
//          message_end (<team-message> backup + auto-reply tracking),
//          process_exit, process_error.

export function createMemberEventHandler(
  memberName: string,
  deps: EventHandlerDeps
): (event: unknown) => void {
  // Per-member state-event generation (review fix 建议 2): bumped on every
  // state-affecting event (agent_start / agent_end / process_exit /
  // process_error). The async rejection correction captures it at rejection
  // time and skips applying when it changed — a newer authority (a real turn
  // / a crash) owns the state while the get_state answer was in flight.
  let stateGeneration = 0;

  return (event: unknown) => {
    if (!isMemberRpcEvent(event)) return;
    const {
      memberOpsStates: states,
      messageQueue: mq,
      responseWaiter: rw,
      lastPendingCorrId: lpc,
      recentlyProcessedMessages: rpm,
    } = deps;

    // Notify activity observers (Member Inspector dirty-marking). Cheap and
    // synchronous; the observer is responsible for throttling any follow-up.
    // The FULL event is passed so stream deltas (message_start / message_update
    // / message_end) can be assembled into a live partial message instead of
    // waiting for the refetch.
    if (typeof event?.type === "string") {
      try {
        deps.onMemberActivity?.(memberName, event);
      } catch {
        // N4: activity observers (Member Inspector / activity tracker) are
        // best-effort display consumers — an observer bug must never break
        // the state machine updates that follow in this handler.
      }
    }

    // ── Surface fire-and-forget prompt rejections from the member's RPC layer ──
    // Channel prompts go through sendCommand (no id attached, no response
    // consumer). If the member's pi rejects the prompt, the error response
    // arrives here as a plain event — without this branch it is silently
    // swallowed: the member never receives the message and team_send_and_wait
    // hangs until the all-idle fallback. Responses WITH an id belong to
    // sendCommandAndWait callers (stats / compact / Member Inspector), which
    // consume their own errors — skip those.
    if (
      event.type === "response" &&
      event.command === "prompt" &&
      event.success === false &&
      event.id === undefined
    ) {
      const reason = typeof event.error === "string" ? event.error : "未知原因";
      const pendingCorrId = lpc.get(memberName);
      if (pendingCorrId) {
        rw.resolveIfWaiting(
          pendingCorrId,
          memberName,
          `[消息未送达] 成员 "${memberName}" 的 pi 进程拒收了任务消息：${reason}`
        );
        lpc.delete(memberName);
      }
      // Honest notification (Phase 1, beta E): the message is LOST — the
      // member's pi rejected the prompt. The old wording ("已直接派发任务")
      // claimed the opposite. 核对退回 1: when the rejected prompt was the
      // member's most recent merged package, the blast radius is stated
      // (「合并包含 N 条消息」; the count is consumed once). The state
      // correction below restores the operational state to what the member
      // actually reports (compacting / idle) — never a fabricated `working`
      // (that was the permanent-hang black hole after a compaction timeout).
      const mergedNote =
        deps.coalescer !== undefined
          ? (() => {
              const n = deps.coalescer!.takeMergedCount(memberName);
              return n !== undefined ? `（合并包含 ${n} 条消息）` : "";
            })()
          : "";
      deps.pi.sendMessage({
        customType: "team-route",
        content: `⚠ 成员 "${memberName}" 拒收了消息通道下发的 prompt${mergedNote}，消息未送达（已丢失，请稍后重试）。\n原因：${reason}\n已查询成员实际状态并按实际恢复；若成员仍在压缩，积压消息将在压缩结束后自动补发。`,
        display: true,
      });
      // State correction: ask the member (get_state.isCompacting) instead of
      // guessing — the most common rejection cause is a compaction still
      // running on the member side (the TL-side timeout lease expired while
      // the member-side compaction continued). Async, fail-open. The snapshot
      // pins the state + generation at rejection time so a STALE query answer
      // (a real turn / a crash arriving during the ≤3s window) never
      // overwrites newer state (review fix 建议 2).
      const stateSnapshot = {
        state: states.get(memberName) ?? "idle",
        generation: stateGeneration,
      };
      void correctStateAfterPromptRejection(memberName, deps, stateSnapshot, () => stateGeneration);
      return;
    }

    // ── Compaction lifecycle (Phase 1: event-driven exit) ──
    // compaction_end is the authoritative heartbeat: it fires on the member
    // side whenever a compaction actually finishes (success or failure). The
    // TL-side timeout lease says nothing about the member-side state — this
    // branch is the event-driven counterpart of the lease: exit compacting
    // (compacting → idle) and flush messages queued while the compaction
    // ran (→ working → agent_end → idle full chain). Without it, a
    // compaction that outlived the lease would leave the member stuck in
    // compacting/working forever (F7 blind spot — the wait tools' all-idle
    // check would never release).
    if (event.type === "compaction_end") {
      const runtime = deps.autoCompact;
      if (!runtime) return; // no shared runtime → nothing to reset/flush
      // Heartbeat accounting (Phase 2): the batch barrier marks a member
      // attempted when its compaction settled via the event; compactNow
      // suppresses the near-miss stale mark when a heartbeat arrived during
      // the lease. Counted in BOTH paths below (in-flight record + close).
      runtime.markCompactionEnd(memberName);
      // In-flight lease: the member emits compaction_end BEFORE the compact
      // response (agent-session.js emits, rpc-mode.js writes the response
      // afterwards), so during a healthy in-lease compaction this branch runs
      // while compactNow still awaits the response. The lease-owning flow
      // (inline post-compact path / batch barrier) owns the exit
      // (endCompaction) and the ORDERED flush (current message first, then
      // pending FIFO) — acting here would (a) invert the dispatch order
      // (pending B before the triggering A) and (b) reset compacting early,
      // opening a double-compaction window before the response settles
      // (Phase-1 review fix, 重要). Defer and return. Only lease-expired
      // heartbeats (timeout already settled the lease) fall through to the
      // exit+flush below.
      if (runtime.hasInFlightCompaction(memberName)) {
        return;
      }
      closeCompactionAndFlush(deps, memberName);
      // S1 (阶段 2): 压缩结束 = 防御性 flush 点——桶非空则合并派发（幂等无副作用）。
      // 防御性隔离（同 agent_end，复审建议 3）。
      try {
        deps.coalescer?.flush(memberName);
      } catch {
        /* isolate */
      }
      return;
    }

    // ── Member operational state tracking (via pure state machine) ──
    if (event.type === "agent_start") {
      // Bump the state-generation: a real turn is the newest authority — the
      // async rejection correction must not overwrite its state (建议 2).
      stateGeneration++;
      states.set(memberName, transitionState(states.get(memberName) ?? "idle", { type: "task_started" }));

      // 核对退回 1: a new turn means the previous merged-package dispatch
      // (successful or not) is no longer "the most recent dispatch" — clear
      // the annotation count so a later failure never carries a stale
      // merged-package note.
      deps.coalescer?.clearMergedCount(memberName);

      // Cancel any pending auto-reply — more turns are coming
      cancelPendingAutoReply(memberName, deps);
      // Clear per-turn reply flag to track fresh for this new turn
      deps.perTurnReplied?.delete(memberName);

      return;
    }
    if (event.type === "agent_end") {
      // Bump the state-generation (see agent_start).
      stateGeneration++;
      states.set(memberName, transitionState(states.get(memberName) ?? "idle", { type: "task_completed" }));

      // S1 (阶段 2): 回合结束 = 批边界 → flush 合并桶。积压消息作为一次合并
      // prompt 派发（一个 working 周期），状态机/等待工具/all-idle 检测天然兼容。
      // 防御性隔离（复审建议 3）：flush 派发异常不得破坏状态机更新。
      try {
        deps.coalescer?.flush(memberName);
      } catch {
        /* isolate — display/auxiliary path must never break the state machine */
      }

      // Agent turn ended. If member has a pending TL request and didn't
      // call team_send_message this turn, schedule an auto-reply — but NEVER
      // for a retry terminal (willRetry: the last text is an error response;
      // the next successful turn re-evaluates).
      // The timeout is cancelled by:
      //   - next agent_start (more turns coming), OR
      //   - team_send_message tool execution (member replied properly)
      const pendingCorrId = lpc.get(memberName);
      const hasReplied = deps.perTurnReplied?.has(memberName);
      if (
        shouldScheduleAutoReply({
          willRetry: event.willRetry === true,
          hasPendingCorrId: !!pendingCorrId,
          hasReplied: hasReplied === true,
        })
      ) {
        scheduleAutoReply(memberName, deps);
      }

      return;
    }

    // Primary: team_send_message tool result
    if (
      event.type === "tool_execution_end" &&
      event.toolName === "team_send_message"
    ) {
      const teamMsg = event.result?.details?.teamMessage;
      if (!teamMsg) return;

      // D6 防绕过加固（P2，防御纵深）：from 交叉校验。member.ts 硬绑定
      // `const from = role`，现状 LLM 无法谎报（teamMsg.from === memberName）
      // ——但 event-handler 曾直接信任工具回传的 teamMsg.from（dedup/corr/入队
      // 三处），字段来源未来演化可能出现裂口。统一以真实成员名为准。
      const trueFrom = memberName;

      // Record fingerprint for de-duplication (Map-based, auto-pruning)
      const dedupKey = `${trueFrom}:${teamMsg.content?.slice(0, 80) ?? ""}`;
      markDedupProcessed(rpm, dedupKey);

      // Auto-populate correlation ID (only for TL-directed messages).
      // Always use the stored corr from lpc as ground truth — the member's
      // own corr tag is unreliable and often wrong. Set correlationId on the
      // TeamMessage object so sendToTl uses it directly (bypassing content parsing).
      const to = typeof teamMsg.to === "string" ? teamMsg.to : "";
      let content = typeof teamMsg.content === "string" ? teamMsg.content : "";
      let correlationId: string | undefined;
      if (to === "tl") {
        const stored = lpc.get(trueFrom);
        if (stored) {
          correlationId = stored;
          // Strip any existing wrong corr tag and use the stored one instead
          content = content.replace(/<corr:[a-zA-Z0-9_-]+>/g, "").trim();
          content = content + `\n\n<corr:${stored}>`;
        }

        // Mark this member as having replied — prevents auto-reply at agent_end
        deps.perTurnReplied?.add(trueFrom);
        // Cancel any pending auto-reply — member replied properly via tool
        cancelPendingAutoReply(trueFrom, deps);
      }
      mq.enqueue({
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: trueFrom,
        to,
        subject: teamMsg.subject,
        content,
        correlationId,
        timestamp: teamMsg.timestamp ?? Date.now(),
      });
      return;
    }

    // Backup: check assistant text for <team-message> tags
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const text = extractAssistantText(event.message);

      // Store the last assistant text for potential auto-reply
      deps.lastAssistantTexts?.set(memberName, text);

      const parsed = parseTeamMessageTag(text);
      if (!parsed) return;

      // De-duplication (Map-based, also removes expired entries)
      const dedupKey = `${memberName}:${parsed.content?.slice(0, 80) ?? ""}`;
      if (wasDedupProcessed(rpm, dedupKey)) return;

      // Auto-populate correlation ID for backup path.
      // Always use stored corr as ground truth (same logic as tool_execution_end path).
      let backupContent = parsed.content;
      let correlationId: string | undefined;
      if (parsed.to === "tl") {
        const stored = lpc.get(memberName);
        if (stored) {
          correlationId = stored;
          backupContent = backupContent.replace(/<corr:[a-zA-Z0-9_-]+>/g, "").trim();
          backupContent = backupContent + "\n\n<corr:" + stored + ">";
        }
      }
      mq.enqueue({
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: memberName,
        to: parsed.to,
        subject: parsed.subject,
        content: backupContent,
        correlationId,
        timestamp: Date.now(),
      });
      return;
    }

    // Handle process exit
    if (event.type === "process_exit") {
      const exitMemberName = event.memberName ?? memberName;
      // Bump the state-generation (see agent_start).
      stateGeneration++;
      // Clean up auto-reply tracking for this member
      cancelPendingAutoReply(exitMemberName, deps);
      deps.perTurnReplied?.delete(exitMemberName);

      const exitCode: number | null = event.exitCode ?? null;
      const isNormalExit =
        exitCode === null || exitCode === 0 || exitCode === 143;

      const currentState = states.get(exitMemberName) ?? "idle";
      states.set(exitMemberName, transitionState(currentState, {
        type: "process_exit",
        isCrashLoop: !isNormalExit,
      }));
      // Phase 2 (三出口之③): the process is gone — messages sitting in the
      // pending queue would be orphaned forever (no compaction_end will ever
      // flush them). Drain the queue, resolve the pending corrIds (消息未送
      // 达), consume the timeout mark silently (no future heartbeat to
      // notify) and notify the TL with a summary. Runs on intentional stops
      // too (wasRunning=false) — a stopped member orphans pending as well.
      drainPendingOnProcessExit(exitMemberName, deps);
      // S1 (阶段 2): 同模式——coalescer 桶里的消息也不会有 agent_end 来 flush
      // （进程已退出），drain + 通知条数（不补发）。
      drainCoalescerOnProcessExit(exitMemberName, deps);
      if (!event.wasRunning) return;

      if (!isNormalExit) {
        const pendingCorrId = lpc.get(exitMemberName);
        if (pendingCorrId) {
          rw.resolveIfWaiting(
            pendingCorrId,
            exitMemberName,
            "[成员进程已崩溃，消息无法送达]"
          );
          lpc.delete(exitMemberName);
        }
        deps.pi.sendMessage({
          customType: "team-message",
          content:
            `Member "${exitMemberName}" 进程异常退出（code: ${exitCode}），需检查崩溃原因。` +
            // 阶段 4（方案 §3.4.1 #4）：TL 收到崩溃通知的下一秒就在决定要不要重启，
            // 这里必须当场说明重启方式与两种重启的区别。
            `重启方式：start_member（默认尝试续接此前的上下文，实际是否续接以启动结果为准；需要干净上下文时传 fresh: true）。`,
          display: true,
          details: { crashEvent: event },
        });
      } else {
        deps.pi.sendMessage({
          customType: "team-message",
          content: `Member "${exitMemberName}" 进程已正常停止（code: ${exitCode}）。`,
          display: true,
        });
      }

      // Notify ProcessManager for auto-restart handling (only for unexpected exits)
      deps.processManager?.handleExit(exitMemberName, exitCode);

      return;
    }

    if (event.type === "process_error") {
      const errMemberName = event.memberName ?? memberName;
      // Bump the state-generation (see agent_start).
      stateGeneration++;
      // Clean up auto-reply tracking
      cancelPendingAutoReply(errMemberName, deps);
      deps.perTurnReplied?.delete(errMemberName);

      const currentState = states.get(errMemberName) ?? "idle";
      states.set(errMemberName, transitionState(currentState, { type: "process_exit", isCrashLoop: true }));
      // Phase 2 (三出口之③): same pending drain as process_exit.
      drainPendingOnProcessExit(errMemberName, deps);
      // S1 (阶段 2): 同 process_exit——清 coalescer 桶 + 通知。
      drainCoalescerOnProcessExit(errMemberName, deps);
      const pendingCorrId = lpc.get(errMemberName);
      if (pendingCorrId) {
        rw.resolveIfWaiting(
          pendingCorrId,
          errMemberName,
          "[成员进程错误，消息无法送达]"
        );
        lpc.delete(errMemberName);
      }
      deps.pi.sendMessage({
        customType: "team-message",
        content: `Member "${errMemberName}" 进程异常，需检查崩溃原因。`,
        display: true,
      });
      return;
    }
  };
}
