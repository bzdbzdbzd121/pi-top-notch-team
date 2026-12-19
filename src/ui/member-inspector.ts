import { unrefTimer } from "../shared/timers";
import { errorMessage } from "../shared/errors";
import { matchesKey, Key, visibleWidth, CURSOR_MARKER } from "@earendil-works/pi-tui";
// CSI-u 解码纪律：任何字符插入路径必须经 decodePrintableKey（与 pi 主输入框
// editor.js 一致）。本地实现见 pi-key-decode.ts——不能深导入
// `@earendil-works/pi-tui/dist/keys.js`：扩展加载器（loader.js）的 jiti alias
// 前缀替换会把子路径拼到包 main 后（→ dist/index.js/dist/keys.js），导致扩展
// 加载失败（Cannot find module）。主 index 只 re-export decodeKittyPrintable，
// 故 modifyOtherKeys 回退在本地按上游 keys.js 原样复刻（0.83.0/0.84.2 一致）。
import { decodeCommandChar, decodePrintableKey } from "./pi-key-decode";
import type { MemberProcessHandle } from "../process/member-process";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isRecord, isRpcDelta, isRpcMessage, type RpcMessage } from "../process/rpc-types";
import type { MemberOperationalState } from "../session/context";
import { derivePhase, type MemberActivity } from "../channel/activity-tracker";
import type { OverviewAction, TimelineInfo } from "./member-overview-store";
import { buildInspectorHeader } from "./member-overview-state";
import type { PaletteSource } from "./member-overview-palette";
import {
  buildColorLegend,
  buildFrozenNotice,
  buildTimelineLines,
  timelineCapacity,
  timelineSignature,
  timelineStepFor,
  timelineWindow,
  type TimelineRow,
  type TimelineView,
} from "./member-overview-timeline";
import {
  MemberInspectorState,
  buildBodyLinesIncremental,
  buildSeenParents,
  canIncrementCache,
  createBodyBuildCache,
  fitLinesIncremental,
  clearAppendWrapCache,
  isSinceOnMainChain,
  mainChainEntries,
  truncateLine,
  buildInputBoxLine,
  nextStreamFlushDelay,
  KEY_HINTS_ACTION,
  INPUT_HINTS,
  buildNavHints,
  type BodyBuildCache,
  type BuildBodyOptions,
  type InspectorTab,
  type InspectorTheme,
  type SessionEntry,
} from "./member-inspector-state";

// ── Member Inspector (TUI glue) ────────────────────────────
//
// Overlay component for the Member Inspector (成员检视浮窗).
// Pure display state lives in member-inspector-state.ts; this file wires
// it to the TUI (overlay, key input, timers) and to member RPC processes
// (get_messages / get_session_stats / prompt / steer / follow_up / abort /
// compact).

// ── Deps ───────────────────────────────────────────────────

export interface MemberInspectorDeps {
  /** Current team members (name + label), re-polled while open. */
  getMembers: () => { name: string; label?: string }[];
  getHandle: (name: string) => MemberProcessHandle | undefined;
  memberOpsStates: Map<string, MemberOperationalState>;
  getActivity?: ((name: string) => MemberActivity | undefined) | undefined;
  getRecentActions?: ((name: string) => readonly OverviewAction[]) | undefined;
  /** Real member-side compaction, not the stats-preflight reservation. */
  isCompacting?: ((name: string) => boolean) | undefined;
  /** P1 timeline evidence: observation horizon, truncation, turns. */
  getTimelineInfo?: ((name: string) => TimelineInfo) | undefined;
  /** Team-wide last activity for the frozen-window anchor (P1 store query). */
  getLastActivityAt?: (() => number | undefined) | undefined;
  /**
   * 休眠视角（阶段 2）：休眠成员直发时先唤醒再发送；控制命令对休眠成员 no-op。
   * Absent = 旧的「未运行，无法发送」行为。
   */
  isReleased?: ((name: string) => boolean) | undefined;
  /** 唤醒（单飞，与派发路径同一服务）。Absent = 无法从浮窗唤醒。 */
  ensureAwake?: ((name: string) => Promise<{ ok: boolean; reason?: string; message?: string }>) | undefined;
}

/** Handle exposed to index.ts for event-hook + lifecycle integration. */
export interface MemberInspectorHandle {
  /** Mark a member's tab dirty (called from the RPC event hook). */
  markDirty(memberName: string): void;
  /**
   * Full member RPC event (message_start / message_update / message_end /
   * agent_end / ...). Routes streaming deltas to the live-tail path and
   * everything else to the dirty/refetch path.
   */
  onMemberEvent(memberName: string, event: unknown): void;
  /** Close the overlay programmatically (e.g. /team stop). */
  close(): void;
  isOpen(): boolean;
}

// ── Constants ──────────────────────────────────────────────

/** Throttle window between a dirty mark and a get_messages refetch. */
const REFRESH_THROTTLE_MS = 500;
/**
 * Coalescing window for stream deltas (message_update): the live tail is
 * rebuilt + rendered at this cadence while deltas arrive — much faster than
 * the RPC refetch path and with zero RPC traffic. Each rebuild is O(Δ) via
 * the incremental cache + the P2 append-only wrap cache. This is the MINIMUM
 * delay — the actual cadence adapts (see STREAM_FLUSH_MAX_MS).
 */
const STREAM_FLUSH_MS = 100;
/**
 * P2: upper bound for the adaptive stream cadence. When a rebuild eats over
 * half the current interval (huge delta bursts, cold caches), the delay
 * doubles up to this cap; cheap rebuilds recover toward STREAM_FLUSH_MS.
 */
const STREAM_FLUSH_MAX_MS = 1000;
/** Interval for polling context usage (get_session_stats). */
const STATS_POLL_MS = 5000;
/** Timeout for a single RPC query from the inspector. */
const RPC_TIMEOUT_MS = 3000;
/**
 * P1-④: interaction window — flushes and background renders are suspended
 * while the user is scrolling/typing (this long after the last key event)
 * so rebuilds never fight the user's input; the deferred flush fires once
 * the window closes.
 */
const INTERACTION_GRACE_MS = 800;
/** P3-③: 在途 refetch 并发上限（活跃 tab 优先，切 tab 时最多 1–2 路）。 */
const MAX_IN_FLIGHT_REFETCH = 2;
/**
 * P1-④: full-rebuild slice size. A full rebuild of a huge history is
 * executed in slices of this many messages, yielding to the event loop
 * between slices (setTimeout(0)) so key events are never starved by a
 * long synchronous build. The incremental path is cheap and stays
 * synchronous.
 */
const CHUNK_SIZE = 100;
/**
 * Chrome lines around the body: top border(1) + header(1) + separator(1)
 * + separator(1) + footer×2(2) + bottom border(1) = 7.
 * CRITICAL: pi-tui clips overlays with slice(0, maxHeight) — it keeps the
 * TOP lines and drops the BOTTOM ones. If total lines = maxHeight + 1,
 * the bottom border is silently sliced off every render. This count must
 * exactly match the number of non-body lines emitted by render().
 */
const CHROME_LINES = 7;
/** Overlay height fraction of the terminal. */
const OVERLAY_HEIGHT_RATIO = 0.85;

/** Prefix applied to direct user messages so members can tell them apart from TL tasks. */
export const USER_DIRECT_PREFIX = "[用户直接指令（非 TL）]:";

// ── Helpers ────────────────────────────────────────────────

function isSessionEntry(value: unknown): value is SessionEntry {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.id === "string" &&
    (value.parentId === null || typeof value.parentId === "string")
  );
}

function parseSessionEntries(value: unknown): SessionEntry[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((e): e is SessionEntry => isSessionEntry(e))) return null;
  return value;
}

function messagesFromEntries(entries: SessionEntry[]): RpcMessage[] {
  const out: RpcMessage[] = [];
  for (const e of entries) {
    if (isRpcMessage(e.message)) out.push(e.message);
  }
  return out;
}

function repeat(ch: string, n: number): string {
  return n > 0 ? ch.repeat(n) : "";
}

function overlayHeight(): number {
  const rows = process.stdout.rows ?? 24;
  return Math.max(0, Math.min(rows, Math.floor(rows * OVERLAY_HEIGHT_RATIO)));
}

function bodyHeight(): number {
  return Math.max(0, overlayHeight() - CHROME_LINES);
}

// ── openMemberInspector ────────────────────────────────────

/**
 * Open the Member Inspector overlay. Returns a handle IMMEDIATELY (the
 * overlay itself opens asynchronously) so callers can wire event hooks
 * before the first render. The handle stays valid after close —
 * isOpen() reports the current state.
 */
export function openMemberInspector(
  ctx: { ui: Pick<ExtensionUIContext, "custom"> },
  deps: MemberInspectorDeps
): MemberInspectorHandle {
  const state = new MemberInspectorState(
    deps.getMembers().map((m) => ({ name: m.name, label: m.label ?? m.name }))
  );

  let component: MemberInspectorComponent | null = null;
  let closed = false;

  const handle: MemberInspectorHandle = {
    markDirty(name: string) {
      component?.markDirty(name);
    },
    onMemberEvent(name: string, event: unknown) {
      component?.onMemberEvent(name, event);
    },
    close() {
      closed = true;
      component?.close();
    },
    isOpen() {
      return !closed && component != null && !component.disposed;
    },
  };

  const openPromise = ctx.ui.custom(
    (tui, theme, _kb, done) => {
      component = new MemberInspectorComponent(tui, theme, done, deps, state);
      if (closed) {
        // close() was called before the factory ran — open and immediately close
        component.close();
        return component;
      }
      component.start();
      return component;
    },
    {
      overlay: true,
      overlayOptions: {
        width: "90%",
        maxHeight: "85%",
        anchor: "center",
      },
    }
  );

  Promise.resolve(openPromise)
    .catch(() => {})
    .finally(() => {
      closed = true;
      component = null;
    });

  return handle;
}

// ── Component ──────────────────────────────────────────────

export class MemberInspectorComponent {
  disposed = false;

  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Stream-delta coalescing timer (live tail rebuilds, no RPC). */
  private streamTimer: ReturnType<typeof setTimeout> | null = null;
  /** P2: adaptive stream cadence (backs off / recovers with rebuild cost). */
  private streamFlushDelayMs = STREAM_FLUSH_MS;
  /** P1-④/S2: compensation render pending for a suspended background render. */
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * P3: overview timeline tick, aligned to the current step boundary. It only
   * exists while the overlay is open on the overview page; every redraw still
   * goes through the display-signature gate.
   */
  private timelineTimer: ReturnType<typeof setTimeout> | null = null;
  /** `?`: in-place colour legend in the second footer line (§3.6). */
  private showLegend = false;
  /** Inner width of the last render — the timeline needs it outside render(). */
  private lastInnerWidth = 0;
  /** P1-④: timestamp of the last key event (interaction window clock). */
  private lastInteractionAt = 0;
  /** In-flight refetch guard per member. */
  private fetching = new Set<string>();
  /** P1-③ per-tab incremental build caches (append-only prefix reuse). */
  private bodyCaches = new Map<string, BodyBuildCache>();
  /**
   * Last RPC-fetched message history per member — the base the live tail
   * (pending completions + in-progress message) is appended to for streaming
   * renders without waiting for the next get_messages round-trip.
   */
  private lastMessages = new Map<string, RpcMessage[]>();
  /**
   * P4: per-tab get_entries 游标（since = 最后已见 entry id；seen = 已见
   * parentId 映射供祖先链回溯；leafId = 上次响应主分支尾）。磁盘 entry id
   * 跨成员进程重启稳定——TL 存活期间游标一直有效；TL 重启后自然全量重建。
   */
  private entryCursors = new Map<
    string,
    { since: string | null; leafId: string | null; seen: Map<string, string | null> }
  >();
  /**
   * P4 fail-open: get_entries 连续失败（老版本 pi 无此命令）→ 该 tab 永久回退
   * get_messages 全量路径，避免无限重试循环。
   */
  private legacyFetch = new Set<string>();
  /** P4: get_entries 连续失败计数（≥2 → legacyFetch 回退）。 */
  private failedFetches = new Map<string, number>();
  /**
   * P2-③: per-tab cached `buildMessages` array (history + pending + live).
   * Rebuilt only when the pieces actually change (refetch replaces history,
   * message_end/agent_end change pending/live) — the streaming flush reuses
   * the same array instead of re-spreading O(history) every 100ms.
   */
  private buildMessagesCache = new Map<
    string,
    { msgs: RpcMessage[]; history: RpcMessage[]; pendingLen: number; live: RpcMessage | null }
  >();

  /**
   * P2-③: assemble [history, ...pending, ...(live ? [live] : [])] with a
   * per-tab cached array — incremental appends instead of a full spread per
   * flush. Cache is keyed by the exact (history ref, pending length, live
   * ref) triple, so any structural change rebuilds exactly once; the
   * streaming flush (same pieces) reuses the cached array at O(1).
   *
   * ⚠ 键约定（审查 ②）：键用 pending.length 而非 pending 数组引用 —— 依赖
   * 「pending 内容不可变」约定：pendingCompletions 只通过 completeLiveMessage
   * push（长度+1）或 reconcilePending/clearStreaming 整体替换（引用变化）
   * 更新，元素从不原地修改；live 内容由 applyLiveDelta 原地增长，但其引用
   * 不变且每次 flush 都重新读取，故用 live 引用作键安全。若未来引入对
   * pending 元素的原地修改，必须同步改键。
   */
  private getBuildMessages(name: string, history: RpcMessage[], pending: RpcMessage[], live: RpcMessage | null): RpcMessage[] {
    if (pending.length === 0 && !live) return history; // plain history — no assembly
    const c = this.buildMessagesCache.get(name);
    if (c && c.history === history && c.pendingLen === pending.length && c.live === live) {
      return c.msgs;
    }
    const msgs = [...history, ...pending, ...(live ? [live] : [])];
    this.buildMessagesCache.set(name, { msgs, history, pendingLen: pending.length, live });
    return msgs;
  }

  constructor(
    private tui: { requestRender(): void },
    private theme: InspectorTheme,
    private done: (result: null) => void,
    private deps: MemberInspectorDeps,
    private state: MemberInspectorState
  ) {}

  // ── Lifecycle ──────────────────────────────────────────

  start(): void {
    // Overview never loads histories. Context usage is sampled immediately.
    this.flushDirty();
    void this.pollStats().finally(() => this.scheduleStatsPoll());
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.statsTimer) clearTimeout(this.statsTimer);
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.streamTimer) clearTimeout(this.streamTimer);
    if (this.timelineTimer) clearTimeout(this.timelineTimer);
    this.refreshTimer = null;
    this.statsTimer = null;
    this.renderTimer = null;
    this.streamTimer = null;
    this.timelineTimer = null;
    this.bodyCaches.clear();
    this.lastMessages.clear();
    this.entryCursors.clear();
    this.legacyFetch.clear();
    this.failedFetches.clear();
    this.done(null);
  }

  invalidate(): void {
    // P1-①: resize / theme change may have invalidated the build-time fixed
    // width contract (lines were padded to the old inner width). Mark ALL
    // tabs dirty so the next throttled flush rebuilds them at the new width.
    // P1-③ (B1): also drop the incremental caches. Theme preview/switch
    // routes through here (pi-tui overlay invalidate), and the cached prefix
    // lines have theme colours baked in at build time — reusing them would
    // leave a stale-colour body next to freshly-themed chrome. The cost is
    // one full rebuild on the next flush, which happens anyway for width
    // changes.
    // P2-② (审查必改): the block-level「已 wrap + 已主题化」缓存也必须在
    // 主题切换时清空 —— themeKey 只含 (color, indent) 不含主题身份，且该
    // 缓存是模块级（不随 bodyCaches 消失）。否则同宽度主题切换后全量重建
    // 时，存活的流式 thinking/pending block 命中 warm entry → 已完成行残留
    // 旧主题色、仅新增行用新主题（混合主题）。
    if (this.disposed) return;
    this.bodyCaches.clear();
    this.lastOverviewSignature = null;
    clearAppendWrapCache();
    for (const tab of this.state.tabs) tab.dirty = true;
    this.scheduleFlush();
  }

  // ── Dirty marking (member activity events) ─────────────

  /**
   * Full-event router for the RPC activity hook. Streaming deltas
   * (message_start / message_update / message_end) are assembled into the
   * live tail and rendered locally at STREAM_FLUSH_MS — no RPC refetch per
   * delta. All other events keep the legacy dirty → throttled refetch path.
   */
  onMemberEvent(memberName: string, event: unknown): void {
    if (this.disposed) return;
    let tab = this.state.tabs.find((t) => t.name === memberName);
    if (!tab) {
      this.syncMembers();
      tab = this.state.tabs.find((t) => t.name === memberName);
    }
    if (!tab) return;
    const record = isRecord(event) ? event : {};
    const type = typeof record.type === "string" ? record.type : "";
    switch (type) {
      case "message_start": {
        const message = isRpcMessage(record.message) ? record.message : undefined;
        if (message?.role === "assistant") {
          this.state.setLiveMessage(memberName, message);
          this.scheduleStreamFlush();
        } else {
          // user / toolResult message started — completed messages arrive via
          // the refetch path (message_end below re-marks dirty).
          this.markDirty(memberName);
        }
        return;
      }
      case "message_update":
        if (isRpcDelta(record.assistantMessageEvent)) {
          this.state.applyLiveDelta(memberName, record.assistantMessageEvent);
          this.scheduleStreamFlush();
        }
        return;
      case "message_end": {
        const message = isRpcMessage(record.message) ? record.message : undefined;
        if (message?.role === "assistant") {
          // Keep the authoritative message visible (pending completion) until
          // the refetch confirms it in history — no end-of-message flicker.
          this.state.completeLiveMessage(memberName, message);
          this.scheduleStreamFlush();
        }
        this.markDirty(memberName); // refetch: completed message lands in history
        return;
      }
      case "agent_end":
        this.state.clearStreaming(memberName);
        this.markDirty(memberName);
        return;
      default:
        this.markDirty(memberName);
    }
  }

  markDirty(memberName: string): void {
    const tab = this.state.tabs.find((t) => t.name === memberName);
    if (!tab) return;
    tab.dirty = true;
    if (this.state.view.kind === "overview") this.scheduleStreamFlush();
    this.scheduleFlush();
  }

  private syncMembers(): void {
    this.state.syncMembers(this.deps.getMembers().map(m => ({ name: m.name, label: m.label ?? m.name })));
  }

  private lastOverviewSignature: string | null = null;

  /**
   * Member rows the overview can show: body lines minus the axis row. Every
   * capacity consumer (render, visible-row collection, PgUp/PgDn, selection
   * follow) reads this one helper so they cannot drift apart.
   */
  private overviewCapacity(): number {
    return Math.max(0, timelineCapacity(bodyHeight(), this.lastInnerWidth));
  }

  /**
   * Control-plane live flag. Only the operational map is scanned here (O(members),
   * no per-member store reads); records that are still active are picked up by
   * `buildTimelineLines` itself when `live` is not forced.
   */
  private controlPlaneLive(): boolean {
    for (const state of this.deps.memberOpsStates.values())
      if (state === "working" || state === "compacting") return true;
    return false;
  }

  /** 休眠判定的 fail-open 包装（显示层绝不因依赖抛错而崩）。 */
  private safelyReleased(name: string): boolean {
    try {
      return this.deps.isReleased?.(name) === true;
    } catch {
      return false;
    }
  }

  private overviewRows(capacity: number): TimelineRow[] {
    this.state.ensureOverviewVisible(Math.max(1, capacity));
    const offset = this.state.overviewOffset;
    const now = Date.now();
    return this.state.tabs.map((tab, index) => {
      const visible = index >= offset && index < offset + Math.max(0, capacity);
      const activity = this.deps.getActivity?.(tab.name);
      const logicalState = this.deps.memberOpsStates.get(tab.name) ?? "stopped";
      const compacting = this.deps.isCompacting?.(tab.name);
      // Dispatch reserves compacting before its stats query, even when no
      // compression is needed. Only member-side evidence gets the clamp icon.
      // A real manual compaction can also run while the control map is idle.
      const state = logicalState === "crashed" || logicalState === "stopped" ? logicalState
        : compacting === true ? "compacting"
        : compacting === false && logicalState === "compacting" ? "idle"
        : logicalState;
      return {
        name: tab.name, label: tab.label,
        state,
        phase: activity ? derivePhase(activity, now) : undefined,
        percent: tab.contextInfo?.percent,
        contextStale: tab.contextStale,
        // 休眠（阶段 2 验收 10）：状态词显示「休眠」，不是「已停止」。
        // 显示回调 fail-open：依赖抛错不得让整帧渲染失败。
        ...(this.safelyReleased(tab.name) ? { asleep: true } : {}),
        actions: visible ? this.deps.getRecentActions?.(tab.name) ?? [] : [],
        // Timeline evidence is only read for visible rows (the same O(visible) rule).
        ...(visible && this.deps.getTimelineInfo ? { info: this.deps.getTimelineInfo(tab.name) } : {}),
      };
    });
  }

  private timelineView(): TimelineView {
    const lastActivityAt = this.deps.getLastActivityAt?.();
    return {
      palette: this.inspectorPalette,
      // Forced only when the control plane says someone runs; otherwise the
      // timeline derives liveness from the visible records (no extra store reads).
      ...(this.controlPlaneLive() ? { live: true } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    };
  }

  private refreshOverview(): void {
    if (this.state.view.kind !== "overview" || this.disposed) return;
    // Nothing has been rendered yet: there is no frame to deduplicate against.
    if (!this.lastInnerWidth) return;
    const started = Date.now();
    const view = this.timelineView();
    // Signature = tier + window anchor + rows: a sliding window must repaint even
    // when the rows themselves are unchanged.
    const signature = timelineSignature(
      this.overviewRows(this.overviewCapacity()), bodyHeight(), this.lastInnerWidth, Date.now(), view,
    );
    this.streamFlushDelayMs = nextStreamFlushDelay(
      this.streamFlushDelayMs, Date.now() - started, STREAM_FLUSH_MS, STREAM_FLUSH_MAX_MS
    );
    if (signature === this.lastOverviewSignature) return;
    this.lastOverviewSignature = signature;
    this.requestRenderSafe();
  }

  /**
   * Keep exactly one boundary-aligned overview tick alive while the overlay shows
   * the overview. Idempotent: render() calls it every frame.
   */
  private syncTimelineTimer(): void {
    if (this.disposed || this.state.view.kind !== "overview") {
      if (this.timelineTimer) clearTimeout(this.timelineTimer);
      this.timelineTimer = null;
      return;
    }
    if (this.timelineTimer) return;
    // The step depends on the width only — never collect the rows a second time here.
    const step = timelineStepFor(bodyHeight(), this.lastInnerWidth);
    if (!step) return;
    const delay = Math.max(1, step - (Date.now() % step));
    this.timelineTimer = setTimeout(() => {
      this.timelineTimer = null;
      if (this.disposed || this.state.view.kind !== "overview") return;
      this.refreshOverview();
      this.syncTimelineTimer();
    }, delay);
    // Never hold the process open for a repaint.
    unrefTimer(this.timelineTimer);
  }

  private scheduleFlush(delay: number = REFRESH_THROTTLE_MS): void {
    if (this.refreshTimer || this.disposed) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.flushDirty();
    }, delay);
  }

  /**
   * P1-④: true while the interaction window is open (a key event happened
   * less than INTERACTION_GRACE_MS ago). Flushes and background renders are
   * suspended in this window so rebuilds never interrupt scrolling/typing.
   */
  private inInteractionWindow(): boolean {
    return Date.now() - this.lastInteractionAt < INTERACTION_GRACE_MS;
  }

  /**
   * P3-①: e/t 全局切换 → 全 tab 本地重建（零 RPC）。running 成员同样适用
   * （lastMessages 是权威缓存，本地重建与 stopped/crashed 路径同款）；
   * lastMessages 为空的 tab 保留 dirty → refetch 兜底。在途 refetch 拥有
   * 该 tab（fetching set）→ 跳过本地重建，保持 dirty，由在途 fetch 的
   * pending 捕获触发补刷（B1/T5 契约不变）。
   *
   * P3-②: 本地重建后若 tab 仍 dirty（重建期间新活动到达，或切换前已有
   * 未落地消息）必补一次 flush——覆盖切换瞬间未落地消息不丢。
   * `preDirty` 是 toggle 调用前捕获的 dirty 集合（toggle 本身会把所有
   * tab 置 dirty，必须与「切换前已有的未落地消息」区分）。
   */
  private rebuildAllTabsFromCache(preDirty: ReadonlySet<string>): void {
    let needsFlush = false;
    for (const tab of this.state.tabs) {
      if (this.fetching.has(tab.name)) {
        // 在途 refetch 拥有该 tab：不本地重建，dirty 保留（B1/T5 契约）
        needsFlush = true;
        continue;
      }
      if (this.lastMessages.has(tab.name)) {
        this.rebuildTabFromCache(tab); // 消费 dirty（含 toggle 置的）
        if (preDirty.has(tab.name)) {
          // P3-②: 切换前已有未落地消息 → 本地重建看不到 → 补一次 flush
          tab.dirty = true;
          needsFlush = true;
        }
      } else {
        // 无缓存 → refetch 兜底
        tab.dirty = true;
        needsFlush = true;
      }
    }
    if (needsFlush) this.scheduleFlush();
  }

  /** Refetch messages for all dirty tabs with running processes. */
  private flushDirty(): void {
    if (this.disposed) return;

    // P1-④: suspend while the user is interacting. Dirty flags are kept
    // (markDirty during the window stays pending), and the flush is
    // re-deferred until the window closes — then it runs exactly once.
    if (this.inInteractionWindow()) {
      this.scheduleFlush(INTERACTION_GRACE_MS);
      return;
    }

    // Reconcile member list (dynamic members may appear mid-session)
    const members = this.deps.getMembers().map((m) => ({
      name: m.name,
      label: m.label ?? m.name,
    }));
    const prevCount = this.state.tabs.length;
    this.state.syncMembers(members);
    if (this.state.tabs.length !== prevCount) {
      // New tabs start dirty — they will be fetched below
    }
    // Drop incremental caches for tabs whose members no longer exist
    // (dynamic member removed mid-session).
    const live = new Set(this.state.tabs.map((t) => t.name));
    for (const k of this.bodyCaches.keys()) {
      if (!live.has(k)) this.bodyCaches.delete(k);
    }
    for (const k of this.buildMessagesCache.keys()) {
      if (!live.has(k)) this.buildMessagesCache.delete(k);
    }
    for (const k of this.entryCursors.keys()) {
      if (!live.has(k)) this.entryCursors.delete(k);
    }
    for (const k of this.legacyFetch.keys()) {
      if (!live.has(k)) this.legacyFetch.delete(k);
    }
    for (const k of this.failedFetches.keys()) {
      if (!live.has(k)) this.failedFetches.delete(k);
    }

    const bh = bodyHeight();
    if (this.state.view.kind === "overview") {
      this.refreshOverview();
      return;
    }
    // P3-③: 只急切刷活跃 tab。非活跃 tab 仅置 dirty（switchTab 时补刷），
    // 窗口关闭补偿因此天然串行（活跃优先、不并行齐发）。
    const activeName = this.state.activeTab?.name;
    for (const tab of this.state.tabs) {
      if (!tab.dirty || this.fetching.has(tab.name)) continue;
      const handle = this.deps.getHandle(tab.name);
      const opState = this.deps.memberOpsStates.get(tab.name);
      if (!handle || opState === "stopped" || opState === "crashed") {
        // Stopped/crashed members have NO new data source — if a history
        // cache exists it is the authoritative full set, so a global e/t
        // toggle rebuilds locally (zero RPC). Without a cache there is
        // nothing to render: clear the dirty mark and skip.
        if (this.lastMessages.has(tab.name)) {
          this.rebuildTabFromCache(tab);
        } else {
          tab.dirty = false;
        }
        continue;
      }
      // P3-③: 非活跃 tab 不急切 refetch——保持 dirty，等 switchTab 补刷
      if (tab.name !== activeName) continue;
      // P3-③: 在途 refetch 并发上限（活跃 tab 切换时最多 1–2 路在途）
      if (this.fetching.size >= MAX_IN_FLIGHT_REFETCH) continue;
      this.fetching.add(tab.name);
      // Consume the dirty mark NOW — marks arriving DURING the fetch
      // (e/t toggle, member activity in the chunked-build yield gaps)
      // re-set it, and .then can tell "pending" apart from "stale".
      tab.dirty = false;
      // P4: get_entries 游标增量拉取（spike: docs/spike-get-entries-incremental.md）。
      // 有游标 → 只拉 since 之后的新 entries（稳态载荷 O(history)→O(new)）；
      // 无游标（首次 / 游标失效后）→ 全量。fail-open：连续失败（老版本 pi
      // 无 get_entries 命令）→ 永久回退 get_messages 全量路径。
      const cursor = this.entryCursors.get(tab.name);
      const cmd = this.legacyFetch.has(tab.name)
        ? { type: "get_messages" }
        : cursor?.since != null
          ? { type: "get_entries", since: cursor.since }
          : { type: "get_entries" };
      handle
        .sendCommandAndWait(
          cmd,
          (event) =>
            event.type === "response" &&
            (event.command === "get_entries" ||
              event.command === "get_messages"),
          RPC_TIMEOUT_MS
        )
        .then(async (response) => {
          // P1-④/S3: the overlay may have been closed while the fetch was
          // in flight — do not commit or render into a dead component.
          if (this.disposed) return;
          const data = isRecord(response?.data) ? response.data : {};
          const entries = parseSessionEntries(data.entries);
          const leafId: string | null = typeof data.leafId === "string" ? data.leafId : null;
          let messages: RpcMessage[];
          if (entries) {
            this.failedFetches.delete(tab.name);
            if (cursor?.since != null) {
              // 增量：分支移动 / 断链 → 全量回退（删游标 + 重刷）
              if (!isSinceOnMainChain(cursor.seen, entries, cursor.since, leafId)) {
                this.entryCursors.delete(tab.name);
                tab.dirty = true;
                this.scheduleFlush();
                return;
              }
              // 增量安全：祖先链过滤（旁支剔除）→ 追加尾部
              const fresh = mainChainEntries(entries, leafId, cursor.seen);
              const prev = this.lastMessages.get(tab.name) ?? [];
              messages = [...prev, ...messagesFromEntries(fresh)];
              // 游标推进：合并新 parentId、since = 最后一条 entry id、leafId 更新
              for (const e of entries) cursor.seen.set(e.id, e.parentId);
              const last = entries[entries.length - 1];
              cursor.since = last?.id ?? cursor.since;
              cursor.leafId = leafId;
            } else {
              // 首次全量（或游标失效后的全量回退）：祖先链 message 全量替换
              const chain = mainChainEntries(entries, leafId);
              messages = messagesFromEntries(chain);
              this.entryCursors.set(tab.name, {
                since: entries.length ? entries[entries.length - 1].id : null,
                leafId,
                seen: buildSeenParents(entries),
              });
            }
          } else if (response?.success === false) {
            // since 不匹配 / 命令不可用（success:false）：删游标重试全量（无
            // since）。连续两次失败 → 该 tab 永久回退 get_messages 全量路径
            // （老版本 pi 无 get_entries 命令时的 fail-open，防无限重试）。
            this.entryCursors.delete(tab.name);
            this.failedFetches.set(tab.name, (this.failedFetches.get(tab.name) ?? 0) + 1);
            if ((this.failedFetches.get(tab.name) ?? 0) >= 2) {
              this.legacyFetch.add(tab.name);
            }
            tab.dirty = true;
            this.scheduleFlush();
            return;
          } else {
            // fail-open 兜底：老版本响应（data.messages 形态 / 已标记 legacy）
            messages = data?.messages ?? [];
          }
          // Keep the fetched history as the streaming base (live tail renders
          // from it without waiting for the next refetch).
          this.lastMessages.set(tab.name, messages);
          // Completed messages that were shown as pending are now confirmed
          // in history — drop them so they render exactly once.
          this.state.reconcilePending(tab.name, messages);
          const width = this.lastWidth - 4;
          // P1-③: incremental body build — reuse the per-tab cache when the
          // history is append-only (boundary fingerprint guard inside), else
          // full rebuild. Byte-identical output in both modes.
          let cache = this.bodyCaches.get(tab.name);
          if (!cache) {
            cache = createBodyBuildCache();
            this.bodyCaches.set(tab.name, cache);
          }
          const opts = {
            width: Math.max(20, width),
            expanded: this.state.expanded,
            showThinking: this.state.showThinking,
            theme: this.inspectorTheme,
          };
          // Streaming tail: pending completions + the in-progress message are
          // appended after the fetched history (the incremental cache treats
          // the last element as the streaming tail and rebuilds it every
          // flush — the live path needs no special handling). P2-③: the
          // assembled array is cached per tab — the streaming flush reuses
          // it instead of re-spreading O(history) every 100ms.
          const buildMessages = this.getBuildMessages(
            tab.name,
            messages,
            tab.pendingCompletions,
            tab.live
          );
          // P1-④: route large FULL rebuilds through the chunked path — the
          // build runs in slices of CHUNK_SIZE messages, yielding to the
          // event loop between slices so key events are never starved by a
          // long synchronous rebuild. Incremental refreshes (the common
          // case) stay synchronous: O(增量) is cheap.
          const raw = canIncrementCache(cache, buildMessages, opts)
            ? buildBodyLinesIncremental(cache, buildMessages, opts)
            : await this.buildBodyLinesChunked(cache, buildMessages, opts);
          // P1-④/B1: a dirty mark that arrived DURING the fetch (e/t toggle,
          // member activity while the chunked build yields) must not be
          // silently consumed by setTabLines — capture it first, then
          // re-flush once with the fresh opts/messages.
          const pending = tab.dirty;
          // P2-①: fit only the new tail (incremental) or everything (full),
          // then P2-③ local-append into the tab's STABLE lines array
          // (render() slices it verbatim — zero per-frame width tax).
          const fitted = fitLinesIncremental(
            cache,
            raw,
            Math.max(20, this.lastWidth - 2)
          );
          this.state.setTabLines(tab.name, fitted.lines, bh, fitted.changed);
          if (pending) {
            // Re-enqueue: setTabLines consumed the flag, and flushDirty
            // only picks up dirty tabs — restore it so the catch-up flush
            // rebuilds with the fresh opts/messages.
            tab.dirty = true;
            this.scheduleFlush();
          }
          this.requestRenderSafe();
        })
        .catch(() => {
          // Timeout/error — clear dirty to avoid a hot retry loop;
          // next activity event will re-mark it.
          tab.dirty = false;
        })
        .finally(() => {
          this.fetching.delete(tab.name);
        });
    }
  }

  /**
   * Coalesced stream flush: rebuilds the live tail (pending completions +
   * in-progress message) from the last fetched history at STREAM_FLUSH_MS
   * cadence — zero RPC traffic per delta. Incremental tail rebuilds are
   * O(tail); the full path only runs on a cold cache (inspector opened
   * mid-stream) and is a one-off.
   */
  private scheduleStreamFlush(): void {
    if (this.streamTimer || this.disposed) return;
    this.streamTimer = setTimeout(() => {
      this.streamTimer = null;
      this.flushStreaming();
    }, this.streamFlushDelayMs);
  }

  private flushStreaming(): void {
    if (this.disposed) return;
    // P1-④: same interaction-window suspension as flushDirty — the rebuild
    // is re-deferred while the user scrolls/types, dirty flags stay set.
    if (this.inInteractionWindow()) {
      this.scheduleStreamFlush();
      return;
    }
    const bh = bodyHeight();
    if (this.state.view.kind === "overview") {
      this.refreshOverview();
      return;
    }
    // P2: only the ACTIVE tab's live tail is rebuilt. Inactive tabs are not
    // visible — their deltas keep accumulating in state and their lines catch
    // up on tab switch (handleInput calls flushStreaming) or via the refetch
    // path (message_end / agent_end markDirty → flushDirty covers all tabs).
    // N concurrently streaming members no longer multiply the rebuild cost.
    const tab = this.state.activeTab;
    const started = Date.now();
    if (tab && (tab.live || tab.pendingCompletions.length > 0)) {
      const messages = this.lastMessages.get(tab.name) ?? [];
      let cache = this.bodyCaches.get(tab.name);
      if (!cache) {
        cache = createBodyBuildCache();
        this.bodyCaches.set(tab.name, cache);
      }
      const opts = {
        width: Math.max(20, this.lastWidth - 4),
        expanded: this.state.expanded,
        showThinking: this.state.showThinking,
        theme: this.inspectorTheme,
      };
      const buildMessages = this.getBuildMessages(
        tab.name,
        messages,
        tab.pendingCompletions,
        tab.live
      );
      const raw = buildBodyLinesIncremental(cache, buildMessages, opts);
      // Same dirty-flag protection as flushDirty: a markDirty that arrived
      // while we built must not be consumed by setTabLines — restore it so
      // the refetch path still runs.
      const pending = tab.dirty;
      // P2-①③: fit only the new tail, local-append into the stable array.
      const fitted = fitLinesIncremental(
        cache,
        raw,
        Math.max(20, this.lastWidth - 2)
      );
      this.state.setTabLines(tab.name, fitted.lines, bh, fitted.changed);
      if (pending) {
        tab.dirty = true;
        this.scheduleFlush();
      }
    }
    // P2: adapt the cadence to the measured rebuild cost (hysteresis band
    // inside nextStreamFlushDelay keeps it stable between adjustments).
    this.streamFlushDelayMs = nextStreamFlushDelay(
      this.streamFlushDelayMs,
      Date.now() - started,
      STREAM_FLUSH_MS,
      STREAM_FLUSH_MAX_MS
    );
    this.requestRenderSafe();
  }

  /**
   * P1 (global toggles): rebuild a stopped/crashed tab's display lines from
   * the last RPC-fetched history — zero RPC. A stopped/crashed member cannot
   * produce new messages, so `lastMessages` is the authoritative full set and
   * the local rebuild is always consistent with the current global e/t state
   * (the exact inconsistency globalizing the toggles would otherwise expose:
   * a stale collapsed render on a tab whose member is no longer fetchable).
   * Mirrors the flushStreaming build (incremental cache + streaming tail +
   * fixed-width contract) so toggles land identically on every tab.
   */
  private rebuildTabFromCache(tab: InspectorTab): void {
    const messages = this.lastMessages.get(tab.name) ?? [];
    let cache = this.bodyCaches.get(tab.name);
    if (!cache) {
      cache = createBodyBuildCache();
      this.bodyCaches.set(tab.name, cache);
    }
    const opts = {
      width: Math.max(20, this.lastWidth - 4),
      expanded: this.state.expanded,
      showThinking: this.state.showThinking,
      theme: this.inspectorTheme,
    };
    const buildMessages = this.getBuildMessages(
      tab.name,
      messages,
      tab.pendingCompletions,
      tab.live
    );
    const raw = buildBodyLinesIncremental(cache, buildMessages, opts);
    const fitted = fitLinesIncremental(
      cache,
      raw,
      Math.max(20, this.lastWidth - 2)
    );
    this.state.setTabLines(tab.name, fitted.lines, bodyHeight(), fitted.changed);
    this.requestRenderSafe();
  }

  /**
   * P1-④: chunked full rebuild. Slices of CHUNK_SIZE messages are appended
   * through the shared incremental builder (slice k covers messages
   * [0, k·CHUNK_SIZE), growing the per-tab cache), yielding to the event
   * loop between slices via setTimeout(0) — key events stay responsive
   * during huge rebuilds. The final slice covers the whole history and
   * returns lines byte-identical to a single synchronous full build; the
   * intermediate slices only advance the cache and never reach the UI
   * (setTabLines runs once, after the last slice). The tab stays in the
   * fetching set for the whole run, so re-entrant flushes are blocked.
   */
  private async buildBodyLinesChunked(
    cache: BodyBuildCache,
    messages: RpcMessage[],
    opts: BuildBodyOptions
  ): Promise<{ lines: string[]; added: string[]; tailLen: number; mode: "full" | "incremental" }> {
    const total = messages.length;
    for (let end = CHUNK_SIZE; end < total; end += CHUNK_SIZE) {
      // Grow the cache to messages[0..end) (first slice = full on a cold
      // cache, later slices = incremental appends — same builder). The
      // index bound avoids a per-slice array copy (S4).
      buildBodyLinesIncremental(cache, messages, opts, end);
      // Yield to the event loop so key events are not starved.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (this.disposed) return { lines: cache.lines, added: [], tailLen: 0, mode: "full" }; // overlay closed mid-build
    }
    // Final slice: whole history, streaming tail included.
    return buildBodyLinesIncremental(cache, messages, opts);
  }

  private scheduleStatsPoll(): void {
    if (this.disposed) return;
    this.statsTimer = setTimeout(async () => {
      this.statsTimer = null;
      await this.pollStats();
      this.scheduleStatsPoll();
    }, STATS_POLL_MS);
  }

  private async pollStats(): Promise<void> {
    if (this.disposed) return;
    this.syncMembers();
    const tabs = [...this.state.tabs];
    let next = 0;
    const worker = async () => {
      while (!this.disposed && next < tabs.length) {
        const tab = tabs[next++];
        const handle = this.deps.getHandle(tab.name);
        const opState = this.deps.memberOpsStates.get(tab.name);
        if (!handle || opState === "stopped" || opState === "crashed") continue;
        const current = () => !this.disposed && this.state.tabs.includes(tab)
          && this.deps.getMembers().some(m => m.name === tab.name)
          && this.deps.getHandle(tab.name) === handle
          && !["stopped", "crashed"].includes(this.deps.memberOpsStates.get(tab.name) ?? "");
        try {
          const response = await handle.sendCommandAndWait(
            { type: "get_session_stats" },
            (event) => event.type === "response" && event.command === "get_session_stats",
            RPC_TIMEOUT_MS
          );
          if (!current()) continue;
          const usage = response?.data?.contextUsage;
          if (response?.success === false || !usage || !(usage.percent === null || (typeof usage.percent === "number" && Number.isFinite(usage.percent)))) {
            tab.contextStale = true;
            continue;
          }
          tab.contextInfo = { percent: usage.percent, tokens: usage.tokens, contextWindow: usage.contextWindow };
          tab.contextStale = false;
        } catch {
          if (current()) tab.contextStale = true;
        }
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(4, tabs.length) }, () => worker()));
    if (this.disposed) return;
    this.syncMembers(); // Membership may change while stats RPCs are in flight.
    if (this.state.view.kind === "overview") this.refreshOverview();
    else this.requestRenderSafe();
  }

  private requestRenderSafe(interactive = false): void {
    if (this.disposed) return;
    // P1-④: background-triggered renders (flush completion, stats poll) are
    // suspended inside the interaction window — the user's own key-feedback
    // renders (interactive=true) always pass through.
    if (interactive || !this.inInteractionWindow()) {
      try {
        this.tui.requestRender();
      } catch {
        // TUI gone
      }
      return;
    }
    // P1-④/S2: a suspended background render is deferred, not dropped —
    // schedule a compensation render once the window closes (re-deferred
    // if the user keeps interacting).
    if (this.renderTimer) return; // one compensation render suffices
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      if (this.disposed) return;
      this.requestRenderSafe(); // re-check the window; re-defer if still open
    }, INTERACTION_GRACE_MS);
  }

  // ── Send logic ─────────────────────────────────────────

  /**
   * Send the input buffer to the active member.
   * Decision #2: plain text → prompt/follow_up; "/..." → sent raw (member-side
   * command parsing). Decision #5: non-slash messages are prefixed so the
   * Member can distinguish the source. Decision #6: busy members get
   * follow_up (Enter) or steer (Ctrl+Enter); crashed/stopped members reject
   * sends.
   */
  private sendInput(mode: "auto" | "steer"): void {
    const tab = this.state.activeTab;
    const text = this.state.inputBuffer.trim();
    if (!tab) {
      // 静默早退显式化（边界 D）：动态模式 0 成员时浮窗可打开但无成员可发。
      // 原实现纯 return 零提示——notice 必须配 render 才可见。
      this.state.notice = "✗ 无成员可发送";
      this.state.closeInput();
      this.requestRenderSafe(true);
      return;
    }
    if (!text) {
      // 静默路径显式化：空文本直接 close 会让用户觉得"没反应"（kitty 协议
      // 终端下打字进不去时恰会命中这里）——先提示再关闭。
      this.state.notice = "输入为空";
      this.state.closeInput();
      this.requestRenderSafe(true);
      return;
    }

    const isSlash = text.startsWith("/");
    const payload = isSlash ? text : `${USER_DIRECT_PREFIX}\n${text}`;

    // ── 休眠成员：先唤醒再发送（阶段 2，方案 §4.11 交互点 8）──
    // 不静默丢弃用户输入，也不让用户误以为已送达：明确提示正在唤醒。
    if (this.deps.isReleased?.(tab.name)) {
      this.state.notice = `⏳ 成员 "${tab.label}" 处于休眠，正在唤醒…`;
      this.state.closeInput();
      this.requestRenderSafe(true);
      void this.wakeAndSend(tab, payload, mode);
      return;
    }

    const opState = this.deps.memberOpsStates.get(tab.name);
    if (!this.deps.getHandle(tab.name) || opState === "stopped" || opState === "crashed") {
      this.state.notice = `✗ 成员 "${tab.label}" 未运行，无法发送`;
      this.state.closeInput();
      this.requestRenderSafe(true);
      return;
    }

    this.deliverInput(tab, payload, mode, opState);
    this.state.closeInput();
    // The member's subsequent activity events will mark the tab dirty
    this.requestRenderSafe(true);
  }

  /**
   * 唤醒后发送（浮窗直发到休眠成员）。唤醒失败给出可读原因；
   * 唤醒成功后按唤醒后的状态走同一条发送逻辑。
   */
  private async wakeAndSend(
    tab: InspectorTab,
    payload: string,
    mode: "auto" | "steer"
  ): Promise<void> {
    const ensureAwake = this.deps.ensureAwake;
    if (!ensureAwake) {
      this.state.notice = `✗ 成员 "${tab.label}" 处于休眠，当前未接线唤醒能力`;
      this.requestRenderSafe(true);
      return;
    }
    try {
      const outcome = await ensureAwake(tab.name);
      if (!outcome.ok) {
        this.state.notice = `✗ 唤醒失败：${outcome.message ?? outcome.reason ?? "未知原因"}`;
        this.requestRenderSafe(true);
        return;
      }
      this.deliverInput(
        tab,
        payload,
        mode,
        this.deps.memberOpsStates.get(tab.name)
      );
    } catch (err) {
      this.state.notice = `✗ 唤醒失败：${errorMessage(err)}`;
    }
    this.requestRenderSafe(true);
  }

  /**
   * 实际发送（输入框直发）。空闲成员发送前标记 working（与通道派发一致），
   * 失败回滚——否则释放扫描会把刚收到用户输入的成员当成空闲并立刻休眠。
   */
  private deliverInput(
    tab: InspectorTab,
    payload: string,
    mode: "auto" | "steer",
    opState: MemberOperationalState | undefined
  ): void {
    const handle = this.deps.getHandle(tab.name);
    if (!handle) {
      this.state.notice = `✗ 成员 "${tab.label}" 未运行，无法发送`;
      return;
    }
    const busy = opState === "working" || opState === "compacting";
    try {
      if (busy) {
        handle.sendCommand({
          type: mode === "steer" ? "steer" : "follow_up",
          message: payload,
        });
      } else {
        const previous = opState ?? "idle";
        this.deps.memberOpsStates.set(tab.name, "working");
        try {
          handle.sendCommand({ type: "prompt", message: payload });
        } catch (err) {
          // 只回滚自己写入的值：发送期间进程退出事件可能已写入真实状态。
          if (this.deps.memberOpsStates.get(tab.name) === "working") {
            this.deps.memberOpsStates.set(tab.name, previous);
          }
          throw err;
        }
      }
      this.state.notice =
        opState === "compacting"
          ? `✓ 已排队给 "${tab.label}"（压缩中，将在完成后消化）`
          : busy
          ? mode === "steer"
            ? `✓ 已 steer 给 "${tab.label}"（立即转向）`
            : `✓ 已排队给 "${tab.label}"（follow_up）`
          : `✓ 已发送给 "${tab.label}"`;
    } catch (err) {
      this.state.notice = `✗ 发送失败：${errorMessage(err)}`;
    }
  }

  /** Send a control command (abort / compact) to the active member. */
  private sendControl(type: "abort" | "compact"): void {
    const tab = this.state.activeTab;
    if (!tab) return;
    // 休眠成员没有可中断/压缩的回合：no-op + 明确提示（方案 §4.11 交互点 9）。
    if (this.deps.isReleased?.(tab.name)) {
      this.state.notice = `成员 "${tab.label}" 处于休眠（进程已释放），无需执行 ${type}；派发任务会自动唤醒`;
      this.requestRenderSafe(true);
      return;
    }
    const opState = this.deps.memberOpsStates.get(tab.name);
    const handle = this.deps.getHandle(tab.name);
    if (!handle || opState === "stopped" || opState === "crashed") {
      this.state.notice = `✗ 成员 "${tab.label}" 未运行，无法执行 ${type}`;
      this.requestRenderSafe(true);
      return;
    }
    try {
      handle.sendCommand({ type });
      this.state.notice = `✓ 已向 "${tab.label}" 发送 ${type}`;
    } catch (err) {
      this.state.notice = `✗ ${type} 失败：${errorMessage(err)}`;
    }
    this.requestRenderSafe(true);
  }

  /**
   * Abort ALL members that are currently executing (working / compacting).
   * Idle / stopped / crashed members are skipped.
   */
  private sendAbortAll(): void {
    const targets = this.state.tabs.filter((tab) => {
      const opState = this.deps.memberOpsStates.get(tab.name);
      const handle = this.deps.getHandle(tab.name);
      return !!handle && (opState === "working" || opState === "compacting");
    });

    if (targets.length === 0) {
      this.state.notice = "✗ 没有正在执行的成员可中断";
      this.requestRenderSafe(true);
      return;
    }

    let failed = 0;
    for (const tab of targets) {
      const handle = this.deps.getHandle(tab.name)!;
      try {
        handle.sendCommand({ type: "abort" });
      } catch {
        failed++;
      }
    }
    const labels = targets.map((t) => `"${t.label}"`).join("、");
    this.state.notice =
      failed === 0
        ? `✓ 已中断 ${targets.length} 个成员：${labels}`
        : `✓ 已中断 ${targets.length - failed}/${targets.length} 个成员：${labels}`;
    this.requestRenderSafe(true);
  }

  // ── Input handling ─────────────────────────────────────

  handleInput(data: string): void {
    this.syncMembers(); // A removed member must not remain a send/control target.
    const bh = bodyHeight();
    // P1-④: browsing (scrolling) and typing open the interaction window —
    // their flushes/renders are suspended so rebuilds never fight the user
    // mid-scroll or mid-typing. Deliberate view switches (e/t, tab change)
    // and control commands do NOT open the window: their refresh is the
    // user's explicit intent and must run immediately.
    if (this.state.inputOpen || isScrollKey(data)) {
      this.lastInteractionAt = Date.now();
    }

    // ── Input mode ──
    if (this.state.inputOpen) {
      if (matchesKey(data, Key.escape)) {
        this.state.closeInput();
      } else if (
        matchesKey(data, "ctrl+enter") ||
        matchesKey(data, "alt+enter")
      ) {
        // 双绑定（场景 L）：ctrl+enter 依赖终端协议（kitty CSI-u /
        // modifyOtherKeys），legacy 终端两者同字节（\r）不可区分——alt+enter
        // 提供协议无关的 steer 路径。steer 分支必须先于 enter 分支。
        this.sendInput("steer");
        return; // sendInput already renders
      } else if (matchesKey(data, Key.enter) || data === "\n") {
        // `\n` 兜底：kitty 协议激活后 pi-tui 不再将 `\n` 识别为 enter（被当作
        // shift+enter 映射），LF 编码混合终端下会吞键——字面单字节兜底放行。
        // 非 kitty 下 matchesKey 已覆盖，此处幂等。
        // ⚠ 必须位于任何未来 ctrl+j 分支之后（legacy 终端 ctrl+j 即 \n）。
        this.sendInput("auto");
        return;
      } else if (matchesKey(data, Key.backspace)) {
        this.state.backspaceInput();
      } else if (matchesKey(data, Key.left)) {
        // ←→ 在输入模式内按可见字符移动光标（阶段 2）；分支位于退格之后、
        // 字符兜底之前，不触碰解码路径；导航模式的 ←→ 切换成员不变。
        this.state.moveInputCursor(-1);
      } else if (matchesKey(data, Key.right)) {
        this.state.moveInputCursor(1);
      } else if (matchesKey(data, Key.home)) {
        // Home/End 一步到首/尾（阶段 1）：置于 ←/→ 之后、清空/字符兜底
        // 之前；仅输入模式生效——导航模式 End 跳底部（下方分支）不受影响，
        // 修饰组合（Shift/Alt/Ctrl+Home/End）不匹配普通键、保持无操作。
        this.state.moveInputCursorTo("start");
      } else if (matchesKey(data, Key.end)) {
        this.state.moveInputCursorTo("end");
      } else if (matchesKey(data, "ctrl+u")) {
        this.state.clearInput();
      } else if (matchesKey(data, "ctrl+a")) {
        this.state.closeInput();
        this.sendControl("abort");
        return;
      } else if (matchesKey(data, "ctrl+b") || matchesKey(data, "ctrl+shift+a")) {
        this.state.closeInput();
        this.sendAbortAll();
        return;
      } else if (matchesKey(data, "ctrl+o")) {
        this.state.closeInput();
        this.sendControl("compact");
        return;
      } else {
        // ⚠ 不得拦截 modifyOtherKeys `CSI 27;m;72/70~` 键形：level 2 对可打印
        // 键按结果字符编码（`27;2;72~` = Shift+H），它们不是 Home/End——曾把
        // 72/70 误映射为 Home/End 拦截，导致 Shift+H/F 在主输入路径丢字符。
        // 该键形必须继续走下方 decodePrintableKey 既有路径（plain/shift → 'H'/'F'；
        // alt/ctrl 由 decoder 既有逻辑拒绝）。
        // CSI-u 解码（场景 K 主线）：kitty 键盘协议 flag 1（disambiguate）激活后
        // 所有按键均编码为 CSI-u（按 a → \x1b[97u），不解码则文字永远进不去。
        // decodePrintableKey 仅接受纯字符/Shift 字符：ctrl/alt 修饰序列返回
        // undefined（不劫持上方的 ctrl+enter/enter 匹配——分支顺序双保险），
        // legacy 原字符也返回 undefined（走下方兜底，零影响）。
        const printable = decodePrintableKey(data);
        if (printable !== undefined) {
          this.state.insertInput(printable); // kitty CSI-u / modifyOtherKeys 字符 → 解码后插入
        } else if (data.length >= 1 && !isControlSequence(data)) {
          this.state.insertInput(data); // legacy 原字符兜底（零影响）
        }
      }
      this.requestRenderSafe(true);
      return;
    }

    // ── Navigation mode ──
    if (matchesKey(data, Key.escape)) {
      this.close();
      return;
    }
    if (this.state.view.kind === "overview" && !matchesKey(data, Key.left) && !matchesKey(data, Key.right)) {
      const capacity = Math.max(1, this.overviewCapacity());
      if (matchesKey(data, Key.up)) this.state.moveOverviewSelection(-1, capacity);
      else if (matchesKey(data, Key.down)) this.state.moveOverviewSelection(1, capacity);
      else if (matchesKey(data, Key.pageUp)) this.state.moveOverviewSelection(-capacity, capacity);
      else if (matchesKey(data, Key.pageDown)) this.state.moveOverviewSelection(capacity, capacity);
      else if (matchesKey(data, Key.home)) this.state.moveOverviewSelection(-this.state.tabs.length, capacity);
      else if (matchesKey(data, Key.end)) this.state.moveOverviewSelection(this.state.tabs.length, capacity);
      else if (matchesKey(data, Key.enter) || data === "\n") {
        this.state.openMember();
        this.lastInteractionAt = 0;
        this.flushStreaming();
        this.scheduleFlush(0);
        this.syncTimelineTimer(); // leaving the overview stops the tick
      } else if (matchesKey(data, "ctrl+b") || matchesKey(data, "ctrl+shift+a")) {
        this.sendAbortAll();
        return;
      } else if (matchesKey(data, "?") || decodeCommandChar(data) === "?") {
        // Legacy terminals send "?" literally; kitty CSI-u may send the base key
        // with Shift (`CSI 47;2u`) and xterm modifyOtherKeys the result codepoint
        // (`CSI 27;2;63~`) — all three must toggle the legend (decision #14).
        this.showLegend = !this.showLegend;
        this.requestRenderSafe(true);
        return;
      } else if (matchesKey(data, "i") || matchesKey(data, "ctrl+a") || matchesKey(data, "ctrl+o")) {
        this.state.notice = "进入成员会话后操作或发送消息";
        this.requestRenderSafe(true);
        return;
      } else return; // e/t belong only to conversation pages
      this.state.notice = null;
      this.requestRenderSafe(true);
      return;
    }
    if (matchesKey(data, Key.left)) {
      this.lastInteractionAt = 0;
      this.state.switchTab(-1);
      this.syncTimelineTimer();
      // P2: inactive tabs skip streaming rebuilds — catch up the newly
      // active tab's live tail immediately (O(Δ) via the wrap cache).
      this.flushStreaming();
      // P3-③: switchTab 时补刷——新活跃 tab 若 dirty（含非活跃期积压的
      // markDirty）则急切 refetch；只刷它，不并行齐发。
      this.scheduleFlush();
    } else if (matchesKey(data, Key.right)) {
      this.lastInteractionAt = 0;
      this.state.switchTab(1);
      this.syncTimelineTimer();
      this.flushStreaming();
      this.scheduleFlush();
    } else if (matchesKey(data, Key.up)) {
      this.state.scrollBy(-3, bh);
    } else if (matchesKey(data, Key.down)) {
      this.state.scrollBy(3, bh);
    } else if (matchesKey(data, Key.pageUp)) {
      this.state.scrollBy(-(bh - 1), bh);
    } else if (matchesKey(data, Key.pageDown)) {
      this.state.scrollBy(bh - 1, bh);
    } else if (matchesKey(data, Key.end)) {
      this.state.scrollToEnd(bh);
    } else if (matchesKey(data, "i") || matchesKey(data, Key.enter)) {
      this.state.openInput();
    } else if (matchesKey(data, "e")) {
      // P3-②: 捕获切换前的 dirty（未落地消息信号）——toggle 本身会把所有
      // tab 置 dirty，本地重建会消费它；只有「切换前已 dirty」才需要补刷。
      const preDirty = new Set(
        this.state.tabs.filter((t) => t.dirty).map((t) => t.name)
      );
      this.state.toggleExpand();
      // P1-④/S1: the expand intent is explicit — clear the interaction
      // window so the refresh runs immediately, even mid-scroll.
      this.lastInteractionAt = 0;
      // P3-①: 本地重建零 RPC（全 tab，含 running）；dirty 补刷见 rebuildAllTabsFromCache
      this.rebuildAllTabsFromCache(preDirty);
    } else if (matchesKey(data, "t")) {
      const preDirty = new Set(
        this.state.tabs.filter((t) => t.dirty).map((t) => t.name)
      );
      this.state.toggleThinking();
      this.lastInteractionAt = 0;
      // P3-①: 本地重建零 RPC（全 tab，含 running）
      this.rebuildAllTabsFromCache(preDirty);
    } else if (matchesKey(data, "ctrl+a")) {
      this.sendControl("abort");
      return;
    } else if (matchesKey(data, "ctrl+b") || matchesKey(data, "ctrl+shift+a")) {
      this.sendAbortAll();
      return;
    } else if (matchesKey(data, "ctrl+o")) {
      this.sendControl("compact");
      return;
    }
    this.state.notice = null; // any other key clears the transient notice
    this.requestRenderSafe(true);
  }

  // ── Rendering ──────────────────────────────────────────

  private lastWidth = 80;

  private get inspectorTheme(): InspectorTheme {
    const t = this.theme;
    return {
      fg: (color: string, text: string) => {
        try {
          return t?.fg ? t.fg(color, text) : text;
        } catch {
          return text;
        }
      },
      bold: (text: string) => {
        try {
          return t?.bold ? t.bold(text) : text;
        } catch {
          return text;
        }
      },
    };
  }

  /**
   * Palette wrapper for the timeline. Both members fail open: a custom theme may
   * lack a token (`getFgAnsi` throws) and pi's render loop has no boundary guard,
   * so a throw here would kill the process instead of degrading to no colour.
   * `"none"` when the theme does not report a colour mode (tests, dumb terminals).
   */
  private get inspectorPalette(): PaletteSource {
    const t = this.theme;
    let mode: PaletteSource["mode"] = "none";
    try {
      const reported = t?.getColorMode?.();
      if (reported === "truecolor" || reported === "256color") mode = reported;
    } catch {
      /* unknown mode → no colour */
    }
    return {
      mode,
      ansi: (token: string) => {
        try {
          const value = t?.getFgAnsi?.(token);
          return typeof value === "string" && value.length > 0 ? value : undefined;
        } catch {
          return undefined;
        }
      },
    };
  }

  render(width: number): string[] {
    // P1-①: detect terminal width changes. The build-time fixed-width contract
    // ties line widths to the last render width — after a resize the cached
    // lines are padded for the old width, so trigger a rebuild.
    if (width !== this.lastWidth) {
      this.lastWidth = width;
      for (const tab of this.state.tabs) tab.dirty = true;
      this.scheduleFlush();
    } else {
      this.lastWidth = width;
    }
    this.syncMembers();
    const theme = this.inspectorTheme;
    const inner = Math.max(0, width - 2);
    this.lastInnerWidth = inner;
    const bh = bodyHeight();
    const tab = this.state.activeTab;
    const overview = this.state.view.kind === "overview";
    const contentWidth = Math.max(0, inner - 2);
    const fit = (text: string, cols: number) => padVisible(truncateLine(text, cols), cols);

    const border = (s: string) => {
      try {
        return this.theme?.fg ? this.theme.fg("borderMuted", s) : s;
      } catch {
        return s;
      }
    };

    // ── Top border with title ──
    // Total width must equal inner+2 like every other frame line
    // (╭─ = 2 cols, ╮ = 1 col → fill = inner - 1 - titleWidth).
    // A wider line gets truncated/wrapped by the overlay, which drops the
    // rounded corner and pushes the bottom border out of view.
    const title = truncateLine(" Member Inspector ", Math.max(0, inner - 1));
    const topFill = repeat("─", Math.max(0, inner - 1 - visibleWidth(title)));
    const top = inner === 0 ? border("╭╮") : border("╭─") + theme.fg("accent", theme.bold?.(title) ?? title) + border(topFill + "╮");
    const frame = (line: string) => border("│") + fit(line, inner) + border("│");
    const hintFrame = (line: string) => frame(inner >= 2 ? " " + fit(line, contentWidth) + " " : line);

    // ── Header: the overview is a real page, never a pseudo member ──
    const header = hintFrame(buildInspectorHeader(this.state.tabs, this.state.view, this.state.selectedName, contentWidth, theme));

    // ── Separator ──
    const sep = border("├" + repeat("─", inner) + "┤");

    // ── Body: visible slice of the active tab's lines ──
    // P1-①: emit VERBATIM. Lines were fixed-widthed at build time
    // (fitLinesToWidth) so the right border stays aligned; no truncateLine /
    // padVisible here — the scroll hot path does ZERO width computation.
    const body: string[] = [];
    const overviewNow = Date.now();
    const overviewView = overview ? this.timelineView() : undefined;
    const overviewRows = overview ? this.overviewRows(this.overviewCapacity()) : [];
    const overviewWindow = overview && overviewView
      ? timelineWindow(overviewRows, bh, inner, overviewNow, overviewView)
      : undefined;
    if (overview && overviewView) {
      body.push(...buildTimelineLines(
        overviewRows, this.state.selectedName, this.state.overviewOffset, bh, inner,
        overviewNow, theme, overviewView,
      ));
      // Seed the display signature once so the first background refresh does not
      // repaint a frame that was just drawn (subsequent refreshes compare against it).
      if (this.lastOverviewSignature === null)
        this.lastOverviewSignature = timelineSignature(overviewRows, bh, inner, overviewNow, overviewView);
    } else if (tab) {
      const visible = tab.lines.slice(tab.scrollOffset, tab.scrollOffset + bh);
      // A resize may precede the deferred rebuild. Clip just the visible
      // stale-width slice; steady-state scrolling still emits cached lines
      // verbatim with zero per-line width work.
      const fittedWidth = this.bodyCaches.get(tab.name)?.fitWidth;
      const staleWidth = fittedWidth !== undefined && fittedWidth !== inner;
      body.push(...(width < 24 || staleWidth ? visible.map(line => fit(line, inner)) : visible));
    }
    while (body.length < bh) body.push(repeat(" ", inner));
    const bodyLines = body.map((l) => border("│") + l + border("│"));

    // Two footer lines only: notices replace navigation hints, never disappear
    // with the removed status summary. Reserve the new-below hint FIRST.
    const navHints = overview
      ? "←→ 切页  ↑↓ 选择成员  Enter 查看会话  ? 颜色  Esc 关闭"
      : buildNavHints(this.state.expanded, this.state.showThinking);
    const newBelow = tab?.newBelow ? "  ↓ 有更新" : "";
    const navigation = this.state.notice ?? navHints;
    const feedback = truncateLine(navigation, Math.max(0, contentWidth - visibleWidth(newBelow))) + newBelow;

    // ── Footer line 1: navigation/notice, or the input box ──
    let footer2: string;
    if (this.state.inputOpen) {
      // 阶段 2：`> ` + 光标前文字 + ▌ + 光标后文字，长输入横向窗口保证光标
      // 可见；输出宽度精确等于 inner-4，外层兜底截断/补齐不介入（既有缺陷
      // 修复：旧的宽度预算多 1 列，长输入时兜底省略号会顶掉 ▌）。
      // 阶段 3：光标字形前插入 pi-tui 的 CURSOR_MARKER（零宽 APC）——TUI 渲染
      // 时提取并剥除，把硬件光标移到该列，使输入法候选框锚定真实光标位置；
      // 块状 ▌ 保留，标记仅输入框打开时发射。
      footer2 =
        theme.fg("accent", "✎ ") +
        buildInputBoxLine(this.state.inputBuffer, this.state.inputCursor, Math.max(0, inner - 4), CURSOR_MARKER);
    } else {
      footer2 = feedback;
    }
    const footer2Line = hintFrame(footer2);

    // ── Footer line 2: action key hints, or input-mode hints ──
    // `?` swaps this line for the colour legend in place (no extra row, no height
    // change). A frozen window prefixes why the right edge is not "now".
    const frozenNotice = overviewWindow
      ? buildFrozenNotice(overviewWindow, overviewNow)
      : "";
    const interruptHint = frozenNotice ? `${frozenNotice} · ctrl+b 全部中断` : "ctrl+b 全部中断";
    const overviewHint = this.showLegend
      ? buildColorLegend(contentWidth, this.inspectorPalette)
      : interruptHint;
    const footer3 = this.state.inputOpen ? (this.state.notice || newBelow ? feedback : INPUT_HINTS) : overview
      ? overviewHint
      : KEY_HINTS_ACTION;
    const footer3Line = hintFrame(footer3);

    // ── Bottom border ──
    const bottom = border("╰" + repeat("─", inner) + "╯");

    const height = overlayHeight();
    if (width < 2) return Array.from({ length: height }, (_, index) => fit(index === height - 1 ? "Esc" : "", Math.max(0, width)));
    // The headerless overview and conversation both need at least one body row.
    const minimumBodyHeight = 1;
    if (height < CHROME_LINES + minimumBodyHeight) {
      if (height === 0) return [];
      if (height === 1) return [hintFrame("Esc 关闭")];
      if (height === 2) return [hintFrame("Esc 关闭"), bottom];
      const compact = [top];
      const slots = height - 2;
      if (slots > 1) compact.push(overview
        ? frame(buildTimelineLines(
            this.overviewRows(1), this.state.selectedName, this.state.overviewOffset, 1, inner,
            Date.now(), theme, this.timelineView(),
          )[0] ?? "总览")
        : frame(tab?.lines[tab.scrollOffset] ?? ""));
      while (compact.length < height - 2) compact.push(frame(""));
      if (slots > 0) compact.push(hintFrame("Esc 关闭" + (this.state.notice ? "  " + this.state.notice : "")));
      return [...compact, bottom];
    }
    this.syncTimelineTimer();
    return [top, header, sep, ...bodyLines, sep, footer2Line, footer3Line, bottom];
  }
}

// ── Small render helpers ───────────────────────────────────

function padVisible(text: string, width: number): string {
  const vw = visibleWidth(text);
  return vw >= width ? text : text + repeat(" ", width - vw);
}

/** Heuristic: printable input is 1+ chars that doesn't start with ESC. */
function isControlSequence(data: string): boolean {
  return data.startsWith("\x1b") || data.charCodeAt(0) < 32;
}

/** P1-④: scrolling keys open the interaction window (browsing intent). */
function isScrollKey(data: string): boolean {
  return (
    matchesKey(data, Key.up) ||
    matchesKey(data, Key.down) ||
    matchesKey(data, Key.pageUp) ||
    matchesKey(data, Key.pageDown) ||
    matchesKey(data, Key.end)
  );
}
