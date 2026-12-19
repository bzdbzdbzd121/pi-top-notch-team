/**
 * Goal 提醒的无状态纯函数（阶段 6 从 goal-tools.ts 拆出）：提醒文案/prompt、
 * marker 提取、messageText、失败措辞、候选匹配判定与宿主 Promise 探测。
 * 所有模块级可变状态与定时器仍留在 goal-tools.ts（单一所有者）。
 */

/** 调用可能不返回 Promise 的宿主 API（pi 类型声明为 void，运行时可观察）。 */
export function invokeMaybeObservable(fn: unknown, thisArg: unknown, args: unknown[]): unknown {
  if (typeof fn !== "function") return undefined;
  return Reflect.apply(fn, thisArg, args);
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export const REMINDER_MARKER_PREFIX = "<!-- top-notch-team:goal-reminder:";
export const REMINDER_MARKER_SUFFIX = " -->";

/** Parse the numeric ID from a validated complete reminder marker. */
export function reminderMarkerId(marker: string): number | null {
  const idText = marker.slice(
    REMINDER_MARKER_PREFIX.length,
    marker.length - REMINDER_MARKER_SUFFIX.length,
  );
  const id = Number(idText);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function candidateMatchesCurrentGoal(
  candidate: { sessionId: string | null; sessionEpoch: number; goalGeneration: number },
  state: {
    session: { active: boolean; sessionId: string | null } | null;
    hasActiveUncompletedGoal: boolean;
    goalGeneration: number;
    sessionEpoch: number;
  }
): boolean {
  const session = state.session;
  if (!session || !session.active || session.sessionId !== candidate.sessionId) {
    return false;
  }
  return Boolean(
    state.hasActiveUncompletedGoal &&
    state.goalGeneration === candidate.goalGeneration &&
    state.sessionEpoch === candidate.sessionEpoch
  );
}

export function buildReminderText(candidate: { text: string; criteria: string }): string {
  return (
    `## ⚡ 目标提醒\n\n` +
    `当前目标 **"${candidate.text}"** 仍处于激活状态（尚未调用 \`finish_goal\`）。\n\n` +
    `**完成条件：**\n${candidate.criteria}\n\n` +
    `---\n` +
    `请逐条核对完成条件后，**执行下列唯一匹配的分支**：\n\n` +
    `1. **如果全部完成条件已满足** — 调用 \`finish_goal\` 关闭目标，不要再派发任务\n` +
    `2. **如果遇到不可解决的阻塞问题** — 调用 \`finish_goal\` 并向用户说明情况\n` +
    `3. **如果需要用户提供关键信息或做决策才能继续** — 向用户提出一个具体问题并等待回复，不要调用 \`finish_goal\`\n` +
    `4. **仅当确有未满足的完成条件且可以继续推进时** — 才调用 \`team_send_and_wait\` 派发下一轮任务`
  );
}

/**
 * Carry a non-rendered correlation marker through pi's before_agent_start event.
 * The marker is an HTML comment so it does not alter the visible reminder,
 * while the exact prompt remains available to the LLM runtime.
 */
export function buildReminderPrompt(candidate: { text: string; criteria: string }, marker: string): string {
  return `${buildReminderText(candidate)}\n\n${marker}`;
}

export function describeReminderFailure(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "未知错误";
}

export function extractReminderMarker(prompt: string): string | null {
  const markerStart = prompt.lastIndexOf(REMINDER_MARKER_PREFIX);
  if (markerStart < 0) return null;
  const markerEnd = prompt.indexOf(REMINDER_MARKER_SUFFIX, markerStart);
  if (markerEnd < 0) return null;
  const marker = prompt.slice(markerStart, markerEnd + REMINDER_MARKER_SUFFIX.length);
  const id = marker.slice(
    REMINDER_MARKER_PREFIX.length,
    marker.length - REMINDER_MARKER_SUFFIX.length,
  );
  return /^\d+$/.test(id) ? marker : null;
}

export function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type?: unknown; text: string } =>
      Boolean(part) && typeof part === "object" && typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("");
}
