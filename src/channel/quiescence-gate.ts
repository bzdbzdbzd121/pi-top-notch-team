import type { MemberOperationalState } from "../session/context";

/**
 * 「全员停下」等待原语（决策 #57 / 方案 `plan-team-send-and-wait-immediate` §7.2）。
 *
 * 为什么不是更短的轮询：成员状态表显示 `idle` 只代表「状态栏看起来空闲」——
 * `agent_end` 之后 pi 还可能退避重试、压缩或续跑（settlement window）。旧门控
 * 靠「连续 4 次 × 3 秒都看到空闲」去赌这段时间不会再动：既固定多等 9–12 秒，
 * 又只是概率正确（退避空隙刚好落在采样相位时就提前返回）。
 *
 * 本模块把等待拆成两路信号：
 *   1. 成员状态表：`working` / `compacting` 算忙；
 *   2. `signal`（成员运行生命周期，来自 `member-run-tracker`）：只有 `agent_settled`
 *      / 进程退出 / 已交回答后的阈值压缩才算「已停」。
 *
 * 判定（唯一实现）：`!busyByState(state) && signal.isQuiescent(name)`。
 * 时间是安全的兜底，不承担正确性：
 *   - 立即判一次（绝大多数等待在此毫秒级结束）；
 *   - 订阅「已停」翻转，事件到达即重判；
 *   - 每 1 秒兜底复查一次，防漏事件；
 *   - 状态已非活跃、运行仍标记活跃超过 5 秒 → 向该成员询问一次 `get_state`
 *     （事件缺失时的自愈通道；回答「在跑」或「无法确认」都继续等）。
 * 预算到期返回 `{timedOut, stuckMembers}` 诊断（与既有结构一致），绝不无限挂起。
 */

/** 兜底复查间隔：时间窗只防漏事件，不参与「已停」判定。 */
export const QUIESCENCE_RECHECK_MS = 1000;

/**
 * 探针门限：状态已非活跃（状态表 idle/crashed/stopped）但运行仍标记活跃超过
 * 该时长，才向成员询问一次真实运行状态。低于它的窗口正常由 `agent_settled`
 * 覆盖，探针只在事件缺失时兜底。
 */
export const QUIESCENCE_PROBE_AFTER_MS = 5000;

/**
 * 探针需要的最小运行时快照（`RuntimeProbe` 的结构子集）。
 * `pendingMessageCount` 缺失 = 当前 pi 版本无法确认（不能当 0）。
 */
export interface QuiescenceProbeSnapshot {
  isStreaming: boolean;
  isCompacting: boolean;
  pendingMessageCount?: number;
}

/**
 * 探针答案的判定（与闲置释放 `idle-release` 的三项条件同口径）：
 *   - 任一活跃（isStreaming / isCompacting / pendingMessageCount > 0）→ false（仍在跑）；
 *   - 三项全清 → true（确认已停）；
 *   - 无法确认（查询失败 / 版本缺 pendingMessageCount）→ null。
 *
 * 只看 isStreaming 会把「压缩中」与「有排队消息」误判成已停：溢出压缩后会重试，
 * 排队消息还会再产出一轮。保守方向宁可多等。
 */
export function decideProbeStopped(
  snapshot: QuiescenceProbeSnapshot | null
): boolean | null {
  if (!snapshot) return null;
  if (snapshot.isStreaming || snapshot.isCompacting) return false;
  if (snapshot.pendingMessageCount === undefined) return null;
  return snapshot.pendingMessageCount > 0 ? false : true;
}

/** 等待需要的全部「运行生命周期」信号（生产实现：member-run-tracker）。 */
export interface QuiescenceSignal {
  /** 该成员当前的运行是否已停（`!runActive || postAnswerCompaction`）。 */
  isQuiescent(name: string): boolean;
  /** 订阅「已停」值翻转；返回退订函数。 */
  subscribe(cb: () => void): () => void;
  /**
   * 可选兜底探针：true = 确认已停（三项全清），false = 仍在跑，null = 无法确认。
   * 每个成员每次等待最多询问一次；抛错按「无法确认」处理。
   */
  probe?(name: string): Promise<boolean | null>;
}

export interface QuiescenceWaitResult {
  /** True when the deadline expired with members still not quiescent. */
  timedOut: boolean;
  /** Members still active at the deadline (diagnostic; same shape as WaitForAllIdleResult). */
  stuckMembers: string[];
  /** Wall-clock wait duration in ms — debug/telemetry only, never part of a tool result. */
  elapsedMs: number;
}

export interface QuiescenceWaitOptions {
  /**
   * 预算已耗尽：只做一次即时判定（定时器、订阅都不要），然后返回结果。
   * 不满足 → `timedOut` + 当前卡住名单；满足 → 正常放行。调用方用它在
   * 「共享总预算用完」时及时交出诊断，而不是开一个新的等待窗口。
   */
  immediateOnly?: boolean;
}

function unrefTimer(timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>): void {
  if (typeof (timer as NodeJS.Timeout).unref === "function") {
    (timer as NodeJS.Timeout).unref();
  }
}

/**
 * Wait until every member in `memberOpsStates` is quiescent.
 *
 * `deadlineMs <= 0` (or Infinity) = unlimited (same convention as the wait
 * budget: 0 means "never time out"). `options.immediateOnly` = evaluate once
 * and return without subscribing or creating timers (used when the caller's
 * shared budget is already spent). Timers are unref'd so an abandoned wait
 * (Esc interrupt) never keeps the process alive; the subscription is removed
 * when the wait settles (all resolve paths go through `settle()`).
 */
export async function waitForQuiescence(
  memberOpsStates: Map<string, MemberOperationalState>,
  signal: QuiescenceSignal,
  deadlineMs: number,
  options?: QuiescenceWaitOptions
): Promise<QuiescenceWaitResult> {
  const startedAt = Date.now();
  const effectiveDeadlineMs = deadlineMs > 0 ? deadlineMs : Infinity;
  const deadlineAt = startedAt + effectiveDeadlineMs;

  /** State-table busyness (signal 二): these states mean the member is processing. */
  const busyByState = (name: string): boolean => {
    const state = memberOpsStates.get(name);
    return state === "working" || state === "compacting";
  };

  /** Probe-confirmed stops are local to this wait: the tracker stays authoritative elsewhere. */
  const probeReleased = new Set<string>();
  /** At most one probe per member per wait (never hammer a stuck member). */
  const probeStarted = new Set<string>();
  /** When we first observed "state not busy, run still active" for the probe threshold. */
  const awaitingProbeSince = new Map<string, number>();

  let done = false;
  let resolveWait!: (result: QuiescenceWaitResult) => void;
  const promise = new Promise<QuiescenceWaitResult>((resolve) => {
    resolveWait = resolve;
  });

  let unsubscribe: (() => void) | undefined;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Single cleanup path (the plan's "finally"): timers cleared, subscription
   * removed. Runs before resolve so callers never observe a live subscription
   * after the wait returned.
   */
  function cleanup(): void {
    if (recheckTimer !== undefined) {
      clearInterval(recheckTimer);
      recheckTimer = undefined;
    }
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    if (unsubscribe) {
      const off = unsubscribe;
      unsubscribe = undefined;
      try {
        off();
      } catch {
        /* fail-open: a broken unsubscribe must not prevent the wait from returning */
      }
    }
  }

  function settle(result: { timedOut: boolean; stuckMembers: string[] }): void {
    if (done) return;
    done = true;
    cleanup();
    resolveWait({ ...result, elapsedMs: Date.now() - startedAt });
  }

  /** Members that are not quiescent right now; fires due probes as a side effect. */
  function collectPending(now: number): string[] {
    const pending: string[] = [];
    for (const name of memberOpsStates.keys()) {
      if (busyByState(name)) {
        // A real busy episode invalidates any earlier probe answer: the member
        // is demonstrably active again, so a later "stopped" verdict from the
        // old probe must not release the gate, and a future stuck window may
        // ask once more.
        awaitingProbeSince.delete(name);
        probeReleased.delete(name);
        probeStarted.delete(name);
        pending.push(name);
        continue;
      }
      if (probeReleased.has(name) || signal.isQuiescent(name)) {
        awaitingProbeSince.delete(name);
        continue;
      }
      // State table says idle, but the run lifecycle says it may still act
      // (retry / compaction tail / missed agent_settled).
      pending.push(name);
      const since = awaitingProbeSince.get(name);
      if (since === undefined) {
        awaitingProbeSince.set(name, now);
        continue;
      }
      if (
        !probeStarted.has(name) &&
        signal.probe &&
        now - since >= QUIESCENCE_PROBE_AFTER_MS
      ) {
        probeStarted.add(name);
        // Fire-and-forget: a probe never blocks the wait loop; its answer may
        // release THIS wait only (probeReleased), the tracker stays untouched.
        void Promise.resolve()
          .then(() => signal.probe!(name))
          .then((stopped) => {
            if (stopped === true) {
              probeReleased.add(name);
              check();
            }
            // false = still running, null = cannot confirm → keep waiting
            // (conservative; the deadline is the last resort).
          })
          .catch(() => {
            /* probe failure changes nothing — keep waiting */
          });
      }
    }
    return pending;
  }

  /** One evaluation pass: resolve normally, or report the deadline diagnostic. */
  function check(): void {
    if (done) return;
    const now = Date.now();
    const pending = collectPending(now);
    if (pending.length === 0) {
      settle({ timedOut: false, stuckMembers: [] });
      return;
    }
    if (now >= deadlineAt) {
      settle({ timedOut: true, stuckMembers: pending });
    }
  }

  // Budget already spent (shared total budget exhausted by earlier steps):
  // one evaluation only, no subscription, no timers. Fits the gate result
  // contract: nothing pending → normal; pending → timedOut + stuck list.
  if (options?.immediateOnly) {
    const pending = collectPending(Date.now());
    settle({ timedOut: pending.length > 0, stuckMembers: pending });
    return promise;
  }

  // Subscribe BEFORE the first evaluation: a lifecycle flip between the check
  // and the subscription would otherwise be missed and require a recheck tick.
  unsubscribe = signal.subscribe(check);
  check();
  if (done) {
    // A subscribe implementation that calls back synchronously could settle
    // before `unsubscribe` was assigned; the extra (idempotent) cleanup makes
    // sure the returned subscription is still removed.
    cleanup();
    return promise;
  }

  recheckTimer = setInterval(check, QUIESCENCE_RECHECK_MS);
  unrefTimer(recheckTimer);
  if (Number.isFinite(effectiveDeadlineMs)) {
    deadlineTimer = setTimeout(check, effectiveDeadlineMs);
    unrefTimer(deadlineTimer);
  }
  return promise;
}
