import { getSessionState } from "../session/state";
import { getRootDir } from "../config";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { RESULT_INLINE_BYTE_BUDGET } from "./result-budget";
import { clipTextToBytes, truncateReplyPart, utf8Bytes } from "../shared/utf8";

/**
 * team_send_and_wait 回复结果的字节预算与归档（阶段 6 从 tl-tools.ts 拆出：
 * 逐行搬移，归档行为、details 字段与文案不变）。预算本身复用 result-budget。
 */
export { RESULT_INLINE_BYTE_BUDGET } from "./result-budget";
export { clipTextToBytes, truncateReplyPart } from "../shared/utf8";

/** 预算极小时每个回复段至少保留的字节数（否则只剩省略号）。 */
const MIN_REPLY_PART_BYTES = 120;

/**
 * 把完整回复文本归档到会话目录的 `replies/` 下（与成员会话同级；`/team clean`
 * 只处理 `.member-resets`，不会动它）。返回绝对路径；任何失败返回 undefined
 * ——调用方此时退回不截断，绝不静默丢内容。
 */
export function archiveReplyText(fullText: string): string | undefined {
  try {
    const session = getSessionState();
    const teamName = session.teamDefinition?.name;
    if (!teamName) return undefined;
    const dir = join(
      getRootDir(),
      "sessions",
      teamName,
      ...(session.sessionId ? [session.sessionId] : []),
      "replies"
    );
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `replies-${stamp}-${Math.random().toString(36).slice(2, 6)}.md`);
    writeFileSync(file, fullText, "utf8");
    return file;
  } catch {
    return undefined;
  }
}

export interface ReplyBudgetInput {
  preambleBlock: string;
  parts: string[];
  nextStepsFooter: string;
  timeoutNote: string;
}

export interface ReplyBudgetResult {
  text: string;
  replyArchive: string | undefined;
  replyTruncated: boolean;
  nextStepsTruncated: boolean;
  replyArchiveFailed: boolean;
}

/** 按统一内联预算拼接/裁剪回复段与 nextSteps（超预算时归档全文）。 */
export function applyReplyBudget(input: ReplyBudgetInput): ReplyBudgetResult {
  const { preambleBlock, parts, nextStepsFooter, timeoutNote } = input;
  let text = preambleBlock + parts.join("\n\n---\n") + nextStepsFooter + timeoutNote;
  let replyArchive: string | undefined;
  let replyTruncated = false;
  let nextStepsTruncated = false;
  let replyArchiveFailed = false;
  if (utf8Bytes(text) > RESULT_INLINE_BYTE_BUDGET) {
    const archived = archiveReplyText(text);
    if (!archived) {
      replyArchiveFailed = true;
    } else {
      replyArchive = archived;
      replyTruncated = true;
      const note =
        `\n\nℹ 回复较长，内联内容已省略；完整回复（含全部字段）已写入 ${archived}` +
        `（用 read 读取，可配合 offset/limit）。`;
      const separator = "\n\n---\n";
      const overhead =
        utf8Bytes(preambleBlock) + utf8Bytes(note) + utf8Bytes(timeoutNote) +
        (parts.length - 1) * utf8Bytes(separator);
      const partsFloor = parts.length * MIN_REPLY_PART_BYTES;
      const footerBudget = Math.max(0, RESULT_INLINE_BYTE_BUDGET - overhead - partsFloor);
      let footer = nextStepsFooter;
      if (utf8Bytes(footer) > footerBudget) {
        footer = truncateReplyPart(footer, footerBudget);
        nextStepsTruncated = true;
      }
      const available = Math.max(0, RESULT_INLINE_BYTE_BUDGET - overhead - utf8Bytes(footer));
      const share = Math.max(1, Math.floor(available / Math.max(1, parts.length)));
      text =
        preambleBlock +
        parts.map((part) => truncateReplyPart(part, share)).join(separator) +
        note + footer + timeoutNote;
      if (utf8Bytes(text) > RESULT_INLINE_BYTE_BUDGET) {
        text = clipTextToBytes(text, RESULT_INLINE_BYTE_BUDGET).text;
      }
    }
  }
  return { text, replyArchive, replyTruncated, nextStepsTruncated, replyArchiveFailed };
}
