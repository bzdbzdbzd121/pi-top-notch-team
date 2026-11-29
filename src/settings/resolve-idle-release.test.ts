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

function makeSettings(partial?: Partial<TeamSettings>): TeamSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), ...partial };
}

describe("resolveIdleRelease", () => {
  it("缺省设置 → 关闭（阶段 1/2 默认值；异常方向保守）", () => {
    expect(resolveIdleRelease(undefined)).toEqual({
      enabled: false,
      idleMinutes: DEFAULT_IDLE_RELEASE_MINUTES,
    });
    expect(DEFAULT_IDLE_RELEASE_ENABLED).toBe(false);
  });

  it("TeamSettings 但不带 idleRelease → 关闭", () => {
    const settings = makeSettings();
    delete (settings as { idleRelease?: unknown }).idleRelease;
    expect(resolveIdleRelease(settings).enabled).toBe(false);
  });

  it("阶段闸门关闭（默认）：即使 YAML 开启也不生效（唤醒尚不存在）", () => {
    expect(IDLE_RELEASE_AVAILABLE).toBe(false);
    const enabledByYaml = makeSettings({ idleRelease: { enabled: true, idleMinutes: 30 } });
    // 默认可用性参数 = IDLE_RELEASE_AVAILABLE = false → 不释放
    expect(resolveIdleRelease(enabledByYaml).enabled).toBe(false);
    // 显式传入可用性（仅测试/阶段 2 使用）才反映用户意图
    expect(resolveIdleRelease(enabledByYaml, true).enabled).toBe(true);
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

  it("非字面量 true 一律视为关闭（严格姿态）", () => {
    for (const bogus of ["true", 1, {}, null]) {
      const s = makeSettings();
      // 绕过类型：模拟 YAML 解析出的非法形态
      (s as unknown as { idleRelease: unknown }).idleRelease = { enabled: bogus };
      expect(resolveIdleRelease(s, true).enabled).toBe(false);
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

  it("阶段闸门关闭时即便 YAML 开启也显示「关闭」（这个构建确实不释放）", () => {
    expect(
      describeIdleReleaseSetting(makeSettings({ idleRelease: { enabled: true, idleMinutes: 45 } }))
    ).toBe("关闭");
  });
});
