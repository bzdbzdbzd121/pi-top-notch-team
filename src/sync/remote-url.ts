import { realpathSync } from "node:fs";

/**
 * 远端地址比较归一化（单一来源）：trim、去尾斜杠；本地绝对路径额外 realpath
 * 并去除尾部分隔符（路径尚不存在时保持字面值）。
 * plan.ts 与 detect.ts 共用，替代两份同规则实现。
 */

/** 去掉路径尾部分隔符（/ 与 \），realpath 已解析符号链接。 */
export function normalizePathSlashes(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

export function normalizeRemoteUrlForComparison(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("/")) {
    try {
      return normalizePathSlashes(realpathSync(trimmed));
    } catch {
      return trimmed; // 路径尚不存在：保持字面值
    }
  }
  return trimmed;
}

export function sameRemoteUrl(a: string, b: string): boolean {
  return normalizeRemoteUrlForComparison(a) === normalizeRemoteUrlForComparison(b);
}
