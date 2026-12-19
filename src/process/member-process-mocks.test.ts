import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as memberProcess from "./member-process";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function listTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTestFiles(path));
    else if (entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

describe("hasSessionFiles 导出位置与整模块替身完整性", () => {
  it("member-process.ts 保留 hasSessionFiles 导出", () => {
    expect(typeof memberProcess.hasSessionFiles).toBe("function");
  });

  it("所有 vi.mock(member-process) 的整模块替身都提供 hasSessionFiles", () => {
    const mocked: string[] = [];
    const mockStart = /vi\.mock\(\s*["'][^"']*member-process["']\s*,\s*\(\)\s*=>\s*\(\{/g;
    for (const file of listTestFiles(SRC_ROOT)) {
      const text = readFileSync(file, "utf-8");
      let match: RegExpExecArray | null;
      while ((match = mockStart.exec(text))) {
        const start = match.index;
        const end = text.indexOf("}));", start);
        const block = text.slice(start, end === -1 ? text.length : end);
        expect(
          block,
          `${relative(process.cwd(), file)} 的 member-process 整模块替身缺少 hasSessionFiles`
        ).toContain("hasSessionFiles");
        mocked.push(relative(process.cwd(), file));
      }
    }
    expect(mocked.length).toBeGreaterThanOrEqual(7);
  });
});
