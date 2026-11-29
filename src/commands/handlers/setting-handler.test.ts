import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMockContext } from "../../test/fixtures/mock-extension-api";
import { handleSetting, OPT_SELF_WORK } from "./setting-handler";
import { EXEMPT_ACTIONS_LINE } from "../../session/tl-read-guard";
import {
  loadSettings,
  saveSettings,
  getSettingsPath,
  DEFAULT_SETTINGS,
} from "../../settings/settings";
import { endSession, startSession } from "../../session/state";
import { getSyncConfigPath, loadSyncConfig, saveSyncConfig } from "../../sync/config";
import {
  getSessionSettings,
  setSessionSetting,
  clearAllSessionSettings,
  setActiveSessionDir,
  resetSessionSettingsState,
  resolveEffectiveSettings,
} from "../../settings/session-settings";

const MODEL_A = { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" } as any;
const MODEL_B = { provider: "openai", id: "gpt-5", name: "GPT-5" } as any;

function createCtx(options?: {
  selectImpl?: (title: string, options: string[]) => Promise<string | undefined>;
  /** Mock for ctx.ui.custom (scrollSelect). Resolve with the picker's return value,
   *  or invoke the factory to inspect the component. */
  customImpl?: (factory: any, opts?: any) => Promise<any>;
  availableModels?: Array<typeof MODEL_A>;
  currentModel?: typeof MODEL_A;
  /** Current pi sessionId. Absent → sessionManager 不可用（临时入口禁用，fail-open）。 */
  sessionId?: string;
  /** TL 当前思考级别（ExtensionContext 顶层字段，命令 ctx 实时值）。 */
  thinkingLevel?: string;
}) {
  return createMockContext({
    modelRegistry: {
      getAvailable: vi.fn().mockReturnValue(options?.availableModels ?? [MODEL_A, MODEL_B]),
    } as any,
    model: options?.currentModel ?? MODEL_A,
    ...(options?.thinkingLevel !== undefined
      ? { thinkingLevel: options.thinkingLevel as any }
      : {}),
    ...(options?.sessionId !== undefined
      ? {
          sessionManager: {
            getEntries: vi.fn().mockReturnValue([]),
            getSessionId: vi.fn().mockReturnValue(options.sessionId),
          } as any,
        }
      : {}),
    ui: {
      ...createMockContext().ui,
      select: vi.fn(options?.selectImpl ?? (() => Promise.resolve(undefined))),
      custom: vi.fn(options?.customImpl ?? (() => Promise.resolve(undefined))),
    } as any,
  });
}

/** Select impl helpers: pick the option containing `text` at each step. */
function pickContaining(...texts: Array<string | undefined>) {
  let i = 0;
  return (_title: string, options: string[]): Promise<string | undefined> => {
    const text = texts[i++];
    if (text === undefined) return Promise.resolve(undefined);
    const hit = options.find((o) => o.includes(text));
    return Promise.resolve(hit);
  };
}

describe("/team setting", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does nothing when the user cancels the top-level menu", async () => {
    const ctx = createCtx({ selectImpl: () => Promise.resolve(undefined) });
    await handleSetting(ctx as any);
    // Settings file never written; defaults still apply
    expect(loadSettings(tmpDir).memberModel.mode).toBe("follow");
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("sets follow mode via the menu (global scope)", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("设置作用域", "成员默认模型", "跟随当前配置"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberModel).toEqual({ mode: "follow" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("跟随当前配置"),
      "info"
    );
  });

  it("sets a fixed model picked from available models (global scope)", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("设置作用域", "成员默认模型", "指定模型"),
      // scrollSelect resolves with the picked model ref
      customImpl: () => Promise.resolve("openai/gpt-5"),
    });
    await handleSetting(ctx as any);

    const saved = loadSettings(tmpDir);
    expect(saved.memberModel.mode).toBe("fixed");
    expect(saved.memberModel.model).toBe("openai/gpt-5");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("openai/gpt-5"),
      "info"
    );
  });

  it("warns when no logged-in models are available", async () => {
    const ctx = createCtx({
      availableModels: [],
      selectImpl: pickContaining("成员默认模型", "指定模型"),
    });
    await handleSetting(ctx as any);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("没有可用的已登录模型"),
      "warning"
    );
    expect(loadSettings(tmpDir).memberModel.mode).toBe("follow");
  });

  it("keeps settings unchanged when the user cancels the model picker (global scope)", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("设置作用域", "成员默认模型", "指定模型"),
      customImpl: () => Promise.resolve(undefined), // Esc in scroll picker
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberModel.mode).toBe("follow");
  });

  it("marks the current fixed model with ● in the model picker", async () => {
    // Pre-seed a fixed setting
    const seeded = createCtx({
      selectImpl: pickContaining("成员默认模型", "指定模型"),
      customImpl: () => Promise.resolve("anthropic/claude-sonnet-4-5"),
    });
    await handleSetting(seeded as any);

    const identityTheme = {
      fg: (_c: string, t: string) => t,
      bold: (t: string) => t,
    };
    let renderedLines: string[] = [];
    const seenOptions: string[][] = [];
    const ctx = createCtx({
      selectImpl: (_title, options) => {
        seenOptions.push(options);
        return Promise.resolve(
          options.find((o) => o.includes("成员默认模型") || o.includes("指定模型"))
        );
      },
      customImpl: async (factory: any) => {
        // Invoke the real ScrollSelectComponent factory and inspect its render
        const component = await factory(
          { requestRender: vi.fn() },
          identityTheme,
          {},
          () => {}
        );
        renderedLines = component.render(120);
        return undefined; // cancel
      },
    });
    await handleSetting(ctx as any);

    // The fixed model line carries the ● marker
    expect(
      renderedLines.some((l) => l.includes("● anthropic/claude-sonnet-4-5"))
    ).toBe(true);
    // The other model has no marker
    expect(renderedLines.some((l) => l.includes("● openai/gpt-5"))).toBe(false);
    // Top-level menu shows the fixed model as current
    expect(
      seenOptions[0]?.some((o) => o.includes("指定模型：anthropic/claude-sonnet-4-5"))
    ).toBe(true);
  });

  it("shows the TL current model in follow-mode description", async () => {
    const seenTitles: string[] = [];
    const ctx = createCtx({
      currentModel: MODEL_B,
      selectImpl: (title, options) => {
        seenTitles.push(title);
        return Promise.resolve(options.find((o) => o.includes("跟随当前配置")) ?? options[0]);
      },
    });
    await handleSetting(ctx as any);

    // Mode picker step lists the follow option annotated with the TL model
    const selectMock = ctx.ui.select as ReturnType<typeof vi.fn>;
    const modePickerOptions = selectMock.mock.calls[1]?.[1] as string[];
    expect(modePickerOptions?.some((o) => o.includes("openai/gpt-5"))).toBe(true);
  });
});

describe("/team setting — 临时设置作用域 (阶段 4)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-temp-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("default scope is 临时 — writes go to the overlay, settings.yaml untouched (文件内容断言)", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    // 全局已有固定模型（≠ 菜单要设置的 follow），使字段级 diff 产生 pin
    const g = structuredClone(DEFAULT_SETTINGS);
    g.memberModel = { mode: "fixed", model: "openai/gpt-5" };
    saveSettings(g, tmpDir);

    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("成员默认模型", "跟随当前配置"),
    });
    await handleSetting(ctx as any);

    // 内存 overlay 生效（字段级 pin：只写变更的 mode）
    expect(getSessionSettings().memberModel).toEqual({ mode: "follow" });
    // 全局文件零污染
    expect(loadSettings(tmpDir).memberModel.mode).toBe("fixed");
    // merge 生效值 = follow（字段级 pin：mode 覆盖，全局 model 字段随 merge 存活）
    expect(
      resolveEffectiveSettings(loadSettings(tmpDir), getSessionSettings()).memberModel
    ).toMatchObject({ mode: "follow" });
    // 通知含临时语义（会话外：重启后失效）
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效"),
      "info"
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("重启后失效"),
      "info"
    );
  });

  it("scope switch flips to 全局 — subsequent writes go to settings.yaml", async () => {
    const seen: string[][] = [];
    let pass = 0;
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_title, options) => {
        seen.push(options);
        pass++;
        if (pass === 1) return Promise.resolve(options.find((o) => o.includes("设置作用域")));
        if (pass === 2) return Promise.resolve(options.find((o) => o.includes("成员默认模型")));
        return Promise.resolve(options.find((o) => o.includes("跟随当前配置")));
      },
    });
    await handleSetting(ctx as any);

    // 第一次菜单：默认临时作用域（● 在临时侧）
    expect(seen[0]?.[0]).toContain("●仅当前会话（临时）");
    // 切换后重新显示：● 移到全局侧
    expect(seen[1]?.[0]).toContain("●全局");
    // 写入全局文件，overlay 保持为空
    expect(existsSync(join(tmpDir, "settings.yaml"))).toBe(true);
    expect(loadSettings(tmpDir).memberModel).toEqual({ mode: "follow" });
    expect(getSessionSettings()).toEqual({});
  });

  it("[临时] badges appear only on covered keys; ⑦ appears only when overlay non-empty", async () => {
    setSessionSetting("autoCompact", { enabled: true, thresholdPercent: 55 });
    setSessionSetting("waitTimeoutMinutes", 3);
    const seen: string[][] = [];
    const ctx = createCtx({
      selectImpl: (_title, options) => {
        seen.push(options);
        return Promise.resolve(undefined); // Esc
      },
    });
    await handleSetting(ctx as any);

    const top = seen[0] ?? [];
    const waitItem = top.find((o) => o.includes("等待上限"))!;
    expect(waitItem).toContain("[临时]");
    const acItem = top.find((o) => o.includes("自动压缩"))!;
    expect(acItem).toContain("[临时]");
    // 未覆盖的键无徽标
    const modelItem = top.find((o) => o.includes("成员默认模型"))!;
    expect(modelItem).not.toContain("[临时]");
    // 生效值显示 = merge 后（overlay 的 55% / 3 分钟）
    expect(acItem).toContain("55%");
    expect(waitItem).toContain("3 分钟");
    // ⑦ 存在
    expect(top.some((o) => o.includes("清除全部临时设置"))).toBe(true);

    // 清空后 ⑦ 消失
    clearAllSessionSettings();
    const seen2: string[][] = [];
    const ctx2 = createCtx({
      selectImpl: (_title, options) => {
        seen2.push(options);
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx2 as any);
    expect(seen2[0]?.some((o) => o.includes("清除全部临时设置"))).toBe(false);
    expect(seen2[0]?.find((o) => o.includes("等待上限"))).not.toContain("[临时]");
  });

  it("temp-scope submenu edits the overlay only — 字段级 pin（global file untouched）", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(structuredClone(DEFAULT_SETTINGS), tmpDir);
    // 覆盖层只 pin thresholdPercent
    setSessionSetting("autoCompact", { thresholdPercent: 55 });

    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("自动压缩", "开关切换"),
    });
    await handleSetting(ctx as any);

    // overlay：只 pin 变更字段——enabled 翻转 + 已 pin 的 55%；全局的
    // timeoutMinutes(10) 不烘焙进 overlay（跟随全局）
    expect(getSessionSettings().autoCompact).toEqual({
      enabled: false,
      thresholdPercent: 55,
    });
    // 全局文件内容不变
    expect(loadSettings(tmpDir).autoCompact.enabled).toBe(true);
  });

  it("⑦ clears the overlay AND the bound snapshot (S7); settings.yaml untouched", async () => {
    const sessionDir = join(tmpDir, "sessions", "team-a", "sid-1");
    setActiveSessionDir(sessionDir);
    setSessionSetting("waitTimeoutMinutes", 5);
    expect(existsSync(join(sessionDir, "session-settings.yaml"))).toBe(true);

    const ctx = createCtx({
      selectImpl: pickContaining("清除全部临时设置"),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings()).toEqual({});
    expect(existsSync(join(sessionDir, "session-settings.yaml"))).toBe(false);
    expect(existsSync(join(tmpDir, "settings.yaml"))).toBe(false);
  });

  it("fail-open: sessionId unavailable → temp entry disabled with notify, writes go to global", async () => {
    // 默认 mock context 的 sessionManager 无 getSessionId → 临时不可用
    const seen: string[][] = [];
    let pass = 0;
    const ctx = createCtx({
      selectImpl: (_title, options) => {
        seen.push(options);
        pass++;
        if (pass === 1) return Promise.resolve(options.find((o) => o.includes("设置作用域")));
        if (pass === 2) return Promise.resolve(options.find((o) => o.includes("成员默认模型")));
        return Promise.resolve(options.find((o) => o.includes("跟随当前配置")));
      },
    });
    await handleSetting(ctx as any);

    expect(seen[0]?.[0]).toContain("临时设置不可用");
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("临时设置不可用"),
      "warning"
    );
    // 写入全局，overlay 为空
    expect(existsSync(join(tmpDir, "settings.yaml"))).toBe(true);
    expect(loadSettings(tmpDir).memberModel.mode).toBe("follow");
    expect(getSessionSettings()).toEqual({});
  });

  it("model item notes when the team YAML specifies a model (此设置不生效)", async () => {
    const { startSession } = await import("../../session/state");
    startSession({
      name: "team-a",
      description: "",
      defaults: { model: "anthropic/claude-sonnet-4-5" },
      members: [],
    } as any);
    const seen: string[][] = [];
    const ctx = createCtx({
      selectImpl: (_title, options) => {
        seen.push(options);
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx as any);

    const modelItem = seen[0]?.find((o) => o.includes("成员默认模型"))!;
    expect(modelItem).toContain("团队 YAML 指定了 model");
  });

  it("active team session → notify mentions resume recovery", async () => {
    const { startSession } = await import("../../session/state");
    startSession({ name: "team-a", description: "", members: [] } as any);
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("成员默认模型", "跟随当前配置"),
    });
    await handleSetting(ctx as any);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/team resume 本团队会话时将恢复"),
      "info"
    );
  });
});

describe("/team setting — 临时作用域持久化分支 (阶段 4)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-temp-persist-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("temp scope「思考强度：默认（不指定）」removes the pin (undefined → clearSessionSetting, 恢复全局)", async () => {
    setSessionSetting("memberThinkingLevel", { mode: "fixed", level: "high" });
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("成员思考强度", "默认（不指定"),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings().memberThinkingLevel).toBeUndefined();
    expect(existsSync(join(tmpDir, "settings.yaml"))).toBe(false);
    // 通知含临时语义后缀
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效"),
      "info"
    );
  });

  // ── P3：三段式菜单（默认 / 跟随 TL（当前：X）/ 指定级别…二级）──

  it("三段式：选「跟随 TL（当前：high）」→ 全局写 {mode: follow}（顶层当前值带 TL 级别）", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("成员思考强度", "跟随 TL（当前：high）"),
      thinkingLevel: "high",
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({ mode: "follow" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("跟随 TL（当前：high）"),
      "info"
    );
  });

  it("三段式：TL 级别未知时菜单显示「跟随 TL（TL 级别未知）」，仍可选中写 follow", async () => {
    const ctx = createCtx({
      // 不传 thinkingLevel → ctx.thinkingLevel 为 undefined
      selectImpl: pickContaining("成员思考强度", "跟随 TL（TL 级别未知）"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({ mode: "follow" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("跟随 TL（当前：未知）"),
      "info"
    );
  });

  it("三段式：选「指定级别…」进二级 7 级别菜单 → {mode: fixed, level}（全局落盘）", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("成员思考强度", "指定级别…", "high"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({
      mode: "fixed",
      level: "high",
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("已设为「high」"),
      "info"
    );
  });

  it("三段式：二级菜单 Esc → 设置不变（fail-open）", async () => {
    const ctx = createCtx({
      selectImpl: pickContaining("成员思考强度", "指定级别…"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).memberThinkingLevel).toBeUndefined();
  });

  it("三段式：二级菜单以 ● 标记当前 fixed 级别", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "fixed", level: "low" },
      },
      tmpDir
    );
    const selectCalls: string[][] = [];
    const ctx = createCtx({
      selectImpl: (_t, opts) => {
        selectCalls.push(opts);
        if (selectCalls.length === 1) {
          // 顶层：选「成员思考强度」项（自定义返回，须为顶层项文本）
          return Promise.resolve(opts.find((o) => o.includes("成员思考强度"))!);
        }
        if (selectCalls.length === 2) {
          // 三段式子菜单：选「指定级别…」进二级
          return Promise.resolve(opts.find((o) => o.includes("指定级别…"))!);
        }
        return Promise.resolve(undefined); // 二级菜单 Esc
      },
    });
    await handleSetting(ctx as any);
    const levelOptions = selectCalls[2]; // 0=顶层 1=子菜单 2=二级 7 级别
    expect(levelOptions).toBeDefined();
    expect(levelOptions.find((o) => o.includes("low"))).toBe("● low");
  });

  it("三段式：临时作用域选「跟随 TL」→ overlay pin {mode: follow}（磁盘全局零改动 + 临时后缀）", async () => {
    // 默认作用域即 temp（sessionId 可用）；无需先选「设置作用域」项
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("成员思考强度", "跟随 TL"),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings().memberThinkingLevel).toEqual({ mode: "follow" });
    expect(loadSettings(tmpDir).memberThinkingLevel).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效"),
      "info"
    );
  });

  it("三段式：顶层菜单当前值显示 follow + TL 级别（describe 第二参接线）", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "follow" },
      },
      tmpDir
    );
    let topOptions: string[] = [];
    const ctx = createCtx({
      thinkingLevel: "high",
      selectImpl: (_t, opts) => {
        topOptions = [...opts];
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx as any);
    const thinkingItem = topOptions.find((o) => o.includes("成员思考强度"))!;
    expect(thinkingItem).toContain("跟随 TL（当前：high）");
    expect(thinkingItem).not.toContain("TL 级别未知");
  });

  it("三段式：顶层菜单 follow + TL 未知 → 「跟随 TL（TL 级别未知）」", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "follow" },
      },
      tmpDir
    );
    let topOptions: string[] = [];
    const ctx = createCtx({
      selectImpl: (_t, opts) => {
        topOptions = [...opts];
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx as any);
    const thinkingItem = topOptions.find((o) => o.includes("成员思考强度"))!;
    expect(thinkingItem).toContain("跟随 TL（TL 级别未知）");
  });

  it("三段式：既有 fixed 全局在顶层显示「指定级别：X」，子菜单仍可选默认/跟随/指定", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        memberThinkingLevel: { mode: "fixed", level: "xhigh" },
      },
      tmpDir
    );
    // 选「跟随 TL」覆盖既有 fixed（xhigh 不可选为二级入口的当前标记不影响）
    const ctx = createCtx({
      thinkingLevel: "low",
      selectImpl: pickContaining("成员思考强度", "跟随 TL（当前：low）"),
    });
    await handleSetting(ctx as any);
    expect(loadSettings(tmpDir).memberThinkingLevel).toEqual({ mode: "follow" });
  });
});

describe("/team setting — 阶段 4 审查修复 (字段级 pin)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-review-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("复现 A：未触及字段不烘焙进 overlay，全局后续变更可传播", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    // 全局 autoCompact{enabled:true, 80%, 10min}
    saveSettings(structuredClone(DEFAULT_SETTINGS), tmpDir);

    // 临时作用域关掉开关
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("自动压缩", "开关切换"),
    });
    await handleSetting(ctx as any);

    // 只 pin 用户变更的 enabled——80%/10min 不得烘焙
    expect(getSessionSettings().autoCompact).toEqual({ enabled: false });

    // 模拟用户随后在全局把 timeoutMinutes 改 30
    const g = loadSettings(tmpDir);
    g.autoCompact.timeoutMinutes = 30;
    saveSettings(g, tmpDir);

    // 本会话生效值跟随全局（未被烘焙值冻结）
    const effective = resolveEffectiveSettings(loadSettings(tmpDir), getSessionSettings());
    expect(effective.autoCompact).toMatchObject({
      enabled: false,
      thresholdPercent: 80,
      timeoutMinutes: 30,
    });
  });

  it("复现 B：清除阈值 → patch 为空 → 解除 pin，无幻影徽标", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    saveSettings(structuredClone(DEFAULT_SETTINGS), tmpDir); // 全局 80%

    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("自动压缩", "清除百分比阈值"),
    });
    await handleSetting(ctx as any);

    // 有效值与全局一致 → 不 pin（无幻影 pin）
    expect(getSessionSettings().autoCompact).toBeUndefined();
    // 重新打开菜单：无 [临时] 徽标、无 ⑦
    const seen: string[][] = [];
    const ctx2 = createCtx({
      sessionId: "session-A",
      selectImpl: (_title, options) => {
        seen.push(options);
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx2 as any);
    const top = seen[0] ?? [];
    expect(top.find((o) => o.includes("自动压缩"))).not.toContain("[临时]");
    expect(top.some((o) => o.includes("清除全部临时设置"))).toBe(false);
  });

  it("标量键：与全局不同的值才 pin；相同值 → 解除 pin", async () => {
    const { saveSettings, DEFAULT_SETTINGS } = await import("../../settings/settings");
    const g = structuredClone(DEFAULT_SETTINGS);
    g.waitTimeoutMinutes = 15;
    saveSettings(g, tmpDir);

    // 临时设为 5（≠ 全局 15）→ pin
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("等待上限"),
    });
    (ctx.ui.input as any).mockResolvedValue("5");
    await handleSetting(ctx as any);
    expect(getSessionSettings().waitTimeoutMinutes).toBe(5);

    // 临时设为与全局相同的 15 → 解除 pin
    const ctx2 = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("等待上限"),
    });
    (ctx2.ui.input as any).mockResolvedValue("15");
    await handleSetting(ctx2 as any);
    expect(getSessionSettings().waitTimeoutMinutes).toBeUndefined();
  });

  it("顶层循环每轮重读 overlay：切换作用域重显时 badge/⑦ 反映最新 overlay", async () => {
    let pass = 0;
    const first: string[][] = [];
    const second: string[][] = [];
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_title, options) => {
        pass++;
        if (pass === 1) {
          first.push(options);
          // 菜单显示期间外部写入 overlay（模拟其他通道/未来路径）
          setSessionSetting("waitTimeoutMinutes", 3);
          return Promise.resolve(options.find((o) => o.includes("设置作用域")));
        }
        second.push(options);
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx as any);

    // 第一轮菜单：overlay 尚空 → 无 ⑦
    expect(first[0]?.some((o) => o.includes("清除全部临时设置"))).toBe(false);
    // 第二轮（切换作用域后重显）：overlay 已非空 → ⑦ 出现 + [临时] 徽标
    expect(second[0]?.some((o) => o.includes("清除全部临时设置"))).toBe(true);
    expect(second[0]?.find((o) => o.includes("等待上限"))).toContain("[临时]");
  });
});

describe("/team setting — 成员互发消息 (P4)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-peer-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("顶层菜单显示互发项「当前：允许」（DEFAULT true）+ 子菜单两选项与 ● 标记", async () => {
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_title, options) => {
        selectCalls.push({ title: _title, options });
        if (selectCalls.length === 1) {
          return Promise.resolve(options.find((o) => o.includes("成员互发消息")));
        }
        return Promise.resolve(undefined); // 子菜单 Esc
      },
    });
    await handleSetting(ctx as any);

    // 顶层项：配额值恒显（describe 函数）
    expect(selectCalls[0]!.options.some((o) => o.startsWith("成员互发消息（当前：允许）"))).toBe(true);
    // 子菜单：两选项，当前值 ● 标记在「允许」上
    expect(selectCalls[1]!.title).toContain("成员互发消息");
    expect(selectCalls[1]!.title).toContain("当前：允许");
    expect(selectCalls.length === 2 && selectCalls[1]!.options.some((o) => o.startsWith("●") && o.includes("允许"))).toBe(true);
    expect(selectCalls[1]!.options.some((o) => o.includes("仅限回复 TL"))).toBe(true);
  });

  it("子菜单切「仅限回复 TL」→ settings.yaml allowPeerMessaging=false + 通知含生效时点（全局作用域）", async () => {
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "成员互发消息", "仅限回复 TL"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅影响之后启动的成员"),
      "info"
    );
    // 切换通知提及 TL 侧路由拦截即时生效
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("路由层被拦截"),
      "info"
    );
  });

  it("子菜单切回「允许」→ settings.yaml allowPeerMessaging=true（可逆，两轮 handleSetting）", async () => {
    // 注意：handler 主循环在子菜单配置一次后 return（既有结构），可逆路径 = 两次打开
    const first = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "成员互发消息", "仅限回复 TL"),
    });
    await handleSetting(first as any);
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(false);

    // 第二次打开：切全局 → 选「允许」
    const second = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "成员互发消息", "允许"),
    });
    await handleSetting(second as any);
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);
  });

  it("临时作用域：tl-only → overlay pin（磁盘全局零改动）+ [临时] 徽标 + 场景通知后缀", async () => {
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("成员互发消息", "仅限回复 TL"),
    });
    await handleSetting(ctx as any);

    // overlay pin（标量 diff）；磁盘全局零改动（临时作用域契约）
    expect(getSessionSettings().allowPeerMessaging).toBe(false);
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    // 通知带场景后缀（本用例未开团队会话 → 非活跃后缀「重启后失效」）
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效，重启后失效"),
      "info"
    );
  });

  it("coalescer no-op 注记：互发禁用时消息合并子菜单标题附退化提示；恢复允许态时无注记", async () => {
    /** 打开消息合并子菜单并抓取其 select 标题（子菜单配置一次即 return）。 */
    async function captureCoalesceTitle(): Promise<string> {
      const calls: Array<{ title: string; options: string[] }> = [];
      const ctx = createCtx({
        sessionId: "session-A",
        selectImpl: (title, options) => {
          calls.push({ title, options });
          if (calls.length === 1) {
            return Promise.resolve(options.find((o) => o.includes("消息合并")));
          }
          return Promise.resolve(undefined);
        },
      });
      await handleSetting(ctx as any);
      return calls[1]!.title;
    }

    // ① 全局禁用互发（auto scope 默认 temp→切 global）
    const disableCtx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "成员互发消息", "仅限回复 TL"),
    });
    await handleSetting(disableCtx as any);
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(false);

    // ② 打开消息合并子菜单 → 标题含退化提示（temp scope working=effective，读全局 false）
    expect(await captureCoalesceTitle()).toContain("no-op");

    // ③ 恢复全局允许（再次全局写入 true）
    const restoreCtx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "成员互发消息", "允许（"),
    });
    await handleSetting(restoreCtx as any);
    expect(loadSettings(tmpDir).allowPeerMessaging).toBe(true);

    // ④ 注记消失
    expect(await captureCoalesceTitle()).not.toContain("no-op");
  });
});

describe("/team setting — Agent 自主团队会话 (阶段④)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-agent-session-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("顶层菜单显示「Agent 自主团队会话（当前：允许）」+ 子菜单两选项与 ● 标记（插在成员互发消息之后）", async () => {
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (title, options) => {
        selectCalls.push({ title, options });
        if (selectCalls.length === 1) {
          return Promise.resolve(options.find((o) => o.includes("Agent 自主团队会话")));
        }
        return Promise.resolve(undefined); // 子菜单 Esc
      },
    });
    await handleSetting(ctx as any);

    // 顶层项：merge 后生效值恒显（describe 函数），位置在「成员互发消息」之后（同为标量布尔分组相邻）
    const topOptions = selectCalls[0]!.options;
    const peerIdx = topOptions.findIndex((o) => o.includes("成员互发消息"));
    const agentIdx = topOptions.findIndex((o) => o.startsWith("Agent 自主团队会话（当前：允许）"));
    expect(agentIdx).toBeGreaterThanOrEqual(0);
    expect(agentIdx).toBe(peerIdx + 1);
    // 子菜单：两选项，● 标记在「允许」上；标题含语义边界
    expect(selectCalls[1]!.title).toContain("Agent 自主团队会话");
    expect(selectCalls[1]!.title).toContain("当前：允许");
    expect(selectCalls[1]!.title).toContain("仅影响 agent 自主启动");
    expect(selectCalls[1]!.options.some((o) => o.startsWith("●") && o.includes("允许（agent 可自主启动"))).toBe(true);
    expect(selectCalls[1]!.options.some((o) => o.startsWith("●禁止") === false && o.includes("禁止（agent 不可自主启动"))).toBe(true);
  });

  it("子菜单切「禁止」→ settings.yaml allowAgentInitiatedSessions=false + 通知含语义边界（全局作用域）", async () => {
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "Agent 自主团队会话", "禁止"),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅影响启动"),
      "info"
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("运行中的团队会话不终止"),
      "info"
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("下一回合边界即生效"),
      "info"
    );
    // 手动入口不受影响写进通知（建设性出路）
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("/team start"),
      "info"
    );
  });

  it("子菜单切回「允许」→ settings.yaml=true（可逆，两轮 handleSetting）", async () => {
    const first = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "Agent 自主团队会话", "禁止"),
    });
    await handleSetting(first as any);
    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(false);

    const second = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("设置作用域", "Agent 自主团队会话", "允许（"),
    });
    await handleSetting(second as any);
    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(true);
  });

  it("临时作用域：禁止 → overlay pin（磁盘全局零改动）+ 场景通知后缀（会话外=重启后失效）", async () => {
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("Agent 自主团队会话", "禁止"),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings().allowAgentInitiatedSessions).toBe(false);
    expect(loadSettings(tmpDir).allowAgentInitiatedSessions).toBe(true); // DEFAULT 兜底
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效，重启后失效"),
      "info"
    );
  });

  it("活跃团队会话场景：临时作用域通知带 resume 恢复后缀（同 noticeSuffix 管线）", async () => {
    startSession({ name: "team-x", description: "", members: [] });
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("Agent 自主团队会话", "禁止"),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings().allowAgentInitiatedSessions).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅当前 pi 会话生效；/team resume 本团队会话时将恢复"),
      "info"
    );
  });

  it("临时作用域 [临时] 徽标：overlay 含该键时顶层项带徽标", async () => {
    setSessionSetting("allowAgentInitiatedSessions", false);
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (title, options) => {
        selectCalls.push({ title, options });
        return Promise.resolve(undefined); // 顶层即 Esc
      },
    });
    await handleSetting(ctx as any);
    const item = selectCalls[0]!.options.find((o) => o.startsWith("Agent 自主团队会话"));
    expect(item).toBeDefined();
    expect(item).toContain("当前：禁止");
    expect(item).toContain("[临时]");
  });

  it("字段级 pin 标量语义：临时作用域改回与全局相同的值 → pin 解除（无幻影徽标）", async () => {
    // 第一轮：临时 pin 禁止
    const first = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("Agent 自主团队会话", "禁止"),
    });
    await handleSetting(first as any);
    expect(getSessionSettings().allowAgentInitiatedSessions).toBe(false);

    // 第二轮：临时改回允许（= 全局值）→ diff 空 → 解除 pin
    const second = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("Agent 自主团队会话", "允许（"),
    });
    await handleSetting(second as any);
    const overlay = getSessionSettings() as Record<string, unknown>;
    expect("allowAgentInitiatedSessions" in overlay).toBe(false);
  });

  it("⑦ 清除全部临时设置覆盖该键：overlay 双清后生效值回「允许」", async () => {
    // 先临时 pin 禁止
    const setup = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("Agent 自主团队会话", "禁止"),
    });
    await handleSetting(setup as any);
    expect(getSessionSettings().allowAgentInitiatedSessions).toBe(false);

    // 重开菜单 → ⑦ 出现 → 选 ⑦
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("清除全部"),
    });
    await handleSetting(ctx as any);
    expect(getSessionSettings()).toEqual({});
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("已清除全部临时设置"),
      "info"
    );
  });
});

describe("/team setting — 云同步（机器级，阶段 2）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-sync-test-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("顶层菜单含「云同步（机器级）」项并显示当前值", async () => {
    const ctx = createCtx({ selectImpl: pickContaining("云同步（机器级）") });
    await handleSetting(ctx as any);
    const firstCall = (ctx.ui.select as any).mock.calls[0];
    const items: string[] = firstCall[1];
    expect(items.some((i) => i.startsWith("云同步（机器级）（当前：未配置）"))).toBe(true);
  });

  it("设置仓库地址 → 写 sync.yaml，settings.yaml 不受影响（不进作用域分流）", async () => {
    const ctx = createCtx({ selectImpl: pickContaining("云同步（机器级）", "设置仓库地址", "返回") });
    ctx.ui.input = vi.fn().mockResolvedValue("git@github.com:me/team-defs.git") as never;

    await handleSetting(ctx as any);

    expect(loadSyncConfig(tmpDir)).toEqual({
      enabled: false,
      remoteUrl: "git@github.com:me/team-defs.git",
      branch: "",
    });
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("机器级"), "info");
  });

  it("启用/停用开关写 sync.yaml", async () => {
    saveSyncConfig({ enabled: true, remoteUrl: "https://github.com/u/r.git", branch: "main" }, tmpDir);
    const ctx = createCtx({ selectImpl: pickContaining("云同步（机器级）", "停用云同步", "返回") });
    await handleSetting(ctx as any);
    expect(loadSyncConfig(tmpDir)).toMatchObject({ enabled: false, remoteUrl: "https://github.com/u/r.git" });
  });

  it("非法地址 → 提示且不落盘", async () => {
    const ctx = createCtx({ selectImpl: pickContaining("云同步（机器级）", "设置仓库地址", "返回") });
    ctx.ui.input = vi.fn().mockResolvedValue("https://user:pass@github.com/u/r.git") as never;
    await handleSetting(ctx as any);
    expect(existsSync(getSyncConfigPath(tmpDir))).toBe(false);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("不能内嵌"), "warning");
  });
});

// ── 阶段 4：TL 亲自分析限制菜单入口 ───────────────────────────────

describe("/team setting — TL 亲自分析限制 (阶段 4)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-selfwork-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    endSession();
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const SELF_WORK_ITEM = "TL 亲自分析限制";

  function topItems(ctx: ReturnType<typeof createCtx>): string[] {
    return (ctx.ui.select as any).mock.calls[0][1] as string[];
  }

  function notifies(ctx: ReturnType<typeof createCtx>): string[] {
    return (ctx.ui.notify as any).mock.calls.map((c: any[]) => String(c[0]));
  }

  it("顶层菜单：默认生效值「开启 · 每回合 3 次」，插在消息合并之后、成员互发之前（指针可对应）", async () => {
    const ctx = createCtx({ sessionId: "sess-1", selectImpl: pickContaining(undefined) });
    await handleSetting(ctx as any);

    const items = topItems(ctx);
    const selfWork = items.find((i) => i.startsWith(SELF_WORK_ITEM));
    expect(selfWork).toBe(`${SELF_WORK_ITEM}（当前：开启 · 每回合 3 次）`);

    const coalesce = items.findIndex((i) => i.startsWith("消息合并"));
    const peer = items.findIndex((i) => i.startsWith("成员互发消息"));
    expect(coalesce).toBeGreaterThan(-1);
    expect(items.indexOf(selfWork!)).toBeGreaterThan(coalesce);
    expect(items.indexOf(selfWork!)).toBeLessThan(peer);
  });

  it("顶层菜单：settings.yaml 关闭时显示「关闭」（不带次数，避免自相矛盾）", async () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), tlSelfWorkGuard: { enabled: false, threshold: 3 } },
      tmpDir
    );
    const ctx = createCtx({ sessionId: "sess-1", selectImpl: pickContaining(undefined) });
    await handleSetting(ctx as any);
    const selfWork = topItems(ctx).find((i) => i.startsWith(SELF_WORK_ITEM))!;
    expect(selfWork).toBe(`${SELF_WORK_ITEM}（当前：关闭）`);
    expect(selfWork).not.toContain("次");
  });

  it("顶层菜单：临时覆盖时带 [临时] 徽标（overlay 含该键）", async () => {
    setSessionSetting("tlSelfWorkGuard", { enabled: false });
    const ctx = createCtx({ sessionId: "sess-1", selectImpl: pickContaining(undefined) });
    await handleSetting(ctx as any);
    const selfWork = topItems(ctx).find((i) => i.startsWith(SELF_WORK_ITEM))!;
    expect(selfWork).toContain("（当前：关闭）");
    expect(selfWork).toContain("[临时]");
  });

  it("子菜单结构：开关（● 当前）/ 每回合允许次数（当前 N，最小 2）/ 恢复默认次数", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining(SELF_WORK_ITEM, undefined),
    });
    await handleSetting(ctx as any);
    const subItems = (ctx.ui.select as any).mock.calls[1][1] as string[];
    const subTitle = (ctx.ui.select as any).mock.calls[1][0] as string;

    expect(subItems[0]).toContain("开关：开启");
    expect(subItems[0]).toContain("●");
    expect(subItems[1]).toContain("每回合允许次数（当前：3 次");
    expect(subItems[1]).toContain("最小 2");
    expect(subItems[2]).toContain("恢复默认次数");
    // 标题明示设计阶段节奏固定（不受次数影响）
    expect(subTitle).toContain("每 4 次");
  });

  it("全局作用域：子菜单切开关 → settings.yaml 落盘 + 通知含「下一回合生效」与设计阶段范围", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "开关", undefined),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: false, threshold: 3 });
    const msg = notifies(ctx).find((n) => n.includes("已关闭「TL 亲自分析限制」"));
    expect(msg).toBeDefined();
    expect(msg).toContain("下一回合生效");
    expect(msg).toContain("设计阶段");
    expect(msg).toContain("read 频率提醒");
  });

  it("全局作用域：再切一次开关 → 恢复开启，通知说明设计阶段提醒同时恢复", async () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), tlSelfWorkGuard: { enabled: false, threshold: 3 } },
      tmpDir
    );
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "开关", undefined),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
    const msg = notifies(ctx).find((n) => n.includes("已开启「TL 亲自分析限制」"));
    expect(msg).toContain("下一回合生效");
    expect(msg).toContain("设计阶段");
  });

  it("临时作用域：切开关只 pin enabled（threshold 不被一并固定），settings.yaml 零改动", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining(SELF_WORK_ITEM, "开关", undefined),
    });
    await handleSetting(ctx as any);

    expect(getSessionSettings()).toEqual({ tlSelfWorkGuard: { enabled: false } });
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    const msg = notifies(ctx).find((n) => n.includes("已关闭「TL 亲自分析限制」"));
    expect(msg).toContain("（仅当前 pi 会话生效，重启后失效）");
  });

  it("每回合允许次数：合法输入 → 落盘 + 通知含「下一回合生效」与「仅影响执行阶段」", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "每回合允许次数", undefined),
    });
    (ctx.ui.input as any).mockResolvedValueOnce("5");
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).tlSelfWorkGuard?.threshold).toBe(5);
    // 输入框默认值 = 当前生效值
    expect((ctx.ui.input as any).mock.calls[0][1]).toBe("3");
    const msg = notifies(ctx).find((n) => n.includes("已设为每回合 5 次"));
    expect(msg).toContain("下一回合生效");
    expect(msg).toContain("仅影响执行阶段");
  });

  it.each(["0", "1", "abc", "2.5", ""])(
    "非法次数输入「%s」→ 不落盘 + 警告含下限 2 与「要关闭请用开关」",
    async (bad) => {
      const ctx = createCtx({
        sessionId: "sess-1",
        selectImpl: pickContaining(SELF_WORK_ITEM, "每回合允许次数", undefined),
      });
      (ctx.ui.input as any).mockResolvedValueOnce(bad);
      await handleSetting(ctx as any);

      expect(getSessionSettings()).toEqual({}); // 临时作用域也没写入
      expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
      const warn = notifies(ctx).find((n) => n.includes("无效输入"));
      expect(warn).toBeDefined();
      expect(warn).toContain("下限 2");
      expect(warn).toContain("要关闭请用开关");
    }
  );

  it("次数上界：1e30 超出安全整数区间 → 不落盘 + 警告（与 settings/snapshot 区间对齐）", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining(SELF_WORK_ITEM, "每回合允许次数", undefined),
    });
    (ctx.ui.input as any).mockResolvedValueOnce("1e30");
    await handleSetting(ctx as any);

    expect(getSessionSettings()).toEqual({});
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
    const warn = notifies(ctx).find((n) => n.includes("无效输入"));
    expect(warn).toContain("下限 2");
    expect(warn).toContain("要关闭请用开关");
  });

  it("自定义阈值 + 切开关：阈值保留（{enabled:true, threshold:7} → {enabled:false, threshold:7}）", async () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        tlSelfWorkGuard: { enabled: true, threshold: 7 },
      },
      tmpDir
    );
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "开关", undefined),
    });
    await handleSetting(ctx as any);

    // 切开关只翻转 enabled，不得把自定义阈值重置成默认 3（突变缺口）
    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: false, threshold: 7 });
  });

  it("恢复默认次数：把次数改回 3，保留开关状态（全局作用域，关闭态保持关闭）", async () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        tlSelfWorkGuard: { enabled: false, threshold: 7 },
      },
      tmpDir
    );
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "恢复默认次数", undefined),
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: false, threshold: 3 });
    const msg = notifies(ctx).find((n) => n.includes("已恢复默认次数"));
    expect(msg).toContain("下一回合生效");
    expect(msg).toContain("保持「关闭」");
  });

  it("恢复默认次数（开启态）：次数回 3，开关仍为开启", async () => {
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        tlSelfWorkGuard: { enabled: true, threshold: 9 },
      },
      tmpDir
    );
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, "恢复默认次数", undefined),
    });
    await handleSetting(ctx as any);
    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
  });

  it("临时作用域：恢复默认次数只 pin 与全局不同的字段", async () => {
    // 全局 threshold = 7；临时作用域恢复默认 3 → 只 pin threshold:3
    saveSettings(
      {
        ...structuredClone(DEFAULT_SETTINGS),
        tlSelfWorkGuard: { enabled: true, threshold: 7 },
      },
      tmpDir
    );
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining(SELF_WORK_ITEM, "恢复默认次数", undefined),
    });
    await handleSetting(ctx as any);
    expect(getSessionSettings()).toEqual({ tlSelfWorkGuard: { threshold: 3 } });
  });

  it("指针契约：守卫拦截文案 / 首次拦截通知 / 菜单项名共用同一常量（改字即红）", () => {
    // 1) 守卫拦截文案（EXEMPT_ACTIONS_LINE：需要再次拦截时模型读到的指引）
    expect(EXEMPT_ACTIONS_LINE).toContain(`/team setting →「${OPT_SELF_WORK}」`);
    // 2) index.ts 的首次拦截通知（源码内是字面量，必须与常量逐字一致）
    const indexSource = readFileSync(new URL("../../../index.ts", import.meta.url), "utf-8");
    expect(indexSource).toContain(`可在 /team setting →「${OPT_SELF_WORK}」调整或关闭`);
    // 3) 菜单项名以该常量开头（顶层项 = 用户点进去的那个入口）
    expect(OPT_SELF_WORK).toBe("TL 亲自分析限制");
  });

  it("子菜单 Esc → 设置不变；顶层 Esc → 不写盘", async () => {
    const ctx = createCtx({
      sessionId: "sess-1",
      selectImpl: pickContaining("设置作用域", SELF_WORK_ITEM, undefined),
    });
    await handleSetting(ctx as any);
    expect(loadSettings(tmpDir).tlSelfWorkGuard).toEqual({ enabled: true, threshold: 3 });
    expect(getSessionSettings()).toEqual({});

    const ctx2 = createCtx({ sessionId: "sess-1", selectImpl: pickContaining(undefined) });
    await handleSetting(ctx2 as any);
    expect(existsSync(getSettingsPath(tmpDir))).toBe(false);
  });
});

describe("/team setting — 闲置成员释放（阶段 3，决策 #53）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "team-setting-idle-release-"));
    process.env.TOP_NOTCH_TEAM_ROOT = tmpDir;
    resetSessionSettingsState();
  });

  afterEach(() => {
    resetSessionSettingsState();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("顶层项：默认「开启 · 空闲 30 分钟」，位置在「等待上限」之后", async () => {
    const seen: string[][] = [];
    const ctx = createCtx({
      selectImpl: (_t, options) => {
        seen.push(options);
        return Promise.resolve(undefined); // 顶层 Esc
      },
    });
    await handleSetting(ctx as any);

    const top = seen[0]!;
    const waitIndex = top.findIndex((o) => o.includes("等待上限"));
    const idleIndex = top.findIndex((o) => o.includes("闲置成员释放"));
    expect(idleIndex).toBe(waitIndex + 1);
    expect(top[idleIndex]).toContain("开启 · 空闲 30 分钟");
    expect(top[idleIndex]).not.toContain("[临时]");
  });

  it("全局作用域：关闭开关 → settings.yaml 写入 enabled:false；子菜单三项齐全", async () => {
    const seen: string[][] = [];
    const steps = ["设置作用域", "闲置成员释放", "开关", undefined];
    let i = 0;
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_t, options) => {
        seen.push(options);
        const step = steps[i++];
        return Promise.resolve(step === undefined ? undefined : options.find((o) => o.includes(step)));
      },
    });
    await handleSetting(ctx as any);

    const submenu = seen[2]!;
    expect(submenu.some((o) => o.includes("开关（当前：开启）"))).toBe(true);
    expect(submenu.some((o) => o.includes("空闲阈值（当前：30 分钟"))).toBe(true);
    expect(submenu.some((o) => o.includes("恢复默认（30 分钟）"))).toBe(true);

    const saved = loadSettings(tmpDir);
    expect(saved.idleRelease).toEqual({ enabled: false, idleMinutes: 30 });
  });

  it("全局作用域：阈值边界（1 / 1440 接受；0 / 1441 / 小数 / 文本拒绝且不写盘）", async () => {
    const runWith = async (steps: Array<string | undefined>, value: string) => {
      let i = 0;
      const ctx = createCtx({
        sessionId: "session-A",
        selectImpl: (_t, options) => {
          const step = steps[i++];
          if (step === undefined) return Promise.resolve(undefined);
          // 第一次选作用域切换（全局），之后按步骤选
          const hit = options.find((o) => o.includes(step));
          return Promise.resolve(hit);
        },
      });
      (ctx.ui.input as any).mockResolvedValueOnce(value);
      await handleSetting(ctx as any);
      return { saved: loadSettings(tmpDir).idleRelease, ctx };
    };
    const toGlobalThenIdle = ["设置作用域", "闲置成员释放", "空闲阈值", undefined];

    expect((await runWith(toGlobalThenIdle, "1")).saved).toEqual({
      enabled: true,
      idleMinutes: 1,
    });
    expect((await runWith(toGlobalThenIdle, "1440")).saved).toEqual({
      enabled: true,
      idleMinutes: 1440,
    });

    // 四类非法输入都不改变已保存的值（仍是 1440），并各给一次 warning
    for (const bad of ["0", "1441", "2.5", "abc"]) {
      const invalid = await runWith(toGlobalThenIdle, bad);
      expect(invalid.saved).toEqual({ enabled: true, idleMinutes: 1440 });
      expect(
        (invalid.ctx.ui.notify as any).mock.calls.some((c: any[]) =>
          String(c[0]).includes("1–1440")
        )
      ).toBe(true);
    }
  });

  it("恢复默认只重置阈值、保留开关状态", async () => {
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), idleRelease: { enabled: false, idleMinutes: 5 } },
      tmpDir
    );
    const steps = ["设置作用域", "闲置成员释放", "恢复默认", undefined];
    let i = 0;
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_t, options) => {
        const step = steps[i++];
        return Promise.resolve(step === undefined ? undefined : options.find((o) => o.includes(step)));
      },
    });
    await handleSetting(ctx as any);

    expect(loadSettings(tmpDir).idleRelease).toEqual({ enabled: false, idleMinutes: 30 });
  });

  it("临时作用域：字段级 pin——只改开关只 pin enabled，只改阈值只 pin idleMinutes", async () => {
    // 只改开关（默认作用域 = 临时，sessionId 可用）
    const ctx1 = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("闲置成员释放", "开关", undefined),
    });
    await handleSetting(ctx1 as any);
    expect(getSessionSettings().idleRelease).toEqual({ enabled: false });

    // 只改阈值（全局仍 30）
    resetSessionSettingsState();
    const ctx2 = createCtx({
      sessionId: "session-A",
      selectImpl: pickContaining("闲置成员释放", "空闲阈值", undefined),
    });
    (ctx2.ui.input as any).mockResolvedValueOnce("5");
    await handleSetting(ctx2 as any);
    expect(getSessionSettings().idleRelease).toEqual({ idleMinutes: 5 });
  });

  it("临时覆盖时顶层项带 [临时] 徽标，且「当前值」显示 merge 后生效值", async () => {
    setSessionSetting("idleRelease", { enabled: false });
    const seen: string[][] = [];
    const ctx = createCtx({
      sessionId: "session-A",
      selectImpl: (_t, options) => {
        seen.push(options);
        return Promise.resolve(undefined);
      },
    });
    await handleSetting(ctx as any);

    const item = seen[0]!.find((o) => o.includes("闲置成员释放"))!;
    expect(item).toContain("关闭");
    expect(item).toContain("[临时]");
  });

  it("关闭后行为与升级前一致：resolver 返回关闭（扫描器空转、零 RPC/消息）", async () => {
    const { resolveIdleRelease } = await import("../../settings/resolve-idle-release");
    saveSettings(
      { ...structuredClone(DEFAULT_SETTINGS), idleRelease: { enabled: false, idleMinutes: 30 } },
      tmpDir
    );
    expect(resolveIdleRelease(loadSettings(tmpDir))).toEqual({
      enabled: false,
      idleMinutes: 30,
    });
  });
});
