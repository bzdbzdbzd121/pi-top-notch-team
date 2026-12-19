import { visibleWidth } from "@earendil-works/pi-tui";
import type { MemberOperationalState } from "../session/state-machine";
import { isRpcMessage, type RpcMessage } from "../process/rpc-types";
import {
  graphemeSegmenter,
  graphemeTokens,
  IDENTITY_THEME,
  snapForwardGraphemeBoundary,
  trimLastGrapheme,
  truncateLine,
  type InspectorTheme,
} from "./text-wrap";
export {
  buildSeenParents,
  isSinceOnMainChain,
  mainChainEntries,
  type SessionEntry,
} from "./session-chain";
import {
  applyAssistantDelta,
  createLiveAssistantMessage,
  type LiveAssistantMessage,
} from "./live-message";

export {
  applyAssistantDelta,
  createLiveAssistantMessage,
  type LiveAssistantMessage,
} from "./live-message";
import { messageContentKey, precomputeContentKeys } from "./body-builder";

export {
  buildBodyLines,
  buildBodyLinesIncremental,
  canIncrementCache,
  collapseBlankLines,
  createBodyBuildCache,
  EXPANDED_ARGS_MAX_LINES,
  EXPANDED_RESULT_MAX_LINES,
  extractText,
  fitLinesIncremental,
  INCREMENTAL_TAIL,
  messageContentKey,
  messageFingerprint,
  precomputeContentKeys,
  summarizeArgs,
  type BodyBuildCache,
  type BuildBodyOptions,
} from "./body-builder";
export { nextStreamFlushDelay } from "./stream-flush";

export {
  clearAppendWrapCache,
  fitLinesToWidth,
  IDENTITY_THEME,
  truncateLine,
  wrapAppendOnly,
  wrapAppendOnlyThemed,
  wrapText,
  type InspectorTheme,
} from "./text-wrap";

// ── Member Inspector State (pure logic, no TUI dependencies) ──

//
// This module holds the Member Inspector's display state and pure
// line-building functions. It is intentionally free of ExtensionAPI /
// TUI handles so it can be unit-tested in isolation. The TUI glue lives
// in member-inspector.ts.

// ── Types ──────────────────────────────────────────────────

export interface MemberContextInfo {
  // percent can be null: pi 上游 getContextUsage() 在压缩完成后返回 percent:null
  // （合法「未知」，见 auto-compact.ts queryStats 注释）——footer 渲染 "?"，
  // 不得 Math.round(null)===0 显示误导性 "0%"。
  percent: number | null;
  tokens: number | null;
  contextWindow: number;
}

export interface InspectorTab {
  name: string;
  label: string;
  /** Pre-built body display lines (built from fetched messages). */
  lines: string[];
  /** Top visible line index into `lines`. */
  scrollOffset: number;
  /** True when the view is pinned to the latest content. */
  followTail: boolean;
  /** New content arrived while not following tail. */
  newBelow: boolean;
  /** Dirty flag set by member activity events; cleared after refetch. */
  dirty: boolean;
  contextInfo: MemberContextInfo | null;
  /** Last stats query failed; keep the cached percentage as approximate. */
  contextStale?: boolean;
  /**
   * Assembled in-progress assistant message (built from the member's
   * message_start / message_update deltas). Rendered as the streaming tail;
   * cleared by completeLiveMessage (message_end) / clearStreaming (agent_end).
   */
  live: LiveAssistantMessage | null;
  /**
   * Completed assistant messages (authoritative, from message_end) that are
   * NOT yet confirmed in the RPC-fetched history. Rendered after the fetched
   * messages so a message never vanishes between message_end and the next
   * get_messages refetch; reconcilePending drops them once confirmed.
   */
  pendingCompletions: RpcMessage[];
}

export type MemberOpState = MemberOperationalState;

// ── Constants ──────────────────────────────────────────────

/**
 * Navigation key hints for the footer. The expand/collapse hint reflects the
 * current GLOBAL expansion state (press `e` to toggle ALL member tabs).
 * Note: ctrl+m is indistinguishable from Enter in terminals, so compact
 * uses ctrl+o.
 */
export function buildNavHints(expanded: boolean, showThinking: boolean): string {
  const expandHint = expanded ? "e 隐藏工具详情" : "e 展开工具详情";
  const thinkingHint = showThinking ? "t 隐藏思考" : "t 显示思考";
  return `←→ 切页 ↑↓ 三行滚动 End 跳至底部 i 输入消息 ${expandHint} ${thinkingHint}`;
}
export const KEY_HINTS_ACTION =
  "ctrl+a 中断  ctrl+b/ctrl+shift+a 全中断  ctrl+o 压缩  Esc 关闭";
/** Hints shown while the input box is open. */
export const INPUT_HINTS =
  "←→ 移动光标  Home/End 首尾  Enter 发送/排队  ctrl+Enter/alt+Enter 立即转向  Esc 取消";

// ── Text helpers ───────────────────────────────────────────

/**
 * True if every char is printable ASCII (0x20-0x7e). Used by the single-pass
 * fast paths: such lines have width == length and need no segmenter.
 * Tab/ANSI/control chars (incl. \x1b) fail the check automatically.
 */
let inputLineMemo: {
  buffer: string;
  cursor: number;
  width: number;
  cursorMarker: string;
  line: string;
} | null = null;

/**
 * Build the input-box line: `> ` + text before the cursor + `▌` + text after
 * the cursor, windowed horizontally so the cursor stays visible, then padded
 * to exactly `width` visible columns.
 *
 * Output contract: `visibleWidth(result) === width`. The component wraps the
 * result as `│ ✎ <line> │`; since the widths match exactly, the outer
 * fallback truncate/pad never fires. That is the fix for the long-input
 * defect: the old assembly budgeted one column too many, so the fallback
 * ellipsis replaced the `▌` once the text reached `inner - 6` columns.
 *
 * Window strategy (centered, edge-sticky — same feel as pi's main editor):
 * short input shows from column 0 (unchanged visuals); long input centers on
 * the cursor where possible and sticks to either edge near the ends. The
 * window only ever takes whole graphemes (CJK / emoji ZWJ / combining
 * sequences are never split) and never runs past the end of the text.
 *
 * @param cursorMarker stage-3 hook: a zero-width marker emitted right before
 *   the `▌` glyph; empty in stage 2.
 */
export function buildInputBoxLine(
  buffer: string,
  cursor: number,
  width: number,
  cursorMarker = ""
): string {
  // Single-entry memo (建议 2): while the input box is open, render() runs on
  // every member-activity refresh, but the buffer/cursor only change on a
  // keystroke — repeated frames reuse the previous result instead of
  // re-tokenizing the whole buffer (per frame → O(1) string compares; per
  // edit → one O(n) grapheme pass over the buffer the user actually typed).
  const memo = inputLineMemo;
  if (
    memo !== null &&
    memo.buffer === buffer &&
    memo.cursor === cursor &&
    memo.width === width &&
    memo.cursorMarker === cursorMarker
  ) {
    return memo.line;
  }
  const line = buildInputBoxLineUncached(buffer, cursor, width, cursorMarker);
  inputLineMemo = { buffer, cursor, width, cursorMarker, line };
  return line;
}

function buildInputBoxLineUncached(
  buffer: string,
  cursor: number,
  width: number,
  cursorMarker: string
): string {
  if (width <= 0) return "";
  const prompt = "> ";
  if (width <= prompt.length) return prompt.slice(0, width);

  // Defensive clamp: 0..length, snapped forward to a grapheme boundary. The
  // state layer maintains this invariant; the render layer stays safe if a
  // cursor built elsewhere breaks it.
  const rawPos = Number.isFinite(cursor) ? cursor : buffer.length;
  const cursorAt = snapForwardGraphemeBoundary(
    buffer,
    Math.max(0, Math.min(rawPos, buffer.length))
  );

  // Split into visible characters with cumulative display columns.
  const segs: string[] = [];
  const tokWidths: number[] = [];
  const col: number[] = [0]; // col[i] = columns before token i; col[n] = total
  for (const { seg, width: w } of graphemeTokens(buffer)) {
    segs.push(seg);
    tokWidths.push(w);
    col.push(col[col.length - 1] + w);
  }
  const n = segs.length;
  const total = col[n];

  // Cursor boundary index: tokens [0, cursorIdx) sit before the cursor.
  let cursorIdx = n;
  let cursorCol = total;
  {
    let at = 0;
    for (let i = 0; i < n; i++) {
      if (at >= cursorAt) {
        cursorIdx = i;
        cursorCol = col[i];
        break;
      }
      at += segs[i].length;
    }
  }

  const A = width - 2; // columns for text + cursor glyph
  const textBudget = Math.max(0, A - 1); // reserve one column for `▌`

  let startIdx = 0;
  if (total + 1 > A) {
    // Windowed. Center on the cursor, clamp to the text edges, then snap
    // DOWN to a token boundary (a window may not start mid-grapheme).
    const half = Math.floor(textBudget / 2);
    const maxStartCol = Math.max(0, total - textBudget);
    const startCol = Math.max(0, Math.min(cursorCol - half, maxStartCol));
    while (startIdx < n && col[startIdx + 1] <= startCol) startIdx++;
    // Snapping down may still push the `▌` past the right edge — advance the
    // window one character at a time until the cursor glyph fits.
    while (startIdx < n && cursorCol - col[startIdx] + 1 > A) startIdx++;
  }

  let used = 0;
  let before = "";
  let after = "";
  for (let i = startIdx; i < n; i++) {
    if (used + tokWidths[i] > textBudget) break; // whole graphemes only
    if (i < cursorIdx) before += segs[i];
    else after += segs[i];
    used += tokWidths[i];
  }

  // Pad by MEASURING THE ASSEMBLED LINE — per-grapheme widths are not
  // additive across boundaries: an orphan U+1F3FB–1F3FF skin-tone modifier
  // measures 2 standalone but 0 once it follows the prompt space or the `▌`
  // glyph, so a pad derived from the token sum would under-fill `width`.
  let assembled = prompt + before + cursorMarker + "▌" + after;
  let pad = width - visibleWidth(assembled);
  // Defensive: should the assembled line ever measure wider than `width`
  // (e.g. a caller passes a non-zero-width cursorMarker), drop whole
  // trailing graphemes — after the cursor first, then before it — until it
  // fits, then pad exactly.
  while (pad < 0) {
    if (after.length > 0) after = trimLastGrapheme(after);
    else if (before.length > 0) before = trimLastGrapheme(before);
    else break;
    assembled = prompt + before + cursorMarker + "▌" + after;
    pad = width - visibleWidth(assembled);
  }
  return pad > 0 ? assembled + " ".repeat(pad) : assembled;
}

// ── Header line building ───────────────────────────────────

export function buildHeaderLine(
  tabs: InspectorTab[],
  activeIndex: number,
  width: number,
  theme: InspectorTheme = IDENTITY_THEME
): string {
  if (tabs.length === 0) return theme.fg("muted", "（无成员）");
  const parts: string[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const t = tabs[i];
    const seg = i === activeIndex ? `❰${t.label}❱` : ` ${t.label} `;
    parts.push(i === activeIndex ? theme.fg("accent", theme.bold?.(seg) ?? seg) : theme.fg("muted", seg));
  }
  return truncateLine(parts.join(" "), width);
}

// ── Inspector State ────────────────────────────────────────

/**
 * Pure display state for the Member Inspector overlay.
 * All methods are synchronous and side-effect free (they only mutate
 * this object's fields), so the TUI layer can call requestRender after.
 */
export type InspectorView = { kind: "overview" } | { kind: "member"; name: string };

export class MemberInspectorState {
  tabs: InspectorTab[] = [];
  view: InspectorView = { kind: "overview" };
  selectedName: string | undefined;
  overviewOffset = 0;

  /** Derived compatibility accessor; page identity is always the member name. */
  get activeIndex(): number {
    const view = this.view;
    return view.kind === "member" ? this.tabs.findIndex(t => t.name === view.name) : -1;
  }
  inputOpen = false;
  inputBuffer = "";
  /**
   * Input cursor: UTF-16 index into `inputBuffer`.
   *
   * Invariant: always on a grapheme (visible character) boundary and within
   * [0, inputBuffer.length] — move/insert/backspace pin it to grapheme
   * boundaries so the render layer can slice a prefix/suffix without
   * splitting a Chinese character, emoji cluster or combining sequence.
   * INSERTING may merge the new text with the existing suffix into one new
   * cluster (combining mark, regional-indicator pair, ZWJ join), and
   * DELETING may merge the clusters flanking the deletion point into one new
   * cluster ("🇨" + "Z" + "🇳" → one flag). Both edit paths therefore snap
   * the cursor forward to the first cluster boundary at/after the nominal
   * position, so it never sits inside a cluster.
   * Only meaningful while `inputOpen`; open/close/clear reset it to 0.
   * (Stage 1 only: key wiring + cursor rendering land in stage 2.)
   */
  inputCursor = 0;
  /** Transient notice shown in the footer (e.g. send result). */
  notice: string | null = null;
  /**
   * GLOBAL view-mode toggles (e/t 开关全局化). The e/t switches are
   * inspector-level view modes, NOT per-member states: one keypress flips
   * ALL member tabs. Single source of truth — tabs carry no per-tab fields,
   * so a divergent per-member state is structurally impossible and members
   * added later (dynamic mode) automatically inherit the current values.
   */
  expanded = false;
  showThinking = false;

  constructor(members: { name: string; label: string }[]) {
    this.syncMembers(members);
  }

  /** Reconcile tabs with the current member list (adds new, keeps state). */
  syncMembers(members: { name: string; label: string }[]): void {
    const selectedIndex = Math.max(0, this.tabs.findIndex(t => t.name === this.selectedName));
    const existing = new Map(this.tabs.map((t) => [t.name, t]));
    const next: InspectorTab[] = [];
    for (const m of members) {
      const prev = existing.get(m.name);
      if (prev) {
        prev.label = m.label;
        next.push(prev);
      } else {
        next.push({
          name: m.name,
          label: m.label,
          lines: [],
          scrollOffset: 0,
          followTail: true,
          newBelow: false,
          dirty: true, // fetch on first open
          contextInfo: null,
          live: null,
          pendingCompletions: [],
        });
      }
    }
    this.tabs = next;
    if (!next.some(t => t.name === this.selectedName)) {
      this.selectedName = next[Math.min(selectedIndex, next.length - 1)]?.name;
    }
    const view = this.view;
    if (view.kind === "member" && !next.some(t => t.name === view.name)) {
      this.view = { kind: "overview" };
      this.closeInput();
    }
    this.overviewOffset = Math.min(this.overviewOffset, Math.max(0, next.length - 1));
  }

  get activeTab(): InspectorTab | undefined {
    return this.tabs[this.activeIndex];
  }

  openMember(name: string | undefined = this.selectedName): void {
    if (name === undefined || !this.tabs.some(t => t.name === name)) return;
    this.view = { kind: "member", name };
    this.selectedName = name;
  }

  switchTab(delta: number): void {
    const n = this.tabs.length + 1;
    const next = ((this.activeIndex + 1 + delta) % n + n) % n;
    this.view = next === 0 ? { kind: "overview" } : { kind: "member", name: this.tabs[next - 1].name };
    if (this.view.kind === "member") this.selectedName = this.view.name;
  }

  ensureOverviewVisible(height: number): void {
    const index = Math.max(0, this.tabs.findIndex(t => t.name === this.selectedName));
    const capacity = Math.max(1, height);
    this.overviewOffset = Math.max(0, Math.min(this.overviewOffset, Math.max(0, this.tabs.length - capacity)));
    if (index < this.overviewOffset) this.overviewOffset = index;
    if (index >= this.overviewOffset + capacity) this.overviewOffset = index - capacity + 1;
  }

  moveOverviewSelection(delta: number, height: number): void {
    if (!this.tabs.length) return;
    const index = Math.max(0, this.tabs.findIndex(t => t.name === this.selectedName));
    this.selectedName = this.tabs[Math.max(0, Math.min(this.tabs.length - 1, index + delta))].name;
    this.ensureOverviewVisible(height);
  }

  /**
   * Set a tab's display lines, preserving scroll semantics.
   *
   * P2-③ local-append: when `lines` is the SAME array reference the tab
   * already holds (structural sharing — fitLinesIncremental mutated it in
   * place), this is a 局部追加 flush: the array content is already updated,
   * only scroll bookkeeping runs here. Otherwise it is a full replace
   * (first build / full rebuild / width change). `changed` reports whether
   * new content appeared below (drives the "↓ 有更新" hint).
   */
  setTabLines(name: string, lines: string[], bodyHeight: number, changed = false): void {
    const tab = this.tabs.find((t) => t.name === name);
    if (!tab) return;
    const prevLen = tab.lines.length;
    const sameRef = tab.lines === lines;
    if (!sameRef) tab.lines = lines;
    tab.dirty = false;
    if (tab.followTail) {
      tab.scrollOffset = this.maxOffset(tab, bodyHeight);
    } else {
      // Local append: content grew when the tail actually changed; full
      // replace: grew when the new array is longer than the old one.
      const grew = sameRef ? changed : lines.length > prevLen;
      if (grew) tab.newBelow = true;
      tab.scrollOffset = Math.min(tab.scrollOffset, this.maxOffset(tab, bodyHeight));
    }
  }

  maxOffset(tab: InspectorTab, bodyHeight: number): number {
    return Math.max(0, tab.lines.length - Math.max(1, bodyHeight));
  }

  scrollBy(delta: number, bodyHeight: number): void {
    const tab = this.activeTab;
    if (!tab) return;
    const max = this.maxOffset(tab, bodyHeight);
    tab.scrollOffset = Math.min(Math.max(0, tab.scrollOffset + delta), max);
    tab.followTail = tab.scrollOffset >= max;
    if (tab.followTail) tab.newBelow = false;
  }

  scrollToEnd(bodyHeight: number): void {
    const tab = this.activeTab;
    if (!tab) return;
    tab.scrollOffset = this.maxOffset(tab, bodyHeight);
    tab.followTail = true;
    tab.newBelow = false;
  }

  toggleExpand(): void {
    // Global view-mode toggle: flip the single source of truth and mark
    // EVERY tab dirty so flushDirty rebuilds all of them (running tabs via
    // RPC refetch, stopped/crashed tabs with a cache via local rebuild).
    this.expanded = !this.expanded;
    for (const t of this.tabs) t.dirty = true;
  }

  toggleThinking(): void {
    this.showThinking = !this.showThinking;
    for (const t of this.tabs) t.dirty = true;
  }

  // ── Live streaming state (message_start / message_update / message_end) ──

  /** Reset the tab's live message to a freshly started assistant message. */
  setLiveMessage(name: string, message: unknown): void {
    const tab = this.tabs.find((t) => t.name === name);
    if (!tab) return;
    tab.live = createLiveAssistantMessage(message);
  }

  /** Apply a stream delta to the tab's live message (lazily created on a missed message_start). */
  applyLiveDelta(name: string, delta: unknown): void {
    const tab = this.tabs.find((t) => t.name === name);
    if (!tab) return;
    if (!tab.live) tab.live = createLiveAssistantMessage({ role: "assistant", content: [] });
    applyAssistantDelta(tab.live, delta);
  }

  /**
   * Move the live message into pendingCompletions on message_end. The
   * authoritative event message is kept so the display never loses the
   * message between message_end and the refetch that confirms it.
   */
  completeLiveMessage(name: string, message: unknown): void {
    const tab = this.tabs.find((t) => t.name === name);
    if (!tab || !isRpcMessage(message)) return;
    tab.live = null;
    tab.pendingCompletions.push(message);
  }

  /** Drop live + pending state (agent_end / session teardown). */
  clearStreaming(name: string): void {
    const tab = this.tabs.find((t) => t.name === name);
    if (!tab) return;
    tab.live = null;
    tab.pendingCompletions = [];
  }

  /**
   * Drop pending completions already present in the freshly fetched history.
   * Each entry is confirmed independently (backward scan with a strictly
   * decreasing position bound — history is append-only, so a later completion
   * sits at a higher index; interleaved toolResult/user messages between
   * completions are tolerated). Unconfirmed entries are kept.
   *
   * P4-R5: 预计算消息内容键索引（Map<key, 升序下标>），单次 stringify 即可
   * 定位全部候选——O(p×m) → O(p+m)。键 = role + content 序列化；
   * “取 < scanBound 的最大下标”与旧向后扫描首个匹配一致。
   */
  reconcilePending(name: string, messages: RpcMessage[]): void {
    const tab = this.tabs.find((t) => t.name === name);
    const pending = tab?.pendingCompletions;
    if (!tab || !pending || pending.length === 0) return;
    const keys = precomputeContentKeys(messages);
    const confirmed = new Set<number>();
    let scanBound = messages.length; // strictly decreasing scan ceiling
    for (let p = pending.length - 1; p >= 0; p--) {
      const arr = keys.get(messageContentKey(pending[p]));
      if (!arr) continue; // unconfirmed — earlier entries may still match
      // arr 升序：从尾部找 < scanBound 的最大下标（与旧向后扫描首个匹配一致）
      let found = -1;
      for (let k = arr.length - 1; k >= 0; k--) {
        if (arr[k] < scanBound) {
          found = arr[k];
          break;
        }
      }
      if (found < 0) continue;
      confirmed.add(p);
      scanBound = found;
    }
    if (confirmed.size > 0) {
      tab.pendingCompletions = pending.filter((_, i) => !confirmed.has(i));
    }
  }

  openInput(): void {
    this.inputOpen = true;
    this.inputBuffer = "";
    this.inputCursor = 0;
  }

  closeInput(): void {
    this.inputOpen = false;
    this.inputBuffer = "";
    this.inputCursor = 0;
  }

  /**
   * Move the input cursor by ONE visible character (grapheme), no wrap:
   * stops at the start / end (no-op there). Any delta other than -1 / 1
   * (possible at runtime from JS callers) is a no-op.
   */
  moveInputCursor(delta: -1 | 1): void {
    if (delta === -1) {
      if (this.inputCursor <= 0) return;
      // Last grapheme of the prefix = the visible character directly left of
      // the cursor (prefix ends on a boundary per the class invariant).
      let step = 0;
      for (const part of graphemeSegmenter.segment(this.inputBuffer.slice(0, this.inputCursor))) {
        step = part.segment.length;
      }
      this.inputCursor -= step;
    } else if (delta === 1) {
      if (this.inputCursor >= this.inputBuffer.length) return;
      const first = graphemeSegmenter
        .segment(this.inputBuffer.slice(this.inputCursor))
        [Symbol.iterator]()
        .next();
      if (!first.done) this.inputCursor += first.value.segment.length;
    }
  }

  /**
   * 光标一步跳到输入内容开头 / 末尾（Home / End）。
   * 0 与 inputBuffer.length 恒为可见字符边界，不破坏类不变量；端点幂等。
   */
  moveInputCursorTo(edge: "start" | "end"): void {
    this.inputCursor = edge === "start" ? 0 : this.inputBuffer.length;
  }

  /**
   * Insert `text` at the cursor; the cursor ends past the inserted text.
   * The inserted text may merge with the existing suffix into ONE new
   * cluster (e.g. "e" before a lone U+0301, or a regional indicator before
   * another), so the cursor snaps forward to the first grapheme boundary
   * at/after the nominal end — otherwise it would sit inside the cluster
   * and a later backspace could delete half of it.
   */
  insertInput(text: string): void {
    const at = Math.max(0, Math.min(this.inputCursor, this.inputBuffer.length));
    this.inputBuffer = this.inputBuffer.slice(0, at) + text + this.inputBuffer.slice(at);
    this.inputCursor = snapForwardGraphemeBoundary(this.inputBuffer, at + text.length);
  }

  /**
   * Delete the visible character immediately BEFORE the cursor (no-op at 0).
   * Grapheme-based (not codepoint-based): an emoji ZWJ family, combining
   * sequence or flag is removed as one whole character instead of half of it
   * (intentional fix vs. the old `Array.from` codepoint delete).
   * The deletion can merge the clusters flanking the deletion point into one
   * new cluster, so the cursor snaps forward to the first boundary at/after
   * the deletion point (same class of fix as `insertInput`).
   */
  backspaceInput(): void {
    if (this.inputCursor <= 0) return;
    const prefix = this.inputBuffer.slice(0, this.inputCursor);
    let last = "";
    for (const part of graphemeSegmenter.segment(prefix)) last = part.segment;
    if (!last) return;
    const at = this.inputCursor - last.length;
    this.inputBuffer = prefix.slice(0, at) + this.inputBuffer.slice(this.inputCursor);
    this.inputCursor = snapForwardGraphemeBoundary(this.inputBuffer, at);
  }

  clearInput(): void {
    this.inputBuffer = "";
    this.inputCursor = 0;
  }
}
