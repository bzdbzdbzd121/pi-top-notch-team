import { Text, type Component } from "@earendil-works/pi-tui";
import type { CustomEntry, EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import {
  formatHintEntryText,
  type HintCandidate,
  type TeamResumeHintData,
} from "../session/interrupted-hint";

/**
 * 中断团队会话提示的条目渲染器（方案阶段 3）。
 *
 * 条目是 `type:"custom"`（`pi.appendEntry`）：不进模型上下文、不触发回合，
 * 由 pi 在启动历史回放（`renderInitialMessages`）与 `/resume`（`entry_appended`）
 * 时渲染。**必须在扩展工厂加载期注册**——等到 `session_start` 里注册，启动路径
 * 的历史回放已经画完，提示会静默消失。
 *
 * 渲染纪律：只输出主题 warning 色的多行文本，不做交互（用户需要的是能复制的
 * 命令，不是按钮）；数据结构不合规时返回 undefined，让上游跳过该条目。
 */
export function renderInterruptedHint(
  entry: CustomEntry<TeamResumeHintData>,
  _options: EntryRenderOptions,
  theme: Theme
): Component | undefined {
  const data = entry?.data;
  if (!data || typeof data !== "object") return undefined;
  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  if (sessions.length === 0) return undefined;
  const detectedAt = typeof data.detectedAt === "number" ? data.detectedAt : Date.now();

  const text = formatHintEntryText(sessions as HintCandidate[], detectedAt);
  if (!text) return undefined;

  return new Text(theme.fg("warning", text), 1, 1);
}
