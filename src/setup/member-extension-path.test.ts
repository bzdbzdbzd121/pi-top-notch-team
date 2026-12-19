import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectDuplicateStart, resolveMemberExtensionPath } from "./member-lifecycle";
import type { DuplicateStartBlock as CompatDuplicateStartBlock } from "./member-lifecycle";
import { detectDuplicateStart as leafDetectDuplicateStart } from "../process/duplicate-start";

describe("resolveMemberExtensionPath", () => {
  it("解析到仓库根 member.ts（当前布局，与旧相对路径结果一致）", () => {
    const path = resolveMemberExtensionPath();
    const expected = resolve(dirname(fileURLToPath(import.meta.url)), "../../member.ts");
    expect(path).toBe(expected);
    expect(basename(path)).toBe("member.ts");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("TEAM_ROLE");
  });

  it("member-lifecycle 保留 detectDuplicateStart / DuplicateStartBlock 再导出", () => {
    expect(detectDuplicateStart).toBe(leafDetectDuplicateStart);
    const block: CompatDuplicateStartBlock = { reason: "running", pid: 1 };
    expect(block.reason).toBe("running");
  });
});
