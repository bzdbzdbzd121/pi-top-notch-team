import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { TeamContext, MemberOperationalState } from "../session/context";
import type { TeamMember } from "../team/definition";
import { UNNAMED_TEAM_DISPLAY, TEAM_NAME_MAX_WIDTH, isSyntheticTeamName } from "../team/team-name";
import type { ActivityTracker } from "../channel/activity-tracker";
import { nextStreamFlushDelay } from "./member-inspector-state";

// ── Types ─────────────────────────────────────────────────

export interface MemberContextInfo {
  // percent can be null: pi 上游 getContextUsage() 在压缩完成后返回 percent:null
  // （合法「未知」，见 auto-compact.ts queryStats 注释）——显示层渲染 "?"，
  // 不得 Math.round(null)===0 显示误导性 "0%"。
  percent: number | null;
  tokens: number | null;
  contextWindow: number;
}

// ── Helpers ───────────────────────────────────────────────

type WidgetTheme = { fg: (...args: any[]) => string };

interface StatusSegment {
  icon: string;
  label: string;
  extra: string;
  color: string | null;
}

/** Names must never introduce physical lines or tab-dependent widths. */
function singleLine(text: string): string {
  return text.replace(/[\r\n\t]/g, " ");
}

/** Layout is width-driven, including resize-only renders (no RPC or timers). */
function renderStatusLine(
  originMarker: string,
  teamName: string,
  segments: StatusSegment[],
  width: number,
  theme: WidgetTheme,
): string[] {
  width = Math.max(0, Math.floor(width));
  if (width === 0) return [""];
  // Title budget shared by both layouts: the status bar caps the team name at
  // min(20, width / 4) columns — TEAM_NAME_MAX_WIDTH is that same 20, so an
  // accepted name is never necessarily truncated.
  const titlePrefix = `${originMarker} ${truncateToWidth(singleLine(teamName), Math.min(TEAM_NAME_MAX_WIDTH, Math.floor(width / 4)), "…")}`;
  if (segments.length === 0) {
    // Design phase (no members yet): show the team name too, so a rename is
    // visible before the first start_member.
    return [theme.fg("muted", truncateToWidth(`${titlePrefix} │ 设计阶段 · 设计团队中`, width, "…"))];
  }

  const rawSegment = (s: StatusSegment, labelWidth = 12) =>
    `${s.icon} ${truncateToWidth(s.label, labelWidth, "…")}${s.extra}`;
  const styleSegment = (s: StatusSegment, raw: string) => s.color ? theme.fg(s.color, raw) : raw;
  const entries = segments.map(s => rawSegment(s));
  const suffix = (hidden: number) => hidden > 0 ? `  … 另${hidden}人` : "";
  let prefix = titlePrefix;
  // On very narrow terminals, member identity/status take priority over title.
  const firstMinimum = rawSegment(segments[0], Math.min(4, visibleWidth(segments[0].label)));
  if (visibleWidth(prefix) + 3 + visibleWidth(firstMinimum + suffix(segments.length - 1)) > width) {
    prefix = "";
  }

  const prefixRaw = prefix ? `${prefix} │ ` : "";
  const prefixStyled = prefix ? theme.fg("muted", prefixRaw) : "";
  // Check the all-visible case first: the overflow marker itself needs space.
  if (visibleWidth(prefixRaw + entries.join("  ")) <= width) {
    return [prefixStyled + entries.map((raw, i) => styleSegment(segments[i], raw)).join("  ")];
  }

  const shown: string[] = [];
  let used = visibleWidth(prefixRaw);
  for (let i = 0; i < entries.length; i++) {
    const gap = i > 0 ? 2 : 0;
    const tailWidth = visibleWidth(suffix(entries.length - i - 1));
    let raw = entries[i];
    if (used + gap + visibleWidth(raw) + tailWidth > width) {
      if (i > 0) break; // Whole entries only; never skip a higher-priority member.
      const s = segments[i];
      const labelBudget = width - used - tailWidth - visibleWidth(`${s.icon} ${s.extra}`);
      if (labelBudget < 1) break;
      raw = rawSegment(s, labelBudget);
    }
    shown.push(styleSegment(segments[i], raw));
    used += gap + visibleWidth(raw);
  }
  if (shown.length === 0) {
    // Extreme widths cannot fit even an icon/name and overflow count together.
    return [theme.fg("muted", truncateToWidth(`… 另${segments.length}人`, width, "…"))];
  }
  return [prefixStyled + shown.join("  ") + theme.fg("dim", suffix(entries.length - shown.length))];
}

// ── Widget Factory ────────────────────────────────────────

export interface TeamStatusWidget {
  /** Install the widget. Call once when session starts. */
  install(ui: { setWidget: (key: string, content: any) => void }, theme: { fg: (...args: any[]) => string }): void;
  /** Uninstall the widget. Call when session ends. */
  uninstall(): void;
  /** Manually refresh display (render-side gate applies: unchanged → no setWidget). */
  refresh(): void;
  /**
   * Event-driven live-refresh entry (N1 scheduling side): called by the
   * onMemberActivity multi-cast AFTER the activity tracker consumed the event.
   * Computes the member's display signature (logical state + phase — v2:
   * duration/toolName are gone from the display, so the signature is just
   * `logical|phase`); unchanged signature → no render scheduling.
   */
  onMemberEvent(memberName: string, event: any): void;
}

/** Poll interval when all members are idle (30s). */
const IDLE_POLL_INTERVAL = 30_000;
/** Poll interval when at least one member is working (15s — reduced from 5s). */
const ACTIVE_POLL_INTERVAL = 15_000;

/** Live-refresh merge window (100–150ms per design; ~8 renders/s worst case). */
const LIVE_REFRESH_WINDOW_MS = 120;
/** Adaptive backoff cap (dense streams drop the cadence toward ~1/s). */
const LIVE_REFRESH_MAX_WINDOW_MS = 1000;

export function createTeamStatusWidget(options: {
  /**
   * Dynamic getter for the team name — called exactly once per refresh, and the
   * resolved value feeds BOTH the render dedup key and the rendered title (a
   * rename therefore surfaces after exactly one setWidget). The synthetic
   * `_dynamic_<ts>` fallback renders as UNNAMED_TEAM_DISPLAY; the real name
   * stays authoritative for /team status and /team resume.
   */
  getTeamName: () => string;
  /** Dynamic getter for members — called on each refresh so dynamically added members appear. */
  getMembers: () => TeamMember[];
  teamCtx: TeamContext;
  memberOpsStates: Map<string, MemberOperationalState>;
  /**
   * Fine-grained activity display layer (phase 1). Fed by the onMemberActivity
   * multi-cast; the widget only reads it (getActivity → derivePhase is lazy,
   * so staleness is judged at render time — D3).
   */
  activityTracker: ActivityTracker;
  /**
   * Session origin marker (ADR-0003): "agent" sessions show 🤖, user sessions 👤
   * in the title so the user can always tell how the session was started.
   * Defaults to "user".
   */
  origin?: "user" | "agent";
  /**
   * 休眠成员判定（阶段 2 验收 10）：休眠是「插件为省内存临时退下、派发自动唤醒」，
   * 与用户主动停止不同 —— 图标 💤、不查询已死进程、不显示旧的上下文百分比。
   * Absent = 全部按旧渲染（stopped 显示 ⏹️）。
   */
  isReleased?: (name: string) => boolean;
}): TeamStatusWidget {
  const {
    getTeamName,
    getMembers,
    teamCtx,
    memberOpsStates,
    activityTracker,
    origin = "user",
    isReleased,
  } = options;
  const originMarker = origin === "agent" ? "🤖" : "👤";
  const contextUsageMap = new Map<string, MemberContextInfo | null>();

  let pollingTimer: ReturnType<typeof setTimeout> | null = null;
  let liveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let liveRefreshPending = false;
  let liveRefreshWindowMs = LIVE_REFRESH_WINDOW_MS;
  let lastBuildMs = 0;
  let currentUi: { setWidget: (key: string, content: any) => void } | null = null;
  let currentTheme: { fg: (...args: any[]) => string } | null = null;

  /** N1 scheduling side: per-member display signatures (last rendered decision). */
  const lastSignatures = new Map<string, string>();
  /**
   * N1 render side: fingerprint of the last setWidget. Keyed on the STYLED
   * lines (raw text + ANSI colors) — a raw-only comparison is color-blind:
   * working fallback (default color) and tool-calling (warning) produce
   * IDENTICAL raw lines but visually different output (B1). v2 note: with
   * pairs (working 💭 default vs thinking 💭 accent) render IDENTICAL raw
   * lines — the styled comparison is exactly why the gate stays color-aware.
   */
  let lastRenderKey: string | null = null;

  // ── Build a display snapshot; lay it out at render(width) time ──
  function buildDisplay(theme: WidgetTheme, teamName: string) {
    // Stable O(N) priority buckets: crashed → working/compacting → idle/stopped.
    // Stream phases never reorder peers within a bucket.
    const buckets: TeamMember[][] = [[], [], []];
    for (const m of getMembers()) {
      const state = memberOpsStates.get(m.name) ?? "stopped";
      buckets[state === "crashed" ? 0 : state === "working" || state === "compacting" ? 1 : 2].push(m);
    }
    const segments: StatusSegment[] = [];

    for (const m of buckets.flat()) {
      const logicalState = memberOpsStates.get(m.name) ?? "stopped";
      // 显示回调 fail-open：一个抛错的依赖不能把整帧渲染干掉（TUI 崩溃）。
      let released = false;
      try {
        released = isReleased?.(m.name) === true;
      } catch {
        released = false;
      }
      const info = contextUsageMap.get(m.name);
      const label = singleLine(m.label ?? m.name);

      // Render priority: compacting > crashed/stopped > fine-grained phase >
      // working fallback > idle. Process-level states (memberOpsStates) are the
      // authority for compacting/crashed/stopped (D10/D12 — the tracker never
      // sees compaction events, and process death is the logical layer's job).
      let icon: string;
      let color: string | null = null; // null = default (working fallback)
      let extraRaw = "";

      if (logicalState === "compacting") {
        icon = "🗜️";
        color = "accent";
      } else if (released) {
        // 休眠：与 stopped 一样不查 stats、不显示百分比，但图标必须区分
        // （用户主动停的 ⏹️ vs 插件临时退下的 💤）。
        icon = "💤";
        color = "muted";
        extraRaw = " —";
      } else if (logicalState === "crashed") {
        icon = "💥";
        color = "muted";
        extraRaw = " —";
      } else if (logicalState === "stopped") {
        icon = "⏹️";
        color = "muted";
        extraRaw = " —";
      } else {
        const activity = activityTracker.getActivity(m.name);
        if (!activity || activity.phase === "idle") {
          if (logicalState === "working") {
            // Working but no fine-grained data yet (the dispatch → agent_start
            // window) — honest 💭 fallback (default color), never a false ✅ idle.
            icon = "💭";
          } else {
            icon = "✅";
            color = "muted";
          }
        } else {
          switch (activity.phase) {
            case "thinking":
              icon = "💭";
              color = "accent";
              break;
            case "tool-calling":
              // Tool argument generation (ms-scale) — same visual as executing
              // (🔧 warning): the phases stay structurally distinct, the
              // display intentionally does not distinguish them (v2).
              icon = "🔧";
              color = "warning";
              break;
            case "executing":
              // v2: executing uses 🔧 (same icon+color as tool-calling —靠阶段语义区分).
              icon = "🔧";
              color = "warning";
              break;
            case "output":
              // v2.2: output uses ✏️ (U+270F+U+FE0F).
              icon = "✏️";
              color = "success";
              break;
            default:
              // working — honest gap fallback (💭, default color; thinking is
              // the SAME icon in accent — the color is the discriminator).
              icon = "💭";
              break;
          }
        }
      }

      // Context percentage: shown in every running state (idle included);
      // stopped/crashed keep the " —" placeholder instead. percent:null is a
      // LEGAL post-compaction "unknown" (上游 getContextUsage 契约)——渲染
      // "?"，不得 Math.round(null)===0 显示误导性 "0%"（问题二 Phase 2）。
      if (!released && info != null && logicalState !== "stopped" && logicalState !== "crashed") {
        extraRaw += info.percent === null ? " ?" : ` ${Math.round(info.percent)}%`;
      }

      segments.push({ icon, label, extra: extraRaw, color });
    }

    return {
      // The resolved title is part of the render key (a name change must show
      // up after exactly one refresh; identical names must not re-render).
      teamName,
      // Include every member, even currently hidden ones: a later resize can
      // reveal them without another event. Keep the N1 gate color-aware (B1).
      styled: segments.map(s => {
        const raw = `${s.icon} ${s.label}${s.extra}`;
        return s.color ? theme.fg(s.color, raw) : raw;
      }),
      render: (width: number, renderTheme: WidgetTheme) =>
        renderStatusLine(originMarker, teamName, segments, width, renderTheme),
    };
  }

  /** Read the name once per refresh; the synthetic fallback renders as the placeholder. */
  function resolvedTeamName(): string {
    const raw = singleLine(getTeamName());
    return raw && !isSyntheticTeamName(raw) ? raw : UNNAMED_TEAM_DISPLAY;
  }

  // ── Refresh widget display (N1 render-side gate) ───────
  function refresh(): void {
    if (!currentUi || !currentTheme) return;
    // Single read per refresh: the key and the rendered title never disagree
    // (a twice-read getter could dedup against a newer name than it renders).
    const teamName = resolvedTeamName();
    const t0 = performance.now();
    const display = buildDisplay(currentTheme, teamName);
    lastBuildMs = performance.now() - t0;
    // N1 render side: compare the STYLED lines (raw text + colors) with the
    // last output — unchanged content skips setWidget entirely (setWidget is
    // a full component rebuild + unconditional requestRender upstream, the
    // single largest cost item of this feature). Styled embeds raw text, so a
    // single comparison covers both content and color changes — raw-only
    // comparison has a color blind spot (B1): same-icon different-color pairs
    // render identical raw lines — pre-v2: working 🔧 vs tool-calling 🔧;
    // v2.2: working 💭 default vs thinking 💭 accent. The styled comparison
    // captures both the color-only transitions and dedups the same-icon
    // same-color pair (tool-calling ↔ executing, both 🔧 warning).
    const renderKey = [display.teamName, ...display.styled].join("\n");
    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;
    try {
      currentUi.setWidget("team-status", (_tui: unknown, theme: WidgetTheme) => ({
        render: (width: number) => display.render(width, theme),
        // No styled layout cache: resize and theme invalidation reflow locally.
        invalidate() {},
      }));
    } catch {
      // UI may be gone
    }
  }

  // ── Live refresh scheduling (N1 scheduling side) ───────
  /**
   * Per-member display signature: everything that changes what the member's
   * segment looks like. v2: duration and toolName are gone from the display,
   * so the signature is exactly `logical|phase` — same-phase deltas (and the
   * tool-calling ↔ executing pair, whose styled output is identical) never
   * schedule a render.
   */
  function memberSignature(memberName: string): string {
    const logical = memberOpsStates.get(memberName) ?? "stopped";
    const activity = activityTracker.getActivity(memberName);
    const phase = activity?.phase ?? "idle";
    return `${logical}|${phase}`;
  }

  function onMemberEvent(memberName: string, event: any): void {
    if (!currentUi) return; // not installed
    const sig = memberSignature(memberName);
    // S1: process death must ALWAYS re-render promptly even when the signature
    // is unchanged (e.g. an idle member with no tracker entry: P3 delete is a
    // no-op, logical state updates AFTER the multi-cast) — otherwise the crash
    // would only surface at the next poll (up to 30s). The flush runs ≥120ms
    // later, by which time the event-handler's state machine update has landed.
    const isProcessDeath =
      event?.type === "process_exit" || event?.type === "process_error";
    if (sig === lastSignatures.get(memberName) && !isProcessDeath) {
      return; // N1 scheduling gate
    }
    lastSignatures.set(memberName, sig);
    if (liveRefreshTimer) {
      liveRefreshPending = true; // dense stream — next flush backs off
      return;
    }
    scheduleLiveRefresh();
  }

  function scheduleLiveRefresh(): void {
    if (liveRefreshTimer || !currentUi) return;
    liveRefreshTimer = setTimeout(() => {
      liveRefreshTimer = null;
      const prevWindow = liveRefreshWindowMs;
      if (liveRefreshPending) {
        // Dense stream: adapt the window (shared nextStreamFlushDelay pattern,
        // cap LIVE_REFRESH_MAX_WINDOW_MS — worst case ~1/s under sustained load).
        liveRefreshWindowMs = nextStreamFlushDelay(
          prevWindow,
          lastBuildMs,
          LIVE_REFRESH_WINDOW_MS,
          LIVE_REFRESH_MAX_WINDOW_MS
        );
        liveRefreshPending = false;
      } else {
        liveRefreshWindowMs = LIVE_REFRESH_WINDOW_MS;
      }
      refresh();
    }, liveRefreshWindowMs);
  }

  // ── AbortController for cancelling in-flight poll requests ──
  let abortController: AbortController | null = new AbortController();

  // ── Schedule next poll with adaptive interval ─────────
  function scheduleNextPoll(): void {
    const hasActiveMember = Array.from(memberOpsStates.values()).some(
      (state) => state === "working" || state === "compacting"
    );
    const interval = hasActiveMember ? ACTIVE_POLL_INTERVAL : IDLE_POLL_INTERVAL;
    pollingTimer = setTimeout(() => {
      pollContextUsage();
    }, interval);
  }

  // ── Poll context usage from all running members ─────────
  async function pollContextUsage(): Promise<void> {
    abortController = new AbortController();
    const signal = abortController.signal;
    const currentMembers = getMembers();

    // N3: parallel stats queries — the previous serial for-await loop had a
    // worst case of 3N s (N members × 3s timeout each, N=8 → 24s, longer than
    // the 15s period → scheduling drift). Promise.allSettled caps one poll at
    // the MAX timeout (≤3s); per-member failures are fail-open (keep previous).
    await Promise.allSettled(
      currentMembers.map(async (member) => {
        const handle = teamCtx.getHandle(member.name);
        const state = memberOpsStates.get(member.name);
        // 休眠成员的进程已释放：不发 RPC（也不显示冻结的旧百分比）。
        if (!handle || state === "stopped" || state === "crashed") return;
        try {
          if (isReleased?.(member.name)) return;
        } catch {
          /* 判定失败 → 按未休眠处理（旧行为），不影响轮询 */
        }
        try {
          const response = await handle.sendCommandAndWait(
            { type: "get_session_stats" },
            (event: any) =>
              event.type === "response" && event.command === "get_session_stats",
            3000
          );
          if (signal.aborted) return; // uninstall raced the in-flight query
          if (response?.data?.contextUsage) {
            contextUsageMap.set(member.name, {
              percent: response.data.contextUsage.percent,
              tokens: response.data.contextUsage.tokens,
              contextWindow: response.data.contextUsage.contextWindow,
            });
          }
        } catch {
          // Timeout or error — keep previous value
        }
      })
    );

    // N2: poll completion ALWAYS refreshes (the render-side gate skips
    // unchanged content). The poll is the only time-driven render source: it
    // keeps duration/percentage moving during long event-less periods and
    // gives the lazy 30s staleness judgment its execution window (third
    // anti-stuck loop).
    if (signal.aborted) return; // uninstall happened — do not reschedule
    refresh();
    // Schedule next poll with adaptive interval (recursive setTimeout)
    scheduleNextPoll();
  }

  // ── Public API ──────────────────────────────────────────
  return {
    install(ui: { setWidget: (key: string, content: any) => void }, theme: { fg: (...args: any[]) => string }) {
      currentUi = ui;
      currentTheme = theme;

      // Initial render
      refresh();

      // Start first poll (subsequent polls scheduled adaptively) — the
      // install-time initial query (D12).
      pollContextUsage();
    },

    uninstall() {
      if (pollingTimer) {
        clearTimeout(pollingTimer);
        pollingTimer = null;
      }
      if (liveRefreshTimer) {
        clearTimeout(liveRefreshTimer);
        liveRefreshTimer = null;
      }
      liveRefreshPending = false;
      lastSignatures.clear();
      lastRenderKey = null;
      // Cancel any in-flight poll requests
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      if (currentUi) {
        try {
          currentUi.setWidget("team-status", undefined);
        } catch {
          // ignore
        }
        currentUi = null;
      }
      currentTheme = null;
      contextUsageMap.clear();
    },

    refresh,

    onMemberEvent,
  };
}
