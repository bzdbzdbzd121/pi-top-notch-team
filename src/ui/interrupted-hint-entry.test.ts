import { describe, it, expect, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { renderInterruptedHint } from "./interrupted-hint-entry";
import { TEAM_RESUME_HINT_CUSTOM_TYPE } from "../session/interrupted-hint";

const T1 = new Date(2026, 11, 2, 3, 10).getTime();
const T2 = new Date(2026, 11, 3, 9, 30).getTime();

/** Theme stub: records which color was asked for and yields the text unchanged. */
function themeStub() {
  const calls: Array<[string, string]> = [];
  const theme = {
    fg: vi.fn((color: string, text: string) => {
      calls.push([color, text]);
      return text;
    }),
  } as unknown as Theme;
  return { theme, calls };
}

function entry(data: unknown) {
  return { type: "custom", customType: TEAM_RESUME_HINT_CUSTOM_TYPE, id: "e1", timestamp: T1, data } as any;
}

const SESSION = {
  sessionId: "mx4zzc6x-z5rn",
  displayName: "think-tank-dev",
  lastActiveAt: T1,
  startedMembers: 2,
  liveMemberPids: 0,
};

describe("renderInterruptedHint", () => {
  it("renders the warning block with the exact resume command", () => {
    const { theme, calls } = themeStub();

    const component = renderInterruptedHint(
      entry({ v: 1, detectedAt: T2, signature: "mx4zzc6x-z5rn", sessions: [SESSION] }),
      { expanded: false },
      theme
    );

    expect(component).toBeDefined();
    const lines = component!.render(120).join("\n");
    expect(lines).toContain("团队会话没有正常结束");
    expect(lines).toContain("/team resume mx4zzc6x-z5rn --all");
    expect(lines).toContain("think-tank-dev");
    // warning 色是唯一的上色调用（不混用其它语义色）
    expect(calls.map(([color]) => color)).toEqual(["warning"]);
  });

  it("survives a narrow terminal (rendering must not throw)", () => {
    const { theme } = themeStub();
    const component = renderInterruptedHint(
      entry({ v: 1, detectedAt: T2, signature: "s", sessions: [SESSION] }),
      { expanded: false },
      theme
    )!;
    expect(() => component.render(20)).not.toThrow();
    expect(component.render(20).length).toBeGreaterThan(0);
  });

  it("returns undefined for malformed data (entry is then skipped by pi)", () => {
    const { theme } = themeStub();
    expect(renderInterruptedHint(entry(undefined), { expanded: false }, theme)).toBeUndefined();
    expect(renderInterruptedHint(entry({ v: 1, sessions: [] }), { expanded: false }, theme)).toBeUndefined();
    expect(renderInterruptedHint(entry({ v: 1, sessions: "nope" }), { expanded: false }, theme)).toBeUndefined();
    expect(renderInterruptedHint(undefined as any, { expanded: false }, theme)).toBeUndefined();
  });

  it("shows the live-pid warning when members may still be running", () => {
    const { theme } = themeStub();
    const component = renderInterruptedHint(
      entry({ v: 1, detectedAt: T2, signature: "s", sessions: [{ ...SESSION, liveMemberPids: 1 }] }),
      { expanded: false },
      theme
    )!;
    expect(component.render(120).join("\n")).toContain("仍在运行");
  });
});
