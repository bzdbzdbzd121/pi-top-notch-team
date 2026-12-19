/**
 * 会话条目祖先链筛选（阶段 6 从 member-inspector-state.ts 拆出：逐行搬移）。
 */

// ── P4: get_entries {since} 增量拉取（spike: docs/spike-get-entries-incremental.md）──

/**
 * 磁盘 entry（get_entries 响应项）。type: "message" | "compaction" |
 * "model_change" | "thinking_level_change" | ...；message entry 的
 * `message` 字段与 get_messages 返回对象同源（同 shape，可直接渲染）。
 */
export interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp?: string;
  message?: unknown;
}

/**
 * 全量拉取后建立「已见 parentId 映射」（游标语义的一部分）：增量响应只含
 * since 之后的 entries，回溯祖先链可能需要分叉点之前的节点——此映射提供。
 */
export function buildSeenParents(entries: SessionEntry[]): Map<string, string | null> {
  const seen = new Map<string, string | null>();
  for (const e of entries) seen.set(e.id, e.parentId);
  return seen;
}

/**
 * 祖先链过滤（纯函数）：返回 entries 中落在「leafId 沿 parentId 回溯到根」
 * 链上的条目，保持 append order。首条 message 的 parentId 指向被 getEntries
 * 排除的 session header（不在映射中）——该节点仍视为链上（链末端语义：
 * parentId 不在映射时停止回溯但保留当前节点）。extraParents 供增量场景
 * （分叉点 ≤ since 的已见映射，见 buildSeenParents）。
 */
export function mainChainEntries(
  entries: SessionEntry[],
  leafId: string | null,
  extraParents?: ReadonlyMap<string, string | null>
): SessionEntry[] {
  if (!leafId) return [];
  const parent = new Map<string, string | null>(extraParents ?? []);
  for (const e of entries) parent.set(e.id, e.parentId);
  // 回溯收集链上 id（有界：entries 长度 + 已见映射大小上限，防异常环）
  const chain = new Set<string>();
  let node: string | null = leafId;
  let guard = 0;
  while (node && guard++ < 1_000_000) {
    chain.add(node);
    const p = parent.get(node);
    if (p === undefined || p === null) break; // 末端（session 头 / 根）
    node = p;
  }
  return entries.filter((e) => e.type === "message" && chain.has(e.id));
}

/**
 * 分支移动判定（纯函数）：增量响应带回新 leafId；若 since 条目仍在新祖先
 * 链上（直接延续，或 steer/retry fork 分叉点 ≤ since）→ true（增量安全）；
 * 否则（主分支重写 / 断链 / 空 leaf）→ false（调用方全量回退）。保守：
 * 任何不确定都返回 false——fail-open 以全量兜底，显示不丢不串。
 */
export function isSinceOnMainChain(
  seen: ReadonlyMap<string, string | null>,
  newEntries: SessionEntry[],
  since: string,
  leafId: string | null
): boolean {
  if (!leafId || !since) return false;
  const parent = new Map<string, string | null>(seen);
  for (const e of newEntries) parent.set(e.id, e.parentId);
  let node: string | null = leafId;
  let guard = 0;
  while (node && guard++ < 1_000_000) {
    if (node === since) return true;
    const p = parent.get(node);
    if (p === undefined) return false; // 断链：parentId 从未见过 → 保守回退
    if (p === null) return false; // 回溯到根仍未遇 since → 主分支重写
    node = p;
  }
  return false;
}
