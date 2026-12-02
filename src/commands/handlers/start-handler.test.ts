import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleStart } from "./start-handler";
import { createMockExtensionAPI, createMockContext } from "../../test/fixtures/mock-extension-api";
import { writeTeam } from "../../team/store";
import { endSession, getSessionState } from "../../session/state";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "../../session/team-link";
import type { TeamContext } from "../../session/context";

function makeTeamCtx(): TeamContext {
  return {
    isCreatingTeam: false,
    editingTeamName: null,
    isDynamicSession: false,
    dynamicPhase: "design",
    agentInitiatedTask: null,
    sessionEndedNotice: false,
    processManager: null,
    memberHandles: new Map(),
    getHandle: vi.fn(),
    setHandle: vi.fn(),
    clearHandles: vi.fn(),
    router: { route: vi.fn(), updateMembers: vi.fn() } as any,
    messageQueue: null,
    responseWaiter: null,
    tlToolNames: ["start_member"],
    memberOperationalStates: null,
  };
}

describe("handleStart — 会话内指针（阶段 2，写点①）", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "start-handler-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    endSession();
    writeTeam(
      {
        name: "pointer-team",
        description: "指针写点测试团队",
        members: [{ name: "worker", systemPrompt: "干活" }],
      } as any,
      rootDir
    );
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("writes exactly one pointer whose sessionId matches the real session directory", async () => {
    const pi = createMockExtensionAPI();
    const ctx = createMockContext();

    await handleStart(pi as any, makeTeamCtx(), ctx as any, "pointer-team");

    const session = getSessionState();
    expect(session.active).toBe(true);
    // /team start 不启动成员进程，但会话目录必须已经落盘（member 目录的父级）
    expect(existsSync(join(rootDir, "sessions", "pointer-team", session.sessionId!))).toBe(true);

    const appendEntry = pi.appendEntry as ReturnType<typeof vi.fn>;
    expect(appendEntry).toHaveBeenCalledTimes(1);
    const [customType, data] = appendEntry.mock.calls[0];
    expect(customType).toBe(TEAM_SESSION_LINK_CUSTOM_TYPE);
    expect(data).toMatchObject({
      v: 1,
      teamName: "pointer-team",
      sessionId: session.sessionId,
    });
  });

  it("is fail-open: a throwing appendEntry does not break /team start", async () => {
    const pi = createMockExtensionAPI();
    (pi.appendEntry as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("session file unavailable");
    });
    const ctx = createMockContext();

    await expect(
      handleStart(pi as any, makeTeamCtx(), ctx as any, "pointer-team")
    ).resolves.toBeUndefined();

    // 会话照常就绪（指针只是线索，写不进去不影响开会）
    expect(getSessionState().active).toBe(true);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("pointer-team"),
      "info"
    );
  });
});
