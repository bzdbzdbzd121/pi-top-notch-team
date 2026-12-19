import { isRpcDelta, isRecord, type RpcContentBlock } from "../process/rpc-types";

/**
 * 实时流式消息组装（阶段 6 从 member-inspector-state.ts 拆出：逐行搬移）。
 */

// ── Live streaming assembly (streaming thinking/text/toolcall) ──
//
// RPC-mode message_update events carry DELTAS only (the cumulative `partial`
// is stripped on the wire), and get_messages does NOT include the in-progress
// assistant message — it lands in history only at message_end. So while a
// member streams its thinking, the inspector would show nothing until the
// whole message completes. These functions assemble a live partial message
// from message_start + message_update deltas, which the component renders as
// the streaming tail (the incremental cache's INCREMENTAL_TAIL rule rebuilds
// it every flush — exactly the designed fast path).

/** Live in-progress assistant message assembled from stream deltas. */
export interface LiveAssistantMessage {
  role: "assistant";
  content: RpcContentBlock[];
  [key: string]: unknown;
}

/** Shallow-clone a content block (arguments included) so live mutation never touches the event object. */
function cloneBlock(b: unknown): RpcContentBlock {
  if (!isRecord(b)) return {};
  const copy: RpcContentBlock = { ...b };
  if (isRecord(b.arguments)) copy.arguments = { ...b.arguments };
  return copy;
}

/**
 * Start a live message from message_start's initial assistant message
 * (content blocks cloned; providers that seed blocks upfront keep them).
 */
export function createLiveAssistantMessage(message: unknown): LiveAssistantMessage {
  const content = isRecord(message) && Array.isArray(message.content) ? message.content : [];
  return { role: "assistant", content: content.map((b) => cloneBlock(b)) };
}

/**
 * Apply one RPC wire delta (`assistantMessageEvent`) to the live message.
 * Content blocks are keyed by `contentIndex`; missing blocks are created on
 * demand (defensive: deltas may arrive without a prior *_start, or the
 * inspector opened mid-stream). toolcall blocks accumulate the raw partial
 * JSON in `partialArgs` (marker: typeof === "string") and parse it on the
 * fly; toolcall_end replaces the block with the authoritative toolCall.
 * Unknown delta types are ignored without touching the blocks.
 */
export function applyAssistantDelta(live: LiveAssistantMessage, delta: unknown): void {
  if (!isRpcDelta(delta)) return;
  const { type, contentIndex } = delta;
  if (typeof contentIndex !== "number" || contentIndex < 0) return;
  const blocks = live.content;

  /** Ensure a block of `kind` exists at `index` (fill gaps with text placeholders). */
  function ensureBlock(index: number, kind: "text" | "thinking" | "toolCall"): RpcContentBlock {
    while (blocks.length <= index) blocks.push({ type: "text", text: "" });
    const cur = blocks[index];
    if (cur.type === kind) return cur;
    const fresh =
      kind === "text"
        ? { type: "text", text: "" }
        : kind === "thinking"
          ? { type: "thinking", thinking: "" }
          : { type: "toolCall", arguments: {}, partialArgs: "" };
    blocks[index] = fresh;
    return fresh;
  }

  switch (type) {
    case "text_start":
      blocks[contentIndex] = { type: "text", text: "" };
      break;
    case "text_delta": {
      const b = ensureBlock(contentIndex, "text");
      b.text = (b.text ?? "") + (delta.delta ?? "");
      break;
    }
    case "text_end":
      blocks[contentIndex] = { type: "text", text: delta.content ?? "" };
      break;
    case "thinking_start":
      blocks[contentIndex] = { type: "thinking", thinking: "" };
      break;
    case "thinking_delta": {
      const b = ensureBlock(contentIndex, "thinking");
      b.thinking = (b.thinking ?? "") + (delta.delta ?? "");
      break;
    }
    case "thinking_end":
      blocks[contentIndex] = { type: "thinking", thinking: delta.content ?? "" };
      break;
    case "toolcall_start":
      blocks[contentIndex] = { type: "toolCall", arguments: {}, partialArgs: "" };
      break;
    case "toolcall_delta": {
      const b = ensureBlock(contentIndex, "toolCall");
      b.partialArgs = (b.partialArgs ?? "") + (delta.delta ?? "");
      try {
        b.arguments = JSON.parse(b.partialArgs);
      } catch {
        // raw JSON still incomplete — keep the last successful parse
      }
      break;
    }
    case "toolcall_end":
      if (delta.toolCall && typeof delta.toolCall === "object") {
        blocks[contentIndex] = delta.toolCall;
      }
      break;
  }
}
