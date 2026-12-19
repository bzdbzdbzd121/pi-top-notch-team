import { describe, it, expect } from "vitest";
import { DEFAULT_SETTINGS, type TeamSettings } from "./settings";
import {
  DEFAULT_IDLE_RELEASE_ENABLED,
  DEFAULT_IDLE_RELEASE_MINUTES,
  IDLE_RELEASE_AVAILABLE,
  MIN_IDLE_RELEASE_MINUTES,
  MAX_IDLE_RELEASE_MINUTES,
  normalizeIdleReleaseMinutes,
  resolveIdleRelease,
  describeIdleReleaseSetting,
} from "./resolve-idle-release";
import * as idleReleaseConstants from "./idle-release-constants";

function makeSettings(partial?: Partial<TeamSettings>): TeamSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), ...partial };
}

describe("resolveIdleRelease", () => {
  it("复用 idle-release-constants 叶子（同一绑定，无独立副本）", () => {
    expect(normalizeIdleReleaseMinutes).toBe(idleReleaseConstants.normalizeIdleReleaseMinutes);
    expect(IDLE_RELEASE_AVAILABLE).toBe(idleReleaseConstants.IDLE_RELEASE_AVAILABLE);
    expect(DEFAULT_IDLE_RELEASE_MINUTES).toBe(idleReleaseConstants.DEFAULT_IDLE_RELEASE_MINUTES);
    expect(MIN_IDLE_RELEASE_MINUTES).toBe(idleReleaseConstants.MIN_IDLE_RELEASE_MINUTES);
    expect(MAX_IDLE_RELEASE_MINUTES).toBe(idleReleaseConstants.MAX_IDLE_RELEASE_MINUTES);
    expect(DEFAULT_IDLE_RELEASE_ENABLED).toBe(idleReleaseConstants.DEFAULT_IDLE_RELEASE_ENABLED);
  });

  it("缺省设置 → 默认开启 + 30 分钟（阶段 3，方案 §4.13）", () => {
    expect(resolveIdleRelease(undefined)).toEqual({
      enabled: true,
      idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES,
    });
    expect(DEFAULT_IDLE_RELEASE_ENABLED).toBe(true);
  });

  it("TeamSettings 但不带 idleRelease → 默认开启", () => {
    const settings = makeSettings();
    delete (settings as { idleRelease?: unknown }).idleRelease;
    expect(resolveIdleRelease(settings).enabled).toBe(true);
  });

  it("阶段闸门（阶段 2 起开启）：默认反映用户意图；显式 false 仍能拦住（机制保留）", () => {
    expect(IDLE_RELEASE_AVAILABLE).toBe(true);
    const enabledByYaml = makeSettings({ idleRelease: { enabled: true, idleMinutes: 30 } });
    // 阶段 2：手动开启即生效（默认值仍关闭，升级零行为变化）
    expect(resolveIdleRelease(enabledByYaml).enabled).toBe(true);
    // 闸门机制本身没被删除：显式 false 时无论配置如何都不释放
    expect(resolveIdleRelease(enabledByYaml, false).enabled).toBe(false);
  });

  it("显式 enabled: true → 开启；false → 关闭（闸门打开时）", () => {
    expect(
      resolveIdleRelease(makeSettings({ idleRelease: { enabled: true, idleMinutes: 30 } }), true)
        .enabled
    ).toBe(true);
    expect(
      resolveIdleRelease(makeSettings({ idleRelease: { enabled: false, idleMinutes: 30 } }), true)
        .enabled
    ).toBe(false);
  });

  it("非布尔 enabled 回落到默认（阶段 3 起 = 开启，与 loadSettings 严格丢弃后回落一致）", () => {
    for (const bogus of ["true", 1, {}, null]) {
      const s = makeSettings();
      // 绕过类型：模拟 YAML 解析出的非法形态
      (s as unknown as { idleRelease: unknown }).idleRelease = { enabled: bogus };
      expect(resolveIdleRelease(s, true).enabled).toBe(true);
    }
  });

  it("idleMinutes 缺省 → 默认 30", () => {
    expect(
      resolveIdleRelease(makeSettings({ idleRelease: { enabled: true } }), true).idleMinutes
    ).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
  });

  it("阈值边界：1 与 1440 合法，0 / 1441 / 小数 / 非数字 → 默认", () => {
    const withMinutes = (idleMinutes: unknown) =>
      resolveIdleRelease(
        makeSettings({
          idleRelease: { enabled: true, idleMinutes: idleMinutes as number | undefined },
        }),
        true
      ).idleMinutes;
    expect(withMinutes(MIN_IDLE_RELEASE_MINUTES)).toBe(1);
    expect(withMinutes(MAX_IDLE_RELEASE_MINUTES)).toBe(1440);
    expect(withMinutes(0)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
    expect(withMinutes(1441)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
    expect(withMinutes(1.5)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
    expect(withMinutes("5")).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
    expect(withMinutes(Number.NaN)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
  });

  it("访问异常（getter 抛错）→ 关闭（保守方向，绝不释放）", () => {
    const settings = makeSettings();
    Object.defineProperty(settings, "idleRelease", {
      get() {
        throw new Error("boom");
      },
    });
    expect(resolveIdleRelease(settings, true)).toEqual({
      enabled: false,
      idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES,
    });
  });
});

describe("normalizeIdleReleaseMinutes", () => {
  it("整数区间内原样返回，其余回退默认", () => {
    expect(normalizeIdleReleaseMinutes(1)).toBe(1);
    expect(normalizeIdleReleaseMinutes(1440)).toBe(1440);
    expect(normalizeIdleReleaseMinutes(undefined)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
    expect(normalizeIdleReleaseMinutes(-1)).toBe(DEFAULT_IDLE_RELEASE_MINUTES);
  });
});

describe("describeIdleReleaseSetting", () => {
  it("开启态带阈值（闸门打开时）", () => {
    expect(
      describeIdleReleaseSetting(
        makeSettings({ idleRelease: { enabled: true, idleMinutes: 45 } }),
        true
      )
    ).toBe("开启 · 空闲 45 分钟");
  });

  it("关闭态只显示「关闭」（不显示阈值，防误导）", () => {
    expect(
      describeIdleReleaseSetting(
        makeSettings({ idleRelease: { enabled: false, idleMinutes: 45 } }),
        true
      )
    ).toBe("关闭");
  });

  it("闸门被显式关闭时即便 YAML 开启也显示「关闭」（这个构建确实不释放）", () => {
    expect(
      describeIdleReleaseSetting(
        makeSettings({ idleRelease: { enabled: true, idleMinutes: 45 } }),
        false
      )
    ).toBe("关闭");
  });
});
