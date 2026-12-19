import { visibleWidth } from "@earendil-works/pi-tui";

/**
 * 文本换行/截断/追加式 wrap 缓存（阶段 6 从 member-inspector-state.ts 拆出：
 * 逐行搬移，保持单遍宽度算法、WeakMap 缓存与 append-only 字节等价）。
 */

// ── P1-② single-pass width tracking ──────────────────────────
//
// The original wrapText/truncateLine measured `visibleWidth(prefix)` for
// every character prefix — O(n²) character scans, dominated by the
// Intl.Segmenter slow path for CJK content (~2900ms for a 450-message
// rebuild). Both are now single-pass: one grapheme walk per line with
// incremental width accumulation, each grapheme measured exactly once.
// Width rules stay aligned with pi-tui `visibleWidth` (CJK=2, combining
// marks, emoji ZWJ per-grapheme) because each grapheme's width IS
// visibleWidth(grapheme) — a short, cache-friendly string.
//
// Intentional behaviour change (asserted in the integrity tests): the
// legacy codepoint loop could split a grapheme (VS16/ZWJ) or an ANSI
// escape sequence mid-way at narrow widths. The single-pass walk keeps
// whole graphemes and whole ANSI sequences together.

/** Shared grapheme segmenter (same config as pi-tui). */
export const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Smallest grapheme boundary of `text` that is >= `pos`, clamped to
 * [0, text.length]. Used after both edit paths: an insertion can merge the
 * new text with the existing suffix into one new cluster ("e" before a lone
 * U+0301, one regional indicator before another, ZWJ joins), and a deletion
 * can merge the clusters flanking the deletion point — either way the
 * nominal position may land INSIDE the resulting cluster.
 */
export function snapForwardGraphemeBoundary(text: string, pos: number): number {
  if (pos <= 0) return 0;
  if (pos >= text.length) return text.length;
  for (const part of graphemeSegmenter.segment(text)) {
    const end = part.index + part.segment.length;
    if (end >= pos) return end;
  }
  return text.length;
}

/** Strip the last whole grapheme from `text` (empty stays empty). */
export function trimLastGrapheme(text: string): string {
  let start = 0;
  for (const part of graphemeSegmenter.segment(text)) start = part.index;
  return text.slice(0, start);
}

/**
 * ANSI/OSC/APC escape sequence at `pos`, or null. Local copy of pi-tui's
 * extractAnsiCode (utils.js) so we can skip sequences without measuring
 * their inner characters — kept in sync with the width logic above.
 */
function extractAnsiCode(text: string, pos: number): { code: string; length: number } | null {
  if (pos >= text.length || text[pos] !== "\x1b") return null;
  const next = text[pos + 1];
  // CSI: ESC [ ... m/G/K/H/J
  if (next === "[") {
    let j = pos + 2;
    while (j < text.length && !/[mGKHJ]/.test(text[j])) j++;
    if (j < text.length) return { code: text.substring(pos, j + 1), length: j + 1 - pos };
    return null;
  }
  // OSC: ESC ] ... BEL or ESC ] ... ST (ESC \\)
  if (next === "]") {
    let j = pos + 2;
    while (j < text.length) {
      if (text[j] === "\x07") return { code: text.substring(pos, j + 1), length: j + 1 - pos };
      if (text[j] === "\x1b" && text[j + 1] === "\\") return { code: text.substring(pos, j + 2), length: j + 2 - pos };
      j++;
    }
    return null;
  }
  // APC: ESC _ ... BEL or ESC _ ... ST
  if (next === "_") {
    let j = pos + 2;
    while (j < text.length) {
      if (text[j] === "\x07") return { code: text.substring(pos, j + 1), length: j + 1 - pos };
      if (text[j] === "\x1b" && text[j + 1] === "\\") return { code: text.substring(pos, j + 2), length: j + 2 - pos };
      j++;
    }
    return null;
  }
  return null;
}

/**
 * Yield graphemes of `text` with their visible widths, skipping ANSI
 * sequences (kept whole, width 0). Single pass over the text; each
 * grapheme is measured once via visibleWidth (short string → cheap).
 */
export function* graphemeTokens(text: string): Generator<{ seg: string; width: number }> {
  const iter = graphemeSegmenter.segment(text)[Symbol.iterator]();
  let next = iter.next();
  while (!next.done) {
    const seg = next.value.segment;
    const at = next.value.index;
    if (seg.startsWith("\x1b")) {
      const ansi = extractAnsiCode(text, at);
      if (ansi) {
        yield { seg: ansi.code, width: 0 };
        const target = at + ansi.length;
        while (!next.done && next.value.index < target) next = iter.next();
        continue;
      }
    }
    yield { seg, width: visibleWidth(seg) };
    next = iter.next();
  }
}

// ── P2 append-only wrap cache (streaming thinking/text) ────
//
// The streaming tail is rebuilt every flush (~100ms). A live thinking/text
// block grows by APPENDS only (thinking_delta / text_delta concat), yet the
// legacy path re-wrapped the WHOLE accumulated text on every rebuild —
// O(T) per flush, O(T²) over a stream; with CJK thinking (Intl.Segmenter
// slow path) a 30KB block cost ~14ms/flush → a full core at long lengths.
//
// wrapAppendOnly caches the wrap state per BLOCK OBJECT (WeakMap — entries
// die with the block; thinking_end/text_end replace the object, so the
// final authoritative text always re-wraps exactly once) and consumes only
// the new delta per call: O(Δ) per flush, O(T) over the whole stream.
// Output is byte-identical to wrapText(fullText, width) at every step —
// enforced by the append-only invariant plus one rollback rule: the last
// grapheme of the in-progress line is uncommitted before each feed so a
// grapheme cluster split across the delta boundary (ZWJ emoji, combining
// marks) re-segments in the joined context.

/** Resumable wrap state for one append-only block at one width. */
interface AppendWrapEntry {
  /** Wrap width this state was built with (mismatch → rebuild). */
  width: number;
  /** The full consumed text (append-guard: next text must startWith it). */
  text: string;
  /** Completed wrapped lines (raw, unthemed). */
  lines: string[];
  /** In-progress final wrapped line (raw, unthemed). */
  cur: string;
  /** Visible width of `cur`. */
  curW: number;
  /** P2-②: themed variants of `lines` (theme.fg applied, incl. indent). */
  themedLines: string[];
  /** P2-②: theming config identity the themedLines were built with. */
  themeKey: string | null;
}

let appendWrapCache: WeakMap<object, AppendWrapEntry> = new WeakMap();

/**
 * P2-② 审查必改：清空模块级 wrap 缓存（含「已 wrap + 已主题化」行）。
 *
 * themeKey 只含 (color, indent)，不含主题函数身份（组件 inspectorTheme
 * 包装器每次访问都重建，身份无意义；P1-③ 将主题视为组件常量）。因此主题
 * 切换（同宽度）后，仅靠 themeKey 无法感知 —— 若不清空，全量重建时存活
 * 的流式 thinking/pending block 命中 warm entry，已完成行残留旧主题色、
 * 仅新增行用新主题（混合主题，持续到消息完成或宽度变化）。
 *
 * invalidate()（pi-tui overlay 主题切换/尺寸变化路径）调用本函数；WeakMap
 * 无 clear()，故以「替换新实例」实现（旧实例随 block 对象 GC）。
 */
export function clearAppendWrapCache(): void {
  appendWrapCache = new WeakMap<object, AppendWrapEntry>();
}

/**
 * Rope-prefix sample width (P2-⑥, R3-A): guards the append-only trust
 * cheaply. Full-prefix `startsWith` on the growing ConsString forces V8 to
 * flatten O(T) per flush → O(T²) over a stream; a bounded char-index sample
 * navigates the rope without flattening (V8 probe: 0.05ms vs 0.23ms for a
 * 100-step 30KB stream). Rewrites that differ only beyond char 32 while
 * GROWING are not detected — accepted trade-off, same class as the
 * incremental cache's boundary-only fingerprint guard (the streaming data
 * path only appends; message-level rewrites arrive as NEW block objects via
 * refetch). Same-length rewrites still do a full compare (rare).
 */
const ROPE_PREFIX_SAMPLE = 32;

/** True when the first min(SAMPLE, prev.length) chars of text equal prev's. */
function prefixSampleMatches(text: string, prev: string): boolean {
  const n = Math.min(ROPE_PREFIX_SAMPLE, prev.length);
  for (let i = 0; i < n; i++) {
    if (text[i] !== prev[i]) return false;
  }
  return true;
}

/**
 * Get (or create) the wrap entry for `block`, feeding any new delta.
 * Guard (P2-⑥ rope-safe): width change / shrink / same-length rewrite /
 * growth-with-prefix-rewrite all rebuild; growth with an intact sampled
 * prefix feeds only the delta (no full-text scan). Returns null when
 * width <= 0 (degenerate contract — caller emits a single empty line).
 */
function getWrapEntry(block: object, text: string, width: number): AppendWrapEntry | null {
  if (width <= 0) return null;
  let e = appendWrapCache.get(block);
  if (e && e.width !== width) e = undefined;
  else if (e && text.length < e.text.length) e = undefined; // shrink → rewrite
  else if (e && text.length === e.text.length && text !== e.text && !text.startsWith(e.text)) {
    e = undefined; // same-length rewrite (rare — full compare is fine here)
  } else if (e && text.length > e.text.length && !prefixSampleMatches(text, e.text)) {
    e = undefined; // growth with a rewritten prefix (sample-guarded)
  }
  if (!e) {
    e = { width, text: "", lines: [], cur: "", curW: 0, themedLines: [], themeKey: null };
    appendWrapCache.set(block, e);
  }
  if (text.length > e.text.length) {
    // slice on a ConsString tail creates a SlicedString view (V8-optimized,
    // O(Δ) per probe) — no flattening of the accumulated text.
    feedAppendWrap(e, text.slice(e.text.length));
    e.text = text; // reference assignment, O(1) — no copy
  }
  return e;
}

/** Feed one raw line (no "\n") into the entry — mirrors wrapText's per-line fast/grapheme paths. */
function feedAppendRawLine(e: AppendWrapEntry, rawLine: string): void {
  if (rawLine.length === 0) return;
  // Fast path: pure ASCII — each char is one column, no segmenter needed.
  // (Path choice is free: both paths implement identical width rules, so
  // the output matches wrapText regardless of which runs.)
  if (isPrintableAscii(rawLine)) {
    for (let i = 0; i < rawLine.length; i++) {
      if (e.curW + 1 > e.width) {
        e.lines.push(e.cur);
        const ch = rawLine[i];
        e.cur = ch === " " ? "" : ch;
        e.curW = ch === " " ? 0 : 1;
      } else {
        e.cur += rawLine[i];
        e.curW += 1;
      }
    }
    return;
  }
  for (const { seg, width: w } of graphemeTokens(rawLine)) {
    if (e.curW + w > e.width) {
      e.lines.push(e.cur);
      e.cur = seg === " " ? "" : seg;
      e.curW = seg === " " ? 0 : w;
    } else {
      e.cur += seg;
      e.curW += w;
    }
  }
}

/** Feed `delta` into the entry, applying the exact wrapText line rules. */
function feedAppendWrap(e: AppendWrapEntry, delta: string): void {
  // Roll back the last grapheme of the in-progress line: a grapheme cluster
  // may span the delta boundary (e.g. "👩" | "‍💻"), and re-feeding the
  // partial tail in the joined context keeps segmentation identical to a
  // full wrap. cur is bounded by the wrap width, so this is O(width).
  let text = delta;
  if (e.cur.length > 0) {
    let lastIdx = 0;
    let lastSeg = "";
    for (const s of graphemeSegmenter.segment(e.cur)) {
      lastIdx = s.index;
      lastSeg = s.segment;
    }
    e.cur = e.cur.slice(0, lastIdx);
    e.curW -= visibleWidth(lastSeg);
    if (e.curW < 0) e.curW = 0; // ANSI-piece rollback can transiently over-subtract; wrapping is monotonic anyway
    text = lastSeg + delta;
  }
  // Split on "\n" exactly like wrapText: a "\r\n" sequence leaves the "\r"
  // (zero-width control) at the end of the completed raw line.
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    feedAppendRawLine(e, nl < 0 ? text.slice(start) : text.slice(start, nl));
    if (nl < 0) break;
    e.lines.push(e.cur); // raw line complete — wrapText pushes cur here
    e.cur = "";
    e.curW = 0;
    start = nl + 1;
  }
}

/**
 * wrapText for append-only-growing block text, cached per block object.
 * Falls back to a full wrap on first use / width change / non-append
 * mutation. Byte-identical to wrapText(text, width) under every
 * caller-visible path. (P2-⑥: the guard is rope-safe — see getWrapEntry.)
 */
export function wrapAppendOnly(block: object, text: string, width: number): string[] {
  const e = getWrapEntry(block, text, width);
  if (!e) return [""];
  // wrapText contract: the in-progress final raw line is always emitted.
  return [...e.lines, e.cur];
}

/**
 * P2-②: wrapAppendOnly + block-level「已 wrap + 已主题化」行缓存. The wrap
 * state is shared with wrapAppendOnly (same WeakMap entry); the THEMED
 * variants of completed lines are cached per block so the streaming tail
 * rebuild themes only the delta — O(Δ) per flush instead of O(T) theme.fg
 * calls on the whole accumulated block.
 *
 * Return shape carries the「本次新增行」form (`added`): callers that
 * maintain their own accumulated array append only the new lines, avoiding
 * the `[...e.lines, e.cur]` full spread on every flush.
 *
 * `themeKey` invalidation: theming config identity (color + indent) is
 * stored on the entry; a change re-themes every completed line. The theme
 * FUNCTION itself is deliberately NOT part of the key — the component's
 * inspectorTheme wrapper is recreated per access and the P1-③ contract
 * treats the theme as component-constant (asserted by the incremental test
 * "theme wrapper identity does not gate incremental").
 */
export function wrapAppendOnlyThemed(
  block: object,
  text: string,
  width: number,
  theme: InspectorTheme,
  color: string,
  indent: string
): { lines: string[]; added: string[]; cur: string } {
  const e = getWrapEntry(block, text, width);
  if (!e) return { lines: [], added: [], cur: theme.fg(color, indent + "") };
  const key = `${color}\u0000${indent}`;
  if (e.themeKey !== key) {
    // First use or theming config change — theme every completed line.
    e.themeKey = key;
    e.themedLines = e.lines.map((l) => theme.fg(color, indent + l));
    return { lines: e.themedLines, added: e.themedLines, cur: theme.fg(color, indent + e.cur) };
  }
  const prevLen = e.themedLines.length;
  // Newly completed raw lines (fed since the last call) are themed now.
  const addedRaw = e.lines.slice(prevLen);
  const added = addedRaw.map((l) => theme.fg(color, indent + l));
  e.themedLines.push(...added);
  return { lines: e.themedLines, added, cur: theme.fg(color, indent + e.cur) };
}

// ── Theme shape (identity-compatible for tests) ────────────

export interface InspectorTheme {
  fg(color: string, text: string): string;
  bold?(text: string): string;
  getColorMode?(): "truecolor" | "256color";
  getFgAnsi?(color: string): string;
}

export const IDENTITY_THEME: InspectorTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

/** Truncate a single line to a visible width, appending an ellipsis. */

export function truncateLine(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  // P1-② fast path: pure ASCII — width == length, no segmenter needed.
  const target = Math.max(0, width - 1);
  if (isPrintableAscii(text)) {
    return text.length > target ? text.slice(0, target) + "…" : text + "…";
  }
  // P1-② single-pass: accumulate grapheme widths until the ellipsis column
  // (width - 1) is crossed. No per-prefix re-measurement.
  let out = "";
  let outW = 0;
  for (const { seg, width: w } of graphemeTokens(text)) {
    if (outW + w > target) break;
    out += seg;
    outW += w;
  }
  return out + "…";
}

/**
 * P1-① build-time fixed-width contract: pad/truncate every line to exactly
 * `width` visible columns.
 *
 * The inspector's render() emits body lines VERBATIM (zero width tax on the
 * scroll hot path); this function is the single place where lines are sized
 * to the frame's inner width when they are built (flushDirty), so the
 * right border stays aligned when pi-tui composites the overlay. Over-wide
 * lines (e.g. expandArgs JSON dumps that bypass wrapText) are truncated here
 * too — that is the A2 fix.
 */
export function fitLinesToWidth(lines: string[], width: number): string[] {
  if (width <= 0) return lines;
  return lines.map((l) => {
    // P1-① fast path: pure ASCII — width == length, no segmenter needed.
    // (mirrors truncateLine's fast path; avoids the visibleWidth call +
    // widthCache lookup entirely for the ASCII majority of body lines)
    const vw = isPrintableAscii(l) ? l.length : visibleWidth(l);
    if (vw > width) return truncateLine(l, width);
    return vw === width ? l : l + " ".repeat(width - vw);
  });
}

/** Single-entry result memo backing `buildInputBoxLine` (see there). */

/** Word/char wrap text to the given visible width. */
export function wrapText(text: string, width: number): string[] {
  if (width <= 0) return [""];
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine.length === 0) {
      out.push("");
      continue;
    }
    // P1-② fast path: pure ASCII — each char is one column, no segmenter.
    if (isPrintableAscii(rawLine)) {
      let cur = "";
      let curW = 0;
      for (let i = 0; i < rawLine.length; i++) {
        if (curW + 1 > width) {
          out.push(cur);
          const ch = rawLine[i];
          cur = ch === " " ? "" : ch;
          curW = ch === " " ? 0 : 1;
        } else {
          cur += rawLine[i];
          curW += 1;
        }
      }
      out.push(cur);
      continue;
    }
    // P1-② single-pass: one grapheme walk, incremental width; a leading
    // space at a wrap point is dropped (legacy semantics), everything else
    // (incl. over-wide graphemes) starts the next line.
    let cur = "";
    let curW = 0;
    for (const { seg, width: w } of graphemeTokens(rawLine)) {
      if (curW + w > width) {
        out.push(cur);
        cur = seg === " " ? "" : seg;
        curW = seg === " " ? 0 : w;
      } else {
        cur += seg;
        curW += w;
      }
    }
    out.push(cur);
  }
  return out;
}
