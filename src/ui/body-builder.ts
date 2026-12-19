import { isRecord, type RpcContentBlock, type RpcMessage } from "../process/rpc-types";
import {
  fitLinesToWidth,
  IDENTITY_THEME,
  truncateLine,
  wrapAppendOnly,
  wrapAppendOnlyThemed,
  wrapText,
  type InspectorTheme,
} from "./text-wrap";

/**
 * 消息体行构建、增量缓存与指纹（阶段 6 从 member-inspector-state.ts 拆出：
 * 逐行搬移；INCREMENTAL_TAIL、WeakMap、append-only 与结构共享语义不变）。
 */

/**
 * P3-①: toolResult 消息内容缓存（extractText + 首行归一化）。消息对象是
 * 不可变历史，e/t toggle 全量重建时内容不变——WeakMap keyed by 消息对象，
 * 命中 O(1)，避免每帧重复数组 map + split + 正则。与 appendWrapCache 同
 * 生命周期（消息对象死亡即回收）。
 */
const toolResultTextCache = new WeakMap<
  object,
  { text: string; firstLine: string; suffix: string; suffixWidth: number }
>();

/**
 * Display-line budget for an expanded tool call's arguments.
 * Counts WRAPPED lines (not raw JSON lines): a single very long JSON line
 * (e.g. a long `content` value) wraps to multiple display lines, so the
 * budget caps total screen lines instead of raw JSON lines. When the
 * budget runs out, the remainder is collapsed into a "…" marker.
 */
export const EXPANDED_ARGS_MAX_LINES = 40;
/** Max lines shown for an expanded tool result's content. */
export const EXPANDED_RESULT_MAX_LINES = 60;

/** Extract plain text from user/custom message content blocks. */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: unknown) => {
        if (typeof c !== "object" || c === null) return String(c);
        const block = c as { type?: unknown; text?: unknown };
        if (block.type === "text") return typeof block.text === "string" ? block.text : "";
        if (block.type === "image") return "[图片]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * One-line summary of a tool call's arguments.
 * `maxWidth` (default 60) caps the summary at the given visible width so
 * completed tool calls use the actual frame width instead of a fixed cap
 * (truncation is visible-width aware via truncateLine, CJK-safe).
 */
export function summarizeArgs(
  _name: string | undefined,
  args: unknown,
  maxWidth = 60
): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  // Prefer a path/command-like argument for a meaningful one-liner
  const preferred =
    record.path ?? record.command ?? record.file ?? record.query ?? record.content;
  let raw: string;
  if (typeof preferred === "string") {
    raw = preferred;
  } else {
    const keys = Object.keys(record);
    raw = keys.length > 0 ? keys.join(", ") : "";
  }
  raw = raw.replace(/\s+/g, " ").trim();
  return truncateLine(raw, Math.max(10, maxWidth));
}

// ── Body line building ─────────────────────────────────────

export interface BuildBodyOptions {
  width: number;
  expanded: boolean;
  /** Render thinking blocks (default: hidden). */
  showThinking?: boolean;
  theme?: InspectorTheme;
}

/** Collapse consecutive empty lines into one and trim leading/trailing empties. */
export function collapseBlankLines(lines: string[]): string[] {
  const out: string[] = [];
  let lastWasBlank = false;
  for (const l of lines) {
    if (l === "") {
      if (!lastWasBlank) out.push("");
      lastWasBlank = true;
    } else {
      out.push(l);
      lastWasBlank = false;
    }
  }
  // P1-②: trim leading blanks via slice instead of shift() (shift is O(n)
  // per call → O(n²) on long all-blank runs). Trailing pop stays O(1).
  let start = 0;
  while (start < out.length && out[start] === "") start++;
  let end = out.length;
  while (end > start && out[end - 1] === "") end--;
  return out.slice(start, end);
}

/**
 * Convert member session messages (AgentMessage[]) into display lines.
 * Rendering granularity (decision #4):
 *   - user/assistant text in full (wrapped)
 *   - tool calls / results as one-line summaries, expandable
 *   - thinking blocks hidden by default (toggleable per tab)
 * Layout rule: one blank line before each user/assistant block, none after.
 */
export function buildBodyLines(messages: RpcMessage[], opts: BuildBodyOptions): string[] {
  return collapseBlankLines(buildBodyRaw(messages, opts, false).lines);
}

/**
 * Raw body line builder shared by the full path (buildBodyLines) and the
 * P1-③ incremental path. Appends block lines for every message, tracking
 * the needSeparator state across messages. No collapsing — the caller
 * decides how to merge with an existing collapsed prefix.
 *
 * `snapshotBeforeIndex` (optional): when > 0, records lines.length and
 * needSeparator just before processing messages[snapshotBeforeIndex] —
 * i.e. the state after messages[0..snapshotBeforeIndex). Used by the full
 * path to seed the incremental cache without a second build pass.
 */
function buildBodyRaw(
  messages: RpcMessage[],
  opts: BuildBodyOptions,
  initialNeedSeparator: boolean,
  snapshotBeforeIndex = -1
): { lines: string[]; needSeparator: boolean; snapshotLen?: number | undefined; snapshotSep?: boolean | undefined } {
  const { width, expanded, showThinking = false } = opts;
  const theme = opts.theme ?? IDENTITY_THEME;
  const lines: string[] = [];
  const textWidth = Math.max(10, width - 2);

  let needSeparator = initialNeedSeparator; // blank before next user/assistant block
  let snapshotLen: number | undefined;
  let snapshotSep: boolean | undefined;

  for (let i = 0; i < messages.length; i++) {
    if (i === snapshotBeforeIndex) {
      snapshotLen = lines.length;
      snapshotSep = needSeparator;
    }
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const blockLines: string[] = [];

    if (m.role === "user") {
      blockLines.push(theme.fg("accent", "● user"));
      const text = extractText(m.content);
      // P3-①: user 消息是不可变历史 → 用 wrapAppendOnly（block = 消息对象）
      // 缓存 wrap 结果。e/t toggle 全量重建时命中缓存 O(1)，不再每帧
      // wrapText 全量重扫（3000 条历史里 user 消息是原始重建的最大成本）。
      // 字节一致：wrapAppendOnly 输出 == wrapText 输出（appendwrap 套件锁定）。
      for (const l of wrapAppendOnly(m, text, textWidth)) blockLines.push(l);
      if (blockLines.length > 0) {
        if (needSeparator) lines.push("");
        lines.push(...blockLines);
        needSeparator = true;
      }
      continue;
    }

    if (m.role === "assistant") {
      const content: RpcContentBlock[] = Array.isArray(m.content) ? m.content : [];
      let wroteHeader = false;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking") {
          if (!showThinking) continue; // thinking hidden unless toggled on
          const thinking = typeof block.thinking === "string" ? block.thinking : "";
          if (thinking.trim().length === 0) continue;
          blockLines.push(theme.fg("dim", "  💭 思考"));
          // P2-②: append-only cached wrap + themed lines — the streaming tail
          // rebuild themes only the delta (added), reusing the block's cached
          // themed lines; byte-identical to re-theming every line.
          const w = wrapAppendOnlyThemed(block, thinking, textWidth - 4, theme, "dim", "    ");
          blockLines.push(...w.lines, w.cur);
          continue;
        }
        if (block.type === "text") {
          if (!wroteHeader) {
            blockLines.push(theme.fg("success", "● assistant"));
            wroteHeader = true;
          }
          for (const l of wrapAppendOnly(block, block.text ?? "", textWidth)) blockLines.push(l);
          continue;
        }
        if (block.type === "toolCall") {
          // Live-streamed tool call (assembled from deltas): name arrives only
          // at toolcall_end, so show the growing raw JSON instead of a summary.
          const streaming = typeof block.partialArgs === "string";
          const name = streaming ? "…" : block.name;
          const summary = streaming
            ? truncateLine(
                (block.partialArgs ?? "").replace(/\s+/g, " ").trim(),
                Math.max(10, textWidth - 14)
              )
            : summarizeArgs(block.name, block.arguments, Math.max(10, textWidth - 14));
          const label = streaming ? `  🔧 ${name} 调用中` : `  🔧 ${name}`;
          const line = summary ? `${label} ${summary}` : label;
          // Summary line wraps like any other text — a wide summary must
          // not get hard-truncated by fitLinesToWidth (which drops content).
          for (const l of wrapText(line, textWidth)) {
            blockLines.push(theme.fg("toolTitle", l));
          }
          if (expanded) {
            if (streaming) {
              const raw = block.partialArgs ?? "";
              const wrapped = wrapText(`    ${raw}`, textWidth);
              for (const l of wrapped.slice(0, EXPANDED_ARGS_MAX_LINES)) {
                blockLines.push(theme.fg("dim", l));
              }
              if (wrapped.length > EXPANDED_ARGS_MAX_LINES) {
                blockLines.push(theme.fg("dim", "    …"));
              }
            } else {
              // Each JSON line is wrapped to textWidth before being emitted:
              // long values (path/content/command strings) wrap instead of
              // being truncated, so the full arguments stay readable. The
              // budget counts wrapped display lines, preventing a single
              // huge value from exploding the body; overflow collapses to "…".
              const json = JSON.stringify(block.arguments ?? {}, null, 2);
              let budget = EXPANDED_ARGS_MAX_LINES;
              let truncated = false;
              for (const jl of json.split("\n")) {
                const wrapped = wrapText(`    ${jl}`, textWidth);
                if (wrapped.length > budget) {
                  truncated = true;
                  blockLines.push(...wrapped.slice(0, budget).map((l) => theme.fg("dim", l)));
                  budget = 0;
                  break;
                }
                for (const l of wrapped) blockLines.push(theme.fg("dim", l));
                budget -= wrapped.length;
              }
              if (truncated) {
                blockLines.push(theme.fg("dim", "    …"));
              }
            }
          }
          continue;
        }
      }
      if (blockLines.length > 0) {
        if (needSeparator) lines.push("");
        lines.push(...blockLines);
        needSeparator = true;
      }
      continue;
    }

    if (m.role === "toolResult") {
      const icon = m.isError ? "✗" : "✓";
      const color = m.isError ? "error" : "muted";
      // P3-①: toolResult 是不可变历史消息 → 缓存 extractText + 首行归一化
      // 结果（WeakMap keyed by 消息对象）。e/t toggle 全量重建时命中缓存
      // O(1)，不再每帧重复 extractText 数组 map + split + 正则（3000 条
      // 历史里 toolResult 是原始重建的最大成本之一）。truncateLine 仍按
      // 当前宽度执行（宽度相关，不入缓存）；展开行（expanded）按需新算。
      let cached = toolResultTextCache.get(m);
      if (!cached) {
        const text = extractText(m.content);
        const firstLine = text.split("\n").find((l: string) => l.trim().length > 0) ?? "";
        cached = { text, firstLine: firstLine.replace(/\s+/g, " "), suffix: "", suffixWidth: 0 };
        toolResultTextCache.set(m, cached);
      }
      // truncateLine 结果也缓存（宽度在 toggle 间稳定，仅 resize 时按新宽度重算）。
      // CJK 首行 unique 字符串会 miss visibleWidth 的 512 宽缓存并走 segmenter——
      // 这是 toolResult 分支逐消息的最大成本，缓存后 O(1)。
      const truncWidth = Math.max(10, textWidth - 14);
      if (cached.suffixWidth !== truncWidth) {
        cached.suffix = cached.firstLine
          ? ` ${truncateLine(cached.firstLine, truncWidth)}`
          : "";
        cached.suffixWidth = truncWidth;
      }
      const suffix = cached.suffix;
      lines.push(theme.fg(color, `  ${icon} ${m.toolName ?? "tool"}${suffix}`));
      if (expanded && cached.text) {
        const contentLines = wrapText(cached.text, textWidth - 4).slice(0, EXPANDED_RESULT_MAX_LINES);
        for (const cl of contentLines) lines.push(theme.fg("dim", `    ${cl}`));
      }
      needSeparator = true;
      continue;
    }

    // Unknown / custom AgentMessage — defensive fallback
    const role = typeof m.role === "string" ? m.role : "unknown";
    const raw = truncateLine(JSON.stringify(m).replace(/\s+/g, " "), textWidth - 12);
    lines.push(theme.fg("dim", `[${role}] ${raw}`));
    needSeparator = true;
  }

  return { lines, needSeparator, snapshotLen, snapshotSep };
}

// ── P1-③ incremental body building ─────────────────────────
//
// Per-tab cache + boundary fingerprint guard. A refresh is O(history) for
// a full rebuild; when messages are append-only this becomes O(new tail)
// by reusing the previously built prefix lines.
//
// Design (final summary P1-③):
//   - cache: seenCount + last-message fingerprint + built lines + tail
//     block state (needSeparator + trailing-blank state)
//   - boundary compare: message count grew AND the fingerprint of the
//     message at the cache boundary is continuous → build only the new
//     tail and append. Count shrank / fingerprint mismatch (compress,
//     rewrite) / opts signature change → full rebuild.
//   - streaming-tail rule: the LAST message (TAIL=1) is always excluded
//     from the cache and rebuilt every refresh — while streaming, the
//     final message grows in-place, so caching it would miss updates.
//   - comparison cost is O(1): one fingerprint of one message + count.

/** Streaming-tail rule: the last N messages are never cached. */
export const INCREMENTAL_TAIL = 1;

/** Keys whose value never affects rendering (excluded from fingerprints). */
const FINGERPRINT_IGNORED_KEYS = new Set(["id", "timestamp", "corrId", "sessionId"]);

/** 兼容再导出：实现已迁至 ./stream-flush.ts（team-status-widget 直接引用叶子）。 */
export { nextStreamFlushDelay } from "./stream-flush";

/** FNV-1a 64-bit (two interleaved 32-bit lanes), hex string. */
function fnv1a64(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

/** Recursively strip non-render keys from a message for fingerprinting. */
function renderKey(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(renderKey);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (FINGERPRINT_IGNORED_KEYS.has(k)) continue;
    out[k] = renderKey(val);
  }
  return out;
}

/**
 * O(content) stable fingerprint of the render-relevant fields of one
 * message. Same content ⇒ same fingerprint; any render-affecting change
 * (incl. same-length rewrites) ⇒ different fingerprint. Non-render fields
 * (id/timestamp/corrId/sessionId) are excluded so refetches that only
 * bump metadata do not trigger needless full rebuilds.
 *
 * Defensive: `undefined` entries (malformed get_messages payloads) yield a
 * stable "empty" fingerprint instead of throwing — buildBodyRaw skips null
 * messages, so a fingerprint crash here would only surface as a silent
 * tab-update loss via the caller's .catch.
 */
export function messageFingerprint(m: unknown): string {
  const s = JSON.stringify(renderKey(m));
  return fnv1a64(s ?? "");
}

// ── P4 R5: reconcilePending 内容哈希化（O(p×m) stringify → O(p+m)）──

/**
 * 消息内容键：role + content 序列化。role 相等 + content 严格相等，
 * 把比较预计算成可索引的键。
 */
export function messageContentKey(m: unknown): string {
  const mm = isRecord(m) ? m : {};
  return (typeof mm.role === "string" ? mm.role : "") + "\u0000" + JSON.stringify(mm.content ?? null);
}

/**
 * 预计算消息数组的内容键索引：key → 升序下标列表（同内容消息合并）。
 * R5：reconcilePending 从 O(p×m) 次 stringify 降到 O(p+m) 次。
 */
export function precomputeContentKeys(messages: unknown[]): Map<string, number[]> {
  const keys = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const k = messageContentKey(messages[i]);
    const arr = keys.get(k);
    if (arr) arr.push(i);
    else keys.set(k, [i]);
  }
  return keys;
}

/** Per-tab incremental build cache (see P1-③ design above). */
export interface BodyBuildCache {
  /** Messages covered by the raw prefix (streaming tail excluded). */
  seenCount: number;
  /** Fingerprint of messages[seenCount - 1] (boundary guard). */
  fingerprint: string;
  /**
   * Collapsed prefix lines (rendered, ready to display) — STABLE array
   * reference: incremental grows mutate it in place (truncate + push), so
   * the array object identity is constant across streaming flushes
   * (P2-③ structural sharing). `lines` covers [0..prefixLen) and the
   * streaming-tail region [prefixLen..) is rebuilt every flush.
   */
  lines: string[];
  /** Boundary between the stable raw prefix and the rebuilt tail. */
  prefixLen: number;
  /** Separator state after the last cached message. */
  needSeparator: boolean;
  /** Whether the RAW prefix ends with a blank line (collapsed away). */
  prefixEndsWithBlank: boolean;
  /** Build options the cache was built with (opts signature). */
  opts: { width: number; expanded: boolean; showThinking: boolean };
  /**
   * P2-①: already-fitted prefix lines (fixed-width), parallel to `lines`
   * (same line count — fit is per-line length-preserving). STABLE array
   * reference, grown in place; incremental flushes fit only the new tail
   * and append it, making the per-flush fit cost O(tail) instead of O(total).
   */
  fitLines: string[];
  /** Fit width these lines were fitted at (mismatch → full refit). */
  fitWidth: number;
  /** Length of the fitted tail region inside fitLines (fitLines.length - fitPrefixLen). */
  fitTailLen: number;
  /**
   * P2-① fit memo: raw line → fitted line. The streaming tail rebuilds the
   * SAME line objects every flush (block-level themed cache); re-fitting them
   * would be O(T) visibleWidth segmenter scans per flush. The memo turns
   * repeated fits into O(1) lookups — per-flush fit cost decouples from the
   * accumulated tail size. Cleared on fitWidth change / full refit; bounded
   * (clear on overflow) so pathological unique-line histories cannot grow it
   * unboundedly.
   */
  fitMemo: Map<string, string>;
}

/** Create an empty cache (first build is always full). */
export function createBodyBuildCache(): BodyBuildCache {
  return {
    seenCount: 0,
    fingerprint: "",
    lines: [],
    prefixLen: 0,
    needSeparator: false,
    prefixEndsWithBlank: false,
    opts: { width: 0, expanded: false, showThinking: false },
    fitLines: [],
    fitWidth: 0,
    fitTailLen: 0,
    fitMemo: new Map(),
  };
}

function optsSignatureOf(opts: BuildBodyOptions): BodyBuildCache["opts"] {
  return {
    width: opts.width,
    expanded: opts.expanded,
    showThinking: opts.showThinking ?? false,
  };
}

function sameOpts(a: BodyBuildCache["opts"], b: BodyBuildCache["opts"]): boolean {
  return (
    a.width === b.width &&
    a.expanded === b.expanded &&
    a.showThinking === b.showThinking
  );
}

/**
 * Compute the raw tail lines to append to a collapsed prefix, preserving
 * the exact collapsing semantics of collapseBlankLines(prefix ++ tail):
 *   - a leading blank in the tail is a real separator (prefix non-empty),
 *     except when the prefix itself ends blank (raw) — then the two merge
 *   - consecutive blanks collapse to one; trailing blanks are trimmed
 * Returns the NEW lines to append (the `out` segment) and the raw
 * trailing-blank state (needed by the cache for the next append).
 *
 * P2-③: the caller owns the stable prefix array and appends the returned
 * segment in place (truncate + push) — NO `prefix.concat(out)` full copy
 * per flush. The returned segment is EXACTLY what a full build would
 * contain after the prefix (branch map identical to the pre-P2 concat
 * version; only the concatenation moved to the caller).
 *
 * Branch map (i = position in tail; hasPrefix = prefix non-empty):
 *   A. i===0 && hasPrefix && prefixEndsWithBlank — the raw prefix ended
 *      with a blank that collapseBlankLines trimmed; in the FULL build it
 *      separates prefix content from the tail, so restore exactly one at
 *      the seam (then fall through to the normal blank handling).
 *   B. i===0 && l==="" && (!hasPrefix || prefixEndsWithBlank) — a leading
 *      blank adjacent to the prefix end: with an empty prefix it is the
 *      very first line (no separator semantics yet → drop); with a
 *      prefixEndsWithBlank it would only duplicate the seam blank in A →
 *      drop. In both cases mark lastBlank so a following blank also drops.
 *   C. l==="" && lastBlank — consecutive blanks after a kept one merge
 *      into the single previous blank → drop.
 *   D. l==="" otherwise — genuine interior/leading separator → keep.
 *   E. l!=="" — content line → keep, clear lastBlank.
 *   F. after the loop: trim trailing blanks (collapseBlankLines contract).
 */
function collapsedTail(
  hasPrefix: boolean,
  prefixEndsWithBlank: boolean,
  tail: string[]
): { added: string[]; endsWithBlank: boolean } {
  const out: string[] = [];
  let lastBlank = false;
  const endsWithBlank = tail.length > 0 && tail[tail.length - 1] === "";
  for (let i = 0; i < tail.length; i++) {
    const l = tail[i];
    if (i === 0 && hasPrefix && prefixEndsWithBlank) {
      // Branch A — restore the seam blank the prefix-collapse trimmed.
      out.push("");
      lastBlank = true;
    }
    if (l === "") {
      if (i === 0 && (!hasPrefix || prefixEndsWithBlank)) {
        // Branch B — leading blank absorbed by the prefix edge.
        lastBlank = true;
        continue;
      }
      if (lastBlank) {
        // Branch C — merge consecutive blanks.
        continue;
      }
      // Branch D — genuine separator.
      out.push("");
      lastBlank = true;
    } else {
      // Branch E — content line.
      out.push(l);
      lastBlank = false;
    }
  }
  // Branch F — trailing-blank trim.
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return { added: out, endsWithBlank };
}

/**
 * O(1) decision: can the incremental cache be reused for this refresh?
 * Boundary fingerprint guard (see buildBodyLinesIncremental docstring for
 * the exact detection scope). Exported so the component can route large
 * full rebuilds through the chunked path without building first.
 */
export function canIncrementCache(
  cache: BodyBuildCache,
  messages: unknown[],
  opts: BuildBodyOptions
): boolean {
  const m = messages.length;
  return (
    cache.seenCount > 0 &&
    sameOpts(cache.opts, optsSignatureOf(opts)) &&
    m > cache.seenCount &&
    messages[cache.seenCount - 1] != null &&
    messageFingerprint(messages[cache.seenCount - 1]) === cache.fingerprint
  );
}

/**
 * Incremental body builder. Returns lines byte-identical to
 * buildBodyLines(messages, opts) in every case; `mode` reports whether the
 * cache was reused ("incremental" — only the new tail was built) or a full
 * rebuild happened (first build / count shrink / fingerprint mismatch /
 * opts change). The cache is mutated in place (per-tab ownership).
 *
 * Guard scope (precise): the O(1) boundary check verifies ONLY
 * messages[seenCount-1]. An in-place rewrite of an EARLIER message
 * (index < seenCount-1) with unchanged count and unchanged boundary
 * message is NOT detected — the stale prefix would render until some
 * other guard fires. This is an accepted trade-off: the data source
 * (member session logs) is append-only, and history compaction shrinks
 * the count, which the count guard catches.
 */
export function buildBodyLinesIncremental(
  cache: BodyBuildCache,
  messages: RpcMessage[],
  opts: BuildBodyOptions,
  limit?: number
): { lines: string[]; added: string[]; tailLen: number; mode: "full" | "incremental" } {
  const optsSig = optsSignatureOf(opts);
  // P1-④/S4: an optional index bound lets the chunked path grow the cache
  // over prefixes [0, limit) without slicing the array per slice. Callers
  // must pass a monotonically non-decreasing limit (chunked builds do).
  const m = Math.min(limit ?? messages.length, messages.length);
  // Boundary fingerprint guard (O(1)): only messages[seenCount-1] is
  // checked. See the function docstring for the exact detection scope.
  const canIncrement =
    canIncrementCache(cache, messages, opts) && m > cache.seenCount;

  if (!canIncrement) {
    // Full rebuild — also reseed the cache prefix so later refreshes can
    // go incremental. snapshotBeforeIndex captures the raw state at the
    // new prefix boundary in the SAME pass (no second build).
    const newSeen = Math.max(0, m - INCREMENTAL_TAIL);
    const raw = buildBodyRaw(
      limit === undefined ? messages : messages.slice(0, m),
      opts,
      false,
      newSeen
    );
    const lines = collapseBlankLines(raw.lines);
    const prefix = newSeen > 0 ? collapseBlankLines(raw.lines.slice(0, raw.snapshotLen ?? 0)) : [];
    cache.seenCount = newSeen;
    cache.fingerprint = newSeen > 0 ? messageFingerprint(messages[newSeen - 1]) : "";
    cache.lines = prefix;
    cache.prefixLen = prefix.length;
    cache.needSeparator = newSeen > 0 ? (raw.snapshotSep ?? false) : false;
    cache.prefixEndsWithBlank =
      newSeen > 0 ? (raw.lines[raw.snapshotLen! - 1] ?? "") === "" : false;
    cache.opts = optsSig;
    return { lines, added: lines, tailLen: lines.length - prefix.length, mode: "full" };
  }

  // Incremental: grow the cached prefix to the new boundary, then rebuild
  // the streaming tail. Both use the shared raw builder, so the output is
  // byte-identical to a full build by construction. Structural sharing
  // (P2-③): the cache's lines array is truncated to the stable prefix and
  // the new tail is pushed in place — the array REFERENCE stays constant
  // across flushes (no per-flush concat copy).
  const prevPrefixLen = cache.prefixLen;
  const newSeen = Math.max(0, m - INCREMENTAL_TAIL);
  if (newSeen > cache.seenCount) {
    const grown = buildBodyRaw(messages.slice(cache.seenCount, newSeen), opts, cache.needSeparator);
    const merged = collapsedTail(cache.prefixLen > 0, cache.prefixEndsWithBlank, grown.lines);
    // Append the grown prefix segment in place (prefix array reference kept).
    cache.lines.length = cache.prefixLen; // drop stale tail region first
    cache.lines.push(...merged.added);
    cache.prefixLen = cache.lines.length;
    cache.prefixEndsWithBlank = merged.endsWithBlank;
    cache.needSeparator = grown.needSeparator;
    cache.seenCount = newSeen;
    cache.fingerprint = messageFingerprint(messages[newSeen - 1]);
  }
  const tail = buildBodyRaw(messages.slice(newSeen, m), opts, cache.needSeparator);
  const merged = collapsedTail(cache.prefixLen > 0, cache.prefixEndsWithBlank, tail.lines);
  // Replace the tail region in place (structural sharing).
  cache.lines.length = cache.prefixLen;
  cache.lines.push(...merged.added);
  return {
    lines: cache.lines,
    // Everything appended since the last flush: grown prefix segment + new
    // streaming tail (collapsed). fitLinesIncremental fits this delta only.
    added: cache.lines.slice(prevPrefixLen),
    tailLen: cache.lines.length - cache.prefixLen,
    mode: "incremental",
  };
}

/** P2-①: per-cache fit memo bound (clear-on-overflow keeps memory bounded). */
const FIT_MEMO_MAX = 4096;

/** Fit ONE raw line, memoized per cache (repeated tail lines → O(1)). */
function fitLineMemoized(cache: BodyBuildCache, raw: string, fitWidth: number): string {
  const hit = cache.fitMemo.get(raw);
  if (hit !== undefined) return hit;
  const fitted = fitLinesToWidth([raw], fitWidth)[0];
  if (cache.fitMemo.size >= FIT_MEMO_MAX) cache.fitMemo.clear();
  cache.fitMemo.set(raw, fitted);
  return fitted;
}

/**
 * P2-①: fit only the NEW tail of an incremental build, appending it to the
 * cache's already-fitted prefix — per-flush fit cost O(total)→O(tail), and
 * repeated tail lines (same objects every streaming flush) hit the fit memo
 * at O(1). The fitted lines array (`cache.fitLines`) is the STABLE reference
 * returned to setTabLines, so the tab's lines array is mutated in place
 * (局部追加).
 *
 * Byte-identical contract: the returned `lines` always equals
 * fitLinesToWidth(buildBodyLines(messages, opts), fitWidth). Fallback to a
 * full fit when the fitted prefix is not in sync with the raw prefix
 * (first call / fitWidth change / chunked full rebuilds that bypassed fit).
 */
export function fitLinesIncremental(
  cache: BodyBuildCache,
  result: { lines: string[]; added: string[]; tailLen: number; mode: "full" | "incremental" },
  fitWidth: number
): { lines: string[]; added: string[]; changed: boolean; mode: "full" | "incremental" } {
  const fitPrefixLen = cache.fitLines.length - cache.fitTailLen;
  // The fitted prefix covers the raw prefix as it was BEFORE this flush's
  // growth: raw prefix now = old prefix + grown segment, where the grown
  // segment length = added.length - tailLen (added = grown + new tail).
  const grownLen = result.added.length - result.tailLen;
  const synced = cache.fitWidth === fitWidth && fitPrefixLen === cache.prefixLen - grownLen;
  if (result.mode === "full" || !synced) {
    // Full refit (cold cache / width change / chunked rebuild / opts
    // signature change like e/t toggle). P3-①: when the width is UNCHANGED
    // (e.g. toggle — only opts changed), reuse the per-line fit memo: the
    // toggle rebuilds the SAME raw lines minus/plus thinking/expanded
    // blocks, so most lines hit the memo at O(1) and only new/removed
    // blocks pay the visibleWidth fit cost. Byte-identical to a wholesale
    // fit (fitLinesToWidth is a per-line pure map). Width change → clear
    // the memo (width-specific) and fit wholesale.
    if (cache.fitWidth === fitWidth) {
      cache.fitLines = result.lines.map((l) => fitLineMemoized(cache, l, fitWidth));
    } else {
      cache.fitLines = fitLinesToWidth(result.lines, fitWidth);
      cache.fitMemo.clear(); // memo is width-specific
    }
    cache.fitWidth = fitWidth;
    cache.fitTailLen = cache.fitLines.length - cache.prefixLen;
    return { lines: cache.fitLines, added: cache.fitLines, changed: true, mode: "full" };
  }
  // Incremental: fit only the new raw tail (grown prefix segment + rebuilt
  // streaming tail), append to the fitted prefix (array reference kept —
  // push into the existing fitLines array).
  const fittedAdded = result.added.map((l) => fitLineMemoized(cache, l, fitWidth));
  const staleTail = cache.fitLines.slice(cache.fitLines.length - cache.fitTailLen);
  cache.fitLines.length = cache.fitLines.length - cache.fitTailLen; // drop stale fitted tail
  cache.fitLines.push(...fittedAdded);
  // ④ 审查建议：changed 驱动「↓ 有更新」闪现 —— 仅当新内容出现在下方时置位。
  // tail 收缩（内容变短）不是新增内容，不得闪现；前缀增长（fittedAdded 含
  // 增长段）或同长替换（内容变化）才置位。
  const changed =
    fittedAdded.length > staleTail.length ||
    (fittedAdded.length === staleTail.length && !sameLineArray(staleTail, fittedAdded));
  cache.fitTailLen = result.tailLen;
  return { lines: cache.fitLines, added: fittedAdded, changed, mode: "incremental" };
}

/** Shallow line-content equality (used to detect real tail changes vs no-op rebuilds). */
function sameLineArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
