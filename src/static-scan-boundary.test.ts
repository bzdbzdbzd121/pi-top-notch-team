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
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

/**
 * 阶段 7 架构守卫（依赖方向与叶子边界）。
 *
 * 口径：
 * - 范围：生产源码 `index.ts`、`member.ts`、`src/**\/*.ts`，排除 `*.test.ts` 与 `src/test/**`。
 * - 依赖图：用 TypeScript AST 解析相对路径的静态 import/export、动态 import 与 import type；
 *   `import type` / 全 `type` 命名导入 / `export type` 记为类型边，其余记为运行时值边。
 * - 循环：Tarjan SCC；运行时图仅值边，全图含类型边。两者均要求 0 个环/SCC。
 * - 禁止边：按下列规则检查（`resetGoal` 为已记录的唯一 session→tools 实现例外）。
 * - 叶子 I/O：叶子模块、纯状态模块不得引用 `fs`/`fs/promises`/`child_process`（共享原子写叶子白名单除外）。
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 已记录的 session→tools 例外的精确文件对与符号（消除后删除并收紧为 0）。 */
const SESSION_TOOLS_EXCEPTION = {
  from: "src/session/teardown.ts",
  to: "src/tools/goal-tools.ts",
  symbols: ["resetGoal"],
} as const;

/** session 层允许引用的工具名称叶子（仅常量，不含实现与 I/O）。 */
const SESSION_TOOLS_LEAF_ALLOWED = new Set([
  "src/tools/tool-names.ts",
  "src/tools/team-name-tool-names.ts",
  "src/tools/agent-session-tool-names.ts",
  "src/tools/team-gateway-names.ts",
]);

/** 纯状态模块：不得依赖 `process/member-process`（进程实现）。 */
const PURE_STATE_MODULES = [
  "src/channel/message-coalescer.ts",
  "src/channel/activity-tracker.ts",
  "src/channel/member-run-tracker.ts",
  "src/channel/quiescence-gate.ts",
  "src/channel/message-queue.ts",
  "src/channel/response-waiter.ts",
  "src/channel/tl-wait-gate.ts",
] as const;

/** 叶子/纯状态模块：零 I/O（不得引用 fs/child_process）。 */
const LEAF_MODULES = [
  "src/shared/limits.ts",
  "src/shared/utf8.ts",
  "src/shared/type-guards.ts",
  "src/shared/errors.ts",
  "src/shared/timers.ts",
  "src/shared/fail-open.ts",
  "src/shared/env.ts",
  "src/shared/atomic-file.ts",
  "src/settings/tl-self-work-guard-constants.ts",
  "src/settings/idle-release-constants.ts",
  "src/settings/message-coalescing-defaults.ts",
  "src/process/types.ts",
  "src/process/rpc-types.ts",
  "src/process/duplicate-start.ts",
  "src/tools/tool-names.ts",
  "src/tools/agent-session-tool-names.ts",
  "src/tools/team-name-tool-names.ts",
  "src/tools/team-gateway-names.ts",
  "src/tools/team-gateway-mode.ts",
  "src/tools/result-budget.ts",
  "src/tools/ensure-tool.ts",
  "src/ui/stream-flush.ts",
] as const;

/**
 * 叶子 I/O 白名单（极少例外）：仅共享原子写原语允许触达 fs。
 * `scanLeafIoViolations(ROOT, {})` 的测试确保它真实有效而非空转。
 */
export const LEAF_IO_WHITELIST: Record<string, string> = {
  "src/shared/atomic-file.ts": "共享原子写 I/O 原语（受控文件系统边界）",
};

type IoKind = "fs" | "child_process";
type EdgeSymbols = string[];

export interface GraphEdge {
  from: string;
  to: string;
  typeOnly: boolean;
  symbols: EdgeSymbols;
}

export interface ForbiddenEdgeViolation {
  rule:
    | "settings-runtime-to-channel/process/ui/tools"
    | "pure-state-to-member-process"
    | "session-to-tools-implementation"
    | "tools-or-setup-to-commands"
    | "sync-to-ui-runtime";
  from: string;
  to: string;
  symbols: EdgeSymbols;
}

export interface LeafIoViolation {
  file: string;
  kind: IoKind;
}

export interface BoundaryReport {
  runtimeCycles: string[][];
  fullCycles: string[][];
  forbiddenEdges: ForbiddenEdgeViolation[];
  leafIoViolations: LeafIoViolation[];
}

interface ExternalReference {
  specifier: string;
}

interface ParsedProject {
  files: string[];
  edges: GraphEdge[];
  externalRefs: Map<string, ExternalReference[]>;
}

function walkProduction(root: string, dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
      const p = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "test") continue;
        walk(p);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        out.push(relative(root, p).replace(/\\/g, "/"));
      }
    }
  };
  walk(dir);
  return out;
}

function productionFiles(root: string): string[] {
  const all = walkProduction(root, join(root, "src"));
  for (const rel of ["index.ts", "member.ts"]) {
    if (existsSync(join(root, rel))) all.push(rel);
  }
  return [...new Set(all)].filter((p) => !p.endsWith(".test.ts") && !p.startsWith("src/test/"));
}

function namedSymbol(name: ts.Identifier | ts.StringLiteral): string {
  return name.text;
}

function extractSymbols(named: ts.NamedImports): string[] {
  return named.elements.map((el) => namedSymbol(el.propertyName ?? el.name));
}

function extractExportSymbols(named: ts.NamedExports): string[] {
  return named.elements.map((el) => namedSymbol(el.propertyName ?? el.name));
}

function parseProject(root: string): ParsedProject {
  const files = productionFiles(root);
  const fileSet = new Set(files);
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const externalRefs = new Map<string, ExternalReference[]>();

  for (const rel of files) {
    const text = readFileSync(join(root, rel), "utf8");
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const refs: ExternalReference[] = [];

    const record = (specifier: string, typeOnly: boolean, symbols: EdgeSymbols): void => {
      refs.push({ specifier });
      if (!specifier.startsWith(".")) return;
      const base = relative(root, resolve(root, dirname(rel), specifier)).replace(/\\/g, "/");
      const candidates = [base + ".ts", base + "/index.ts"];
      if (specifier.endsWith(".js")) candidates.push(base.slice(0, -3) + ".ts");
      const target = candidates.find((c) => fileSet.has(c));
      if (!target) return;
      const key = `${rel}|${target}|${typeOnly ? "type" : "value"}|${symbols.join(",")}`;
      if (edgeKeys.has(key)) return;
      edgeKeys.add(key);
      edges.push({ from: rel, to: target, typeOnly, symbols });
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        let typeOnly = false;
        const symbols: string[] = [];
        if (!clause) {
          symbols.push("*"); // 副作用导入（值边）
        } else {
          if (clause.name) symbols.push("default");
          const nb = clause.namedBindings;
          if (nb) {
            if (ts.isNamespaceImport(nb)) symbols.push("*");
            else if (ts.isNamedImports(nb)) symbols.push(...extractSymbols(nb));
          }
          if (clause.isTypeOnly) typeOnly = true;
          else if (clause.name || (nb && ts.isNamespaceImport(nb))) typeOnly = false;
          else if (nb && ts.isNamedImports(nb)) {
            typeOnly = nb.elements.length > 0 && nb.elements.every((el) => el.isTypeOnly);
          }
        }
        record(node.moduleSpecifier.text, typeOnly, symbols);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        let typeOnly = node.isTypeOnly;
        const symbols: string[] = [];
        const clause = node.exportClause;
        if (clause && ts.isNamedExports(clause)) {
          symbols.push(...extractExportSymbols(clause));
          if (!node.isTypeOnly && clause.elements.every((el) => el.isTypeOnly)) typeOnly = true;
        } else {
          symbols.push("*");
          if (clause && ts.isNamespaceExport(clause)) {
            // `export * as ns from` 是运行时值导出（除非显式 export type）
          } else if (!node.isTypeOnly) {
            typeOnly = false;
          }
        }
        record(node.moduleSpecifier.text, typeOnly, symbols);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        record(node.moduleReference.expression.text, node.isTypeOnly, [node.name.text]);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        record(node.arguments[0].text, false, ["*"]);
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length > 0 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        record(node.arguments[0].text, false, ["*"]);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        record(node.argument.literal.text, true, ["*"]);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    externalRefs.set(rel, refs);
  }

  return { files, edges, externalRefs };
}

function findCycles(files: string[], edges: GraphEdge[]): string[][] {
  const adjacency = new Map<string, Set<string>>();
  for (const f of files) adjacency.set(f, new Set());
  for (const e of edges) adjacency.get(e.from)?.add(e.to);

  let counter = 0;
  const ids = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (v: string): void => {
    ids.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of [...(adjacency.get(v) ?? [])].sort()) {
      if (!ids.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, ids.get(w)!));
      }
    }
    if (low.get(v) === ids.get(v)) {
      const component: string[] = [];
      let w: string | undefined;
      do {
        w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      const selfLoop = (adjacency.get(v)?.has(v) ?? false);
      if (component.length > 1 || selfLoop) cycles.push(component.sort());
    }
  };

  for (const f of [...files].sort()) {
    if (!ids.has(f)) strongConnect(f);
  }
  return cycles.sort((a, b) => a.join("\0").localeCompare(b.join("\0")));
}

function checkForbiddenEdges(edges: GraphEdge[]): ForbiddenEdgeViolation[] {
  const violations: ForbiddenEdgeViolation[] = [];
  for (const edge of edges) {
    const { from, to, typeOnly, symbols } = edge;
    if (
      from.startsWith("src/settings/") &&
      !typeOnly &&
      /^src\/(?:channel|process|ui|tools)\//.test(to)
    ) {
      violations.push({
        rule: "settings-runtime-to-channel/process/ui/tools",
        from,
        to,
        symbols,
      });
    }
    if (
      (PURE_STATE_MODULES as readonly string[]).includes(from) &&
      to === "src/process/member-process.ts"
    ) {
      violations.push({ rule: "pure-state-to-member-process", from, to, symbols });
    }
    if (from.startsWith("src/session/") && to.startsWith("src/tools/")) {
      const allowedLeaf = SESSION_TOOLS_LEAF_ALLOWED.has(to);
      const allowedException =
        from === SESSION_TOOLS_EXCEPTION.from &&
        to === SESSION_TOOLS_EXCEPTION.to &&
        !typeOnly &&
        symbols.length === SESSION_TOOLS_EXCEPTION.symbols.length &&
        symbols.every((s, i) => s === SESSION_TOOLS_EXCEPTION.symbols[i]);
      if (!allowedLeaf && !allowedException) {
        violations.push({ rule: "session-to-tools-implementation", from, to, symbols });
      }
    }
    if (
      (from.startsWith("src/tools/") || from.startsWith("src/setup/")) &&
      to.startsWith("src/commands/")
    ) {
      violations.push({ rule: "tools-or-setup-to-commands", from, to, symbols });
    }
    if (from.startsWith("src/sync/") && !typeOnly && to.startsWith("src/ui/")) {
      violations.push({ rule: "sync-to-ui-runtime", from, to, symbols });
    }
  }
  return violations;
}

function ioKind(specifier: string): IoKind | null {
  const normalized = specifier.replace(/^node:/, "");
  if (normalized === "fs" || normalized.startsWith("fs/")) return "fs";
  if (normalized === "child_process" || normalized.startsWith("child_process/")) return "child_process";
  return null;
}

/** 扫描叶子/纯状态模块的 fs/child_process 引用；白名单参数可注入以测试守卫有效。 */
export function scanLeafIoViolations(
  root: string,
  whitelist: Record<string, string> = LEAF_IO_WHITELIST
): LeafIoViolation[] {
  const project = parseProject(root);
  const violations: LeafIoViolation[] = [];
  for (const rel of [...LEAF_MODULES, ...PURE_STATE_MODULES]) {
    if (whitelist[rel]) continue;
    const refs = project.externalRefs.get(rel);
    if (!refs) continue;
    const kinds = new Set<IoKind>();
    for (const ref of refs) {
      const kind = ioKind(ref.specifier);
      if (kind) kinds.add(kind);
    }
    for (const kind of kinds) violations.push({ file: rel, kind });
  }
  return violations;
}

export function scanBoundary(root: string): BoundaryReport {
  const project = parseProject(root);
  const runtimeEdges = project.edges.filter((e) => !e.typeOnly);
  return {
    runtimeCycles: findCycles(project.files, runtimeEdges),
    fullCycles: findCycles(project.files, project.edges),
    forbiddenEdges: checkForbiddenEdges(project.edges),
    leafIoViolations: scanLeafIoViolations(root),
  };
}

function withFixture(files: Record<string, string>, fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "boundary-guard-"));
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

describe("架构守卫（阶段 7）：依赖边界与叶子 I/O", () => {
  it("生产代码：运行时环=0、全图 SCC=0、禁止边=0、叶子 I/O 违规=0", () => {
    const report = scanBoundary(ROOT);
    expect(report.runtimeCycles).toEqual([]);
    expect(report.fullCycles).toEqual([]);
    expect(report.forbiddenEdges).toEqual([]);
    expect(report.leafIoViolations).toEqual([]);
  });

  it("守卫非空壳：叶子/I/O 白名单路径存在，白名单确实放行真实 fs 引用", () => {
    for (const rel of [...LEAF_MODULES, ...PURE_STATE_MODULES, ...Object.keys(LEAF_IO_WHITELIST)]) {
      expect(existsSync(join(ROOT, rel)), `缺少守卫清单文件：${rel}`).toBe(true);
    }
    expect(Object.keys(LEAF_IO_WHITELIST).length).toBeGreaterThan(0);
    for (const reason of Object.values(LEAF_IO_WHITELIST)) {
      expect(reason.length).toBeGreaterThan(0);
    }
    // 去掉白名单后必须能抓到共享原子写原语的 fs 引用（证明白名单不是掩盖空转）
    expect(scanLeafIoViolations(ROOT, {})).toEqual(
      expect.arrayContaining([{ file: "src/shared/atomic-file.ts", kind: "fs" }])
    );
  });

  it("负例：新增运行时环 → 运行时环与全图 SCC 均变红", () => {
    withFixture(
      {
        "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
        "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
      },
      (root) => {
        const report = scanBoundary(root);
        expect(report.runtimeCycles).toEqual([["src/a.ts", "src/b.ts"]]);
        expect(report.fullCycles).toEqual([["src/a.ts", "src/b.ts"]]);
      }
    );
  });

  it("负例：仅类型级 SCC → 运行时环为空但全图 SCC 变红", () => {
    withFixture(
      {
        "src/a.ts": 'import type { B } from "./b";\nexport type A = B;\n',
        "src/b.ts": 'import type { A } from "./a";\nexport type B = A;\n',
      },
      (root) => {
        const report = scanBoundary(root);
        expect(report.runtimeCycles).toEqual([]);
        expect(report.fullCycles).toEqual([["src/a.ts", "src/b.ts"]]);
      }
    );
  });

  it("负例：每类禁止边均被检出；resetGoal 例外按文件对+符号精确放行", () => {
    withFixture(
      {
        "src/settings/settings.ts": 'import { helper } from "../channel/ch";\nexport const x = helper;\n',
        "src/channel/ch.ts": "export const helper = 1;\n",
        "src/channel/message-coalescer.ts": 'import { m } from "../process/member-process";\nexport const c = m;\n',
        "src/process/member-process.ts": "export const m = 1;\n",
        "src/session/teardown.ts": 'import { resetGoal } from "../tools/goal-tools";\nexport const t = resetGoal;\n',
        "src/session/teardown-other.ts": 'import { other } from "../tools/goal-tools";\nexport const o = other;\n',
        "src/session/rogue.ts": 'import { other } from "../tools/goal-tools";\nexport const r = other;\n',
        "src/tools/goal-tools.ts": "export function resetGoal() {}\nexport function other() {}\n",
        "src/tools/bad.ts": 'import { cmd } from "../commands/cmd";\nexport const b = cmd;\n',
        "src/setup/bad.ts": 'import { cmd } from "../commands/cmd";\nexport const s = cmd;\n',
        "src/commands/cmd.ts": "export const cmd = 1;\n",
        "src/sync/bad.ts": 'import { u } from "../ui/u";\nexport const y = u;\n',
        "src/sync/type-only.ts": 'import type { U } from "../ui/u";\nexport type Z = U;\n',
        "src/ui/u.ts": "export type U = string;\nexport const u = 1;\n",
      },
      (root) => {
        const report = scanBoundary(root);
        expect(report.forbiddenEdges).toHaveLength(7);
        expect(report.forbiddenEdges).toEqual(
          expect.arrayContaining([
            {
              rule: "settings-runtime-to-channel/process/ui/tools",
              from: "src/settings/settings.ts",
              to: "src/channel/ch.ts",
              symbols: ["helper"],
            },
            {
              rule: "pure-state-to-member-process",
              from: "src/channel/message-coalescer.ts",
              to: "src/process/member-process.ts",
              symbols: ["m"],
            },
            {
              rule: "session-to-tools-implementation",
              from: "src/session/teardown-other.ts",
              to: "src/tools/goal-tools.ts",
              symbols: ["other"],
            },
            {
              rule: "session-to-tools-implementation",
              from: "src/session/rogue.ts",
              to: "src/tools/goal-tools.ts",
              symbols: ["other"],
            },
            {
              rule: "tools-or-setup-to-commands",
              from: "src/tools/bad.ts",
              to: "src/commands/cmd.ts",
              symbols: ["cmd"],
            },
            {
              rule: "tools-or-setup-to-commands",
              from: "src/setup/bad.ts",
              to: "src/commands/cmd.ts",
              symbols: ["cmd"],
            },
            {
              rule: "sync-to-ui-runtime",
              from: "src/sync/bad.ts",
              to: "src/ui/u.ts",
              symbols: ["u"],
            },
          ])
        );
        // teardown→goal-tools 的 resetGoal 与 sync 的 type-only 边被精确允许
        expect(
          report.forbiddenEdges.some(
            (v) => v.from === "src/session/teardown.ts" && v.to === "src/tools/goal-tools.ts"
          )
        ).toBe(false);
        expect(report.forbiddenEdges.some((v) => v.from === "src/sync/type-only.ts")).toBe(false);
      }
    );
  });

  it("负例：叶子模块新增 fs/child_process 引用变红；白名单例外放行", () => {
    withFixture(
      {
        "src/shared/limits.ts": 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
        "src/shared/atomic-file.ts": 'import { readFileSync } from "node:fs";\nexport const a = readFileSync;\n',
        "src/tools/team-gateway-names.ts": 'const cp = require("node:child_process");\nexport const TEAM_GATEWAY = "team";\nexport const TEAM_MODE_SNAPSHOT = "team-mode-snapshot";\n',
        "src/process/types.ts": "export type X = string;\n",
      },
      (root) => {
        const violations = scanBoundary(root).leafIoViolations;
        expect(violations).toEqual([
          { file: "src/shared/limits.ts", kind: "fs" },
          { file: "src/tools/team-gateway-names.ts", kind: "child_process" },
        ]);
      }
    );
  });
});
