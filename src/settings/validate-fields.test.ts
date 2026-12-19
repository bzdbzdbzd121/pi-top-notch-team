import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify as stringifyYaml } from "yaml";
import { DEFAULT_SETTINGS, loadSettings, type TeamSettings } from "./settings";
import { sanitizeSnapshotData, SNAPSHOT_FIELD_KEYS } from "./session-settings";
import {
  SETTINGS_FIELD_VALIDATORS,
  TEAM_SETTINGS_FIELD_KEYS,
} from "./validate-fields";

function loadYaml(yaml: string): TeamSettings {
  const dir = mkdtempSync(join(tmpdir(), "settings-matrix-"));
  try {
    writeFileSync(join(dir, "settings.yaml"), yaml, "utf-8");
    return loadSettings(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("settings 字段登记守卫", () => {
  it("TeamSettings 顶层键与共享校验表 / 快照允许键集合完全一致", () => {
    expect(TEAM_SETTINGS_FIELD_KEYS).toHaveLength(9);
    expect([...TEAM_SETTINGS_FIELD_KEYS].sort()).toEqual([...SNAPSHOT_FIELD_KEYS].sort());
    expect([...TEAM_SETTINGS_FIELD_KEYS].sort()).toEqual(
      Object.keys(SETTINGS_FIELD_VALIDATORS).sort()
    );
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      expect(TEAM_SETTINGS_FIELD_KEYS).toContain(key);
    }
    for (const key of TEAM_SETTINGS_FIELD_KEYS) {
      expect(typeof SETTINGS_FIELD_VALIDATORS[key]).toBe("function");
    }
  });
});

interface MatrixCase {
  field: keyof TeamSettings;
  validRaw: unknown;
  validGlobal: unknown;
  validSnapshot: unknown;
  invalidRaw: unknown;
  invalidGlobal: unknown;
  invalidSnapshot?: unknown; // undefined = 快照不保留该键
}

const MATRIX: MatrixCase[] = [
  {
    field: "memberModel",
    validRaw: { mode: "fixed", model: "provider/model" },
    validGlobal: { mode: "fixed", model: "provider/model" },
    validSnapshot: { mode: "fixed", model: "provider/model" },
    invalidRaw: { mode: "bogus", model: "" },
    invalidGlobal: { mode: "follow" },
  },
  {
    field: "autoCompact",
    validRaw: { enabled: false, thresholdPercent: 50, thresholdTokens: 1000, timeoutMinutes: 20 },
    validGlobal: { enabled: false, thresholdPercent: 50, thresholdTokens: 1000, timeoutMinutes: 20 },
    validSnapshot: { enabled: false, thresholdPercent: 50, thresholdTokens: 1000, timeoutMinutes: 20 },
    invalidRaw: { enabled: "yes", thresholdPercent: 150, thresholdTokens: 0, timeoutMinutes: 0 },
    // 全局路径：对象出现时 thresholds 被清空为 unrestricted；非法 timeoutMinutes 保留默认 10。
    invalidGlobal: { enabled: true, thresholdPercent: undefined, thresholdTokens: undefined, timeoutMinutes: 10 },
  },
  {
    field: "waitTimeoutMinutes",
    validRaw: 42,
    validGlobal: 42,
    validSnapshot: 42,
    invalidRaw: -5,
    invalidGlobal: 15,
  },
  {
    field: "memberThinkingLevel",
    validRaw: "high",
    validGlobal: { mode: "fixed", level: "high" },
    validSnapshot: { mode: "fixed", level: "high" },
    invalidRaw: "bogus",
    invalidGlobal: undefined,
  },
  {
    field: "messageCoalescing",
    validRaw: { enabled: false, maxBatchSize: 3, maxBatchChars: 900 },
    validGlobal: { enabled: false, maxBatchSize: 3, maxBatchChars: 900 },
    validSnapshot: { enabled: false, maxBatchSize: 3, maxBatchChars: 900 },
    invalidRaw: { enabled: "yes", maxBatchSize: 0, maxBatchChars: -1 },
    invalidGlobal: { enabled: true, maxBatchSize: undefined, maxBatchChars: undefined },
  },
  {
    field: "allowPeerMessaging",
    validRaw: false,
    validGlobal: false,
    validSnapshot: false,
    invalidRaw: "false",
    invalidGlobal: true,
  },
  {
    field: "allowAgentInitiatedSessions",
    validRaw: false,
    validGlobal: false,
    validSnapshot: false,
    invalidRaw: "false",
    invalidGlobal: true,
  },
  {
    field: "tlSelfWorkGuard",
    validRaw: { enabled: false, threshold: 7 },
    validGlobal: { enabled: false, threshold: 7 },
    validSnapshot: { enabled: false, threshold: 7 },
    invalidRaw: { enabled: "false", threshold: 1 },
    invalidGlobal: { enabled: true, threshold: 3 },
  },
  {
    field: "idleRelease",
    validRaw: { enabled: false, idleMinutes: 45 },
    validGlobal: { enabled: false, idleMinutes: 45 },
    validSnapshot: { enabled: false, idleMinutes: 45 },
    invalidRaw: { enabled: "false", idleMinutes: 0 },
    // 全局路径：非法分钟数归一化回默认 30（沿用既有策略）；快照丢弃该键。
    invalidGlobal: { enabled: true, idleMinutes: 30 },
  },
];

describe("settings 9 字段双路径行为矩阵（全局 / 快照）", () => {
  for (const c of MATRIX) {
    it(`${c.field}：合法值两路径一致保留`, () => {
      const global = loadYaml(stringifyYaml({ [c.field]: c.validRaw }));
      expect(global[c.field]).toEqual(c.validGlobal);
      const snapshot = sanitizeSnapshotData({ [c.field]: c.validRaw });
      expect(snapshot).toEqual({ [c.field]: c.validSnapshot });
    });

    it(`${c.field}：非法值按各路径策略处理（全局回落/清空，快照丢弃）`, () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const global = loadYaml(stringifyYaml({ [c.field]: c.invalidRaw }));
      expect(global[c.field]).toEqual(c.invalidGlobal);
      const snapshot = sanitizeSnapshotData({ [c.field]: c.invalidRaw });
      expect(c.field in snapshot).toBe(false);
      expect(snapshot).toEqual({});
    });

    it(`${c.field}：缺失时全局取默认、快照不覆盖`, () => {
      const global = loadYaml("{}");
      expect(global).toEqual(DEFAULT_SETTINGS);
      expect(sanitizeSnapshotData({})).toEqual({});
    });
  }

  it("旧键 autoCompact.batchMaxWaitMinutes 迁移到 waitTimeoutMinutes（两路径）", () => {
    const raw = { autoCompact: { batchMaxWaitMinutes: 30 } };
    expect(loadYaml(stringifyYaml(raw)).waitTimeoutMinutes).toBe(30);
    expect(sanitizeSnapshotData(raw)).toEqual({ waitTimeoutMinutes: 30 });
  });
});
