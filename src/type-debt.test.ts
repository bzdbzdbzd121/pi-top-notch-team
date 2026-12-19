import { describe, it, expect } from "vitest";
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

function productionFiles(): string[] {
  const all = walk(join(ROOT, "src")).concat([join(ROOT, "index.ts"), join(ROOT, "member.ts")]);
  return all
    .map((p) => relative(ROOT, p).replace(/\\/g, "/"))
    .filter((p) => !p.endsWith(".test.ts") && !p.startsWith("src/test/"));
}

/** 阶段 4 的类型债白名单：仅 TypeBox 运行时豁免（3 处，均带理由注释）。 */
const ANY_WHITELIST: Record<string, number> = {
  "src/tools/tl-tools.ts": 2,
  "member.ts": 1,
};

describe("类型债守卫（生产代码）", () => {
  it("显式 any 仅剩 TypeBox 豁免白名单（≤3 处）且带理由注释", () => {
    const counts: Record<string, number> = {};
    for (const rel of productionFiles()) {
      const text = readFileSync(join(ROOT, rel), "utf-8");
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      let count = 0;
      const visit = (node: ts.Node): void => {
        if (node.kind === ts.SyntaxKind.AnyKeyword) count++;
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (count > 0) counts[rel] = count;
    }
    expect(counts).toEqual(ANY_WHITELIST);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3);
    for (const rel of Object.keys(ANY_WHITELIST)) {
      expect(readFileSync(join(ROOT, rel), "utf-8")).toContain("TypeBox");
    }
  });

  it("无 as unknown as / catch any / @ts-ignore / @ts-expect-error（生产代码）", () => {
    const offenders: string[] = [];
    for (const rel of productionFiles()) {
      const text = readFileSync(join(ROOT, rel), "utf-8");
      if (/\bas unknown as\b/.test(text)) offenders.push(`${rel}: as unknown as`);
      if (/\bcatch\s*\(\s*\w+\s*:\s*any\s*\)/.test(text)) offenders.push(`${rel}: catch any`);
      if (/@ts-ignore|@ts-expect-error/.test(text)) offenders.push(`${rel}: ts directive`);
    }
    expect(offenders).toEqual([]);
  });
});
