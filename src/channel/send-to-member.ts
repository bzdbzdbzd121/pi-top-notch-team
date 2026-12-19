import { errorMessage } from "../shared/errors";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberOperationalState } from "../session/context";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import { DEFAULT_TIMEOUT_MINUTES } from "../settings/resolve-auto-compact";
import type { ResolvedMessageCoalescing } from "../settings/resolve-message-coalescing";
import type { ResponseWaiter } from "./response-waiter";
import type { TeamMessage } from "./types";
import { createAutoCompactRuntime, type AutoCompactRuntime } from "./auto-compact";
import {
  createMessageCoalescer,
  DEFAULT_COALESCE_LIMITS,
  type MessageCoalescer,
  type CoalescedEntry,
} from "./message-coalescer";
import { closeCompactionAndFlush, type CompactionCloseDeps } from "./compaction-cleanup";
import {
  dispatchPromptToMember,
  isHandleDefinitelyNotRunning,
  type DispatchSleepGate,
  type PromptDispatchDeps,
} from "./prompt-dispatch";

/**
 * 通道 sendToMember 派发与自动压缩编排（阶段 6 从 event-handler.ts 拆出：
 * 逐行搬移；合并包 flush、压缩 pending、回退 watcher 语义不变）。
 */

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
