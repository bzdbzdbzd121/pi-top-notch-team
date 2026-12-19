import type { AutoCompactRuntime } from "../channel/auto-compact";
import type { MessageQueue } from "../channel/message-queue";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { TlWaitGate } from "../channel/tl-wait-gate";
import type { QuiescenceSignal } from "../channel/quiescence-gate";
import type { TeamSettings } from "../settings/settings";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberDisposition, WakeOutcome } from "../process/member-sleep";

export interface SendAndWaitCtx {
  responseWaiter: ResponseWaiter;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  messageQueue: MessageQueue;
  /** Shared auto-compaction runtime — required for the batch barrier. Absent = legacy path. */
  autoCompact?: AutoCompactRuntime | undefined;
  /** Resolve the effective auto-compaction config. Absent = feature disabled. */
  getAutoCompact?: (() => ResolvedAutoCompact) | undefined;
  /**
   * TL wait gate (S3): buffers member→TL messages during the wait; flushed
   * via steer at all-idle gate open. Absent = no buffering/flush.
   */
  tlWaitGate?: TlWaitGate | undefined;
  /**
   * Resolve global team settings (per call). Powers the unified wait budget
   * (`waitTimeoutMinutes`) for the all-idle deadline and the batch barrier.
   * Absent = the 15-minute default.
   */
  getSettings?: (() => TeamSettings) | undefined;
  /** Resolve a member's process handle (batch barrier compact RPC). */
  getHandle?: ((name: string) => MemberProcessHandle | undefined) | undefined;
  /** 休眠视角（阶段 2）：显式目标里的休眠成员在屏障前被唤醒。 */
  getSleepDisposition?: ((name: string) => MemberDisposition) | undefined;
  /** 唤醒（单飞）。Absent = 不唤醒（按旧行为拒绝）。 */
  ensureAwake?: ((name: string, options?: { manual?: boolean }) => Promise<WakeOutcome>) | undefined;
  /**
   * 事件驱动的「已停」信号（阶段 2）。Absent = 旧 4×3s 轮询路径。
   * 门控后对未回复目标取用代回复，避免「已停但没走回复工具」的答案丢失。
   */
  quiescence?: QuiescenceSignal | undefined;
  /** 取用未回复成员的待发代回复文本（阶段 2）；null = 没有待发回复。 */
  flushAutoReply?: ((name: string) => string | null) | undefined;
}

import { unrefTimer } from "../shared/timers";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import { resolveWaitTimeoutMinutes } from "../settings/resolve-wait-timeout";
import type { MemberOperationalState } from "../session/context";

/**
 * team_send_and_wait 批对齐屏障（阶段 6 从 tl-tools.ts 拆出：逐行搬移，
 * 保留 E1/E12/E13 等不变量与批预算语义）。
 */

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
export async function runBatchCompactionBarrier(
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
