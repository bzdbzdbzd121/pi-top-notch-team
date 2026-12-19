import { toSessionUI } from "../../session/session-ui";
import { sessionDir } from "../../session/paths";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { TeamContext } from "../../session/context";
import { getSessionState, startSession, markSharedContextWritten } from "../../session/state";
import { setGoalInternal } from "../../tools/goal-tools";
import {
  listSessionManifests,
  setManifestRuntimeContext,
  syncActiveManifest,
  type TeamSessionManifest,
} from "../../session/manifest";
import { appendTeamSessionLink } from "../../session/team-link";
import { readTeam } from "../../team/store";
import { getRootDir } from "../../config";
import { loadSessionSettingsSnapshot } from "../../settings/session-settings";
import { ensureAddDynamicMemberTool } from "../../setup/dynamic-session-bootstrap";
import { ensureSetTeamNameTool } from "../../tools/team-name-tool";
import { STOP_TEAM_SESSION_TOOL_NAME } from "../../tools/agent-session-tool-names";
import { SET_TEAM_NAME_TOOL_NAME } from "../../tools/team-name-tool-names";
import { scrollSelect } from "../../ui/scroll-select";
import type { TeamDefinition } from "../../team/definition";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * /team resume [名称或sessionId前缀] — Resume an interrupted or stopped team session.
 *
 * Rehydrates TeamSessionState from the on-disk manifest (session.json), then
 * restarts the previously-started members with `--continue` so their full
 * context is restored from the persisted pi session files. In-flight tasks at
 * interruption time are NOT replayed (processes died mid-turn); the TL is
 * told via a one-shot prompt banner to re-check member status and re-dispatch.
 */

/** Deps injected by index.ts (member spawning needs module-scope wiring). */
export interface ResumeHandlerDeps {
  /**
   * Spawn a member process resuming its persisted session (--continue).
   * Returns the new pid. Throws on failure.
   */
  startResumedMember: (name: string) => Promise<number | null>;
}

// ── Orphan cleanup ─────────────────────────────────────────
// If the TL process was killed, member processes may have survived as orphans
// (they normally self-terminate on stdin EOF, but a hard kill can race). A
// revived session must not have two processes appending to the same session
// file, so best-effort SIGTERM any survivor. Verified via /proc environ to
// avoid killing an unrelated reused PID; skipped on non-Linux.

function isTeamMemberProcess(pid: number, manifest: TeamSessionManifest): boolean {
  try {
    const env = readFileSync(`/proc/${pid}/environ`, "utf-8");
    return (
      env.includes(`TEAM_NAME=${manifest.teamName}`) &&
      env.includes(join("sessions", manifest.teamName, manifest.sessionId))
    );
  } catch {
    return false;
  }
}

export function cleanupOrphanMembers(manifest: TeamSessionManifest): string[] {
  const killed: string[] = [];
  for (const [name, pid] of Object.entries(manifest.memberPids ?? {})) {
    if (typeof pid !== "number" || pid <= 0) continue;
    if (!isTeamMemberProcess(pid, manifest)) continue;
    try {
      process.kill(pid, "SIGTERM");
      killed.push(name);
    } catch {
      // Already gone — fine.
    }
  }
  return killed;
}

// ── Picker item ────────────────────────────────────────────

function formatEntry(m: TeamSessionManifest, showCwd: boolean): { label: string; description: string } {
  const when = new Date(m.lastActiveAt).toLocaleString();
  const status = m.status === "active" ? "中断" : "已停止";
  const kind = m.isDynamic ? "动态" : "预定义";
  const cwd = showCwd ? ` — ${m.cwd ?? "未知目录"}` : "";
  return {
    label: `${m.teamName} (${m.sessionId})`,
    description: `${kind}/${status}/${m.members.length} 成员 — ${when}${cwd}`,
  };
}

/**
 * The directory name is the AUTHORITATIVE team name on resume.
 * A rename that lost its manifest write leaves "directory=new, manifest=old";
 * trusting the manifest would rebuild an empty old-name directory and lose the
 * member contexts plus the temporary-settings snapshot. Path shape is always
 * `<root>/sessions/<teamName>/<sessionId>/session.json`.
 */
export function directoryTeamName(manifestPath: string): string | null {
  const teamDir = dirname(dirname(manifestPath));
  const name = basename(teamDir);
  return name && name !== "." && name !== "/" ? name : null;
}

// ── Handler ────────────────────────────────────────────────

export async function handleResume(
  pi: ExtensionAPI,
  teamCtx: TeamContext,
  ctx: ExtensionCommandContext,
  subargs: string,
  deps: ResumeHandlerDeps,
): Promise<void> {
  if (getSessionState().active) {
    ctx.ui.notify("当前已有活跃团队会话，请先 /team stop 再恢复其他会话。", "warning");
    return;
  }

  const rootDir = getRootDir();

  // Project scoping (mirrors pi --resume): default to the current working
  // directory only; "--all" lists sessions from every directory.
  const parts = subargs.trim().split(/\s+/).filter(Boolean);
  const showAll = parts.includes("--all");
  const arg = parts.filter((p) => p !== "--all").join(" ");

  const entries = listSessionManifests(
    rootDir,
    showAll ? undefined : { cwd: ctx.cwd ?? process.cwd() }
  );
  if (entries.length === 0) {
    ctx.ui.notify(
      showAll
        ? "没有可恢复的团队会话（未找到任何 session.json 清单）。"
        : "当前目录没有可恢复的团队会话。其他目录的会话可用 /team resume --all 查看。",
      "info"
    );
    return;
  }

  // ── Pick which session to resume ──
  let candidates = entries;
  if (arg) {
    candidates = entries.filter(
      (e) =>
        e.manifest.teamName === arg ||
        // The directory name is authoritative — a stale manifest.teamName
        // must not hide a renamed session from name matching.
        directoryTeamName(e.path) === arg ||
        e.manifest.sessionId.startsWith(arg)
    );
    if (candidates.length === 0) {
      ctx.ui.notify(
        showAll
          ? `没有匹配 "${arg}" 的可恢复会话。`
          : `当前目录没有匹配 "${arg}" 的可恢复会话（可用 --all 在所有目录中查找）。`,
        "warning"
      );
      return;
    }
  }

  let selected = candidates[0];
  if (candidates.length > 1) {
    // Scrollable + filterable picker: the built-in ctx.ui.select renders ALL
    // options without scrolling, which overflows the screen when many
    // resumable sessions exist (same rationale as the /team setting model
    // picker). Value is the candidate index — robust against identical
    // teamName/sessionId prefixes across teams.
    const choice = await scrollSelect(ctx, {
      title: "选择要恢复的团队会话（按最后活跃时间排序，输入可筛选）",
      items: candidates.map((e, i) => {
        const { label, description } = formatEntry(e.manifest, showAll);
        return { value: String(i), label, description };
      }),
      maxVisible: 10,
    });
    if (choice === undefined) return; // cancelled
    const idx = Number(choice);
    if (!Number.isInteger(idx) || !candidates[idx]) return;
    selected = candidates[idx];
  }

  const manifest = selected.manifest;

  // ── Directory-authoritative name (self-heal for a lost rename-manifest write) ──
  const dirTeamName = directoryTeamName(selected.path);
  const teamName = dirTeamName ?? manifest.teamName;
  if (dirTeamName && dirTeamName !== manifest.teamName) {
    ctx.ui.notify(
      `⚠ 会话目录名「${dirTeamName}」与清单记录「${manifest.teamName}」不一致，已按目录名恢复（恢复后清单会被修正）。`,
      "warning"
    );
  }

  // ── Orphan member cleanup (best-effort) ──
  const killedOrphans = cleanupOrphanMembers({ ...manifest, teamName });

  // ── Rehydrate team definition: manifest roster is authoritative ──
  // (for dynamic teams it is the only copy; for predefined teams it is the
  // exact snapshot this session's member dirs were built from). Description
  // prefers the current YAML when available.
  const yamlTeam = manifest.isDynamic ? null : readTeam(teamName, rootDir);
  const team: TeamDefinition = {
    name: teamName,
    description: yamlTeam?.description ?? "（恢复的团队会话）",
    members: manifest.members ?? [],
    defaults: yamlTeam?.defaults,
    workflow: yamlTeam?.workflow,
  };

  // Clean up any stale edit/create-mode widget
  teamCtx.onEditEnd?.();
  teamCtx.onCreateEnd?.();

  // ── Rehydrate session state ──
  startSession(team, { sessionId: manifest.sessionId, origin: manifest.origin });
  if (manifest.sharedContextWritten) {
    markSharedContextWritten();
  }
  if (manifest.goal) {
    setGoalInternal(manifest.goal.text, manifest.goal.criteria);
  }
  teamCtx.isDynamicSession = manifest.isDynamic;
  teamCtx.dynamicPhase = manifest.dynamicPhase;
  teamCtx.agentInitiatedTask = manifest.agentInitiatedTask ?? null;
  setManifestRuntimeContext({
    isDynamic: manifest.isDynamic,
    dynamicPhase: manifest.dynamicPhase,
    agentInitiatedTask: manifest.agentInitiatedTask ?? null,
  });
  // 会话内指针（阶段 2）：resume 后这条团队会话归当前 pi 会话（覆盖语义）。
  // 必须在重启成员之前——成员 spawn 失败也不应丢了「怎么回来」的线索。
  appendTeamSessionLink(pi, { teamName, sessionId: manifest.sessionId });

  teamCtx.router!.updateMembers(team.members.map((m) => m.name));
  if (manifest.isDynamic) {
    ensureAddDynamicMemberTool(pi, teamCtx);
    // Mode tool: must be REGISTERED before activation (pi.setActiveTools
    // silently ignores unregistered names).
    ensureSetTeamNameTool(pi, teamCtx);
  }

  // Widget + session-tool registration (onSessionStart also syncs the manifest)
  teamCtx.onSessionStart?.(toSessionUI(ctx.ui));

  // ── 临时设置恢复通道（阶段 3，用户需求核心）──
  // /team resume 恢复团队会话时保留临时设置：内存 overlay 为空则从目标会话目录
  // 读快照恢复（S2/S3 跨 /new、跨进程保留；S5 内存非空不加载；S7 clear 后快照已删
  // 不复活）。必须在 startResumedMember 之前——成员 spawn 的 buildMemberConfig
  // 走 effective settings（恢复的 model/thinking 直接作用于重启的成员进程）。
  // 文件缺失/解析失败 fail-open（忽略不报错）。非 resume 的新团队会话不经过这里。
  loadSessionSettingsSnapshot(
    sessionDir(rootDir, teamName, manifest.sessionId),
    ctx.sessionManager?.getSessionId?.() ?? ""
  );

  // Activate session tools (+ dynamic / agent-session extras)
  const extras = [
    ...(manifest.isDynamic ? ["add_dynamic_member", SET_TEAM_NAME_TOOL_NAME] : []),
    ...(manifest.origin === "agent" ? [STOP_TEAM_SESSION_TOOL_NAME] : []),
  ];
  const currentActive = pi.getActiveTools();
  const newActive = [...new Set([...currentActive, ...teamCtx.tlToolNames, ...extras])]
    .filter((t) => t !== "create_team_definition" && t !== "update_team_definition");
  pi.setActiveTools(newActive);

  // ── Restart previously-started members with full context ──
  const restarted: string[] = [];
  const failed: string[] = [];
  for (const name of manifest.startedMembers ?? []) {
    if (!team.members.some((m) => m.name === name)) continue;
    try {
      await deps.startResumedMember(name);
      restarted.push(name);
    } catch {
      failed.push(name);
    }
  }

  // Re-stamp the manifest as active with the new pid set.
  syncActiveManifest({ status: "active" });

  // The next before_agent_start appends a one-shot resume notice after the user message.
  teamCtx.resumedFrom = {
    teamName,
    sessionId: manifest.sessionId,
    restartedMembers: restarted,
    failedMembers: failed,
  };

  const orphanNote = killedOrphans.length > 0 ? `\n已清理 ${killedOrphans.length} 个残留成员进程（${killedOrphans.join(", ")}）。` : "";
  const failNote = failed.length > 0 ? `\n⚠ ${failed.length} 个成员重启失败（${failed.join(", ")}）——TL 可用 start_member 重试。` : "";
  ctx.ui.notify(
    `团队会话 "${teamName}" (${manifest.sessionId}) 已恢复。\n` +
      `${restarted.length} 个成员已带着完整上下文重启${restarted.length > 0 ? `（${restarted.join(", ")}）` : ""}。${orphanNote}${failNote}\n` +
      `中断前正在执行的任务不会自动继续——TL 会确认成员状态后继续。`,
    "info"
  );
}
