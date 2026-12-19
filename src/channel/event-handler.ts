import { errorMessage } from "../shared/errors";
import { isMemberRpcEvent, type MemberRpcEvent, type RpcMessage } from "../process/rpc-types";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberProcessHandle } from "../process/member-process";
import { transitionState } from "../session/state-machine";
import type { MemberOperationalState } from "../session/context";
import type { MessageQueue } from "../channel/message-queue";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { TeamMessage } from "../channel/types";
import type { ProcessManager } from "../process/manager";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import { DEFAULT_TIMEOUT_MINUTES } from "../settings/resolve-auto-compact";
import { createAutoCompactRuntime, type AutoCompactRuntime } from "./auto-compact";
import {
  createMessageCoalescer,
  DEFAULT_COALESCE_LIMITS,
  type MessageCoalescer,
  type CoalescedEntry,
} from "./message-coalescer";
import type { ResolvedMessageCoalescing } from "../settings/resolve-message-coalescing";

// ── Constants ──────────────────────────────────────────────

/** Max input length for parseTeamMessageTag (prevents regex backtracking). */
const MAX_PARSE_LENGTH = 100_000;

/** TTL for recentlyProcessedMessages dedup entries. */
const DEDUP_TTL_MS = 60_000;
/** Max entries in recentlyProcessedMessages dedup map. */
const DEDUP_MAX_SIZE = 500;

// ── EventHandlerDeps ──────────────────────────────────────

/**
 * 休眠/唤醒期的发送层拦截（阶段 2，方案 §4.6）：由 member-wake 服务实现。
 * 返回 true = 消息已被接管（进入待发队列 + 后台唤醒），调用方立即返回；
 * 返回 false = 交给原有派发路径（含「未运行」拒绝文案）。
 */
export interface DispatchSleepGate {
  interceptDispatch(receiver: string, message: TeamMessage): boolean;
}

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

// ── Dedup helpers ───────────────────────────────────────────
// Replace individual setTimeout(delete, 60s) with timestamp-based
// Map pruning. On each insertion, expired entries are cleaned up
// and a max-size cap prevents unbounded growth.

/**
 * Mark a dedup key as processed, storing its expiry timestamp.
 * Lazy cleanup: only prunes expired entries when size exceeds 2x max.
 * Typical case is O(1) — just a map set.
 */
export function markDedupProcessed(
  map: Map<string, number>,
  key: string
): void {
  const expiry = Date.now() + DEDUP_TTL_MS;
  map.set(key, expiry);

  // Lazy cleanup: only prune when map exceeds 2x the max size
  if (map.size > DEDUP_MAX_SIZE * 2) {
    const now = Date.now();
    for (const [k, ts] of map) {
      if (ts < now) {
        map.delete(k);
      }
    }
  }
}

/**
 * Check if a dedup key was recently processed (within DEDUP_TTL_MS).
 * Lazily removes the entry if expired (single-entry cleanup).
 */
export function wasDedupProcessed(
  map: Map<string, number>,
  key: string
): boolean {
  const expiry = map.get(key);
  if (expiry === undefined) return false;
  if (Date.now() > expiry) {
    map.delete(key);
    return false;
  }
  return true;
}

// ── parseTeamMessageTag ────────────────────────────────────
// R1-M-2: Strict non-greedy regex with input length guard.
// R1-L-7: Input length check to prevent regex backtracking DoS.

export function parseTeamMessageTag(
  text: string
): { to: string; subject?: string | undefined; content: string } | null {
  // R1-L-7: Guard against excessively long input to prevent regex backtracking
  if (text.length > MAX_PARSE_LENGTH) {
    return null;
  }

  // R1-M-2: Strict non-greedy pattern
  //   - to="..." is required and must be a non-empty quoted string
  //   - subject="..." is optional
  //   - [\s\S]*? is non-greedy so </team-message> closes at the first occurrence
  const m = text.match(
    /<team-message\s+to="([^"]+)"(?:\s+subject="([^"]*)")?>([\s\S]*?)<\/team-message>/
  );
  if (!m) return null;
  return { to: m[1], subject: m[2] || undefined, content: m[3].trim() };
}

// ── Helper: extract assistant text from message_end event ──

function extractAssistantText(message: RpcMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((c) => {
        if (typeof c === "object" && c !== null) return c.text ?? "";
        return String(c);
      })
      .join(" ");
  }
  return "";
}

// ── Auto-reply timeout (ms) ────────────────────────────────
// Must be long enough to survive inter-turn gaps in multi-turn agent sessions
// but short enough that team_send_and_wait doesn't hang indefinitely.
// Tool execution (file reads, simple operations) typically completes well
// under 3s; LLM-only turns (thinking) may take longer, but agent_start
// will fire and cancel the pending auto-reply.
const AUTO_REPLY_TIMEOUT_MS = 3000;

/** Cancel a pending auto-reply timeout for a member, if any. */
function cancelPendingAutoReply(memberName: string, deps: EventHandlerDeps): void {
  const timer = deps.pendingAutoReplies?.get(memberName);
  if (timer) {
    clearTimeout(timer);
    deps.pendingAutoReplies?.delete(memberName);
  }
}

/**
 * 代回复触发条件（阶段 3，纯函数）：只有「非重试性回合结束 + 有未结算的 corr
 * + 本轮未用回复工具」才排代回复。
 *
 * `willRetry === true` 的 agent_end 之后 pi 会退避重跑本轮，此时最后一段文本
 * 是错误响应，绝不能当答案；下一次成功回合的 agent_end 会重新判定。
 */
export function shouldScheduleAutoReply(input: {
  willRetry?: boolean;
  hasPendingCorrId: boolean;
  hasReplied: boolean;
}): boolean {
  return input.willRetry !== true && input.hasPendingCorrId && !input.hasReplied;
}

/**
 * 代回复文本守卫（阶段 3，纯函数）：只有非空（含非全空白）文本才能作为回答。
 * 空白文本不产生任何回复（不凭空造占位文案），由等待结果的「未收到回复」
 * 如实呈现。
 */
export function hasAutoReplyText(text: string | undefined): text is string {
  return typeof text === "string" && text.trim().length > 0;
}

/**
 * Schedule an auto-reply for a member that has a pending TL request
 * but hasn't called team_send_message. The reply uses the last assistant
 * text captured at message_end.
 */
function scheduleAutoReply(memberName: string, deps: EventHandlerDeps): void {
  // Cancel any existing pending auto-reply first
  cancelPendingAutoReply(memberName, deps);

  const timer = setTimeout(() => {
    deps.pendingAutoReplies?.delete(memberName);

    // Re-check: member might have been stopped or the corrId resolved
    const pendingCorrId = deps.lastPendingCorrId.get(memberName);
    if (!pendingCorrId) return;

    // 阶段 3：空文本不产生代回复（不凭空造占位文案）。不 resolve 该 corr，
    // 等待门控会以「未收到回复」如实呈现。
    const text = deps.lastAssistantTexts?.get(memberName);
    if (!hasAutoReplyText(text)) return;

    // Check if responseWaiter still has this corrId pending
    // resolveIfWaiting returns false if not found (already resolved or never existed)
    const resolved = deps.responseWaiter.resolveIfWaiting(
      pendingCorrId,
      memberName,
      text
    );
    if (resolved) {
      deps.lastPendingCorrId.delete(memberName);
    }
  }, AUTO_REPLY_TIMEOUT_MS);

  deps.pendingAutoReplies?.set(memberName, timer);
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

/**
 * Restore a member's operational state after a prompt rejection, based on
 * what the member's pi actually reports (get_state.isCompacting — "ask
 * instead of guess", beta form). A rejection is most often caused by a
 * compaction still running on the member side (the TL-side timeout lease
 * expired while the member-side compaction continued); the state left
 * behind is `working` and nothing would ever clear it — the wait tools'
 * all-idle check hangs forever.
 *
 * - isCompacting === true  → compacting (exit = the compaction_end branch):
 *   new messages then queue via sendToMember's compacting branch and are
 *   flushed when the compaction actually ends — a second compaction can
 *   structurally never start (double-compaction loop eliminated).
 * - isCompacting === false → idle (via the pure state machine,
 *   task_completed — a re-dispatch is then safe).
 * - query failure          → idle (conservative) + notify.
 * - handle / runtime unavailable → no-op (cannot query; leave as-is).
 *
 * Staleness guard (review fix 建议 2): the query window is up to 3s. If a
 * real turn (agent_start/agent_end) or a process exit arrives during it,
 * the answer is STALE — applying it would overwrite the newer state (e.g.
 * a false idle over a running turn, releasing the wait tools early; or a
 * stale compacting over a new prompt). Apply only when the state is
 * unchanged since the rejection AND no state-affecting event arrived.
 * Note: compaction_end is deliberately NOT counted — on the single pipe, a
 * TRUE answer is always written before the compaction_end event (the member
 * was still compacting when it answered), while a FALSE answer may arrive
 * after it (the member answered once the compaction ended) — and that
 * late-false is exactly the closing path (working → idle). Counting the
 * event would kill that path and strand the settled-lease heartbeat flow in
 * `working` (the branch's endCompaction is a no-op on working; only the
 * query answer can close it).
 */
async function correctStateAfterPromptRejection(
  memberName: string,
  deps: EventHandlerDeps,
  snapshot: { state: MemberOperationalState; generation: number },
  getCurrentGeneration: () => number
): Promise<void> {
  const handle = deps.memberHandles?.get(memberName);
  const runtime = deps.autoCompact;
  if (!handle || !runtime) return;

  const isCompacting = await runtime.queryCompactionState(memberName, handle);
  const states = deps.memberOpsStates;
  // Staleness guard: skip when a newer authority took over the state.
  if ((states.get(memberName) ?? "idle") !== snapshot.state) return;
  if (getCurrentGeneration() !== snapshot.generation) return;
  if (isCompacting === true) {
    states.set(
      memberName,
      transitionState(states.get(memberName) ?? "idle", { type: "compaction_confirmed" })
    );
    return;
  }
  states.set(
    memberName,
    transitionState(states.get(memberName) ?? "idle", { type: "task_completed" })
  );
  if (isCompacting === null) {
    deps.pi.sendMessage({
      customType: "team-route",
      content: `⚠ 查询成员 "${memberName}" 实际状态失败，已按保守选择恢复为 idle。若该成员实际仍在压缩，请稍后检视其状态。`,
      display: true,
    });
  }
}

/**
 * Phase 2 (三出口之③): drain a member's pending queue after its process
 * exits/errors. Messages queued during a compaction would be orphaned
 * forever — no compaction_end will ever flush them (the process is gone).
 * Resolves each queued message's corrId with the 消息未送达 semantics,
 * consumes the timeout mark silently (no future heartbeat to notify), and
 * notifies the TL with a content summary so the work can be re-dispatched
 * after a restart. No-op when nothing is queued. Runs on intentional stops
 * too (a stopped member orphans pending just the same).
 */
function drainPendingOnProcessExit(memberName: string, deps: EventHandlerDeps): void {
  const runtime = deps.autoCompact;
  if (!runtime) return;
  const pending = runtime.flushPending(memberName);
  // Consume silently — a later compaction_end (from a NEW process) must not
  // mis-fire the timeout notification.
  runtime.takeCompactionTimeout(memberName);
  if (pending.length === 0) return;
  for (const msg of pending) {
    if (msg.correlationId) {
      deps.responseWaiter.resolveIfWaiting(
        msg.correlationId,
        memberName,
        `[消息未送达] 成员 "${memberName}" 进程已退出，其待派发消息已移除`
      );
    }
  }
  const lpcCorr = deps.lastPendingCorrId.get(memberName);
  if (lpcCorr && pending.some((m) => m.correlationId === lpcCorr)) {
    deps.lastPendingCorrId.delete(memberName);
  }
  const summary = pending.map((m) => m.content.slice(0, 60)).join(" | ");
  deps.pi.sendMessage({
    customType: "team-message",
    content: `⚠ 成员 "${memberName}" 进程已退出，其待派发队列中的 ${pending.length} 条消息已移除（概要：${summary}）。进程重启后请重新派发。`,
    display: true,
  });
}

/**
 * S1 (阶段 2): drain a member's coalescer bucket after its process
 * exits/errors. Messages sitting in the merge bucket would be orphaned
 * forever — no agent_end will ever flush them (the process is gone).
 * Notifies the TL with the dropped count (「含 N 条消息的合并包未送达」,
 * 复用 drainPendingOnProcessExit 模式) and clears the bucket. No-op when
 * the bucket is empty.
 */
function drainCoalescerOnProcessExit(memberName: string, deps: EventHandlerDeps): void {
  const coalescer = deps.coalescer;
  if (!coalescer) return;
  const drained = coalescer.drain(memberName);
  if (drained.length === 0) return;
  deps.pi.sendMessage({
    customType: "team-message",
    content: `⚠ 成员 "${memberName}" 进程已退出，其待派发合并包中的 ${drained.length} 条消息未送达（已丢弃，不补发）。`, display: true,
  });
}

// ── createSendToMember ─────────────────────────────────────
// Creates the sendToMember callback used by the router config.

/**
 * Dependencies shared by the inline dispatch path (createSendToMember) and
 * the compaction_end flush path (createMemberEventHandler). Both dispatch
 * channel prompts to member handles with identical semantics.
 */
export interface PromptDispatchDeps {
  pi: ExtensionAPI;
  memberOpsStates: Map<string, MemberOperationalState>;
  memberHandles: Map<string, MemberProcessHandle>;
  lastPendingCorrId: Map<string, string>;
  responseWaiter: ResponseWaiter;
  /**
   * Shared message coalescer (S1, 阶段 2) — lets the dispatch-error branch
   * annotate 「合并包含 N 条消息」 when the failed dispatch was a merged
   * package (核对退回 1). Absent = plain per-message notification.
   */
  coalescer?: MessageCoalescer | undefined;
  /**
   * 休眠拦截（阶段 2）：休眠/释放中/唤醒中的成员 → 入 outbox + 后台唤醒。
   * 必须在 `isHandleDefinitelyNotRunning` 早退之前判定（否则会被当成
   * 「已停止」直接通知未送达）。缺省 = 旧行为。
   */
  sleep?: DispatchSleepGate | undefined;
}

/** Build the channel prompt text for a TeamMessage. */
function buildPromptMessage(msg: TeamMessage): string {
  return `[消息通道 - 来自 ${msg.from}]\n${msg.subject ? `主题：${msg.subject}\n` : ""}${msg.content}`;
}

/**
 * 阶段 5（方案 §3.5.2）：只有「能查到状态且明确不是 running」才算**确定未运行**。
 *
 * 口径（何谓确定未运行）：
 * - `running` 是唯一的「可能可达」值 → 不拦截；
 * - `stopped` / `error` / 其它非 `running` 的字面值 → 确定未运行（不会再接受新回合）；
 * - `stopped` 且 PID 还没清空（正在停止中）也归入：已置停止态 = 不会再接新任务，
 *   此时派发要么被句柄拒绝、要么进了 pi 的退出流程而被丢弃——都不会变成一次
 *   成功的派发。（重复启动守卫那边之所以把 stopped+PID 单列，是因为那里「稍后重试」
 *   是有效出路；派发侧没有重试语义，所以与 stopped 等义。）
 * - 未知（句柄缺 `getState`、查询抛错、状态不是字符串）→ **不拦截**（fail-open）：
 *   部分测试替身/最小装配的句柄本来就没有状态查询，误伤比放过更贵；真正的发送失败
 *   仍由调用方 catch 分支收尾（恢复状态 + 通知）。
 */
export function isHandleDefinitelyNotRunning(handle: MemberProcessHandle): boolean {
  const getState = (handle as Partial<MemberProcessHandle>).getState;
  if (typeof getState !== "function") return false;
  try {
    const state = getState.call(handle);
    if (!state || typeof state.status !== "string") return false;
    return state.status !== "running";
  } catch {
    return false;
  }
}

/**
 * 派发失败的统一收尾：标记等待失败（corrId 消费一次）+ 通知 TL。
 * 阶段 5 的「派发前拦截」与「发送抛错」共用这一条通道，避免两处文案漂移。
 */
function failDispatchAndNotify(
  deps: PromptDispatchDeps,
  memberName: string,
  reason: string
): void {
  const pendingCorrId = deps.lastPendingCorrId.get(memberName);
  if (pendingCorrId) {
    deps.responseWaiter.resolveIfWaiting(pendingCorrId, memberName, reason);
    deps.lastPendingCorrId.delete(memberName);
  }
  deps.pi.sendMessage({ customType: "team-route", content: reason, display: true });
}

/**
 * Fire-and-forget prompt dispatch to a member handle: mark the member
 * working (task_started), then sendCommand with streamingBehavior followUp
 * (pi queues the prompt when the member is still streaming — a dispatch is
 * never lost to "Agent is already processing" rejections). On sendCommand
 * failure: resolve any pending wait and notify the TL (fail-open).
 */
export function dispatchPromptToMember(
  deps: PromptDispatchDeps,
  memberName: string,
  msg: TeamMessage
): void {
  // 休眠拦截（阶段 2）：入 outbox + 后台唤醒后，用**原始信封**重放
  // （不会多加一层 `[消息通道 - 来自 …]` 前缀）。放在这里而不是
  // dispatchPromptTextToMember 里，是因为文本重放无法还原信封。
  if (deps.sleep?.interceptDispatch(memberName, msg)) return;
  dispatchPromptTextToMember(deps, memberName, buildPromptMessage(msg));
}

/**
 * Direct text-dispatch variant of dispatchPromptToMember (P2): same working
 * mark + followUp queueing + fail-open failure notification semantics, but
 * the caller owns the prompt text (peer-blocked ack notices use their own
 * anchored wording rather than the `[消息通道 - 来自 …]` channel prefix).
 */
export function dispatchPromptTextToMember(
  deps: PromptDispatchDeps,
  memberName: string,
  promptText: string
): void {
  const handle = deps.memberHandles.get(memberName);
  if (!handle) return;

  // 说明（阶段 2）：休眠拦截放在 dispatchPromptToMember（有原始信封可重放）与
  // dispatchWithAutoCompact（入口第一行）两处，不放这里——本函数只有裸文本，
  // 重放会不得不重新套 `[消息通道 - 来自 …]` 前缀，破坏 P2 回执等自带锚点的文案。
  // 覆盖性：经 dispatchPromptToMember 的调用已在上一层拦截；本函数的其余调用方
  // 只有「成员互发被拦截」的回执，其目标是消息的**发送者**（必然在运行），
  // 结构上不可能是休眠成员。万一真的撞上，下面的「未运行」分支会响亮通知 TL。

  // ② 派发前检查（阶段 5，方案 §3.5.2）：真正发送前就明确知道句柄未在运行
  // → 不写乐观的「工作中」标记，通知未送达 + 标记等待失败 + 直接返回。
  // 这一层覆盖广播、合并包 flush、压缩结束后的补发等不经工具层校验的路径。
  if (isHandleDefinitelyNotRunning(handle)) {
    const mergedNote = deps.coalescer
      ? (() => {
          const n = deps.coalescer!.takeMergedCount(memberName);
          return n !== undefined ? `（合并包含 ${n} 条消息）` : "";
        })()
      : "";
    failDispatchAndNotify(
      deps,
      memberName,
      `消息未送达：成员 "${memberName}" 当前未在运行（已停止或崩溃）${mergedNote}。` +
        `请先 start_member("${memberName}") 后再派发。`
    );
    return;
  }

  // 写入乐观的「工作中」标记前记住原值：发送抛错时要恢复它（③）。
  const previousState = deps.memberOpsStates.get(memberName) ?? "idle";
  deps.memberOpsStates.set(
    memberName,
    transitionState(previousState, { type: "task_started" })
  );
  try {
    handle.sendCommand({
      type: "prompt",
      message: promptText,
      // If the member's agent is still streaming (working, or inside its
      // post-agent_end settlement window — auto-retry / auto-compaction /
      // listener drain), pi queues this prompt as a followUp instead of
      // rejecting it. No effect when the member is idle.
      streamingBehavior: "followUp",
    });
  } catch (err) {
    // ③ 失败恢复（阶段 5，方案 §3.5.2）：把刚才写入的「工作中」恢复为写入前的
    // 值——但先比较再写：发送期间进程退出事件可能已写入真实状态
    // （stopped/crashed），无条件恢复会覆盖真相。
    if (deps.memberOpsStates.get(memberName) === "working") {
      deps.memberOpsStates.set(memberName, previousState);
    }
    // 核对退回 1: when the failed dispatch was the member's most recent
    // merged package, the notification states the batch size (「合并包含
    // N 条消息」) so the TL knows the blast radius of the loss. The count is
    // consumed once (takeMergedCount) — a later single-message failure never
    // carries a stale annotation.
    const mergedNote = deps.coalescer
      ? (() => {
          const n = deps.coalescer!.takeMergedCount(memberName);
          return n !== undefined ? `（合并包含 ${n} 条消息）` : "";
        })()
      : "";
    const reason = `发送消息给成员 "${memberName}" 失败${mergedNote}：${errorMessage(err)}`;
    failDispatchAndNotify(deps, memberName, reason);
  }
}

/** Adapt close-deps (or EventHandlerDeps) to PromptDispatchDeps; null when memberHandles is absent. */
function toPromptDispatchDeps(deps: CompactionCloseDeps): PromptDispatchDeps | null {
  if (!deps.memberHandles) return null;
  return {
    pi: deps.pi,
    memberOpsStates: deps.memberOpsStates,
    memberHandles: deps.memberHandles,
    lastPendingCorrId: deps.lastPendingCorrId,
    responseWaiter: deps.responseWaiter,
    coalescer: deps.coalescer,
    sleep: deps.sleep,
  };
}

/** Dependencies of the shared compaction-lifecycle close (Phase 2). */
interface CompactionCloseDeps {
  pi: ExtensionAPI;
  memberOpsStates: Map<string, MemberOperationalState>;
  memberHandles?: Map<string, MemberProcessHandle>;
  lastPendingCorrId: Map<string, string>;
  responseWaiter: ResponseWaiter;
  autoCompact?: AutoCompactRuntime | undefined;
  /** Forwarded to PromptDispatchDeps for merged-package failure annotations (核对退回 1). */
  coalescer?: MessageCoalescer | undefined;
  /** Forwarded to PromptDispatchDeps: 休眠拦截（阶段 2，压缩补发兜底）。 */
  sleep?: DispatchSleepGate | undefined;
}

/**
 * Close a compaction lifecycle: consume the timeout mark (once), exit
 * compacting (compacting → idle) and flush pending messages in FIFO order
 * (dispatched via the shared prompt path). When the lease had previously
 * expired (mark present), notify the TL — the normal path stays silent.
 *
 * Shared by the compaction_end event branch (primary exit) and the
 * waitCompactionIdle fallback (event loss / auto-restart). Idempotent: the
 * mark is consumed exactly once and the pending queue is drained once, so a
 * second close (e.g. the event arriving after the poll already released) is
 * a no-op.
 */
export function closeCompactionAndFlush(deps: CompactionCloseDeps, memberName: string): void {
  const runtime = deps.autoCompact;
  if (!runtime) return;
  const timedOutAt = runtime.takeCompactionTimeout(memberName);
  runtime.endCompaction(memberName);
  const flushed = runtime.flushPending(memberName);
  const dispatch = toPromptDispatchDeps(deps);
  if (dispatch) {
    for (const pendingMsg of flushed) {
      dispatchPromptToMember(dispatch, memberName, pendingMsg);
    }
  }
  if (timedOutAt !== undefined) {
    const minutes = Math.max(1, Math.round((Date.now() - timedOutAt) / 60_000));
    deps.pi.sendMessage({
      customType: "team-message",
      content:
        flushed.length > 0
          ? `⚠ 成员 "${memberName}" 的压缩已于 ${minutes} 分钟后结束，积压消息已自动补发。`
          : `⚠ 成员 "${memberName}" 的压缩已于 ${minutes} 分钟后结束。`,
      display: true,
    });
  }
}

export interface SendToMemberDeps {
  pi: ExtensionAPI;
  memberOpsStates: Map<string, MemberOperationalState>;
  memberHandles: Map<string, MemberProcessHandle>;
  /** ResponseWaiter for resolving pending team_send_and_wait when routing fails. */
  responseWaiter: ResponseWaiter;
  /** Correlation IDs for pending team_send_and_wait requests. */
  lastPendingCorrId: Map<string, string>;
  /**
   * Resolve the effective Auto-Compaction config. Called on every dispatch
   * so settings changes mid-session take effect. Absent = feature disabled.
   */
  getAutoCompact?: (() => ResolvedAutoCompact) | undefined;
  /**
   * Shared auto-compaction runtime. When provided (see createMessageChannel),
   * the inline dispatch path and the batch pre-check barrier (tl-tools)
   * share ONE pending/flush mechanism — messages queued during a compaction
   * started by either path are never orphaned. Absent = a private runtime is
   * created (behavior unchanged).
   */
  autoCompact?: AutoCompactRuntime | undefined;
  /**
   * Shared message coalescer (S1, 阶段 2). When provided (see
   * createMessageChannel), the event handler flushes/drains the SAME
   * instance (agent_end batch boundary / process-exit drain). Absent = a
   * private instance is created (messages still coalesce at the dispatch
   * layer; corrId arrivals flush the bucket; process-exit drain is inert).
   */
  coalescer?: MessageCoalescer | undefined;
  /**
   * Resolve the effective message-coalescing config. Called on every
   * dispatch so /team setting changes take effect immediately. Absent =
   * defaults (enabled: true, 5 条 / 4000 字符).
   */
  getCoalescing?: (() => ResolvedMessageCoalescing) | undefined;
  /** 休眠拦截（阶段 2）：见 DispatchSleepGate。缺省 = 旧行为。 */
  sleep?: DispatchSleepGate | undefined;
}

export function createSendToMember(
  deps: SendToMemberDeps
): (memberName: string, msg: TeamMessage) => void {
  const { pi, memberOpsStates, memberHandles } = deps;

  // Shared auto-compaction runtime: all compaction primitives (state
  // transitions, pending queue, flush) live here so the inline path and the
  // batch pre-check barrier use the same pending/flush mechanism.
  const autoCompact = deps.autoCompact ?? createAutoCompactRuntime(memberOpsStates);

  // Shared message coalescer (S1, 阶段 2): per-receiver merge buckets for
  // member→member messages without a wait chain. The event handler flushes
  // the SAME instance at agent_end (batch boundary) / compaction_end
  // (defensive) / process_exit (drain) — bucket state is never split.
  // getCoalescing is injected as the per-flush limits resolver so configured
  // non-default limits take effect at EVERY flush point (复审建议 1).
  const coalescer = deps.coalescer ?? createMessageCoalescer(deps.getCoalescing);

  // Prompt dispatch deps — shared with the compaction_end flush path so
  // both use the exact same send semantics (working mark + followUp).
  const promptDeps: PromptDispatchDeps = {
    pi,
    memberOpsStates,
    memberHandles,
    sleep: deps.sleep,
    lastPendingCorrId: deps.lastPendingCorrId,
    responseWaiter: deps.responseWaiter,
    coalescer,
  };

  // Compaction-lifecycle close deps — shared by the compaction_end branch
  // (via the handler) and the Phase-2 fallback watcher below.
  const closeDeps: CompactionCloseDeps = {
    pi,
    memberOpsStates,
    memberHandles,
    lastPendingCorrId: deps.lastPendingCorrId,
    responseWaiter: deps.responseWaiter,
    autoCompact,
    coalescer,
  };

  /** Auto-compaction notices go to the TL session as team messages. */
  function notify(content: string): void {
    pi.sendMessage({ customType: "team-message", content, display: true });
  }

  // ── S1 (阶段 2): coalescer flush — merged-package build + full dispatch ──
  // The flusher is registered on the shared coalescer instance so the event
  // handler (agent_end / compaction_end) can trigger flushes that go through
  // the EXACT same dispatch path as the entry point — including ONE
  // auto-compaction check for the whole merged package (省 RPC) and the
  // compacting/queue branches (a merged package that triggers a compaction
  // enters the compaction pending queue as a single message).
  let mergedPackageSeq = 1;

  function buildMergedMessage(receiver: string, entries: CoalescedEntry[]): TeamMessage {
    const total = entries.length;
    const lines = entries.map((e, i) => {
      const head = `【消息 ${i + 1}/${total}｜来自 ${e.sender}】`;
      return e.subject ? `${head}主题：${e.subject}\n${e.content}` : `${head}${e.content}`;
    });
    return {
      id: `coalesced-${receiver}-${Date.now()}-${mergedPackageSeq++}`,
      from: entries[0].sender,
      to: receiver,
      content:
        `[消息通道 - 来自 ${entries[0].sender}]（合并包：共 ${total} 条未处理消息，请在一个回合内全部处理）\n` +
        lines.join("\n") +
        `\n处理要求：逐条处理；如需分别回复，请在回复中注明对应消息编号（如「回复 2：…」）。`,
      timestamp: Date.now(),
    };
  }

  function flushCoalesced(receiver: string, entries: CoalescedEntry[]): void {
    if (entries.length === 0) return;
    dispatchWithAutoCompact(receiver, buildMergedMessage(receiver, entries));
  }

  coalescer.setFlusher(flushCoalesced);

  // ── Phase 2: stuck-compaction fallback (三出口之②) ──
  // After a compactNow lease TIMEOUT the message is queued (never dispatched
  // into the still-running compaction) and the compaction_end event is the
  // PRIMARY exit. This watcher covers the fallback exits: the event LOST
  // (pipe/network) or the member auto-restarted (events not replayed) →
  // waitCompactionIdle polls get_state and closes+flushes when the
  // compaction actually ends; the compaction NEVER ends → the secondary
  // budget expires → the pending messages are abandoned (corrIds resolved,
  // TL notified for manual intervention). One watcher per member (deduped).
  const activeFallbackWatchers = new Set<string>();

  /**
   * Queue a message into a compaction that has NO in-flight lease (its lease
   * already timed out — the stuck case). Starts the fallback watcher. The
   * 入队竞态闭合 (alpha): when the member is no longer compacting (a close
   * already ran — e.g. the compaction_end was processed while the lease was
   * still settling and flushed the empty queue), queueing would orphan the
   * message — dispatch directly instead.
   *
   * `front` (审查建议 2): the lease-expired TRIGGER message goes to the HEAD
   * of the pending queue — later arrivals (B/C) were queued FIFO before the
   * timeout, and the success-path order (trigger first, then pending FIFO)
   * requires A ahead of them. New arrivals during the stuck compaction keep
   * the default FIFO position.
   */
  function queueDuringStuckCompaction(
    memberName: string,
    msg: TeamMessage,
    cfg?: ResolvedAutoCompact,
    front = false
  ): void {
    if (autoCompact.queueDuringCompaction(memberName, msg, front)) {
      startFallbackWatcher(memberName, cfg);
      return;
    }
    // 竞态闭合: not compacting anymore — dispatch straight through.
    dispatchPromptToMember(promptDeps, memberName, msg);
  }

  /** Start (once per member) the waitCompactionIdle fallback watcher. */
  function startFallbackWatcher(memberName: string, cfg?: ResolvedAutoCompact): void {
    if (activeFallbackWatchers.has(memberName)) return;
    const handle = memberHandles.get(memberName);
    if (!handle) return;
    activeFallbackWatchers.add(memberName);
    // Secondary budget = one lease period (与批屏障等待预算语义统一：等待计入
    // waitTimeoutMinutes 预算；0/缺省用默认超时）。
    const budgetMs = (cfg?.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;
    void (async () => {
      try {
        const result = await autoCompact.waitCompactionIdle(memberName, handle, budgetMs);
        // If a NEW compaction cycle started while we polled, its lease-owning
        // flow (or its own branch deferral) owns the lifecycle — never close
        // or abandon under someone else's lease.
        if (autoCompact.hasInFlightCompaction(memberName)) return;
        if (result.ok) {
          // Compaction ended (event lost / auto-restart) — close + flush.
          closeCompactionAndFlush(closeDeps, memberName);
        } else {
          // Budget exhausted — the compaction never ended: abandon.
          abandonPendingMessages(memberName, result.error);
        }
      } finally {
        activeFallbackWatchers.delete(memberName);
      }
    })();
  }

  /**
   * Abandon a member's pending messages after the secondary budget expired:
   * drain the queue, resolve each corrId (the team_send_and_wait waiter is
   * unblocked with the [已放弃] semantics), and notify the TL with the
   * manual-intervention advice (stop_member / /team stop + resume).
   */
  function abandonPendingMessages(memberName: string, reason: string): void {
    const pending = autoCompact.flushPending(memberName);
    if (pending.length === 0) return;
    for (const msg of pending) {
      if (msg.correlationId) {
        deps.responseWaiter.resolveIfWaiting(
          msg.correlationId,
          memberName,
          `[任务已放弃] 成员 "${memberName}" 压缩超时上限（${reason}），消息已放弃，请重新派发`
        );
      }
    }
    const lpcCorr = deps.lastPendingCorrId.get(memberName);
    if (lpcCorr && pending.some((m) => m.correlationId === lpcCorr)) {
      deps.lastPendingCorrId.delete(memberName);
    }
    const summary = pending.map((m) => m.content.slice(0, 60)).join(" | ");
    pi.sendMessage({
      customType: "team-message",
      content: `⚠ 成员 "${memberName}" 压缩超时上限，${pending.length} 条已排队任务已放弃（概要：${summary}）。请 stop_member 或 /team stop 后 /team resume 恢复。`,
      display: true,
    });
  }

  /**
   * Auto-Compaction flow — composed from AutoCompactRuntime primitives.
   * Success is silent; failures fail open with honest notifications.
   *
   * Phase 2 timeout semantics: a compactNow TIMEOUT is a lease expiry, not
   * a compaction end — the member-side compaction may still be running and
   * would synchronously reject any dispatched prompt (message lost + state
   * black hole, the Phase-1 root cause). The message is therefore QUEUED
   * (state stays compacting) and the compaction_end event flushes it; the
   * fallback watcher covers event loss / auto-restart / never-ending
   * compactions (三出口). Non-timeout failures mean the member-side
   * compaction already settled — dispatch is safe (fail-open as before).
   */
  async function runAutoCompactAndDispatch(
    memberName: string,
    msg: TeamMessage,
    handle: MemberProcessHandle,
    cfg: ResolvedAutoCompact
  ): Promise<void> {
    // Phase tracking for honest failure notifications.
    let phase: "stats" | "compact" = "stats";
    try {
      const statsResult = await autoCompact.queryStats(memberName, handle);
      if (!statsResult.ok) {
        // Fail-open: the runtime kept the real failure reason so the
        // notification below matches the pre-refactor inline behavior.
        throw new Error(statsResult.error);
      }

      if (autoCompact.shouldCompact(statsResult.stats, cfg)) {
        phase = "compact";
        const compactResult = await autoCompact.compactNow(memberName, handle, cfg);
        if (!compactResult.ok && compactResult.timedOut && !compactResult.settledByHeartbeat) {
          // Phase 2: lease expired, member-side compaction may still run —
          // keep compacting, queue the message, let the heartbeat flush it.
          // (The runtime recorded the timeout mark for the close notification;
          // a near-miss heartbeat during the lease suppresses it.)
          // 审查建议 3: settledByHeartbeat (near-miss) falls through to the
          // settled path below — the heartbeat already proved the compaction
          // finished, so dispatch immediately (no queue, no watcher round).
          notify(
            `[自动压缩] 成员 "${memberName}" 压缩超过 ${cfg.timeoutMinutes} 分钟未完成，任务已排队，将在压缩结束后自动派发。`
          );
          // front=true: the trigger message goes to the HEAD of the pending
          // queue (审查建议 2 — later arrivals B/C were queued FIFO first;
          // the success-path order is trigger A, then pending FIFO).
          queueDuringStuckCompaction(memberName, msg, cfg, true);
          return; // no endCompaction, no dispatch — the waiting flow owns it
        }
        if (!compactResult.ok && !compactResult.settledByHeartbeat) {
          // Non-timeout failure (member-side compaction settled) → fail-open
          // with an honest notification. settledByHeartbeat (near-miss) is
          // NOT a failure — the heartbeat proved the compaction finished, so
          // it falls through to the silent settled path.
          throw new Error(compactResult.error);
        }
        // Success is silent — the TL does not need to perceive the process.
      }
    } catch (err) {
      const reason = errorMessage(err);
      if (phase === "stats") {
        // 通知诚实化（问题二 1.2）：如实带真实原因——RPC 失败原因或「成员未返回
        // 上下文用量数据」。percent:null 的合法「未知」已在 queryStats 内分流为
        // 静默跳过，不会进入本分支。
        notify(`[自动压缩] 无法查询成员 "${memberName}" 的上下文用量（原因：${reason}），已跳过压缩检查并直接派发任务。`);
      } else {
        notify(`[自动压缩] 成员 "${memberName}" 自动压缩未完成（${reason}），已直接派发任务。`);
      }
    }
    // Settled path (success / non-timeout failure): exit compacting and
    // dispatch — fail-open regardless of outcome above. Order is locked by
    // tests: reset state → dispatch current message → flush messages queued
    // during compaction (FIFO via the runtime).
    autoCompact.endCompaction(memberName);
    dispatchPromptToMember(promptDeps, memberName, msg);
    for (const pendingMsg of autoCompact.flushPending(memberName)) {
      dispatchPromptToMember(promptDeps, memberName, pendingMsg);
    }
  }

  /** Resolve any pending team_send_and_wait for a member that can't be reached. */
  function resolvePendingWaitIfAny(memberName: string, reason: string): void {
    const pendingCorrId = deps.lastPendingCorrId.get(memberName);
    if (pendingCorrId) {
      deps.responseWaiter.resolveIfWaiting(pendingCorrId, memberName, reason);
      deps.lastPendingCorrId.delete(memberName);
    }
  }

  /**
   * Full dispatch path shared by the entry point and the coalescer flush:
   * compacting → compaction-queue; idle + enabled → one auto-compaction
   * check; otherwise drain the compaction pending (FIFO) then dispatch.
   * A merged package goes through this EXACT path, so it gets at most one
   * compaction check and, when compacting is triggered, enters the
   * compaction pending queue as a single message (整体派发).
   */
  function dispatchWithAutoCompact(memberName: string, msg: TeamMessage): void {
    // 休眠拦截（阶段 2，方案 B.1）：必须是第一行——先于「未运行」早退，也先于
    // 自动压缩检查（对休眠成员查 stats 没有意义，而且失败通知会说假话）。
    if (deps.sleep?.interceptDispatch(memberName, msg)) return;

    const handle = memberHandles.get(memberName);
    if (!handle) return; // entry point already checked; defensive

    // 阶段 5 加固（审查建议 1）：目标**确定未运行**时不能走自动压缩流程——
    // stats 查询失败 / 压缩失败的失败分支会写「已直接派发任务」的通知，而实际
    // 发送会被发送层拦下（消息并未送达），那句话就是假话。这里直接回到共享的
    // 发送层（它自己会走“未送达”收尾），不开始压缩、不发任何压缩相关通知。
    if (isHandleDefinitelyNotRunning(handle)) {
      dispatchPromptToMember(promptDeps, memberName, msg);
      return;
    }
    // 核对退回 1: a single-message dispatch is no longer "the most recent
    // merged-package dispatch" — clear the annotation count (a merged
    // package keeps it: it was just recorded by flush and a synchronous
    // dispatch failure inside it must still see the count).
    if (!msg.id.startsWith("coalesced-")) {
      coalescer.clearMergedCount(memberName);
    }
    const state = memberOpsStates.get(memberName) ?? "idle";

    // A compaction is already in progress for this member — queue the message
    // in the shared runtime and let the in-flight flow flush it after
    // compaction completes. Phase 2: when the compaction has NO in-flight
    // lease (its lease already timed out — the stuck case), also start the
    // fallback watcher (event-loss poll + secondary timeout).
    if (state === "compacting") {
      if (autoCompact.hasInFlightCompaction(memberName)) {
        autoCompact.queueDuringCompaction(memberName, msg);
      } else {
        queueDuringStuckCompaction(memberName, msg, deps.getAutoCompact?.());
      }
      return;
    }

    const cfg = deps.getAutoCompact?.();
    // skipAutoCompact = the compaction decision was already made by the batch
    // pre-check barrier — bypass the inline check entirely (E12: prevents a
    // second compaction when usage is still over threshold; also enforces
    // "at most one compaction per dispatch" for barrier-compacted members).
    if (cfg?.enabled && state === "idle" && !msg.skipAutoCompact) {
      // Mark compacting synchronously (before any await) to close the race
      // where a second dispatch to the same idle member would double-compact.
      autoCompact.beginCompaction(memberName);
      void runAutoCompactAndDispatch(memberName, msg, handle, cfg);
      return;
    }

    // Direct dispatch (working member / marked message / disabled config).
    // Drain messages queued during a compaction that ended WITHOUT flushing
    // first — the batch barrier's endCompaction resets state only. FIFO: the
    // queued messages arrived earlier, so they go out before this one (D2:
    // messages can never be orphaned in the shared pending). No-op when the
    // queue is empty.
    for (const pendingMsg of autoCompact.flushPending(memberName)) {
      dispatchPromptToMember(promptDeps, memberName, pendingMsg);
    }
    dispatchPromptToMember(promptDeps, memberName, msg);
  }

  return (memberName: string, msg: TeamMessage) => {
    const handle = memberHandles.get(memberName);
    if (!handle) {
      resolvePendingWaitIfAny(memberName, `消息目标 "${memberName}" 不存在或未启动。请先使用 start_member 启动该成员。`);
      pi.sendMessage({
        customType: "team-route",
        content: `无法路由消息到未知成员 "${memberName}"（该成员可能未启动）`,
        display: true,
      });
      return;
    }

    const state = memberOpsStates.get(memberName) ?? "idle";

    // ── S1 coalescer (阶段 2): per-receiver 回合边界合流 ──
    // 入桶判定（全部满足才入桶，否则走原立即派发路径）：
    //   1. 无 corrId（结构性绕过——wait 链消息绝不合并，防死锁）;
    //   2. 非 to:"all" 广播;
    //   3. 非 Inspector 直发（直发不经通道，天然绕过）;
    //   4. 接收方 working（dispatchPromptToMember 同步置 working 标记，紧邻
    //      两条消息不会竞态双派发）或桶已非空（idle+积压也入桶，防乱序）。
    // 开关关闭（getCoalescing.enabled === false）→ 完全走原路径（fail-open）。
    const coalescing = deps.getCoalescing?.() ?? {
      enabled: true,
      ...DEFAULT_COALESCE_LIMITS,
    };
    if (coalescing.enabled) {
      const bucketHasMessages = coalescer.has(memberName);
      const canCoalesce =
        !msg.correlationId &&
        msg.to !== "all" &&
        (state === "working" || bucketHasMessages);
      if (canCoalesce) {
        coalescer.enqueue(memberName, {
          sender: msg.from,
          content: msg.content,
          subject: msg.subject,
          at: msg.timestamp,
        });
        return;
      }
      // corrId 消息到达且桶有积压 → 先 flush 桶（合并包先入 pi 队列，followUp
      // 保序），再派发本消息——跨消息 FIFO 不反转（gamma D6 红线）。
      if (bucketHasMessages) {
        coalescer.flush(memberName);
      }
    }

    dispatchWithAutoCompact(memberName, msg);
  };
}
