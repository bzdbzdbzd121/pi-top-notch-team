import type { TUI, EditorTheme } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { Router } from "../channel/router";
import type { MessageQueue } from "../channel/message-queue";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { ProcessManager } from "../process/manager";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberOperationalState } from "./state-machine";

/** 兼容再导出：类型叶子已下沉到 state-machine.ts，既有导入方无需改动。 */
export type { MemberOperationalState };

/** UI object shape expected by onSessionStart（窄接口，经 toSessionUI 集中适配）。 */
export interface SessionUI {
  setWidget(key: string, content: unknown): void;
  setStatus(key: string, text: string | undefined): void;
  theme: {
    fg(color: string, text: string): string;
    bold?(text: string): string;
    getColorMode?(): "truecolor" | "256color";
    getFgAnsi?(color: string): string;
  };
  /** 可选：真实 ctx.ui 提供（/team stop 恢复默认编辑器用）。 */
  setEditorComponent?(
    factory?: (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => unknown
  ): void;
}

/**
 * Shared mutable state for the active team session.
 * Passed to command registration functions so they can
 * interact with the TL tools, message channel, and session lifecycle.
 */
export interface TeamContext {
  isCreatingTeam: boolean;
  /** When editing, holds the team name. Null otherwise. */
  editingTeamName: string | null;
  /** Whether the current session is a dynamic team mode (/team dynamic or agent-initiated). */
  isDynamicSession: boolean;
  /** Dynamic team mode phase: "design" (discuss + plan) or "execution" (started members, dispatching tasks).
   *  Only relevant when isDynamicSession is true. */
  dynamicPhase: "design" | "execution";
  /**
   * The mission statement of an agent-initiated session (the `task` argument of
   * start_team_session, ADR-0003). Null for user-initiated sessions. Injected
   * into the autonomous TL prompt; cleared on session teardown.
   */
  agentInitiatedTask: string | null;
  /**
   * Set by /team resume after a successful rehydrate; consumed (and cleared)
   * by the next before_agent_start to inject a one-shot "session resumed"
   * banner into the TL prompt.
   */
  resumedFrom?: {
    teamName: string;
    sessionId: string;
    restartedMembers: string[];
    failedMembers: string[];
  } | null;
  /**
   * One-shot "session ended" notice. Set by teardownTeamSession (/team stop
   * and stop_team_session — the only session exits that keep the conversation
   * alive); consumed (and cleared) by the next before_agent_start to inject a
   * banner into the TL prompt telling the agent the team session is over and
   * the team tools are deactivated. Rides the next user-initiated turn — it
   * never triggers a conversation of its own. Cleared without firing when a
   * new session starts before the notice was consumed.
   */
  sessionEndedNotice: boolean;
  /**
   * One-shot "interrupted team session" notice for the MODEL (resume-hint stage
   * 4). Set when session_start detected an interrupted team session for this pi
   * session (see src/session/interrupted-hint.ts); consumed by the next
   * before_agent_start to tell the TL that the team session is NOT running and
   * the team tools are unavailable — otherwise it keeps acting as Team Lead.
   *
   * Cleared by: injection (once), a team session starting (/team start, dynamic
   * bootstrap, /team resume), teardown, session_shutdown, and detection finding
   * nothing. Rides the next user turn — it never triggers a turn on its own.
   * Optional so pre-existing TeamContext fixtures keep compiling.
   */
  interruptedNoticePending?: boolean;
  /**
   * Turns left for the bounded "session entry" notice (see
   * src/prompts/session-transition-notice.ts).
   *
   * Armed by /team start and by the user-origin dynamic bootstrap (value =
   * SESSION_ENTRY_NOTICE_MAX_TURNS), decremented on each injection, and zeroed by
   * teardownTeamSession plus the session_start "new"/stale-session cleanup — a
   * leftover must never surface in a later conversation.
   *
   * Optional so existing fixtures that construct a TeamContext (and predate this
   * field) keep compiling; consumers read `?? 0`. Not armed for /team resume
   * (its own banner is more specific) nor for agent-initiated sessions (the
   * agent started the session itself).
   */
  entryNoticeTurnsRemaining?: number;
  processManager: ProcessManager | null;
  /** Direct Map access (read-only view). Prefer getHandle/setHandle for writes. */
  memberHandles: ReadonlyMap<string, MemberProcessHandle>;
  /** Get a member process handle by name. */
  getHandle(name: string): MemberProcessHandle | undefined;
  /** Set a member process handle. */
  setHandle(name: string, handle: MemberProcessHandle): void;
  /** Remove all member handles. */
  clearHandles(): void;
  router: Router | null;
  messageQueue: MessageQueue | null;
  responseWaiter: ResponseWaiter | null;
  tlToolNames: string[];
  /** Member operational state tracking map (TL side). */
  memberOperationalStates: Map<string, MemberOperationalState> | null;
  /**
   * Most recent corrId per member (team_send_and_wait). Optional: teardown
   * clears it so a stale corrId can never make a member look busy to the
   * idle-release scanner in a later session.
   */
  lastPendingCorrId?: Map<string, string>;

  // ── UI lifecycle hooks (set by index.ts, called by commands/team.ts) ──
  /** Called immediately when /team start runs. Installs team status widget. */
  onSessionStart?: (ui: SessionUI) => void;
  /** Called immediately when /team stop runs. Removes team status widget. */
  onSessionEnd?: () => void;
  /**
   * Called at the VERY START of teardownTeamSession (before stopAll): stop the
   * idle-release scanner and clear the sleep registry so an in-flight scan
   * cannot release a member concurrently with the teardown stop loop.
   */
  onTeardownStart?: () => void;
  /**
   * Called after a successful team rename (set_team_name). index.ts rebinds the
   * per-session settings directory to the new `<rootDir>/sessions/<name>/<sessionId>`
   * and refreshes the status widget. Fail-open: the new name is already in effect,
   * so a missing hook only delays the visible rebind.
   */
  onTeamRenamed?: (newName: string) => void;
  /** Called when /team edit <name> enters. Installs edit-mode widget. */
  onEditStart?: (ui: SessionUI) => void;
  /** Called when edit mode exits (cancel/save/start/stop). Removes edit-mode widget. */
  onEditEnd?: () => void;
  /** Called when /team create enters. Installs create-mode widget. */
  onCreateStart?: (ui: SessionUI) => void;
  /** Called when create mode exits (cancel/save/start). Removes create-mode widget. */
  onCreateEnd?: () => void;
}
