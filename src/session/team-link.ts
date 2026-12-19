import { SESSION_ENTRY_NOTICE_CUSTOM_TYPE } from "../prompts/session-transition-notice";

/**
 * 会话内团队指针（恢复提示方案阶段 2）——「这个 pi 会话属于哪个团队会话」的
 * 结构化留痕。写入点在四条进入团队的路径上（/team start、动态 bootstrap、
 * /team resume、改名成功）。
 *
 * 为什么用自定义条目而不是文本或清单扫描：
 * - 自定义条目 `pi.appendEntry` 落进 pi 会话文件，**不进模型上下文**
 *   （`sessionEntryToContextMessages` 对 `type:"custom"` 返回空），也不渲染；
 *   `/resume` 时随会话一起回来，进程重启后仍在。
 * - 读的时候只认结构化字段。启动时全量扫描清单在本机实测 143 ms，且无法按
 *   `piSessionId` 过滤（不是路径字段，不读文件就匹配不上）；按指针读 1–3 个
 *   清单约 0.014 ms。
 *
 * 写入是本扩展的「线索」而非状态机：任何失败都 fail-open（阶段 3 拿不到指针
 * 只是不提示，不影响开会流程）。
 */

/** 自定义条目类型。与 `team-message` / 进场通知区分开，语义不混用。 */
export const TEAM_SESSION_LINK_CUSTOM_TYPE = "team-session-link";

/** 读取上限：一条长会话可能进过很多团队会话，判定只关心最近的几个。 */
export const MAX_TEAM_SESSION_POINTERS = 5;

export interface TeamSessionLinkData {
  v: 1;
  teamName: string;
  sessionId: string;
}

/** `pi.appendEntry` 的最小子集（便于测试注入；生产传 ExtensionAPI）。 */
export interface TeamSessionLinkTarget {
  appendEntry: (customType: string, data?: unknown) => void;
}

/**
 * 写入一条会话指针。
 *
 * @param input.sessionId 团队会话 id（= 会话目录名）。空值（`--no-session`、
 *   会话尚未建立、sessionState 尚未成型）时 no-op —— 阶段 3 会把缺指针的会话
 *   当作「无法判断」处理，这比写一条残缺指针更诚实。
 */
export function appendTeamSessionLink(
  pi: TeamSessionLinkTarget,
  input: { teamName: string; sessionId: string | null | undefined }
): void {
  if (!input.sessionId) return;
  try {
    const data: TeamSessionLinkData = {
      v: 1,
      teamName: input.teamName,
      sessionId: input.sessionId,
    };
    pi.appendEntry(TEAM_SESSION_LINK_CUSTOM_TYPE, data);
  } catch {
    // Fail-open：指针是「怎么回去」的线索，写不进去不得影响开会流程。
  }
}

export interface TeamSessionPointer {
  teamName: string;
  sessionId: string;
  /** link = 本方案的显式指针；notice = 阶段 1 就已在场的进场通知（旧会话兜底）。 */
  source: "link" | "notice";
}

/** 从一条会话条目里读出指针；不是指针（或被跳过）返回 null。 */
function readPointer(entry: unknown): TeamSessionPointer | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;

  // 现形态：appendEntry 的自定义条目 —— type:"custom" + data。
  // 注意不是 role:"custom"：那是 convertToLlm 之后的形状，读不回来。
  if (e.type === "custom" && e.customType === TEAM_SESSION_LINK_CUSTOM_TYPE) {
    const data = e.data;
    if (!data || typeof data !== "object") return null;
    const d = data as Record<string, unknown>;
    if (d.v !== 1) return null; // 只认 v1；未知版本一律丢弃（不猜字段含义）
    if (typeof d.teamName !== "string") return null;
    if (typeof d.sessionId !== "string" || d.sessionId === "") return null;
    return { teamName: d.teamName, sessionId: d.sessionId, source: "link" };
  }

  // 旧会话兜底：阶段 1 的进场通知已经是 custom_message，details 里带了团队名
  // 与 sessionId。只有 kind:"session-entry" 才是进入通知（退场/恢复通知不算）。
  if (e.type === "custom_message" && e.customType === SESSION_ENTRY_NOTICE_CUSTOM_TYPE) {
    const details = e.details;
    if (!details || typeof details !== "object") return null;
    const d = details as Record<string, unknown>;
    if (d.kind !== "session-entry") return null;
    if (typeof d.teamName !== "string") return null;
    if (typeof d.sessionId !== "string" || d.sessionId === "") return null;
    return { teamName: d.teamName, sessionId: d.sessionId, source: "notice" };
  }

  return null;
}

/**
 * 收集会话条目里的团队指针。
 *
 * 语义（阶段 3 消费）：
 * - 按 `sessionId` 去重，**保留最后一条出现的 `teamName`**：改过名的会话里旧名
 *   指针仍在，最新一条才是当前名字。
 * - **最新在前**（与查找方向一致：从历史末尾往前扫）。只返回最近 `limit` 个不同会话，
 *   命中上限即可停，不必解析整部历史。
 * - 空 `sessionId`、`v !== 1` 的指针、其它 `kind` 的 notice、以及所有非结构化形态一律丢弃。
 *
 * 调用方提醒：`sessionManager.getEntries()` 返回的是**包含已 rewind/分支的完整条目流**，
 * 指针本身不带状态（同一个会话可能在多个分支里被进过）。本函数只负责「有哪些指针」，
 * 是否提示必须由消费者按清单（status/所有权）另行过滤——阶段 3 的 `decideInterrupted`
 * 就是那个过滤器。
 *
 * 纯函数、零 IO：条目来自 `ctx.sessionManager.getEntries()`（或测试夹具）。
 */
export function findTeamSessionPointers(
  entries: readonly unknown[],
  limit: number = MAX_TEAM_SESSION_POINTERS
): TeamSessionPointer[] {
  if (!Array.isArray(entries)) return [];
  const cap = Math.floor(limit);
  if (!Number.isFinite(cap) || cap <= 0) return [];

  const pointers: TeamSessionPointer[] = [];
  const seen = new Set<string>();
  for (let i = entries.length - 1; i >= 0 && pointers.length < cap; i--) {
    const pointer = readPointer(entries[i]);
    if (!pointer || seen.has(pointer.sessionId)) continue;
    seen.add(pointer.sessionId);
    pointers.push(pointer);
  }
  return pointers;
}
