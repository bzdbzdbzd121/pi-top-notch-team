/**
 * team_send_and_wait 任务参数解析与校验（阶段 6 从 tl-tools.ts 拆出）。
 * 保留解析/截断恢复/逐条丢弃提示/显式目标去重；调用方与旧门面行为不变。
 */

export interface ParsedTasks {
  tasks: Array<{ to: string; content: string }>;
  /** 非空时表示输入不规范（salvage 恢复 / 条目被丢弃），需要在结果中提醒 TL。 */
  recoveryNote: string;
  /**
   * 被丢弃条目的字段级原因（P1）：recoveryNote 逐条提示的数据源，
   * 也是 0 任务分支截断启发式的输入（缺 to 且 content 超长 → 疑似截断）。
   */
  droppedDetails: DroppedTaskDetail[];
}

/** 被丢弃条目的字段级信息（P1）。 */
export interface DroppedTaskDetail {
  /** 条目在 tasks 数组中的下标（逐条提示定位用）。 */
  index: number;
  /** 人类可读的字段级无效原因（逐条提示展示用）。 */
  reason: string;
  /** 条目 content 字段的字符长度（0 任务截断启发式用）。 */
  contentLength: number;
  /**
   * 结构化截断嫌疑判据（W1/S4）：to 字段缺失（而非类型错误）——流式截断
   * 意味着 to 的字节从未发出，partial-json 修复后表现为字段缺失；而
   * {to: 123} 类型错误、null 元素等与截断无关形态不误报。用布尔字段而非
   * 字符串 contains 匹配，避免 reason 文案改动破坏判定。
   */
  missingTo: boolean;
}

/**
 * 0 任务截断启发式的 content 长度阈值：被丢弃条目缺 to 且 content 超过
 * 该长度时，错误文案显式给出截断指引（D8——只做间接推断，不做未闭合检测：
 * execute 层拿到的是 partial-json 修复后的对象，截断痕迹已丢失）。
 *
 * 注意：与提示词中的预防阈值（~800 字符，见 promptGuidelines 防截断协议）
 * 数值不同——500 是诊断阈值（事后判定本次输入是否疑似截断），800 是预防
 * 阈值（事前建议 TL 拆分长 content 的触发线）。两者独立、刻意不同：诊断
 * 需要保守（宁可漏报不可误报），预防需要提前（留出余量）。
 */
export const TRUNCATION_CONTENT_THRESHOLD = 500;

/** 条目判定结果：有效（含规范化任务）或无效（含字段级原因 + 截断嫌疑标记）。 */
export type TaskClassification =
  | { ok: true; task: { to: string; content: string } }
  | { ok: false; reason: string; missingTo: boolean };

/**
 * 条目分类器（P1）：单一判定源。细分"为什么无效"：
 * 非对象 / 缺 to / 缺 content / 两者都缺。missingTo 只对"to 字段缺失"
 * 置位（类型错误如 {to: 123} 不算截断嫌疑——W1 语义）。
 */
function classifyTask(t: unknown): TaskClassification {
  if (typeof t !== "object" || t === null || Array.isArray(t)) {
    return { ok: false, reason: "不是对象", missingTo: false };
  }
  const rec = t as Record<string, unknown>;
  const missingTo = !("to" in rec);
  const toOk = typeof rec.to === "string" && rec.to !== "";
  const contentOk = typeof rec.content === "string" && rec.content !== "";
  if (toOk && contentOk) {
    return { ok: true, task: { to: rec.to as string, content: rec.content as string } };
  }
  if (!toOk && !contentOk) return { ok: false, reason: "缺少有效的 to 与 content 字段", missingTo };
  if (!toOk) return { ok: false, reason: "缺少有效的 to 字段", missingTo };
  return { ok: false, reason: "缺少有效的 content 字段", missingTo };
}

/** 条目 content 字段的字符长度（截断启发式用；非字符串按 0 计）。 */
function contentLengthOf(t: unknown): number {
  if (typeof t !== "object" || t === null) return 0;
  const content = (t as Record<string, unknown>).content;
  return typeof content === "string" ? content.length : 0;
}

function isValidTask(t: unknown): t is { to: string; content: string } {
  return classifyTask(t).ok;
}

/** Extract a string field from a broken JSON object snippet. Tolerates raw control chars and key order. */
function extractStringField(snippet: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`, "s");
  const m = snippet.match(re);
  if (!m) return undefined;
  // Re-escape raw control characters so JSON.parse accepts the string literal
  const repaired = m[1]
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  try {
    return JSON.parse(`"${repaired}"`) as string;
  } catch {
    return m[1];
  }
}

/** Find top-level {...} spans in a (possibly broken) JSON array string. Unterminated tail is included as a candidate. */
function extractObjectSpans(raw: string): string[] {
  const spans: string[] = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    if (raw[i] !== "{") { i++; continue; }
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let j = i;
    let closed = false;
    for (; j < n; j++) {
      const ch = raw[j];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) { closed = true; j++; break; }
        }
      }
    }
    if (closed) {
      spans.push(raw.slice(i, j));
      i = j;
    } else {
      // Unterminated tail (e.g. truncated LLM output) — keep as salvage candidate, then stop
      spans.push(raw.slice(i));
      break;
    }
  }
  return spans;
}

/** Salvage tasks from a string that failed strict JSON.parse (truncation, raw newlines, ...). */
function salvageFromString(raw: string): { tasks: Array<{ to: string; content: string }>; dropped: number } {
  const tasks: Array<{ to: string; content: string }> = [];
  let dropped = 0;
  for (const span of extractObjectSpans(raw)) {
    let obj: unknown;
    try { obj = JSON.parse(span); } catch { obj = undefined; }
    if (isValidTask(obj)) {
      tasks.push({ to: obj.to, content: obj.content });
      continue;
    }
    // Regex fallback tolerates raw control characters inside the string values
    const to = extractStringField(span, "to");
    const content = extractStringField(span, "content");
    if (to && content) {
      tasks.push({ to, content });
      continue;
    }
    dropped++;
  }
  return { tasks, dropped };
}

function validateTaskArray(arr: unknown[]): ParsedTasks {
  const tasks: Array<{ to: string; content: string }> = [];
  const droppedDetails: DroppedTaskDetail[] = [];
  arr.forEach((t, index) => {
    const cls = classifyTask(t);
    if (cls.ok) {
      tasks.push({ to: cls.task.to, content: cls.task.content });
    } else {
      droppedDetails.push({
        index,
        reason: cls.reason,
        contentLength: contentLengthOf(t),
        missingTo: cls.missingTo,
      });
    }
  });
  return {
    tasks,
    droppedDetails,
    recoveryNote: buildDropRecoveryNote(droppedDetails),
  };
}

/**
 * 丢弃提示（P1 逐条化）：首行中性描述 + 逐条字段级原因。
 * 截断嫌疑警告单独条件化（W1）：仅当存在缺 to 条目（missingTo）时才提示
 * "疑似截断"——{to:123} 类型错误、null 元素等与截断无关形态不误报。
 * 与正常结果分离（recoveryNote 独立字段，不混入正文）。
 */
function buildDropRecoveryNote(droppedDetails: DroppedTaskDetail[]): string {
  if (droppedDetails.length === 0) return "";
  const lines = [`⚠ ${droppedDetails.length} 个任务条目无效已被丢弃。`];
  const truncationSuspects = droppedDetails.filter((d) => d.missingTo);
  if (truncationSuspects.length > 0) {
    lines.push(
      `其中 ${truncationSuspects.length} 条缺少 to 字段，疑似参数生成时被截断（常见于 content 过长）。`
    );
  }
  lines.push(...droppedDetails.map((d) => `tasks[${d.index}] ${d.reason}，已丢弃`));
  return lines.join("\n");
}

/**
 * P2：校验前规范化（prepareArguments 钩子，agent-loop 在 validateToolArguments
 * 之前调用，types.d.ts:362）。契约（D2/D3 裁决）：
 *
 * - 只做确定性修复：string 编码数组（严格 JSON.parse 成功）→ 转数组；
 *   单对象 → 包裹为数组。断串（parse 失败）→ 保持原样放行，由 execute
 *   的 parseTasks salvage 兜底——钩子不复制 salvage 逻辑（避免双份实现漂移）。
 * - 缺 to/content 条目：不修复字段、不抛错——数组原样放行，单对象包裹后
 *   放行，由 execute 丢弃 + 逐条提示。
 * - 绝不整批抛错：规范化后仍非 array/object/string 三形态的值（null/数字）
 *   原样放行——框架原本也会拦，execute 0 任务分支兜底给出友好错误。
 * - 修复路径输出恒为数组（满足 P1 放宽后的 schema），避免二次校验失败。
 *
 * 与 parseTasks 幂等衔接：规范化后 execute 内 parseTasks 只处理残余形态。
 */
export function prepareTeamSendAndWaitArgs(args: unknown): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return args; // 非对象参数（非 TParams 形态）：原样放行
  }
  const params = args as Record<string, unknown>;
  if (!("tasks" in params)) {
    return args; // 缺 tasks 字段：原样放行（required 校验归框架）
  }
  const tasks = params.tasks;
  // 已合规形态：数组（含缺字段条目）不动。
  if (Array.isArray(tasks)) {
    return args;
  }
  // string 编码：严格 JSON.parse 成功且结果为数组/对象 → 转数组。
  // 确定性修复的边界：只吃"完整 JSON"；断串留给 execute 的 salvage。
  if (typeof tasks === "string") {
    try {
      const parsed: unknown = JSON.parse(tasks);
      if (Array.isArray(parsed)) {
        return { ...params, tasks: parsed };
      }
      if (typeof parsed === "object" && parsed !== null) {
        return { ...params, tasks: [parsed] };
      }
    } catch {
      // 断串：原样放行（execute parseTasks salvage 兜底）
    }
    return args;
  }
  // 单对象（含缺字段对象）：包裹为数组——条目不修复，execute 丢弃 + 逐条提示。
  if (typeof tasks === "object" && tasks !== null) {
    return { ...params, tasks: [tasks] };
  }
  // 其他形态（null/数字/布尔）：原样放行（框架拦截或 execute 0 任务分支）。
  return args;
}

/** Parsed tasks from LLM input — handles raw array, string-encoded array, single object, and broken JSON salvage. */
export function parseTasks(raw: unknown): ParsedTasks {
  // Already an array (correct case)
  if (Array.isArray(raw)) {
    return validateTaskArray(raw);
  }

  // String-encoded array — LLM sometimes double-encodes JSON-in-JSON
  if (typeof raw === "string") {
    let strictFailed = false;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return validateTaskArray(parsed);
      }
      if (isValidTask(parsed)) {
        return { tasks: [{ to: parsed.to, content: parsed.content }], recoveryNote: "", droppedDetails: [] };
      }
    } catch {
      strictFailed = true;
    }
    // Salvage mode: strict parse failed (truncated output, raw newlines in content, ...)
    // or parsed to something unusable. Recover complete task objects best-effort.
    const { tasks, dropped } = salvageFromString(raw);
    if (tasks.length > 0) {
      return {
        tasks,
        recoveryNote:
          `⚠ tasks 以字符串传入且不是合法 JSON${strictFailed ? "（解析失败）" : ""}，已尽力恢复 ${tasks.length} 个任务` +
          (dropped > 0 ? `，丢弃 ${dropped} 个不完整条目` : "") +
          "。请核对恢复出的任务是否完整；下次直接传原始数组可避免信息丢失。",
        droppedDetails: [],
      };
    }
    return { tasks: [], recoveryNote: "", droppedDetails: [] };
  }

  // Single object wrapped outside array — another common LLM hallucination
  if (isValidTask(raw)) {
    return { tasks: [{ to: raw.to, content: raw.content }], recoveryNote: "", droppedDetails: [] };
  }

  // Invalid non-array object (e.g. truncated `{content: "..."}` single object):
  // record the field-level reason so the 0-task branch can apply the
  // truncation heuristic (缺 to + 超长 content).
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const cls = classifyTask(raw);
    // raw 无效（上方 isValidTask 已放行有效对象）→ cls 必为 ok:false
    if (!cls.ok) {
      return {
        tasks: [],
        recoveryNote: "",
        droppedDetails: [
          { index: 0, reason: cls.reason, contentLength: contentLengthOf(raw), missingTo: cls.missingTo },
        ],
      };
    }
  }

  return { tasks: [], recoveryNote: "", droppedDetails: [] };
}

/** 显式目标去重（跳过广播）；用于休眠唤醒与拒绝清单。 */
export function dedupeExplicitTargets(tasks: Array<{ to: string }>): string[] {
  const seen = new Set<string>();
  for (const task of tasks) {
    if (task.to === "all") continue;
    seen.add(task.to);
  }
  return [...seen];
}
