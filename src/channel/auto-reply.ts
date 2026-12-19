import type { ResponseWaiter } from "./response-waiter";
import type { RpcMessage } from "../process/rpc-types";

/**
 * 成员代回复辅助（阶段 6 从 event-handler.ts 拆出：逐行搬移）。
 */

export interface AutoReplyDeps {
  lastPendingCorrId: Map<string, string>;
  lastAssistantTexts?: Map<string, string>;
  pendingAutoReplies?: Map<string, NodeJS.Timeout>;
  responseWaiter: ResponseWaiter;
}

// ── Helper: extract assistant text from message_end event ──

export function extractAssistantText(message: RpcMessage): string {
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
export function cancelPendingAutoReply(memberName: string, deps: AutoReplyDeps): void {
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
export function scheduleAutoReply(memberName: string, deps: AutoReplyDeps): void {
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
