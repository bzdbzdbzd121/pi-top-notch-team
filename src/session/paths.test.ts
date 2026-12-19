import { describe, it, expect } from "vitest";
import { join } from "node:path";
import {
  sessionsRoot,
  sessionDir,
  manifestPath,
  sharedContextPath,
  memberSessionDir,
} from "./paths";

describe("session path helpers", () => {
  it("严格拼接既有目录布局（含/不含 sessionId）", () => {
    expect(sessionsRoot("/root")).toBe(join("/root", "sessions"));
    expect(sessionDir("/root", "team", "sid")).toBe(join("/root", "sessions", "team", "sid"));
    expect(sessionDir("/root", "team", null)).toBe(join("/root", "sessions", "team"));
    expect(sessionDir("/root", "team", "")).toBe(join("/root", "sessions", "team"));
    expect(manifestPath("/root", "team", "sid")).toBe(
      join("/root", "sessions", "team", "sid", "session.json")
    );
    expect(sharedContextPath("/root", "team", "sid")).toBe(
      join("/root", "sessions", "team", "sid", ".shared-context.md")
    );
    expect(sharedContextPath("/root", "team", null)).toBe(
      join("/root", "sessions", "team", ".shared-context.md")
    );
    expect(memberSessionDir("/root", "team", "sid", "coder")).toBe(
      join("/root", "sessions", "team", "sid", "coder")
    );
    expect(memberSessionDir("/root", "team", null, "coder")).toBe(
      join("/root", "sessions", "team", "coder")
    );
  });
});
