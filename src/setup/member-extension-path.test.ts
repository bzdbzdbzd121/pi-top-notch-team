import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveMemberExtensionPath } from "./member-lifecycle";

describe("resolveMemberExtensionPath", () => {
  it("解析到仓库根 member.ts（当前布局，与旧相对路径结果一致）", () => {
    const path = resolveMemberExtensionPath();
    const expected = resolve(dirname(fileURLToPath(import.meta.url)), "../../member.ts");
    expect(path).toBe(expected);
    expect(basename(path)).toBe("member.ts");
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain("TEAM_ROLE");
  });
});
