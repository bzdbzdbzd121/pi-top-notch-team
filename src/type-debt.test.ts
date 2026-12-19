import { describe, it, expect } from "vitest";
import ts from "typescript";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 阶段 7 类型债棘轮口径（固定、可复现）：
 * - 扫描范围：生产源码 `index.ts`、`member.ts`、`src/**\/*.ts`；排除 `*.test.ts` 与 `src/test/**`。
 * - `any`：TypeScript AST 的 `AnyKeyword` 节点计数（按文件、排除注释/字符串；显式 `: any`/
 *   `as any`/泛型实参中的 any 都计入）。白名单按文件精确计数：新增即不匹配；减少后需同步下调
 *   白名单（只降不升）。
 * - `as unknown as` / `catch (...: any)` / `@ts-ignore` / `@ts-expect-error`：固定源码正则扫描
 *   （不做注释剔除，宁可误报也不漏报；生产代码当前要求 0 处）。命中后应改写代码/注释，不得放宽规则。
 */
export const ANY_WHITELIST: Record<string, number> = {
  "src/tools/tl-tools.ts": 2,
  "member.ts": 1,
};

const AS_UNKNOWN_AS_PATTERN = /\bas unknown as\b/;
const CATCH_ANY_PATTERN = /\bcatch\s*\(\s*[A-Za-z_$][\w$]*\s*:\s*any\s*\)/;
const TS_IGNORE_PATTERN = /@ts-ignore/;
const TS_EXPECT_ERROR_PATTERN = /@ts-expect-error/;

export interface TypeDebtReport {
  anyCounts: Record<string, number>;
  asUnknownAs: string[];
  catchAny: string[];
  tsDirectives: string[];
}

function walk(root: string, dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test") continue;
      out.push(...walk(root, p));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(relative(root, p).replace(/\\/g, "/"));
    }
  }
  return out;
}

function productionFiles(root: string): string[] {
  const all = walk(root, join(root, "src"));
  for (const rel of ["index.ts", "member.ts"]) {
    if (existsSync(join(root, rel))) all.push(rel);
  }
  return [...new Set(all)].filter((p) => !p.endsWith(".test.ts") && !p.startsWith("src/test/"));
}

function countAnyKeyword(text: string, rel: string): number {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) count++;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
}

export function scanTypeDebt(root: string): TypeDebtReport {
  const anyCounts: Record<string, number> = {};
  const asUnknownAs: string[] = [];
  const catchAny: string[] = [];
  const tsDirectives: string[] = [];
  for (const rel of productionFiles(root)) {
    const text = readFileSync(join(root, rel), "utf8");
    const count = countAnyKeyword(text, rel);
    if (count > 0) anyCounts[rel] = count;
    if (AS_UNKNOWN_AS_PATTERN.test(text)) asUnknownAs.push(`${rel}: as unknown as`);
    if (CATCH_ANY_PATTERN.test(text)) catchAny.push(`${rel}: catch any`);
    if (TS_IGNORE_PATTERN.test(text)) tsDirectives.push(`${rel}: @ts-ignore`);
    if (TS_EXPECT_ERROR_PATTERN.test(text)) tsDirectives.push(`${rel}: @ts-expect-error`);
  }
  return { anyCounts, asUnknownAs, catchAny, tsDirectives };
}

/** 返回全部棘轮违规（空数组 = 通过）；默认使用当前唯一豁免的 TypeBox 白名单。 */
export function findTypeDebtViolations(
  root: string,
  whitelist: Record<string, number> = ANY_WHITELIST
): string[] {
  const report = scanTypeDebt(root);
  const violations: string[] = [];
  const files = [...new Set([...Object.keys(whitelist), ...Object.keys(report.anyCounts)])].sort();
  for (const file of files) {
    const expected = whitelist[file] ?? 0;
    const actual = report.anyCounts[file] ?? 0;
    if (expected !== actual) {
      violations.push(`any count mismatch: ${file} (expected ${expected}, actual ${actual})`);
    }
  }
  violations.push(...report.asUnknownAs, ...report.catchAny, ...report.tsDirectives);
  return violations;
}

function withFixture(files: Record<string, string>, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "type-debt-guard-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("类型债守卫（阶段 7 棘轮，生产代码）", () => {
  it("显式 any 仅剩 TypeBox 豁免白名单（恰好 3 处）且带理由注释", () => {
    const report = scanTypeDebt(ROOT);
    expect(report.anyCounts).toEqual(ANY_WHITELIST);
    expect(Object.values(report.anyCounts).reduce((a, b) => a + b, 0)).toBe(3);
    expect(findTypeDebtViolations(ROOT)).toEqual([]);
    for (const rel of Object.keys(ANY_WHITELIST)) {
      expect(readFileSync(join(ROOT, rel), "utf8")).toContain("TypeBox");
    }
  });

  it("无 as unknown as / catch any / @ts-ignore / @ts-expect-error（生产代码）", () => {
    const report = scanTypeDebt(ROOT);
    expect(report.asUnknownAs).toEqual([]);
    expect(report.catchAny).toEqual([]);
    expect(report.tsDirectives).toEqual([]);
  });

  it("负例：新增任一类型债（含白名单文件多一处 any）立即变红；测试目录豁免", () => {
    withFixture(
      {
        "src/rogue.ts":
          "const a: any = 1;\n" +
          "const b = a as unknown as string;\n" +
          "try { void b; } catch (e: any) { void e; }\n" +
          "// @ts-ignore\n" +
          "// @ts-expect-error\n",
        "src/rogue.test.ts": "const a: any = 1;\n// @ts-ignore\n// @ts-expect-error\n",
        "src/test/fixture.ts": "const a: any = 1;\n// @ts-ignore\n// @ts-expect-error\n",
      },
      (root) => {
        const report = scanTypeDebt(root);
        expect(report.anyCounts).toEqual({ "src/rogue.ts": 2 });
        expect(report.asUnknownAs).toEqual(["src/rogue.ts: as unknown as"]);
        expect(report.catchAny).toEqual(["src/rogue.ts: catch any"]);
        expect(report.tsDirectives).toEqual([
          "src/rogue.ts: @ts-ignore",
          "src/rogue.ts: @ts-expect-error",
        ]);
        const violations = findTypeDebtViolations(root, {});
        expect(violations).toEqual(
          expect.arrayContaining([
            "any count mismatch: src/rogue.ts (expected 0, actual 2)",
            "src/rogue.ts: as unknown as",
            "src/rogue.ts: catch any",
            "src/rogue.ts: @ts-ignore",
            "src/rogue.ts: @ts-expect-error",
          ])
        );
        expect(violations).toHaveLength(5);
      }
    );
  });

  it("负例：白名单文件每多一处 any 即数量不匹配变红（只降不升）", () => {
    withFixture(
      {
        "member.ts": "const a: any = 1;\nconst b: any = 2;\n",
      },
      (root) => {
        expect(findTypeDebtViolations(root, { "member.ts": 1 })).toEqual([
          "any count mismatch: member.ts (expected 1, actual 2)",
        ]);
      }
    );
  });
});
