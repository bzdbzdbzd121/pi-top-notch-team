import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildFooterText,
  buildHintEntry,
  countLiveMemberPids,
  decideInterrupted,
  detectInterruptedHints,
  findHintEntryWithSignature,
  formatTimestamp,
  hintSignature,
  listTeamDirsUnderSessions,
  maybeShowInterruptedHint,
  resolvePointerManifest,
  TEAM_RESUME_HINT_CUSTOM_TYPE,
  MAX_HINT_CANDIDATES,
  type HintCandidate,
} from "./interrupted-hint";
import { TEAM_SESSION_LINK_CUSTOM_TYPE } from "./team-link";
import { UNNAMED_TEAM_DISPLAY } from "../team/team-name";
import type { TeamSessionManifest } from "./manifest";

// 2026-12-02 03:10 本地时间（用本地构造保证与 formatTimestamp 的时区口径一致）
const T1 = new Date(2026, 11, 2, 3, 10).getTime();
const T2 = new Date(2026, 11, 3, 4, 20).getTime();
const NOW = new Date(2026, 11, 3, 9, 30).getTime();

function manifest(overrides: Partial<TeamSessionManifest> = {}): TeamSessionManifest {
  return {
    version: 1,
    teamName: "think-tank-dev",
    sessionId: "mx4zzc6x-z5rn",
    origin: "user",
    isDynamic: false,
    dynamicPhase: "execution",
    status: "active",
    startedAt: T1,
    lastActiveAt: T1,
    sharedContextWritten: true,
    goal: null,
    agentInitiatedTask: null,
    members: [],
    startedMembers: ["analyst", "coder"],
    memberPids: {},
    ...overrides,
  };
}

function candidate(overrides: Partial<HintCandidate> = {}): HintCandidate {
  return {
    sessionId: "mx4zzc6x-z5rn",
    displayName: "think-tank-dev",
    lastActiveAt: T1,
    startedMembers: 3,
    liveMemberPids: 0,
    ...overrides,
  };
}

function linkEntry(sessionId: string, teamName: string) {
  return { type: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE, data: { v: 1, teamName, sessionId, at: T1 } };
}

describe("decideInterrupted — 判定表", () => {
  it("active + 所有权匹配 → candidate", () => {
    expect(decideInterrupted(manifest({ piSessionId: "pi-A" }), "pi-A")).toMatchObject({ kind: "candidate" });
  });

  it("active + 所有权字段缺失（旧清单）→ candidate（无法判断，按可恢复处理）", () => {
    expect(decideInterrupted(manifest(), "pi-A")).toMatchObject({ kind: "candidate" });
  });

  it("active + 所有权是别的 pi 会话 → skip owned-elsewhere", () => {
    expect(decideInterrupted(manifest({ piSessionId: "pi-B" }), "pi-A")).toEqual({
      kind: "skip",
      reason: "owned-elsewhere",
    });
  });

  it("stopped → skip（用户主动结束过，不再劝）", () => {
    expect(decideInterrupted(manifest({ status: "stopped", piSessionId: "pi-A" }), "pi-A")).toEqual({
      kind: "skip",
      reason: "stopped",
    });
  });

  it("清单缺失/损坏 → skip missing", () => {
    expect(decideInterrupted(null, "pi-A")).toEqual({ kind: "skip", reason: "missing" });
  });
});

describe("resolvePointerManifest", () => {
  const rootDir = "/root";

  it("reads by 团队名/会话号 first (display name = the directory name)", () => {
    const m = manifest();
    const readManifest = vi.fn((path: string) => (path === "/root/sessions/think-tank-dev/mx4zzc6x-z5rn/session.json" ? m : null));
    const listTeamDirs = vi.fn(() => ["think-tank-dev"]);

    expect(
      resolvePointerManifest({
        rootDir,
        pointer: { teamName: "think-tank-dev", sessionId: "mx4zzc6x-z5rn", source: "link" },
        readManifest,
        listTeamDirs,
      })
    ).toEqual({ manifest: m, displayName: "think-tank-dev" });
    expect(listTeamDirs).not.toHaveBeenCalled();
  });

  it("falls back to a bounded scan by session id after a rename (directory name wins)", () => {
    const renamed = manifest({ teamName: "old-dir" });
    const readManifest = vi.fn((path: string) => {
      if (path.endsWith("/new-dir/mx4zzc6x-z5rn/session.json")) return renamed;
      return null;
    });
    const listTeamDirs = vi.fn(() => ["some-team", "new-dir"]);

    expect(
      resolvePointerManifest({
        rootDir,
        pointer: { teamName: "old-dir", sessionId: "mx4zzc6x-z5rn", source: "link" },
        readManifest,
        listTeamDirs,
      })
    ).toEqual({ manifest: renamed, displayName: "new-dir" });
  });

  it("also falls back when the manifest at the expected path belongs to another session", () => {
    const other = manifest({ sessionId: "different" });
    const wanted = manifest();
    const readManifest = vi.fn((path: string) => {
      if (path.endsWith("/think-tank-dev/mx4zzc6x-z5rn/session.json")) return other;
      if (path.endsWith("/real-dir/mx4zzc6x-z5rn/session.json")) return wanted;
      return null;
    });

    expect(
      resolvePointerManifest({
        rootDir,
        pointer: { teamName: "think-tank-dev", sessionId: "mx4zzc6x-z5rn", source: "link" },
        readManifest,
        listTeamDirs: vi.fn(() => ["real-dir"]),
      })
    ).toEqual({ manifest: wanted, displayName: "real-dir" });
  });

  it("returns null when nothing matches, or when the directory listing throws", () => {
    expect(
      resolvePointerManifest({
        rootDir,
        pointer: { teamName: "gone", sessionId: "sid", source: "link" },
        readManifest: () => null,
        listTeamDirs: () => [],
      })
    ).toBeNull();

    expect(
      resolvePointerManifest({
        rootDir,
        pointer: { teamName: "gone", sessionId: "sid", source: "link" },
        readManifest: () => null,
        listTeamDirs: () => {
          throw new Error("EACCES");
        },
      })
    ).toBeNull();
  });
});

describe("countLiveMemberPids", () => {
  it("counts only alive pids and treats a throwing probe as not alive", () => {
    expect(countLiveMemberPids({ memberPids: {}, isAlive: () => true })).toBe(0);
    expect(countLiveMemberPids({ memberPids: { a: 1, b: 2 }, isAlive: () => false })).toBe(0);
    expect(countLiveMemberPids({ memberPids: { a: 1, b: 2, c: 3 }, isAlive: (pid) => pid !== 2 })).toBe(2);
    expect(
      countLiveMemberPids({
        memberPids: { a: 1, b: 2 },
        isAlive: (pid) => {
          if (pid === 2) throw new Error("EPERM");
          return true;
        },
      })
    ).toBe(1);
  });
});

describe("buildHintEntry / buildFooterText", () => {
  it("single candidate: names the session, gives the exact command, states the facts", () => {
    const { text } = buildHintEntry([candidate()], NOW);

    expect(text).toContain("团队会话没有正常结束");
    expect(text).toContain("think-tank-dev");
    expect(text).toContain("mx4zzc6x-z5rn");
    expect(text).toContain("/team resume mx4zzc6x-z5rn --all");
    expect(text).toContain("上次已启动 3 个");
    expect(text).toContain(formatTimestamp(T1));
    expect(text).toContain(formatTimestamp(NOW));
    expect(text).toContain("以底部状态栏为准");
    // 措辞纪律：不说崩溃/意外终止，不承诺恢复完整上下文，不断言成员已停止
    for (const forbidden of ["崩溃", "意外终止", "已完整恢复", "成员进程已停止"]) {
      expect(text).not.toContain(forbidden);
    }
    // 无存活成员 → 不加「另一个窗口」警告行
    expect(text).not.toContain("仍在运行");
  });

  it("adds the other-window warning only when member pids are still alive", () => {
    const { text } = buildHintEntry([candidate({ liveMemberPids: 2 })], NOW);
    expect(text).toContain("成员进程看起来仍在运行（2 个）");
    expect(text).toContain("请先确认再恢复");
  });

  it("says 上次未启动成员 when nothing was started and shows 未命名团队 for synthetic names", () => {
    const { text } = buildHintEntry(
      [candidate({ displayName: UNNAMED_TEAM_DISPLAY, startedMembers: 0 })],
      NOW
    );
    expect(text).toContain("上次未启动成员");
    expect(text).toContain(UNNAMED_TEAM_DISPLAY);
  });

  it("lists at most 3 sessions and summarizes the rest, newest first", () => {
    const sessions = [
      candidate({ sessionId: "s-old", displayName: "old", lastActiveAt: T1 }),
      candidate({ sessionId: "s-new", displayName: "new", lastActiveAt: T2 }),
      candidate({ sessionId: "s-3", displayName: "third", lastActiveAt: T1 }),
      candidate({ sessionId: "s-4", displayName: "fourth", lastActiveAt: T1 }),
      candidate({ sessionId: "s-5", displayName: "fifth", lastActiveAt: T1 }),
    ];
    const { text } = buildHintEntry(sessions, NOW);

    expect(text).toContain("共 5 个团队会话");
    expect(text).toContain("/team resume s-new --all");
    expect(text).toContain("另有 2 个更早的会话");
    // 列出的顺序：最新在前
    expect(text.indexOf("「new」")).toBeLessThan(text.indexOf("「old」"));
    expect(text).not.toContain("「fifth」");
  });

  it("footer text: short while always executable", () => {
    expect(buildFooterText([candidate()])).toBe("⚠️ 团队会话未恢复 — /team resume --all");
    expect(buildFooterText([candidate(), candidate({ sessionId: "s2" })])).toBe(
      "⚠️ 2 个团队会话未恢复 — /team resume --all"
    );
  });

  it("hintSignature is order independent", () => {
    const a = candidate({ sessionId: "s-1" });
    const b = candidate({ sessionId: "s-2" });
    expect(hintSignature([a, b])).toBe(hintSignature([b, a]));
    expect(hintSignature([a])).not.toBe(hintSignature([b]));
  });
});

describe("detectInterruptedHints", () => {
  const base = {
    rootDir: "/root",
    currentPiSessionId: "pi-A",
    now: NOW,
    isAlive: () => false,
  };

  it("reads nothing at all when the session has no pointer", () => {
    const readManifest = vi.fn(() => null);
    const listTeamDirs = vi.fn(() => []);

    const result = detectInterruptedHints({
      ...base,
      entries: [{ type: "message", message: { role: "user", content: "hi" } }],
      readManifest,
      listTeamDirs,
    });

    expect(result.candidates).toEqual([]);
    expect(readManifest).not.toHaveBeenCalled();
    expect(listTeamDirs).not.toHaveBeenCalled();
  });

  it("skips everything when the pi session id is unknown (--no-session)", () => {
    const readManifest = vi.fn(() => manifest());
    const result = detectInterruptedHints({
      ...base,
      currentPiSessionId: undefined,
      entries: [linkEntry("mx4zzc6x-z5rn", "think-tank-dev")],
      readManifest,
      listTeamDirs: () => [],
    });
    expect(result.candidates).toEqual([]);
    expect(readManifest).not.toHaveBeenCalled();
  });

  it("builds candidates with mapped display name and live pid count", () => {
    const m = manifest({
      teamName: "_dynamic_123",
      piSessionId: "pi-A",
      memberPids: { analyst: 10, coder: 11 },
    });
    const result = detectInterruptedHints({
      ...base,
      entries: [linkEntry("mx4zzc6x-z5rn", "_dynamic_123")],
      readManifest: (path) => (path.includes("/_dynamic_123/") ? m : null),
      listTeamDirs: () => ["_dynamic_123"],
      isAlive: (pid) => pid === 10,
    });

    expect(result.candidates).toEqual([
      {
        sessionId: "mx4zzc6x-z5rn",
        displayName: UNNAMED_TEAM_DISPLAY,
        lastActiveAt: T1,
        startedMembers: 2,
        liveMemberPids: 1,
      },
    ]);
    expect(result.signature).toBe("mx4zzc6x-z5rn");
  });

  it("filters stopped and foreign-owned sessions", () => {
    const stopped = manifest({ sessionId: "s-stopped", status: "stopped" });
    const foreign = manifest({ sessionId: "s-foreign", piSessionId: "pi-B" });
    const mine = manifest({ sessionId: "s-mine", piSessionId: "pi-A" });
    const byId: Record<string, TeamSessionManifest> = {
      "s-stopped": stopped,
      "s-foreign": foreign,
      "s-mine": mine,
    };
    const result = detectInterruptedHints({
      ...base,
      entries: [
        linkEntry("s-stopped", "t"),
        linkEntry("s-foreign", "t"),
        linkEntry("s-mine", "t"),
      ],
      readManifest: (path) => {
        const id = path.split("/").slice(-2)[0];
        return byId[id] ?? null;
      },
      listTeamDirs: () => [],
    });
    expect(result.candidates.map((c) => c.sessionId)).toEqual(["s-mine"]);
  });

  it("reads at most MAX_HINT_CANDIDATES manifests", () => {
    const readManifest = vi.fn(() => manifest({ piSessionId: "pi-A" }));
    const entries = Array.from({ length: MAX_HINT_CANDIDATES + 2 }, (_, i) =>
      linkEntry(`s-${i}`, "think-tank-dev")
    );
    const result = detectInterruptedHints({
      ...base,
      entries,
      readManifest,
      listTeamDirs: () => [],
    });
    expect(readManifest.mock.calls.length).toBeLessThanOrEqual(MAX_HINT_CANDIDATES);
    expect(result.candidates.length).toBeLessThanOrEqual(MAX_HINT_CANDIDATES);
  });
});

describe("maybeShowInterruptedHint — 接线判定", () => {
  const baseDeps = () => ({
    rootDir: "/root",
    mode: "tui",
    reason: "startup",
    sessionActive: false,
    currentPiSessionId: "pi-A",
    entries: [linkEntry("mx4zzc6x-z5rn", "think-tank-dev")] as readonly unknown[],
    contextEntries: [] as readonly unknown[],
    readManifest: () => manifest({ piSessionId: "pi-A" }),
    listTeamDirs: () => ["think-tank-dev"],
    isAlive: () => false,
    now: NOW,
    setFooter: vi.fn(),
    appendEntry: vi.fn(),
  });

  it("startup with a pointer → footer + exactly one entry", () => {
    const deps = baseDeps();
    const result = maybeShowInterruptedHint(deps);

    expect(result.appended).toBe(true);
    expect(deps.setFooter).toHaveBeenCalledWith("⚠️ 团队会话未恢复 — /team resume --all");
    expect(deps.appendEntry).toHaveBeenCalledTimes(1);
    const [customType, data] = (deps.appendEntry as any).mock.calls[0];
    expect(customType).toBe(TEAM_RESUME_HINT_CUSTOM_TYPE);
    expect(data).toMatchObject({ v: 1, detectedAt: NOW, signature: "mx4zzc6x-z5rn" });
    expect(data.sessions).toEqual([
      { sessionId: "mx4zzc6x-z5rn", displayName: "think-tank-dev", lastActiveAt: T1, startedMembers: 2, liveMemberPids: 0 },
    ]);
  });

  it("process /resume (reason resume) behaves the same", () => {
    const deps = { ...baseDeps(), reason: "resume" };
    expect(maybeShowInterruptedHint(deps).appended).toBe(true);
  });

  it.each(["new", "fork", "reload", undefined])("reason %s → 零提示，零写入", (reason) => {
    const deps = { ...baseDeps(), reason };
    expect(maybeShowInterruptedHint(deps)).toEqual({ candidates: 0, appended: false });
    expect(deps.setFooter).not.toHaveBeenCalled();
    expect(deps.appendEntry).not.toHaveBeenCalled();
  });

  it("non-TUI mode (-p / json / rpc) → 静默", () => {
    const deps = { ...baseDeps(), mode: "json" };
    expect(maybeShowInterruptedHint(deps)).toEqual({ candidates: 0, appended: false });
    expect(deps.setFooter).not.toHaveBeenCalled();
    expect(deps.appendEntry).not.toHaveBeenCalled();
  });

  it("already-active team session → 零提示", () => {
    const deps = { ...baseDeps(), sessionActive: true };
    expect(maybeShowInterruptedHint(deps)).toEqual({ candidates: 0, appended: false });
    expect(deps.appendEntry).not.toHaveBeenCalled();
  });

  it("no candidates → clears the footer (stale status from a previous session)", () => {
    const deps = {
      ...baseDeps(),
      entries: [],
      readManifest: vi.fn(() => null),
    };
    expect(maybeShowInterruptedHint(deps)).toEqual({ candidates: 0, appended: false });
    expect(deps.setFooter).toHaveBeenCalledWith(undefined);
    expect(deps.readManifest).not.toHaveBeenCalled();
  });

  it("dedupes by signature against the COMPACTION-VISIBLE entries", () => {
    const existing = {
      type: "custom",
      customType: TEAM_RESUME_HINT_CUSTOM_TYPE,
      data: { v: 1, detectedAt: T1, signature: "mx4zzc6x-z5rn", sessions: [] },
    };
    const deps = { ...baseDeps(), contextEntries: [existing] };
    const result = maybeShowInterruptedHint(deps);
    expect(result).toEqual({ candidates: 1, appended: false });
    // 底栏照常显示（它是「现在仍有效」的实时信号）
    expect(deps.setFooter).toHaveBeenCalledWith("⚠️ 团队会话未恢复 — /team resume --all");
    expect(deps.appendEntry).not.toHaveBeenCalled();
  });

  it("appends again after compaction dropped the old entry", () => {
    // 旧条目还在 getEntries() 里，但已不在 buildContextEntries() 里（被压缩挤掉）
    const deps = {
      ...baseDeps(),
      entries: [
        { type: "custom", customType: TEAM_RESUME_HINT_CUSTOM_TYPE, data: { v: 1, signature: "mx4zzc6x-z5rn" } },
        linkEntry("mx4zzc6x-z5rn", "think-tank-dev"),
      ],
      contextEntries: [] as readonly unknown[],
    };
    expect(maybeShowInterruptedHint(deps).appended).toBe(true);
  });
});

describe("findHintEntryWithSignature", () => {
  it("only matches hint entries carrying the same signature", () => {
    const entry = (signature: string) => ({
      type: "custom",
      customType: TEAM_RESUME_HINT_CUSTOM_TYPE,
      data: { v: 1, signature },
    });
    expect(findHintEntryWithSignature([entry("a")], "a")).toBe(true);
    expect(findHintEntryWithSignature([entry("b")], "a")).toBe(false);
    expect(findHintEntryWithSignature([], "a")).toBe(false);
    expect(findHintEntryWithSignature([null, "x", { type: "custom" }] as any, "a")).toBe(false);
  });
});

describe("listTeamDirsUnderSessions", () => {
  let rootDir: string;

  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    rootDir = mkdtempSync(join(tmpdir(), "hint-dirs-"));
  });

  it("returns [] when the sessions root does not exist (fail-open)", () => {
    expect(listTeamDirsUnderSessions(rootDir)).toEqual([]);
  });

  it("lists only directories under <root>/sessions", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(join(rootDir, "sessions", "team-a"), { recursive: true });
    mkdirSync(join(rootDir, "sessions", "team-b"), { recursive: true });
    writeFileSync(join(rootDir, "sessions", "not-a-dir"), "x");
    expect(listTeamDirsUnderSessions(rootDir).sort()).toEqual(["team-a", "team-b"]);
  });
});
