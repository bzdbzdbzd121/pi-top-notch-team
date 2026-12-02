import { describe, it, expect, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  appendTeamSessionLink,
  findTeamSessionPointers,
  MAX_TEAM_SESSION_POINTERS,
  TEAM_SESSION_LINK_CUSTOM_TYPE,
} from "./team-link";
import { SESSION_ENTRY_NOTICE_CUSTOM_TYPE } from "../prompts/session-transition-notice";

/**
 * A target that behaves exactly like pi's `ExtensionAPI.appendEntry`: it
 * delegates to `SessionManager.appendCustomEntry` (dist/core/agent-session.js).
 *
 * The REAL session manager matters here: the reader depends on the PERSISTED
 * shape (`type: "custom"` + `data`), and that shape is an upstream contract, not
 * something a hand-written fixture can confirm. Note the shape is NOT
 * `role: "custom"` — that is what a custom message looks like after
 * `convertToLlm`, long after the entry is stored, and reading it back is
 * impossible (see the negative case below).
 */
function realSessionManagerTarget() {
  const sessionManager = SessionManager.inMemory(process.cwd());
  return {
    sessionManager,
    pi: {
      appendEntry: (customType: string, data?: unknown) =>
        sessionManager.appendCustomEntry(customType, data),
    },
  };
}

function linkEntry(sessionId: string, teamName: string) {
  return {
    type: "custom",
    customType: TEAM_SESSION_LINK_CUSTOM_TYPE,
    data: { v: 1, teamName, sessionId },
  };
}

function noticeEntry(sessionId: string | null, teamName: string, kind = "session-entry") {
  return {
    type: "custom_message",
    customType: SESSION_ENTRY_NOTICE_CUSTOM_TYPE,
    content: "…",
    display: false,
    details: { kind, teamName, sessionId, variant: "dispatch" },
  };
}

describe("appendTeamSessionLink", () => {
  it("round-trips through the real session manager as type:\"custom\" + data", () => {
    const { sessionManager, pi } = realSessionManagerTarget();

    appendTeamSessionLink(pi, { teamName: "team-a", sessionId: "sid-1" });

    const entries: any[] = sessionManager.getEntries();
    const stored = entries.find((e) => e?.customType === TEAM_SESSION_LINK_CUSTOM_TYPE);
    expect(stored).toBeDefined();
    expect(stored.type).toBe("custom");
    // 形状 = v + teamName + sessionId。不存 at：时间戳由条目自身的 timestamp 承担
    expect(stored.data).toEqual({ v: 1, teamName: "team-a", sessionId: "sid-1" });
    // The reader path is fed by exactly what was persisted — no re-shaping.
    expect(findTeamSessionPointers(entries)).toEqual([
      { teamName: "team-a", sessionId: "sid-1", source: "link" },
    ]);
  });

  it("is fail-open: a throwing appendEntry never breaks the caller", () => {
    const pi = {
      appendEntry: vi.fn(() => {
        throw new Error("no session file");
      }),
    };
    expect(() => appendTeamSessionLink(pi, { teamName: "team-a", sessionId: "sid-1" })).not.toThrow();
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
  });

  it("is a no-op without a session id (--no-session / not yet started)", () => {
    const pi = { appendEntry: vi.fn() };
    appendTeamSessionLink(pi, { teamName: "team-a", sessionId: null });
    appendTeamSessionLink(pi, { teamName: "team-a", sessionId: undefined });
    appendTeamSessionLink(pi, { teamName: "team-a", sessionId: "" });
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });
});

describe("findTeamSessionPointers", () => {
  it("recognizes both shapes (custom link entry, session-entry notice)", () => {
    // 最新在前：notice 在后，所以排第一
    expect(
      findTeamSessionPointers([linkEntry("sid-1", "team-a"), noticeEntry("sid-2", "team-b")])
    ).toEqual([
      { teamName: "team-b", sessionId: "sid-2", source: "notice" },
      { teamName: "team-a", sessionId: "sid-1", source: "link" },
    ]);
  });

  it("ignores the post-conversion role:\"custom\" shape and plain text mentions", () => {
    const entries = [
      { role: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE, data: { v: 1, teamName: "a", sessionId: "sid-1" } },
      { role: "user", content: "团队会话位于 sessions/team-a/sid-2/.shared-context.md" },
      { type: "message", message: { role: "assistant", content: "已进入团队会话 team-b" } },
      null,
      "not an entry",
    ];
    expect(findTeamSessionPointers(entries as any)).toEqual([]);
  });

  it("drops entries with a missing session id and notices of another kind", () => {
    const entries = [
      linkEntry("", "team-a"),
      { type: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE },
      { type: "custom", customType: TEAM_SESSION_LINK_CUSTOM_TYPE, data: { teamName: "team-a" } },
      noticeEntry(null, "team-b"),
      noticeEntry("sid-3", "team-c", "resume"), // 只有 kind:"session-entry" 才是指针
    ];
    expect(findTeamSessionPointers(entries as any)).toEqual([]);
  });

  it("dedupes by session id keeping the LAST team name (rename → newest wins)", () => {
    const entries = [
      linkEntry("sid-1", "old-name"),
      linkEntry("sid-2", "other"),
      linkEntry("sid-1", "new-name"),
    ];
    // 最新在前：sid-1 的最后一条指针在历史末尾 → 排第一
    expect(findTeamSessionPointers(entries)).toEqual([
      { teamName: "new-name", sessionId: "sid-1", source: "link" },
      { teamName: "other", sessionId: "sid-2", source: "link" },
    ]);
  });

  it("dedupes a link and a notice for the same session (newest occurrence wins)", () => {
    const entries = [noticeEntry("sid-1", "team-a"), linkEntry("sid-1", "team-a")];
    expect(findTeamSessionPointers(entries)).toEqual([
      { teamName: "team-a", sessionId: "sid-1", source: "link" },
    ]);
  });

  it("keeps only the most recent MAX_TEAM_SESSION_POINTERS sessions, in appearance order", () => {
    const entries = Array.from({ length: MAX_TEAM_SESSION_POINTERS + 2 }, (_, i) =>
      linkEntry(`sid-${i}`, `team-${i}`)
    );
    const pointers = findTeamSessionPointers(entries);
    expect(pointers.map((p) => p.sessionId)).toEqual(["sid-6", "sid-5", "sid-4", "sid-3", "sid-2"]);
    // 上限可覆盖（阶段 3 不需要，但保持纯函数可测）
    expect(findTeamSessionPointers(entries, 1).map((p) => p.sessionId)).toEqual(["sid-6"]);
    expect(findTeamSessionPointers(entries, 0)).toEqual([]);
  });

  it("returns an empty list for an empty or non-array entry list", () => {
    expect(findTeamSessionPointers([])).toEqual([]);
    expect(findTeamSessionPointers(undefined as any)).toEqual([]);
  });
});
