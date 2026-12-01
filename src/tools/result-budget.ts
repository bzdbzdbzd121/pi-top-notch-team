/**
 * 工具结果内联预算（UTF-8 字节）——叶子模块，零依赖。
 *
 * 宿主的上下文压缩会整段替换过大的**工具结果**（本机 context-mode 的
 * `REPLACE_TRIGGER_BYTES = 4096`：超过就把结果索引，只回「最相关片段 + 一条
 * ctx_search 指针」），TL 就看不到结果正文了。凡是由本扩展构造、可能很大的
 * 工具结果（成员回复、网关状态快照）都必须先压进预算。
 *
 * 注意：预算只约束**工具结果**。消息（`pi.sendMessage` / `before_agent_start`
 * 返回的 message）不经过这条通道，可以保留完整内容。
 */
export const RESULT_INLINE_BYTE_BUDGET = 3600;

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
