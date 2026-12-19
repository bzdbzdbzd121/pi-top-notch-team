import { describe, it, expect } from "vitest";
import { formatMemberRosterLines } from "./member-roster";
import type { TeamDefinition } from "../team/definition";

describe("formatMemberRosterLines", () => {
  it("按既有模板逐字节输出（label 缺省回退 name，prompt 截前 80 字）", () => {
    const team: TeamDefinition = {
      name: "t",
      description: "d",
      members: [
        { name: "coder", label: "编码员", systemPrompt: "x".repeat(100) },
        { name: "reviewer", systemPrompt: "审查" },
      ],
    };
    const lines = formatMemberRosterLines(team);
    expect(lines).toBe(
      `  - coder（编码员）— ${"x".repeat(80)}\n  - reviewer（reviewer）— 审查`
    );
  });

  it("空名册返回调用方给定的占位（默认空串）", () => {
    const empty: TeamDefinition = { name: "t", description: "d", members: [] };
    expect(formatMemberRosterLines(empty)).toBe("");
    expect(formatMemberRosterLines(empty, "  （尚无成员）")).toBe("  （尚无成员）");
  });
});
