import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { teardownTeamSession } from "./teardown";
import { startSession, endSession } from "./state";
import type { TeamContext } from "./context";

function createMockPi(): ExtensionAPI {
  return {
    getActiveTools: vi.fn().mockReturnValue(["start_member", "read", "bash"]),
    setActiveTools: vi.fn(),
  } as any;
}

function createMockTeamCtx(): TeamContext {
  return {
    isCreatingTeam: false,
    editingTeamName: null,
    isDynamicSession: false,
    dynamicPhase: "design",
    agentInitiatedTask: null,
    resumedFrom: null,
    sessionEndedNotice: false,
    processManager: null,
    memberHandles: new Map(),
    getHandle: () => undefined,
    setHandle: () => {},
    clearHandles: vi.fn(),
    router: null,
    messageQueue: null,
    responseWaiter: null,
    tlToolNames: [],
    memberOperationalStates: null,
    onSessionEnd: vi.fn(),
    onEditEnd: vi.fn(),
    onCreateEnd: vi.fn(),
  };
}

describe("teardownTeamSession — sessionEndedNotice", () => {
  let rootDir: string;
  let pi: ExtensionAPI;
  let teamCtx: TeamContext;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "tn-team-teardown-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    pi = createMockPi();
    teamCtx = createMockTeamCtx();
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("sets sessionEndedNotice when a team session was active (informs the next turn that the session ended)", async () => {
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
    expect(teamCtx.sessionEndedNotice).toBe(false);

    await teardownTeamSession(pi, teamCtx);

    // The one-shot notice is set so the next before_agent_start injects the
    // "session ended" banner (no new conversation is triggered by itself).
    expect(teamCtx.sessionEndedNotice).toBe(true);
  });

  it("calls onTeardownStart BEFORE stopping members (idle-release scanner must stand down first)", async () => {
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
    const order: string[] = [];
    teamCtx.onTeardownStart = () => order.push("teardown-start");
    teamCtx.processManager = {
      stopAll: async () => {
        order.push("stopAll");
      },
    } as any;

    await teardownTeamSession(pi, teamCtx);

    expect(order).toEqual(["teardown-start", "stopAll"]);
  });

  it("clears the lastPendingCorrId registry (stale corrIds must not look like in-flight work)", async () => {
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
    const lastPendingCorrId = new Map([["worker", "corr-stale"]]);
    teamCtx.lastPendingCorrId = lastPendingCorrId;

    await teardownTeamSession(pi, teamCtx);

    expect(lastPendingCorrId.size).toBe(0);
  });

  it("does NOT set sessionEndedNotice when no session was active (bare /team stop must not produce a spurious banner)", async () => {
    await teardownTeamSession(pi, teamCtx);
    expect(teamCtx.sessionEndedNotice).toBe(false);
  });

  it("does not clear an existing pending notice when no session is active", async () => {
    teamCtx.sessionEndedNotice = true;
    await teardownTeamSession(pi, teamCtx);
    // The notice is still pending (belongs to an earlier session end); the
    // next before_agent_start will consume it.
    expect(teamCtx.sessionEndedNotice).toBe(true);
  });

  describe("entry notice counter", () => {
    it("clears the armed entry notice so it cannot leak past the session", async () => {
      startSession({
        name: "test-team",
        description: "Test",
        members: [{ name: "worker", systemPrompt: "do work" }],
      });
      // /team start arms the bounded entry notice
      teamCtx.entryNoticeTurnsRemaining = 2;

      await teardownTeamSession(pi, teamCtx);

      // A residual "you just entered" notice must not survive into the next
      // conversation (the exit banner owns that turn).
      expect(teamCtx.entryNoticeTurnsRemaining).toBe(0);
    });

    it("never arms the counter by itself (bare /team stop stays silent)", async () => {
      await teardownTeamSession(pi, teamCtx);
      expect(teamCtx.entryNoticeTurnsRemaining ?? 0).toBe(0);
    });
  });

  it("removes set_team_name from the active tool set (no leak past the session)", async () => {
    startSession({
      name: "test-team",
      description: "Test",
      members: [{ name: "worker", systemPrompt: "do work" }],
    });
    (pi.getActiveTools as any).mockReturnValue([
      "start_member",
      "read",
      "set_team_name",
      "add_dynamic_member",
      "stop_team_session",
    ]);

    await teardownTeamSession(pi, teamCtx);

    const activated = (pi.setActiveTools as any).mock.calls.at(-1)![0] as string[];
    expect(activated).not.toContain("set_team_name");
    expect(activated).not.toContain("add_dynamic_member");
    expect(activated).not.toContain("stop_team_session");
    expect(activated).toContain("read");
  });
});
