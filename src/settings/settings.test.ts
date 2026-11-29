import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  describeMemberModelSetting,
  getSettingsPath,
} from "./settings";
import { resolveMessageCoalescing } from "./resolve-message-coalescing";
import { MEMBER_THINKING_LEVELS } from "./resolve-thinking";
import { resolvePeerMessaging } from "./resolve-peer-messaging";
import { resolveAgentSessionAllowed } from "./resolve-agent-session";

describe("settings store", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns DEFAULT_SETTINGS when settings file does not exist", () => {
    const settings = loadSettings(tmpDir);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(settings.memberModel.mode).toBe("follow");
  });

  it("round-trips settings through save/load", () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "fixed", model: "anthropic/claude-sonnet-4-5" } },
      tmpDir
    );
    expect(existsSync(getSettingsPath(tmpDir))).toBe(true);

    const loaded = loadSettings(tmpDir);
    expect(loaded.memberModel.mode).toBe("fixed");
    expect(loaded.memberModel.model).toBe("anthropic/claude-sonnet-4-5");
  });

  it("creates the root directory when saving", () => {
    const nested = join(tmpDir, "a", "b");
    saveSettings({ ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "follow" } }, nested);
    expect(existsSync(getSettingsPath(nested))).toBe(true);
  });

  it("back-fills defaults for partial settings files", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
    const loaded = loadSettings(tmpDir);
    expect(loaded.memberModel.mode).toBe("follow");
    expect(loaded.memberModel.model).toBeUndefined();
  });

  it("falls back to follow when fixed mode has no model", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: fixed\n", "utf-8");
    const loaded = loadSettings(tmpDir);
    expect(loaded.memberModel.mode).toBe("follow");
  });

  // 断言在阶段 3 加强（不是放宽）：文件存在但不可用时，除 idleRelease 外的
  // 各项仍回默认，而 idleRelease 必须是**关闭**——读不到配置时不得结束成员进程。
  it("returns defaults with idleRelease disabled for corrupted YAML（读不到配置不释放）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), "memberModel: [broken: {", "utf-8");
      const loaded = loadSettings(tmpDir);
      expect(loaded).toEqual({ ...DEFAULT_SETTINGS, idleRelease: { enabled: false, idleMinutes: 30 } });
      expect(loaded.idleRelease!.enabled).toBe(false);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("闲置成员释放"))).toBe(true);
      // warn 去重：扫描器每 60s 读一次，不能刷屏
      loadSettings(tmpDir);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns defaults with idleRelease disabled for non-object YAML（列表/标量同理）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), "- just\n- a\n- list\n", "utf-8");
      const loaded = loadSettings(tmpDir);
      expect(loaded).toEqual({ ...DEFAULT_SETTINGS, idleRelease: { enabled: false, idleMinutes: 30 } });
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("missing settings.yaml → 默认开启 + 30 分钟（「尚未配置」≠「配置不可用」）", () => {
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    const loaded = loadSettings(tmpDir);
    expect(loaded).toEqual(DEFAULT_SETTINGS);
    expect(loaded.idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
  });

  it("ignores invalid mode values", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: bogus\n", "utf-8");
    const loaded = loadSettings(tmpDir);
    expect(loaded.memberModel.mode).toBe("follow");
  });

  // ── autoCompact parsing ─────────────────────────────────

  it("back-fills autoCompact defaults for old settings files without the key", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
    const loaded = loadSettings(tmpDir);
    expect(loaded.autoCompact).toEqual(DEFAULT_SETTINGS.autoCompact);
  });

  it("round-trips autoCompact settings", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.autoCompact = {
      enabled: false,
      thresholdPercent: 70,
      thresholdTokens: 150_000,
      timeoutMinutes: 15,
    };
    saveSettings(settings, tmpDir);
    const loaded = loadSettings(tmpDir);
    expect(loaded.autoCompact).toEqual({
      enabled: false,
      thresholdPercent: 70,
      thresholdTokens: 150_000,
      timeoutMinutes: 15,
    });
  });

  it("round-trips the top-level waitTimeoutMinutes", () => {
    const settings = { ...structuredClone(DEFAULT_SETTINGS), waitTimeoutMinutes: 0 };
    saveSettings(settings, tmpDir);
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(0);
  });

  it("parses waitTimeoutMinutes: explicit value, unlimited (0), and invalid → default", () => {
    // Explicit value
    writeFileSync(getSettingsPath(tmpDir), "waitTimeoutMinutes: 30\n", "utf-8");
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(30);

    // 0 = unlimited (meaningful value, must survive)
    writeFileSync(getSettingsPath(tmpDir), "waitTimeoutMinutes: 0\n", "utf-8");
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(0);

    // Negative / non-integer → dropped, default applies
    writeFileSync(getSettingsPath(tmpDir), "waitTimeoutMinutes: -3\n", "utf-8");
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(DEFAULT_SETTINGS.waitTimeoutMinutes);

    // Old settings file without the key → default back-filled
    writeFileSync(
      getSettingsPath(tmpDir),
      "autoCompact:\n  enabled: true\n  timeoutMinutes: 10\n",
      "utf-8"
    );
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(DEFAULT_SETTINGS.waitTimeoutMinutes);
  });

  it("migrates legacy autoCompact.batchMaxWaitMinutes to the top-level waitTimeoutMinutes", () => {
    // Files written before the rename: the budget lived inside autoCompact.
    // It must be carried over to the new top-level key (and never read back
    // from the old slot).
    writeFileSync(
      getSettingsPath(tmpDir),
      "autoCompact:\n  enabled: true\n  timeoutMinutes: 10\n  batchMaxWaitMinutes: 30\n",
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.waitTimeoutMinutes).toBe(30);
    expect("batchMaxWaitMinutes" in loaded.autoCompact).toBe(false);

    // Legacy 0 (unlimited) also survives the migration.
    writeFileSync(
      getSettingsPath(tmpDir),
      "autoCompact:\n  enabled: true\n  timeoutMinutes: 10\n  batchMaxWaitMinutes: 0\n",
      "utf-8"
    );
    expect(loadSettings(tmpDir).waitTimeoutMinutes).toBe(0);
  });

  it("preserves explicitly cleared thresholds (null → undefined, no default back-fill)", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      "autoCompact:\n  enabled: true\n  thresholdPercent: null\n  timeoutMinutes: 10\n",
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.autoCompact.enabled).toBe(true);
    expect(loaded.autoCompact.thresholdPercent).toBeUndefined();
    expect(loaded.autoCompact.thresholdTokens).toBeUndefined();
  });

  it("drops invalid threshold values (out-of-range percent, non-positive tokens)", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      "autoCompact:\n  enabled: true\n  thresholdPercent: 150\n  thresholdTokens: -5\n  timeoutMinutes: 0\n",
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.autoCompact.thresholdPercent).toBeUndefined();
    expect(loaded.autoCompact.thresholdTokens).toBeUndefined();
    expect(loaded.autoCompact.timeoutMinutes).toBe(DEFAULT_SETTINGS.autoCompact.timeoutMinutes);
  });

  it("save→load does not mutate DEFAULT_SETTINGS", () => {
    saveSettings({ ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "fixed", model: "openai/gpt-5" } }, tmpDir);
    loadSettings(tmpDir);
    expect(DEFAULT_SETTINGS.memberModel.mode).toBe("follow");
    expect(DEFAULT_SETTINGS.memberModel.model).toBeUndefined();
  });
});

describe("describeMemberModelSetting", () => {
  it("describes fixed mode", () => {
    const text = describeMemberModelSetting({
      ...structuredClone(DEFAULT_SETTINGS),
      memberModel: { mode: "fixed", model: "anthropic/claude-sonnet-4-5" },
    });
    expect(text).toContain("anthropic/claude-sonnet-4-5");
  });

  it("describes follow mode with the TL current model", () => {
    const text = describeMemberModelSetting(
      { ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "follow" } },
      "openai/gpt-5"
    );
    expect(text).toContain("跟随当前配置");
    expect(text).toContain("openai/gpt-5");
  });

  it("describes follow mode without a TL current model", () => {
    const text = describeMemberModelSetting({ ...structuredClone(DEFAULT_SETTINGS), memberModel: { mode: "follow" } });
    expect(text).toBe("跟随当前配置");
  });
});

describe("memberThinkingLevel (成员思考强度)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-thinking-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("is undefined by default", () => {
    const settings = loadSettings(tmpDir);
    expect(settings.memberThinkingLevel).toBeUndefined();
  });

  it("round-trips a fixed object through save/load (幂等)", () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "fixed", level: "high" },
      },
      tmpDir
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.memberThinkingLevel).toEqual({ mode: "fixed", level: "high" });
  });

  it("round-trips a follow object through save/load (幂等)", () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "follow" },
      },
      tmpDir
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.memberThinkingLevel).toEqual({ mode: "follow" });
  });

  it("migrates the legacy string form to a fixed object (原始 YAML 值守卫)", () => {
    // 守卫必须读原始 YAML 值：settings 克隆恒带新形态缺省（undefined），若用克隆值
    // 判断（isMemberThinkingLevel(undefined) = false）则永不迁移 → 本测试红
    // （决策 #34 batchMaxWaitMinutes 教训）。
    writeFileSync(getSettingsPath(tmpDir), "memberThinkingLevel: high\n", "utf-8");
    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({
      mode: "fixed",
      level: "high",
    });
  });

  it("migrates all seven legacy levels on load", () => {
    for (const level of MEMBER_THINKING_LEVELS) {
      writeFileSync(getSettingsPath(tmpDir), `memberThinkingLevel: ${level}\n`, "utf-8");
      expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({ mode: "fixed", level });
    }
  });

  it("accepts a legacy 'follow' string (defensive) → follow object", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberThinkingLevel: follow\n", "utf-8");
    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({ mode: "follow" });
  });

  it("accepts the new object form on load (idempotent)", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      "memberThinkingLevel:\n  mode: fixed\n  level: xhigh\n",
      "utf-8"
    );
    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({
      mode: "fixed",
      level: "xhigh",
    });
  });

  it("drops invalid values from the settings file (fall back to undefined)", () => {
    for (const raw of [
      "memberModel:\n  mode: follow\nmemberThinkingLevel: ultra\n",
      "memberThinkingLevel: 3\n",
      "memberThinkingLevel:\n  mode: bogus\n",
      "memberThinkingLevel:\n  mode: fixed\n  level: ultra\n",
    ]) {
      writeFileSync(getSettingsPath(tmpDir), raw, "utf-8");
      expect(loadSettings(tmpDir).memberThinkingLevel).toBeUndefined();
    }
  });
});

describe("messageCoalescing (消息合并设置)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-coalesce-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to enabled with standard limits when unset", () => {
    const settings = loadSettings(tmpDir);
    expect(settings.messageCoalescing).toEqual({
      enabled: true,
      maxBatchSize: 5,
      maxBatchChars: 4000,
    });
  });

  it("round-trips messageCoalescing settings", () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.messageCoalescing = { enabled: true, maxBatchSize: 3, maxBatchChars: 2000 };
    saveSettings(settings, tmpDir);
    const loaded = loadSettings(tmpDir);
    expect(loaded.messageCoalescing).toEqual({
      enabled: true,
      maxBatchSize: 3,
      maxBatchChars: 2000,
    });
  });

  it("parses explicit disabled", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      `messageCoalescing:\n  enabled: false\n`,
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.messageCoalescing?.enabled).toBe(false);
    // 未配置的字段在 load 层清空、由 resolve 层补默认
    expect(loaded.messageCoalescing?.maxBatchSize).toBeUndefined();
    expect(resolveMessageCoalescing(loaded).maxBatchSize).toBe(5);
  });

  it("drops invalid limit values (fall back to defaults at resolve time)", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      `messageCoalescing:\n  enabled: true\n  maxBatchSize: 0\n  maxBatchChars: -5\n`,
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.messageCoalescing?.enabled).toBe(true);
    const r = resolveMessageCoalescing(loaded);
    expect(r.maxBatchSize).toBe(5);
    expect(r.maxBatchChars).toBe(4000);
  });

  it("drops non-integer limit values", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      `messageCoalescing:\n  enabled: true\n  maxBatchSize: "3"\n  maxBatchChars: 1.5\n`,
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    const r = resolveMessageCoalescing(loaded);
    expect(r.maxBatchSize).toBe(5);
    expect(r.maxBatchChars).toBe(4000);
  });

  it("clears limits with explicit null (defaults applied at resolve time)", () => {
    writeFileSync(
      getSettingsPath(tmpDir),
      `messageCoalescing:\n  enabled: true\n  maxBatchSize: null\n  maxBatchChars: null\n`,
      "utf-8"
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.messageCoalescing?.maxBatchSize).toBeUndefined();
    expect(loaded.messageCoalescing?.maxBatchChars).toBeUndefined();
    const r = resolveMessageCoalescing(loaded);
    expect(r.maxBatchSize).toBe(5);
    expect(r.maxBatchChars).toBe(4000);
  });
});

describe("allowPeerMessaging (成员互发开关)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-peer-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to true (allow) when unset — DEFAULT_SETTINGS 显式入列", () => {
    expect(DEFAULT_SETTINGS.allowPeerMessaging).toBe(true);
    const settings = loadSettings(tmpDir);
    expect(settings.allowPeerMessaging).toBe(true);
    // resolver 联动：缺省即允许（现状全互连拓扑）
    expect(resolvePeerMessaging(settings)).toBe("allowed");
  });

  it("round-trips explicit false and true through save/load", () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), allowPeerMessaging: false },
      tmpDir
    );
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(false);

    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), allowPeerMessaging: true },
      tmpDir
    );
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);
  });

  it("drops non-boolean values (严格姿态，其余丢弃回退默认 true)", () => {
    for (const raw of [
      'allowPeerMessaging: "false"\n', // string
      "allowPeerMessaging: 0\n", // number
      "allowPeerMessaging: null\n", // null
    ]) {
      writeFileSync(getSettingsPath(tmpDir), raw, "utf-8");
      expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);
    }
  });

  it("P2 建议采纳：近似意图非法值 console.warn 一次（防禁用意图被静默吞掉）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), 'allowPeerMessaging: "false"\n', "utf-8");
      // 严格姿态不变：仍回退默认 true（warn 只补信号，不改行为）
      expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);
      const warns = () =>
        warnSpy.mock.calls.filter((c) => String(c[0]).includes(tmpDir));
      expect(warns()).toHaveLength(1);
      expect(String(warns()[0][0])).toContain("allowPeerMessaging");
      // loadSettings 每 dispatch 高频调用 → 同文件路径只 warn 一次，防刷屏
      loadSettings(tmpDir);
      loadSettings(tmpDir);
      expect(warns()).toHaveLength(1);

      // 键缺失（旧文件）不 warn —— 只有显式写了非法值才有信号
      const tmpDir2 = mkdtempSync(join(tmpdir(), "team-settings-peer-test-2-"));
      try {
        writeFileSync(getSettingsPath(tmpDir2), "memberModel:\n  mode: follow\n", "utf-8");
        loadSettings(tmpDir2);
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes(tmpDir2))).toHaveLength(0);
      } finally {
        rmSync(tmpDir2, { recursive: true, force: true });
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("allowAgentInitiatedSessions (agent 自主会话开关)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-agent-session-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to true (allow) when unset — DEFAULT_SETTINGS 显式入列", () => {
    expect(DEFAULT_SETTINGS.allowAgentInitiatedSessions).toBe(true);
    const settings = loadSettings(tmpDir);
    expect(settings.allowAgentInitiatedSessions).toBe(true);
    // resolver 联动：缺省即允许（现状行为，向后兼容）
    expect(resolveAgentSessionAllowed(settings)).toBe(true);
  });

  it("round-trips explicit false and true through save/load", () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), allowAgentInitiatedSessions: false },
      tmpDir
    );
    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(false);

    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), allowAgentInitiatedSessions: true },
      tmpDir
    );
    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(true);
  });

  it("drops non-boolean values (严格姿态，丢弃回退默认 true)", () => {
    for (const raw of [
      'allowAgentInitiatedSessions: "false"\n', // string
      "allowAgentInitiatedSessions: 0\n", // number
      "allowAgentInitiatedSessions: null\n", // null
    ]) {
      writeFileSync(getSettingsPath(tmpDir), raw, "utf-8");
      expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(true);
    }
  });

  it("近似意图非法值 console.warn 一次 per 文件路径（防禁用意图被静默吞掉）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), 'allowAgentInitiatedSessions: "false"\n', "utf-8");
      // 严格姿态不变：仍回退默认 true（warn 只补信号，不改行为）
      expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(true);
      const warns = () =>
        warnSpy.mock.calls.filter(
          (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("allowAgentInitiatedSessions")
        );
      expect(warns()).toHaveLength(1);
      expect(String(warns()[0][0])).toContain("allowAgentInitiatedSessions");
      // loadSettings 每 dispatch 高频调用 → 同文件路径只 warn 一次，防刷屏
      loadSettings(tmpDir);
      loadSettings(tmpDir);
      expect(warns()).toHaveLength(1);

      // 键缺失（旧文件）不 warn —— 只有显式写了非法值才有信号
      const tmpDir2 = mkdtempSync(join(tmpdir(), "team-settings-agent-session-test-2-"));
      try {
        writeFileSync(getSettingsPath(tmpDir2), "memberModel:\n  mode: follow\n", "utf-8");
        loadSettings(tmpDir2);
        expect(
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(tmpDir2) && String(c[0]).includes("allowAgentInitiatedSessions")
          )
        ).toHaveLength(0);
      } finally {
        rmSync(tmpDir2, { recursive: true, force: true });
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("explicit false resolves to disallowed (resolver 联动)", () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), allowAgentInitiatedSessions: false },
      tmpDir
    );
    expect(resolveAgentSessionAllowed(loadSettings(tmpDir))).toBe(false);
  });
});

describe("tlSelfWorkGuard (TL 亲自分析限制)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to {enabled:true, threshold:3} when unset (缺省即现状)", () => {
    expect(DEFAULT_SETTINGS.tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
    const settings = loadSettings(tmpDir);
    expect(settings.tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
  });

  it("defaults are back-filled for old files without the key", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
  });

  it("round-trips {enabled:false, threshold:5} through save/load", () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        tlSelfWorkGuard: { enabled: false, threshold: 5 },
      },
      tmpDir
    );
    const loaded = loadSettings(tmpDir);
    expect(loaded.tlSelfWorkGuard).toEqual({ enabled: false, threshold: 5 });

    // 只写开关（threshold 省略）也能往返，缺省值由 load 层补 3
    writeFileSync(getSettingsPath(tmpDir), "tlSelfWorkGuard:\n  enabled: false\n", "utf-8");
    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: false, threshold: 3 });
  });

  it("accepts threshold 2 (lower bound) and larger integers", () => {
    writeFileSync(getSettingsPath(tmpDir), "tlSelfWorkGuard:\n  threshold: 2\n", "utf-8");
    expect(loadSettings(tmpDir).tlSelfWorkGuard?.threshold).toBe(2);

    writeFileSync(getSettingsPath(tmpDir), "tlSelfWorkGuard:\n  threshold: 12\n", "utf-8");
    expect(loadSettings(tmpDir).tlSelfWorkGuard?.threshold).toBe(12);
  });

  it("drops invalid threshold values → 3, warning once per file path", () => {
    for (const raw of ["1", "0", "-1", "3.5", '"5"', "1e30"]) {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const dir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-threshold-"));
      try {
        writeFileSync(
          getSettingsPath(dir),
          `tlSelfWorkGuard:\n  threshold: ${raw}\n`,
          "utf-8"
        );
        expect(loadSettings(dir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) =>
              String(c[0]).includes("tlSelfWorkGuard") &&
              String(c[0]).includes("threshold") &&
              String(c[0]).includes(dir)
          );
        expect(warns()).toHaveLength(1);
        // 下限提示：告知用户「要关闭请用开关」，避免把 0/1 当关闭手段
        expect(String(warns()[0][0])).toContain("2");
        expect(String(warns()[0][0])).toContain("enabled: false");
        // 同文件路径重复 load 不刷屏
        loadSettings(dir);
        loadSettings(dir);
        expect(warns()).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("accepts the upper bound exactly (Number.MAX_SAFE_INTEGER), rejects beyond it", () => {
    // 与 session-settings.ts 的快照区间校验（≤ Number.MAX_SAFE_INTEGER）同一语义：
    // 超出安全整数区间的次数不可能是真实配置，静默接受等于静默关闭约束。
    writeFileSync(
      getSettingsPath(tmpDir),
      `tlSelfWorkGuard:\n  threshold: ${Number.MAX_SAFE_INTEGER}\n`,
      "utf-8"
    );
    expect(loadSettings(tmpDir).tlSelfWorkGuard?.threshold).toBe(Number.MAX_SAFE_INTEGER);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-threshold-ub-"));
    try {
      writeFileSync(
        getSettingsPath(dir),
        `tlSelfWorkGuard:\n  threshold: ${Number.MAX_SAFE_INTEGER + 1}\n`,
        "utf-8"
      );
      expect(loadSettings(dir).tlSelfWorkGuard?.threshold).toBe(3);
      expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes(dir))).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dedupes warn-once per (filePath, kind): fixing the shape state re-arms the enabled warning", () => {
    // 一个去重键服务两类问题会让第二类永久静默：进程内同一路径先报「非对象形态」，
    // 用户改文件为对象但仍写错 enabled —— 同一个 Set 键会把第二次吞掉。
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const kinds = () => ({
        shape: warnSpy.mock.calls.filter(
          (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("需要对象")
        ).length,
        enabled: warnSpy.mock.calls.filter(
          (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("tlSelfWorkGuard.enabled")
        ).length,
      });

      // 1) 非对象形态 → 一次「需要对象」警告
      writeFileSync(getSettingsPath(tmpDir), 'tlSelfWorkGuard: "off"\n', "utf-8");
      expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
      loadSettings(tmpDir);
      expect(kinds()).toEqual({ shape: 1, enabled: 0 });

      // 2) 同一路径改成对象形态但 enabled 非法 → 必须能再次收到警告
      writeFileSync(getSettingsPath(tmpDir), 'tlSelfWorkGuard:\n  enabled: "false"\n', "utf-8");
      expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
      expect(kinds()).toEqual({ shape: 1, enabled: 1 });

      // 3) 同一 kind 重复 load 仍只 warn 一次（去重语义不变）
      loadSettings(tmpDir);
      loadSettings(tmpDir);
      expect(kinds()).toEqual({ shape: 1, enabled: 1 });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("treats explicit null/absent threshold as the default (no warning)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ["tlSelfWorkGuard:\n  threshold: null\n", "tlSelfWorkGuard:\n  enabled: true\n"]) {
        const dir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-threshold-null-"));
        try {
          writeFileSync(getSettingsPath(dir), raw, "utf-8");
          expect(loadSettings(dir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
          expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes(dir))).toHaveLength(0);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("drops non-boolean enabled values → true, warning once per file path", () => {
    for (const raw of ['"false"', "0", "null"]) {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const dir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-enabled-"));
      try {
        writeFileSync(getSettingsPath(dir), `tlSelfWorkGuard:\n  enabled: ${raw}\n`, "utf-8");
        // 严格姿态：字符串 "false" 不被猜成关闭——但必须有信号，避免「我明明关了」静默失效
        expect(loadSettings(dir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(dir) && String(c[0]).includes("enabled")
          );
        expect(warns()).toHaveLength(1);
        loadSettings(dir);
        expect(warns()).toHaveLength(1);
      } finally {
        warnSpy.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("drops a non-object tlSelfWorkGuard → defaults, warning once per file path", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ['"off"', "3"]) {
        const dir = mkdtempSync(join(tmpdir(), "team-settings-selfwork-shape-"));
        try {
          writeFileSync(getSettingsPath(dir), `tlSelfWorkGuard: ${raw}\n`, "utf-8");
          expect(loadSettings(dir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
          const warns = () =>
            warnSpy.mock.calls.filter(
              (c) => String(c[0]).includes(dir) && String(c[0]).includes("tlSelfWorkGuard")
            );
          expect(warns()).toHaveLength(1);
          loadSettings(dir);
          expect(warns()).toHaveLength(1);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not warn when the key is simply absent (old files stay silent)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
      loadSettings(tmpDir);
      expect(
        warnSpy.mock.calls.filter((c) => String(c[0]).includes("tlSelfWorkGuard"))
      ).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not mutate DEFAULT_SETTINGS across load", () => {
    writeFileSync(getSettingsPath(tmpDir), "tlSelfWorkGuard:\n  enabled: false\n", "utf-8");
    loadSettings(tmpDir);
    expect(DEFAULT_SETTINGS.tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
  });
});

describe("idleRelease (闲置成员自动释放)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-settings-idle-release-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("默认开启 + 30 分钟（阶段 3，方案 §4.13）", () => {
    expect(DEFAULT_SETTINGS.idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
    expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
  });

  it("back-fills the key for old settings files (absent → 默认开启 + 30)", () => {
    writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
    expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
  });

  it("round-trips explicit enabled + idleMinutes", () => {
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      idleRelease: { enabled: true, idleMinutes: 5 },
    };
    saveSettings(settings, tmpDir);
    expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 5 });
  });

  it("accepts the boundary thresholds 1 and 1440", () => {
    for (const minutes of [1, 1440]) {
      writeFileSync(
        getSettingsPath(tmpDir),
        `idleRelease:\n  enabled: true\n  idleMinutes: ${minutes}\n`,
        "utf-8"
      );
      expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: minutes });
    }
  });

  it("drops out-of-range / non-integer idleMinutes (fall back to default 30)", () => {
    for (const raw of ["0", "1441", "-5", "1.5", '"30"']) {
      writeFileSync(
        getSettingsPath(tmpDir),
        `idleRelease:\n  enabled: true\n  idleMinutes: ${raw}\n`,
        "utf-8"
      );
      expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
    }
  });

  it("drops a non-boolean enabled → default enabled, warning once per file path", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ['"false"', "0", "null"]) {
        writeFileSync(getSettingsPath(tmpDir), `idleRelease:\n  enabled: ${raw}\n`, "utf-8");
        expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("idleRelease.enabled")
          );
        expect(warns()).toHaveLength(1);
        loadSettings(tmpDir);
        expect(warns()).toHaveLength(1);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("enabled: null / 缺省 = 未配置 → 默认开启且不告警（三者同一语义）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const body of [
        "idleRelease:\n  enabled: null\n",
        "idleRelease:\n  idleMinutes: null\n",
        "idleRelease:\n  enabled: true\n",
        "other:\n  x: 1\n",
      ]) {
        writeFileSync(getSettingsPath(tmpDir), body, "utf-8");
        expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
      }
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("drops a non-object idleRelease → defaults, warning once per file path", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ['"off"', "30"]) {
        writeFileSync(getSettingsPath(tmpDir), `idleRelease: ${raw}\n`, "utf-8");
        expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("idleRelease")
          );
        expect(warns()).toHaveLength(1);
        loadSettings(tmpDir);
        expect(warns()).toHaveLength(1);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("S7：非对象（含数组）idleRelease → 默认值 + 告警一次（数组不再被当对象静默忽略）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ["[]", "null"]) {
        writeFileSync(getSettingsPath(tmpDir), `idleRelease: ${raw}\n`, "utf-8");
        expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("idleRelease")
          );
        expect(warns()).toHaveLength(1);
        loadSettings(tmpDir);
        expect(warns()).toHaveLength(1);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("越界空闲阈值：回退默认 30 并告警一次（0/5000/小数/文本）", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const raw of ["0", "5000", "2.5", '"30"']) {
        writeFileSync(
          getSettingsPath(tmpDir),
          `idleRelease:\n  enabled: true\n  idleMinutes: ${raw}\n`,
          "utf-8"
        );
        expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: true, idleMinutes: 30 });
        const warns = () =>
          warnSpy.mock.calls.filter(
            (c) => String(c[0]).includes(tmpDir) && String(c[0]).includes("idleMinutes")
          );
        expect(warns()).toHaveLength(1);
        loadSettings(tmpDir);
        expect(warns()).toHaveLength(1);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not warn when the key is absent", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(getSettingsPath(tmpDir), "memberModel:\n  mode: follow\n", "utf-8");
      loadSettings(tmpDir);
      expect(
        warnSpy.mock.calls.filter((c) => String(c[0]).includes("idleRelease"))
      ).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
