import { describe, it, expect, vi, afterEach } from "vitest";
import {
  IDLE_RELEASE_DEBUG_ENV,
  idleReleaseDebug,
  isIdleReleaseDebugEnabled,
} from "./idle-release-debug";

describe("idle-release 调试输出开关（方案 §4.15）", () => {
  afterEach(() => {
    delete process.env[IDLE_RELEASE_DEBUG_ENV];
    vi.restoreAllMocks();
  });

  it("未设置 / 非 1 → 不输出", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    idleReleaseDebug("x");
    process.env[IDLE_RELEASE_DEBUG_ENV] = "0";
    idleReleaseDebug("x");
    process.env[IDLE_RELEASE_DEBUG_ENV] = "true";
    idleReleaseDebug("x");
    expect(spy).not.toHaveBeenCalled();
  });

  it("=1 → 一行 stderr（带统一前缀）", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env[IDLE_RELEASE_DEBUG_ENV] = "1";
    idleReleaseDebug("释放成功：coder");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toBe("[idle-release] 释放成功：coder");
  });

  it("console.error 抛错 → fail-open（不影响控制流）", () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("stderr broken");
    });
    process.env[IDLE_RELEASE_DEBUG_ENV] = "1";
    expect(() => idleReleaseDebug("x")).not.toThrow();
  });

  it("isIdleReleaseDebugEnabled：调用点用它先短路，未开启时不拼模板串", () => {
    delete process.env[IDLE_RELEASE_DEBUG_ENV];
    expect(isIdleReleaseDebugEnabled()).toBe(false);

    process.env[IDLE_RELEASE_DEBUG_ENV] = "0";
    expect(isIdleReleaseDebugEnabled()).toBe(false);

    process.env[IDLE_RELEASE_DEBUG_ENV] = "1";
    expect(isIdleReleaseDebugEnabled()).toBe(true);
  });
});
