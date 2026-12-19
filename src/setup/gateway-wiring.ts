import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TeamContext } from "../session/context";
import { getSessionState } from "../session/state";
import { resolveAgentSessionAllowed } from "../settings/resolve-agent-session";
import type { TeamSettings } from "../settings/settings";
import { SESSION_TOOL_NAMES } from "../session/session-tool-visibility";
import {
  buildTeamModeSnapshot,
  createTeamGateway,
  latestTeamModeHash,
  latestTeamModeStateHash,
  teamModeMessage,
} from "../tools/team-gateway";
import { isTeamGatewayEnabled } from "../tools/team-gateway-mode";
import { SET_TEAM_NAME_TOOL_NAME } from "../tools/team-name-tool-names";
import {
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
} from "../tools/agent-session-tool-names";

export interface GatewayWiringDeps {
  pi: ExtensionAPI;
  teamCtx: TeamContext;
  getEffectiveSettings: () => TeamSettings;
  buildModePrompt: () => string;
}

export interface GatewayWiring {
  /** 生效的 pi 实例（网关开启时为 proxy）。 */
  pi: ExtensionAPI;
  gateway: ReturnType<typeof createTeamGateway> | undefined;
  buildGatewaySnapshot: (modePrompt?: string) => ReturnType<typeof buildTeamModeSnapshot>;
  registerLifecycleHandlers: () => void;
}

/**
 * 团队工具网关接线（决策 #54）：创建网关、动作授权判定、状态快照与
 * session_compact/agent_settled/context 生命周期处理器。闭包共享的 pi 代理赋值
 * 由调用方回接；处理器注册时机由 index 组合根保持。
 */
export function createGatewayWiring(deps: GatewayWiringDeps): GatewayWiring {
  const { teamCtx, getEffectiveSettings, buildModePrompt } = deps;
  let pi = deps.pi;
  const gatewayActions = new Set<string>([
    ...SESSION_TOOL_NAMES, START_TEAM_SESSION_TOOL_NAME, STOP_TEAM_SESSION_TOOL_NAME,
    "add_dynamic_member", SET_TEAM_NAME_TOOL_NAME, "create_team_definition", "update_team_definition",
  ]);
  // ── 团队工具网关（决策 #54，默认开启）──────────────────────────
  // 团队工具表面收敛为一个固定的 team({action, args})：模式切换只追加状态
  // 快照，不改写工具定义与系统提示词，因此前缀缓存不随进出团队失效。
  // 需要直连工具名时用 TOP_NOTCH_TEAM_TEAM_GATEWAY=0 关闭（见 team-gateway-mode.ts）。
  const gateway: ReturnType<typeof createTeamGateway> | undefined = isTeamGatewayEnabled()
    ? createTeamGateway(pi, gatewayActions, isGatewayActionAllowed, buildGatewaySnapshot)
    : undefined;
  if (gateway) pi = gateway.api;

  function isGatewayActionAllowed(name: string): boolean {
    const session = getSessionState();
    if (name === START_TEAM_SESSION_TOOL_NAME) {
      return !session.active && resolveAgentSessionAllowed(getEffectiveSettings());
    }
    if (name === STOP_TEAM_SESSION_TOOL_NAME) return session.active && session.origin === "agent";
    if (name === "create_team_definition") return !session.active && teamCtx.isCreatingTeam;
    if (name === "update_team_definition") return !session.active && Boolean(teamCtx.editingTeamName);
    if (name === "add_dynamic_member" || name === SET_TEAM_NAME_TOOL_NAME) return session.active && teamCtx.isDynamicSession;
    return session.active && (SESSION_TOOL_NAMES as readonly string[]).includes(name);
  }

  function buildGatewaySnapshot(modePrompt = buildModePrompt()) {
    const session = getSessionState();
    const actions = gateway?.describeActions();
    // 紧凑形式：只带当前模式与操作名/参数名。工具结果放不下完整快照时用它
    // （完整快照几十 KB，宿主的上下文压缩会整段替换成指针）。
    const compactActions = gateway?.describeActionsCompact();
    const team = session.teamDefinition;
    const modeLine = session.active
      ? `当前：团队会话「${team?.name ?? "unknown"}」` +
        (teamCtx.isDynamicSession ? `（${teamCtx.dynamicPhase === "design" ? "设计" : "执行"}阶段）` : "") +
        "，你是 Team Lead。"
      : "当前是普通模式，不是 Team Lead。";
    const compact = [
      "【团队状态｜以最新通知为准】由团队扩展提供，不是用户消息。",
      modeLine,
      compactActions
        ? "可用操作（team({action, args})，括号内为参数名）：\n" + compactActions
        : "当前没有可执行的 team 操作。",
      "完整状态与规则：下一回合的状态通知。",
    ].join("\n\n");
    return buildTeamModeSnapshot(
      session.active ? session.sessionId : null,
      [
        "【团队状态｜以最新通知为准】由团队扩展提供，不是用户消息。不要单独回复此通知。",
        modePrompt || "当前是普通模式，不是 Team Lead。使用普通工具；历史团队操作不代表现在仍获授权。",
        "下文出现的团队工具名是操作名，必须通过 team({action, args}) 调用。普通工具不变。",
        actions ? "### 当前可用的 team 操作\n" + actions : "当前没有可执行的 team 操作。",
      ].join("\n\n"),
      compact,
    );
  }

  const registerLifecycleHandlers = (): void => {
    if (!gateway) return;
    // Automatic compaction can run inside the agent's outer run, including
    // overflow recovery. Sending there could steer Pi 0.83 or start a queued
    // continuation. Wait for settlement to persist without triggering a run.
    let pendingCompactionSession: string | undefined;
    pi.on("session_compact", (event, { sessionManager }) => {
      if (event.reason !== "manual") {
        pendingCompactionSession = sessionManager.getSessionId();
        return;
      }
      const snapshot = buildGatewaySnapshot();
      if (latestTeamModeHash(sessionManager.buildContextEntries()) !== snapshot.hash) {
        pi.sendMessage(teamModeMessage(snapshot), { triggerTurn: false });
      }
    });
    pi.on("agent_settled", (_event, { sessionManager }) => {
      const pendingSession = pendingCompactionSession;
      pendingCompactionSession = undefined;
      if (pendingSession === undefined || pendingSession !== sessionManager.getSessionId()) return;

      const snapshot = buildGatewaySnapshot();
      if (latestTeamModeHash(sessionManager.buildContextEntries()) !== snapshot.hash) {
        pi.sendMessage(teamModeMessage(snapshot), { triggerTurn: false });
      }
    });
    pi.on("context", (event) => {
      const snapshot = buildGatewaySnapshot();
      // 完整快照或紧凑状态行都算「本请求已知当前状态」（紧凑行只是降级形态，
      // 完整快照会在下一回合由 before_agent_start 以消息补上）。
      if (latestTeamModeStateHash(event.messages) === snapshot.hash) return;
      // Recovery can issue another request before settlement; it still needs
      // current state. Only this request's view is modified, not stored history.
      return { messages: [...event.messages, { role: "custom", timestamp: Date.now(), ...teamModeMessage(snapshot) }] };
    });
  };

  return { pi, gateway, buildGatewaySnapshot, registerLifecycleHandlers };
}
