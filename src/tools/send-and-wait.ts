import { unrefTimer } from "../shared/timers";
import type { ResponseWaiter, WaitResult } from "../channel/response-waiter";
import { extractCorrelationId } from "../channel/response-waiter";
import type { MessageQueue } from "../channel/message-queue";
import type { TeamMessage } from "../channel/types";
import type { AutoCompactRuntime } from "../channel/auto-compact";
import type { TlWaitGate } from "../channel/tl-wait-gate";
import { waitForQuiescence, type QuiescenceSignal } from "../channel/quiescence-gate";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import type { TeamSettings } from "../settings/settings";
import {
  DEFAULT_WAIT_TIMEOUT_MINUTES,
  resolveWaitTimeoutMinutes,
} from "../settings/resolve-wait-timeout";
import type { MemberOperationalState } from "../session/context";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberDisposition, WakeOutcome } from "../process/member-sleep";
import type { ToolResult } from "./tool-types";
import { applyReplyBudget } from "./reply-budget";
import { isHandleDefinitelyNotRunning } from "../channel/event-handler";
import { errorMessage } from "../shared/errors";
import { dedupeExplicitTargets, parseTasks, TRUNCATION_CONTENT_THRESHOLD } from "./task-args";
import { runBatchCompactionBarrier } from "./batch-compaction";

/**
 * team_send_and_wait 的等待门控与结果预算消费（阶段 6 从 tl-tools.ts 拆出：
 * 逐行搬移，保留单一总预算与 E1/E12 等不变量）。
 */

// ── Shared helpers ──────────────────────────────────────────

// Exported for testability
export const WAIT_IDLE_REQUIRED_CONSECUTIVE = 4;
export const WAIT_IDLE_CHECK_INTERVAL_MS = 3000;

/**
 * 超时诊断的下一步建议（`wait_and_get_member_status` 与 `team_send_and_wait` 共用）。
 * 超时不代表成员一定卡死：应先查日志确认，确认卡死再 stop_member，仍在工作则继续等待。
 */
export const WAIT_TIMEOUT_ADVICE =
  "建议：先用 get_member_log 检查是否卡死，确认卡死再执行 stop_member；仍在工作则用 wait_and_get_member_status 继续等待。";

/** Result of the all-idle wait — diagnostic on deadline expiry. */
export interface WaitForAllIdleResult {
  /** True when the deadline expired with members still active. */
  timedOut: boolean;
  /** Members still working/compacting at the deadline (diagnostic). */
  stuckMembers: string[];
}

/**
 * Resolve the wait-idle deadline (ms) from the global settings' unified
 * wait budget (`waitTimeoutMinutes` — top-level, independent of
 * auto-compaction; 0 = unlimited): shared by the all-idle deadline and
 * the batch barrier. No settings → the 15-minute default: the deadline
 * is defense in depth and must exist even when auto-compaction is
 * disabled (the stuck state it guards against is caused by the
 * compaction lifecycle itself).
 */
export function resolveWaitIdleDeadlineMs(
  getSettings?: () => TeamSettings
): number {
  const minutes = resolveWaitTimeoutMinutes(getSettings?.());
  return minutes > 0 ? minutes * 60_000 : Infinity;
}

/**
 * Wait until all members are no longer actively working.
 * "Active" means "working" or "compacting" — these states indicate
 * a member is processing a task. Members in "idle", "stopped", or
 * "crashed" state are considered done (they won't transition on their own).
 *
 * Uses the same consecutive-count mechanism as the original waitForAllIdle.
 * NOTE: Does NOT do a quick-start check — always polls for at least
 * WAIT_IDLE_REQUIRED_CONSECUTIVE checks. Callers that want a fast path
 * (e.g. wait_and_get_member_status) should do their own pre-check before calling.
 *
 * Phase 1: bounded by `deadlineMs` (default 15 min, 0 = unlimited). On
 * expiry the promise resolves with a DIAGNOSTIC (timedOut + stuck members)
 * instead of hanging forever — the user's final exit when the compaction-
 * timeout black hole (working state with no clearing event) slips through
 * every other fix. The poll timer is unref'd so an abandoned wait (e.g. Esc
 * interrupt) never keeps the process alive.
 */
export async function waitForAllIdle(
  memberOpsStates: Map<string, MemberOperationalState>,
  deadlineMs: number = DEFAULT_WAIT_TIMEOUT_MINUTES * 60_000
): Promise<WaitForAllIdleResult> {
  return new Promise<WaitForAllIdleResult>((resolve) => {
    const effectiveDeadlineMs = deadlineMs <= 0 ? Infinity : deadlineMs;
    const deadline = Date.now() + effectiveDeadlineMs;
    let consecutiveIdleCount = 0;
    const pollTimer = setInterval(() => {
      const currentEntries = Array.from(memberOpsStates.entries());

      // Check if any member is actively working (won't resolve on its own).
      // Empty map = trivially no active members.
      const anyActive = currentEntries.some(
        ([, s]) => s === "working" || s === "compacting"
      );

      if (!anyActive) {
        consecutiveIdleCount++;
        if (consecutiveIdleCount >= WAIT_IDLE_REQUIRED_CONSECUTIVE) {
          clearInterval(pollTimer);
          resolve({ timedOut: false, stuckMembers: [] });
        }
      } else if (Date.now() >= deadline) {
        // Deadline expired with members still active — return a diagnostic
        // (stuck members + caller renders advice) instead of hanging forever.
        clearInterval(pollTimer);
        resolve({
          timedOut: true,
          stuckMembers: currentEntries
            .filter(([, s]) => s === "working" || s === "compacting")
            .map(([n]) => n),
        });
      } else {
        consecutiveIdleCount = 0;
      }
    }, WAIT_IDLE_CHECK_INTERVAL_MS);
    // Do not keep the process alive for the poll if the tool call is
    // abandoned (e.g. session teardown / Esc while the wait runs) — matches
    // the batch barrier's waitForMembersIdle (fixes the polling leak).
    unrefTimer(pollTimer);
  });
}

/**
 * 「未收到回复」的括号原因（阶段 3，纯函数；补丁：超时优先）。
 *
 * `⚠ 未收到回复` 前缀保留不变（模型靠它识别失败形态，既有断言也依赖它），
 * 只按「本次等待是否超时 + 成员当前状态」区分括号内的原因：
 *   - 超时（timedOut）优先用运行措辞：即使目标成员此刻瞬时 idle（仍在收尾）
 *     或已转 working（post-drain 又派发），本次等待确实超时了；
 *   - 未超时但成员瞬时 working/compacting（门控后又被派发）：只说「仍在运行」，
 *     不得假称超时；
 *   - crashed / stopped / 无状态 → 保留现有「可能已停止或崩溃」措辞；
 *   - idle（回合已彻底结束）→ 如实说明「没有通过 team_send_message 回复」。
 */
export function describeUnrepliedReason(
  state: MemberOperationalState | undefined,
  timedOut: boolean
): string {
  if (timedOut) return "等待超时，成员仍在运行";
  if (state === "working" || state === "compacting") return "成员仍在运行";
  if (state === "crashed" || state === "stopped" || state === undefined) {
    return "成员可能已停止或崩溃";
  }
  return "成员已结束但未通过 team_send_message 回复，可用 get_member_log 查看";
}

/**
 * 状态表的一次即时判定（旧门控路径的「预算已耗尽」出口）：
 * 不轮询、不等待，直接把当前 busy 成员当作卡死名单返回。
 * 与 waitForAllIdle 的 busy 定义保持一致（仅 working / compacting）。
 */
function evaluateWaitStateOnce(
  memberOpsStates: Map<string, MemberOperationalState>
): WaitForAllIdleResult {
  const stuckMembers = Array.from(memberOpsStates.entries())
    .filter(([, s]) => s === "working" || s === "compacting")
    .map(([name]) => name);
  return { timedOut: stuckMembers.length > 0, stuckMembers };
}

/**
 * 统一「全员停下」等待（阶段 2，决策 #57）。
 *
 * 注入 `quiescence`（成员运行生命周期）时走事件驱动门控：立即判定一次，
 * 每次「已停」翻转立即重判，1 秒兜底复查，探针只在事件缺失时介入。
 * 未注入时维持既有的 4×3s 轮询（既有断言与兜底行为不变）。
 * 返回结构一致，调用点无需区分路径。
 *
 * `options.immediateOnly` = 共享总预算已耗尽：两条路径都只判一次即返回
 * 诊断，不得再开新的等待窗口。
 */
export async function waitForAllMembersStopped(
  memberOpsStates: Map<string, MemberOperationalState>,
  quiescence: QuiescenceSignal | undefined,
  deadlineMs: number,
  options?: { immediateOnly?: boolean }
): Promise<WaitForAllIdleResult> {
  if (!quiescence) {
    return options?.immediateOnly
      ? evaluateWaitStateOnce(memberOpsStates)
      : waitForAllIdle(memberOpsStates, deadlineMs);
  }
  const result = await waitForQuiescence(memberOpsStates, quiescence, deadlineMs, options);
  return { timedOut: result.timedOut, stuckMembers: result.stuckMembers };
}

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

/** A pending task with its generated correlation ID. */
export interface PendingTask {
  to: string;
  content: string;
  corrId: string;
}

/**
 * Generate a unique correlation ID for team_send_and_wait matching.
 */
export function generateCorrId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * 排空消息队列，但只能消费给定预算（阶段 2 复审重要 1 / 建议 2）。
 *
 * - `Infinity` = 不限（waitTimeoutMinutes = 0 的语义），直接 await；
 * - `<= 0` = 预算已耗尽：不再等待（直接返回，不调用 drain）——总预算不得被
 *   后续步骤重新拉开一个窗口；
 * - 其余：race 一个 unref 的超时定时器。队列处理器挂死时不得让整个工具调用
 *   （含 finally 里的 endWait、corrId 清理）无限挂起；超时只放弃等待，
 *   不取消底层 drain（队列清空后它自然 resolve）。
 */
async function drainQueueWithBudget(queue: MessageQueue, budgetMs: number): Promise<void> {
  if (budgetMs === Infinity) {
    await queue.drain();
    return;
  }
  if (budgetMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      queue.drain(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        unrefTimer(timer);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Wait until ALL members are idle, collecting task replies as they arrive.
 *
 * The all-idle gate is MANDATORY (consistent with wait_and_get_member_status,
 * per user requirement): replies alone never end the wait — a member that
 * replied mid-turn may still be working, and non-targeted members may still
 * be processing earlier dispatches. The wait ends only when every member is
 * in a non-active state (idle / crashed / stopped), or when the unified wait
 * deadline expires (partial results + stuck-member diagnostic).
 */
export async function waitWithAllIdleCheck(
  tasks: PendingTask[],
  nextSteps: string,
  ctx: SendAndWaitCtx,
  preamble = ""
): Promise<ToolResult> {
  const { responseWaiter, memberOpsStates, lastPendingCorrId } = ctx;

  const nextStepsFooter = "\n\n---\n下一步计划：" + nextSteps;
  const preambleBlock = preamble ? preamble + "\n\n---\n" : "";

  // Collect results as they arrive (fire-and-forget: waitForResponse never
  // rejects; still-unresolved waits are cancelled after the gate resolves).
  const results = new Map<string, WaitResult>();
  for (const t of tasks) {
    // Promise.resolve wrap: tolerates waiters that return a bare value
    // (defensive; the real ResponseWaiter always returns a Promise).
    void Promise.resolve(responseWaiter.waitForResponse(t.corrId)).then((r) => {
      results.set(t.to, r);
    });
  }

  // Mandatory all-idle gate — the sole return condition. Bounded by the
  // same deadline as wait_and_get_member_status (default 15 min / wait
  // budget, 0 = unlimited): a member stuck in `working` (e.g. the
  // compaction-timeout black hole) must not block team_send_and_wait
  // forever. On expiry the gate resolves with a diagnostic instead of
  // hanging — replies collected so far are returned as partial results.
  //
  // S3 wait gate: while this wait is in flight, member→TL messages arriving
  // through the channel buffer in tlWaitGate (instead of pi's nextTurn
  // queue) so they can be delivered the moment the gate opens — see the
  // flush right after.
  ctx.tlWaitGate?.beginWait();
  let idleResult: WaitForAllIdleResult;
  try {
    // 严格单总预算（复审建议 1+2）：在第一个 await 之前算一次 deadline。
    // 读取也放在 try 内：getSettings 抛错时 finally 仍会 endWait。
    // 后续 pre-drain / 门控 / post-drain 只消费剩余预算：总耗时不超过
    // waitTimeoutMinutes（预算耗尽时门控只判一次、post-drain 不再等待）。
    const totalBudgetMs = resolveWaitIdleDeadlineMs(ctx.getSettings);
    const deadlineAt = Number.isFinite(totalBudgetMs)
      ? Date.now() + totalBudgetMs
      : Infinity;
    const remainingMs = (): number =>
      deadlineAt === Infinity ? Infinity : Math.max(0, deadlineAt - Date.now());

    // 阶段 2：派发还没落地时绝不能判定「已停」——入队用 queueMicrotask 延迟派发，
    // 先排空队列，保证「任务真的发出去了」再开始停判定。
    await drainQueueWithBudget(ctx.messageQueue, remainingMs());

    const gateBudgetMs = remainingMs();
    idleResult = await waitForAllMembersStopped(
      memberOpsStates,
      ctx.quiescence,
      gateBudgetMs,
      gateBudgetMs <= 0 ? { immediateOnly: true } : undefined
    );

    // 阶段 2：门控打开后再次排空——成员的回复可能刚到达、还在队列里，
    // 晚一个微任务就漏会使结果误报「未收到回复」（预算耗尽则不再等）。
    await drainQueueWithBudget(ctx.messageQueue, remainingMs());
  } finally {
    ctx.tlWaitGate?.endWait();
  }

  // S3（修订 v2，用户裁决）：等待期到达的 member→TL 非回复消息并入本工具
  // 结果。理由：强制 all-idle 门控（决策 #38）覆盖成员的整个工作窗口，
  // 非回复消息只可能在门控激活期间到达——无需独立注入（v1 曾以 steer
  // 在工具结果之后单独注入 custom message，v2 并入结果更干净：少 N 条
  // 独立历史消息、零额外投递路径）。Esc 中断也安全：agent loop 在
  // abort-break 之前就已 push 已完成的工具结果（agent-loop.js
  // executeToolCallsSequential 实读），含缓冲消息的结果照常落上下文。
  const buffered = ctx.tlWaitGate?.drain() ?? [];

  // 阶段 2：代回复取用。门控正常打开（非超时）时，未回复目标可能没调
  // team_send_message，但最后一段 assistant 文本就是答案。旧路径靠 3 秒定时器
  // 在 9–12 秒窗口内兜底；门控缩短后定时器还没到点，必须显式取用（并取消定时器），
  // 否则回答会丢、还会被标成「未收到回复」。超时分支不取用：成员可能仍在跑，
  // 那段文本不是最终答案（留给既有兜底与诊断）。
  const autoReplies = new Map<string, string>();
  if (!idleResult.timedOut && ctx.flushAutoReply) {
    for (const t of tasks) {
      if (results.get(t.to)?.status === "response") continue;
      if (autoReplies.has(t.to)) continue;
      // 复审建议 3：值比对——代回复定时器只属于「当前仍在等的那条 corr」。
      // 同一成员被并发派发了新任务（lastPendingCorrId 已改写）时，旧任务的
      // 最后文本不是本次 corr 的回答，不能取用。
      if (lastPendingCorrId.get(t.to) !== t.corrId) continue;
      const text = ctx.flushAutoReply(t.to);
      // null = 没有待发回复（绝不凭空造）；空串是成员的合法输出，交由阶段 3 统一
      // 处理，这里先如实呈现。
      if (text !== null) autoReplies.set(t.to, text);
    }
  }

  // CorrId cleanup: resolved waits clear the lastPending registry; the rest
  // are cancelled so they don't leak in the waiter's pending map.
  // 未回复成员也要删 lastPendingCorrId：否则该表会永久留下一串「看起来还有在途
  // 任务」的 corrId——闲置释放判定（决策 #53）会据此拒绝休眠合法空闲的成员，
  // 而队列表本身只服务下一次派发前的「成员已停止」早退判定（已由句柄状态覆盖）。
  // 删除前比对值：同成员在本次等待收尾前又被派发（新 corrId）时不得误删新值。
  for (const t of tasks) {
    if (!results.has(t.to)) responseWaiter.cancelByCorrId(t.corrId);
    if (lastPendingCorrId.get(t.to) === t.corrId) lastPendingCorrId.delete(t.to);
  }

  const parts: string[] = [];
  let allReplied = true;
  // 同一 corrId 的后续消息归入回复段：`response-waiter` 是「第一条匹配即消费」，
  // 成员先发一句「确认收到」就会占掉 corr 槽位，真正的结果随后到达只能当旁路
  // 消息——TL 会以为成员没回（实测 hccl_review 会话里 TL 的下一步思考就是
  // “The reply is truncated/empty”）。按 corr 归类才是成员本意：同一次派发的多次
  // 回报都是对这次任务的回答。
  const corrToTask = new Map(tasks.map((t) => [t.corrId, t]));
  const replyContinuations = new Map<string, string[]>();
  const sideMessages: TeamMessage[] = [];
  for (const m of buffered) {
    // 字段缺失时从正文标签兑底：网关/早期路径可能只把 <corr:…> 留在 content
    // 里（sendToTl 现在会写回字段，这里是防御层）。
    const corr = m.correlationId ?? extractCorrelationId(m.content) ?? undefined;
    const task = corr ? corrToTask.get(corr) : undefined;
    if (task && results.get(task.to)?.status === "response") {
      const list = replyContinuations.get(task.to) ?? [];
      list.push(m.content);
      replyContinuations.set(task.to, list);
    } else {
      sideMessages.push(m);
    }
  }
  for (const t of tasks) {
    const r = results.get(t.to);
    if (r && r.status === "response") {
      parts.push(`[${r.from} reply] ${r.content}`);
      for (const continuation of replyContinuations.get(t.to) ?? []) {
        parts.push(`[${r.from} reply] ${continuation}`);
      }
    } else if (r && r.status === "cancelled") {
      allReplied = false;
      parts.push(`[${t.to}] ⚠ 等待被取消`);
    } else if (autoReplies.has(t.to)) {
      // 代回复 = 该成员的最终答复：与正常回复同格式，不进入 partial。
      parts.push(`[${t.to} reply] ${autoReplies.get(t.to)}`);
    } else {
      allReplied = false;
      parts.push(
        `[${t.to}] ⚠ 未收到回复（${describeUnrepliedReason(
          memberOpsStates.get(t.to),
          idleResult.timedOut
        )}）`
      );
    }
  }
  // 等待期到达的非回复消息：追加在回复之后、下一步计划之前，与
  // `[from reply]` 同风格（`[from message]`），无任何元信息包头。
  for (const m of sideMessages) {
    parts.push(`[${m.from} message] ${m.subject ? `主题：${m.subject}\n` : ""}${m.content}`);
  }

  // Deadline-expiry diagnostic — the gate resolved because the deadline
  // fired with members still active (stuck, not busy). The TL gets the
  // suspect list + actionable advice instead of a bare partial result.
  const timeoutNote = idleResult.timedOut
    ? `\n\n⚠ 等待超时：以下成员在超时后仍处于活跃状态：${idleResult.stuckMembers.join("、")}。\n` +
      WAIT_TIMEOUT_ADVICE
    : "";
  const budget = applyReplyBudget({ preambleBlock, parts, nextStepsFooter, timeoutNote });
  const { text, replyArchive, replyTruncated, nextStepsTruncated, replyArchiveFailed } = budget;

  const details: Record<string, unknown> = allReplied
    ? { nextSteps }
    : { allIdle: true, partial: true, nextSteps };
  if (sideMessages.length > 0) {
    details.bufferedMessages = sideMessages.length;
  }
  if (replyArchive) {
    details.replyArchive = replyArchive;
    details.replyTruncated = replyTruncated;
  }
  if (replyArchiveFailed) details.replyArchiveFailed = true;
  if (nextStepsTruncated) details.nextStepsTruncated = true;

  return {
    details,
    content: [{ type: "text" as const, text }],
  };
}

/**
 * 阶段 5（方案 §3.5.2 ①）：收集「句柄明确未在运行」的显式目标。
 * - 广播（to:"all"）不参与：由通道层逐成员检查覆盖；
 * - 句柄不存在（从未启动）不参与：保持既有「不存在或未启动」语义；
 * - 查询依赖未接线 / 查询抛错 → 不参与（fail-open，旧行为不变）。
 */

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

export async function sendAndWaitExecute(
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
