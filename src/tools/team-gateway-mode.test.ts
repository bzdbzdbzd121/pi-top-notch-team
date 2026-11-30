import { describe, expect, it } from "vitest";
import {
  isTeamGatewayEnabled,
  TEAM_GATEWAY_DISABLE_ENV,
  PREFIX_CACHE_LEGACY_ENV,
} from "./team-gateway-mode";

/**
 * 网关开关语义（决策 #54）：
 * - 缺省 = 开启（团队工具统一走固定 `team` 入口，前缀缓存不随模式切换失效）。
 * - `TOP_NOTCH_TEAM_TEAM_GATEWAY=0|false|off` = 退回直连工具名的旧形态。
 * - 旧变量 `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` 仍可强制开（1/true/on）
 *   或关（0/false/off）；两者同时存在时新变量优先。
 * - 变量值大小写与首尾空白不敏感，未识别的值不改变默认（开启）。
 */
describe("isTeamGatewayEnabled", () => {
  it("缺省开启", () => {
    expect(isTeamGatewayEnabled({})).toBe(true);
  });

  it("显式值 0 / false / off 关闭（大小写与空白不敏感）", () => {
    for (const value of ["0", "false", "OFF", "  False  ", "off"]) {
      expect(isTeamGatewayEnabled({ [TEAM_GATEWAY_DISABLE_ENV]: value })).toBe(false);
    }
  });

  it("显式开启值仍为开启", () => {
    for (const value of ["1", "true", "on", "yes", ""]) {
      expect(isTeamGatewayEnabled({ [TEAM_GATEWAY_DISABLE_ENV]: value })).toBe(true);
    }
  });

  it("旧变量 1 强制开启，0 关闭", () => {
    expect(isTeamGatewayEnabled({ [PREFIX_CACHE_LEGACY_ENV]: "1" })).toBe(true);
    expect(isTeamGatewayEnabled({ [PREFIX_CACHE_LEGACY_ENV]: "0" })).toBe(false);
  });

  it("旧变量未识别值不改默认（开启）", () => {
    expect(isTeamGatewayEnabled({ [PREFIX_CACHE_LEGACY_ENV]: "maybe" })).toBe(true);
  });

  it("新变量优先于旧变量", () => {
    expect(
      isTeamGatewayEnabled({ [TEAM_GATEWAY_DISABLE_ENV]: "0", [PREFIX_CACHE_LEGACY_ENV]: "1" }),
    ).toBe(false);
    expect(
      isTeamGatewayEnabled({ [TEAM_GATEWAY_DISABLE_ENV]: "1", [PREFIX_CACHE_LEGACY_ENV]: "0" }),
    ).toBe(true);
  });

  it("缺省读取 process.env（不传参也可用）", () => {
    expect(typeof isTeamGatewayEnabled()).toBe("boolean");
  });
});
