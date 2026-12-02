import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getManifestPath,
  readManifestFile,
  listSessionManifests,
  syncActiveManifest,
  markManifestStopped,
  setManifestRuntimeContext,
  resetManifestRuntimeContext,
  setManifestPiSessionId,
} from "./manifest";
import { startSession, endSession, markSharedContextWritten } from "./state";
import type { TeamDefinition } from "../team/definition";

const team: TeamDefinition = {
  name: "think-tank",
  description: "测试团队",
  members: [
    { name: "analyst", label: "分析员", systemPrompt: "分析" },
    { name: "coder", label: "编码员", systemPrompt: "编码" },
  ],
};

let rootDir: string;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "manifest-test-"));
  process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
  resetManifestRuntimeContext();
  // 所有权字段是模块级状态（刻意不随 resetManifestRuntimeContext 清理），
  // 测试间必须显式归零，否则用例互相污染。
  setManifestPiSessionId(undefined);
});

afterEach(() => {
  endSession();
  resetManifestRuntimeContext();
  rmSync(rootDir, { recursive: true, force: true });
  delete process.env.TOP_NOTCH_TEAM_ROOT;
});

describe("manifest sync", () => {
  it("returns true when the manifest was written, false without an active session", () => {
    // No active session → nothing written (rename transaction relies on this).
    expect(syncActiveManifest()).toBe(false);

    startSession(team, { sessionId: "s1" });
    expect(syncActiveManifest()).toBe(true);
    expect(readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))).not.toBeNull();

    endSession();
    expect(syncActiveManifest()).toBe(false);
  });

  it("returns false when the write fails", () => {
    startSession(team, { sessionId: "s1" });
    // A file where the sessions directory must be forces a real fs failure
    // (mkdir/write under a non-directory) — syncActiveManifest stays fail-open.
    rmSync(join(rootDir, "sessions"), { recursive: true, force: true });
    writeFileSync(join(rootDir, "sessions"), "not a directory", "utf-8");
    expect(syncActiveManifest()).toBe(false);
  });

  it("writes a manifest for the active session", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest();

    const path = getManifestPath(rootDir, "think-tank", "s1");
    const m = readManifestFile(path);
    expect(m).not.toBeNull();
    expect(m!.teamName).toBe("think-tank");
    expect(m!.sessionId).toBe("s1");
    expect(m!.status).toBe("active");
    expect(m!.members.map((x) => x.name)).toEqual(["analyst", "coder"]);
    expect(m!.sharedContextWritten).toBe(false);
    expect(m!.startedMembers).toEqual([]);
  });

  it("is a no-op when no session is active", () => {
    syncActiveManifest();
    expect(listSessionManifests(rootDir)).toEqual([]);
  });

  it("accumulates started members and pids across syncs", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest({ startedMember: { name: "analyst", pid: 111 } });
    syncActiveManifest({ startedMember: { name: "coder", pid: 222 } });

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.startedMembers.sort()).toEqual(["analyst", "coder"]);
    expect(m.memberPids).toEqual({ analyst: 111, coder: 222 });

    syncActiveManifest({ stoppedMember: "analyst" });
    const m2 = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m2.startedMembers).toEqual(["coder"]);
    expect(m2.memberPids).toEqual({ coder: 222 });
  });

  it("releasedMember clears the pid but keeps the member in startedMembers (休眠仍可被 /team resume 重启)", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest({ startedMember: { name: "analyst", pid: 111 } });
    syncActiveManifest({ startedMember: { name: "coder", pid: 222 } });

    syncActiveManifest({ releasedMember: "analyst" });

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.startedMembers.sort()).toEqual(["analyst", "coder"]);
    expect(m.memberPids).toEqual({ coder: 222 });
    // 二次释放同一成员幂等（不抛错、不影响其它字段）
    syncActiveManifest({ releasedMember: "analyst" });
    const m2 = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m2.memberPids).toEqual({ coder: 222 });
  });

  it("persists goal patches and keeps them across unrelated syncs", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest({ goal: { text: "完成任务", criteria: "- 全部通过" } });
    syncActiveManifest({ startedMember: { name: "analyst", pid: 1 } });

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.goal).toEqual({ text: "完成任务", criteria: "- 全部通过" });

    syncActiveManifest({ goal: null });
    const m2 = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m2.goal).toBeNull();
  });

  it("captures sharedContextWritten from session state", () => {
    startSession(team, { sessionId: "s1" });
    markSharedContextWritten();
    syncActiveManifest();
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.sharedContextWritten).toBe(true);
  });

  it("captures dynamic flags from the runtime context", () => {
    startSession(team, { sessionId: "s1", origin: "agent" });
    setManifestRuntimeContext({ isDynamic: true, dynamicPhase: "execution", agentInitiatedTask: "做一件事" });
    syncActiveManifest();

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.isDynamic).toBe(true);
    expect(m.dynamicPhase).toBe("execution");
    expect(m.origin).toBe("agent");
    expect(m.agentInitiatedTask).toBe("做一件事");
  });
});

describe("piSessionId 所有权字段", () => {
  it("records the current pi session id on sync (version stays 1)", () => {
    startSession(team, { sessionId: "s1" });
    setManifestPiSessionId("pi-A");
    syncActiveManifest();

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.piSessionId).toBe("pi-A");
    expect(m.version).toBe(1);
  });

  it("keeps the field after /team stop (status flips, owner stays)", () => {
    startSession(team, { sessionId: "s1" });
    setManifestPiSessionId("pi-A");
    syncActiveManifest();
    endSession();

    markManifestStopped("think-tank", "s1");
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.status).toBe("stopped");
    expect(m.piSessionId).toBe("pi-A");
  });

  it("overwrites the owner when another pi session resumes the same team session", () => {
    startSession(team, { sessionId: "s1" });
    setManifestPiSessionId("pi-A");
    syncActiveManifest();
    endSession();
    markManifestStopped("think-tank", "s1");

    // 另一个 pi 会话恢复同一团队会话：覆盖语义，绝不沿用旧所有者
    setManifestPiSessionId("pi-B");
    startSession(team, { sessionId: "s1" });
    syncActiveManifest({ status: "active" });

    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.piSessionId).toBe("pi-B");
  });

  it("survives resetManifestRuntimeContext (same-process /team stop → /team start)", () => {
    setManifestPiSessionId("pi-A");
    startSession(team, { sessionId: "s1" });
    syncActiveManifest();
    endSession();
    markManifestStopped("think-tank", "s1");
    resetManifestRuntimeContext(); // teardown 清理团队会话生命周期状态

    startSession(team, { sessionId: "s2" });
    syncActiveManifest();
    const m2 = readManifestFile(getManifestPath(rootDir, "think-tank", "s2"))!;
    expect(m2.piSessionId).toBe("pi-A");
  });

  it("omits the field when the pi session id is unknown, and never falls back to the old value", () => {
    startSession(team, { sessionId: "s1" });
    setManifestPiSessionId("pi-A");
    syncActiveManifest();

    setManifestPiSessionId(undefined);
    expect(() => syncActiveManifest()).not.toThrow();
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.piSessionId).toBeUndefined();
    expect("piSessionId" in m).toBe(false);
  });

  it("reads legacy manifests without the field", () => {
    const dir = join(rootDir, "sessions", "legacy-team", "s-legacy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.json"), JSON.stringify({
      version: 1, teamName: "legacy-team", sessionId: "s-legacy", origin: "user",
      isDynamic: false, dynamicPhase: "execution", status: "active",
      startedAt: 1, lastActiveAt: 2, sharedContextWritten: false, goal: null,
      agentInitiatedTask: null, members: [], startedMembers: [], memberPids: {},
    }));

    const legacy = readManifestFile(getManifestPath(rootDir, "legacy-team", "s-legacy"));
    expect(legacy).not.toBeNull();
    expect(legacy!.piSessionId).toBeUndefined();
  });
});

describe("markManifestStopped", () => {
  it("marks the manifest stopped and clears pids without deleting the dir", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest({ startedMember: { name: "analyst", pid: 111 } });
    endSession();

    markManifestStopped("think-tank", "s1");
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.status).toBe("stopped");
    expect(m.memberPids).toEqual({});
    // startedMembers preserved — resume restarts exactly this set
    expect(m.startedMembers).toEqual(["analyst"]);
    expect(existsSync(join(rootDir, "sessions", "think-tank", "s1"))).toBe(true);
  });
});

describe("listSessionManifests", () => {
  it("scans across teams and sorts by lastActiveAt desc", () => {
    startSession(team, { sessionId: "s-old" });
    syncActiveManifest();
    // Force an older timestamp
    const oldPath = getManifestPath(rootDir, "think-tank", "s-old");
    const oldM = readManifestFile(oldPath)!;
    oldM.lastActiveAt = 1000;
    writeFileSync(oldPath, JSON.stringify(oldM));
    endSession();

    startSession({ ...team, name: "dev-team" }, { sessionId: "s-new" });
    syncActiveManifest();
    endSession();

    const list = listSessionManifests(rootDir);
    expect(list.map((e) => e.manifest.sessionId)).toEqual(["s-new", "s-old"]);
  });

  it("skips corrupt manifests", () => {
    const dir = join(rootDir, "sessions", "bad-team", "s1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.json"), "{not json");
    expect(listSessionManifests(rootDir)).toEqual([]);
  });

  it("records the process cwd on sync", () => {
    startSession(team, { sessionId: "s1" });
    syncActiveManifest();
    const m = readManifestFile(getManifestPath(rootDir, "think-tank", "s1"))!;
    expect(m.cwd).toBe(process.cwd());
  });

  it("filters by cwd when the option is given", () => {
    // One manifest from this cwd (via sync)…
    startSession(team, { sessionId: "s-here" });
    syncActiveManifest();
    endSession();
    // …and one from another directory (written directly)
    const otherDir = join(rootDir, "sessions", "other-team", "s-else");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "session.json"), JSON.stringify({
      version: 1, teamName: "other-team", sessionId: "s-else", origin: "user",
      isDynamic: false, dynamicPhase: "execution", status: "active",
      startedAt: 1, lastActiveAt: 2, cwd: "/elsewhere",
      sharedContextWritten: true, goal: null, agentInitiatedTask: null,
      members: [], startedMembers: [], memberPids: {},
    }));

    expect(listSessionManifests(rootDir).map((e) => e.manifest.sessionId).sort())
      .toEqual(["s-else", "s-here"]);
    expect(listSessionManifests(rootDir, { cwd: process.cwd() }).map((e) => e.manifest.sessionId))
      .toEqual(["s-here"]);
    expect(listSessionManifests(rootDir, { cwd: "/elsewhere" }).map((e) => e.manifest.sessionId))
      .toEqual(["s-else"]);
  });
});
