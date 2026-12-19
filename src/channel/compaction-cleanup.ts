import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberOperationalState } from "../session/context";
import { transitionState } from "../session/state-machine";
import type { ResponseWaiter } from "./response-waiter";
import type { AutoCompactRuntime } from "./auto-compact";
import type { MessageCoalescer } from "./message-coalescer";
import {
  dispatchPromptToMember,
  type DispatchSleepGate,
  type PromptDispatchDeps,
} from "./prompt-dispatch";

/**
 * 压缩收口与进程退出清理辅助（阶段 6 从 event-handler.ts 拆出：逐行搬移）。
 */

export interface CompactionCleanupDeps {
  pi: ExtensionAPI;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  responseWaiter: ResponseWaiter;
  memberHandles?: Map<string, MemberProcessHandle>;
  autoCompact?: AutoCompactRuntime | undefined;
  coalescer?: MessageCoalescer | undefined;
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
export async function correctStateAfterPromptRejection(
  memberName: string,
  deps: CompactionCleanupDeps,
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
export function drainPendingOnProcessExit(memberName: string, deps: CompactionCleanupDeps): void {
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
export function drainCoalescerOnProcessExit(memberName: string, deps: CompactionCleanupDeps): void {
  const coalescer = deps.coalescer;
  if (!coalescer) return;
  const drained = coalescer.drain(memberName);
  if (drained.length === 0) return;
  deps.pi.sendMessage({
    customType: "team-message",
    content: `⚠ 成员 "${memberName}" 进程已退出，其待派发合并包中的 ${drained.length} 条消息未送达（已丢弃，不补发）。`, display: true,
  });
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
export interface CompactionCloseDeps {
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

