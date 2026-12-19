import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  normalizePathSlashes,
  normalizeRemoteUrlForComparison,
  sameRemoteUrl,
} from "./remote-url";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("remote URL normalization", () => {
  it("trim + 去尾斜杠（剥离空白）", () => {
    expect(normalizeRemoteUrlForComparison("  https://example.com/r///  ")).toBe(
      "https://example.com/r"
    );
    expect(normalizeRemoteUrlForComparison("git@github.com:u/r.git/")).toBe(
      "git@github.com:u/r.git"
    );
    expect(sameRemoteUrl("https://example.com/r/", " https://example.com/r ")).toBe(true);
  });

  it("本地绝对路径 realpath 归一（符号链接解析为真实路径）", () => {
    const base = mkdtempSync(join(tmpdir(), "remote-url-"));
    dirs.push(base);
    const real = join(base, "real");
    mkdirSync(real);
    const link = join(base, "link");
    symlinkSync(real, link);
    expect(normalizeRemoteUrlForComparison(` ${real}/ `)).toBe(realpathSync(real));
    expect(normalizeRemoteUrlForComparison(link)).toBe(realpathSync(real));
    expect(sameRemoteUrl(link, real)).toBe(true);
  });

  it("本地路径尚不存在 / 相对路径 / URL 保持 trim 后字面值", () => {
    const missing = join(tmpdir(), "remote-url-does-not-exist-xyz/");
    expect(normalizeRemoteUrlForComparison(` ${missing} `)).toBe(
      missing.trim().replace(/\/+$/, "")
    );
    expect(normalizeRemoteUrlForComparison("relative/path///")).toBe("relative/path");
  });

  it("normalizePathSlashes 去除尾部 / 与 \\", () => {
    expect(normalizePathSlashes("/a/b///")).toBe("/a/b");
    expect(normalizePathSlashes("C:\\a\\b\\\\")).toBe("C:\\a\\b");
    expect(normalizePathSlashes("/a/b")).toBe("/a/b");
  });
});
