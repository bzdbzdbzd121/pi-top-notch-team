import { errorMessage } from "../shared/errors";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MemberProcessHandle } from "../process/member-process";
import { transitionState } from "../session/state-machine";
import type { MemberOperationalState } from "../session/context";
import type { ResponseWaiter } from "./response-waiter";
import type { TeamMessage } from "./types";
import type { MessageCoalescer } from "./message-coalescer";

/**
 * 通道消息的 prompt 派发与失败收尾（阶段 6 从 event-handler.ts 拆出：逐行搬移）。
 */

/**
 * 休眠/唤醒期的发送层拦截（阶段 2，方案 §4.6）：由 member-wake 服务实现。
 * 返回 true = 消息已被接管（进入待发队列 + 后台唤醒），调用方立即返回；
 * 返回 false = 交给原有派发路径（含「未运行」拒绝文案）。
 */
export interface DispatchSleepGate {
  interceptDispatch(receiver: string, message: TeamMessage): boolean;
}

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
