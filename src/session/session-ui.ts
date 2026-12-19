import type { SessionUI } from "./context";

/**
 * SessionUI 窄接口的唯一适配入口（阶段 4）。
 * 真实 ctx.ui 是 ExtensionUIContext（更宽）；测试里是只含 setWidget/setStatus/theme.fg
 * 的最小 mock。这里做最少运行时校验后一次性收窄，替代散落的双层断言。
 * theme 采用惰性读取：部分无 UI/未初始化主题的宿主在访问 ctx.ui.theme 时会抛错，
 * 只有真正使用主题时才触发校验（保持与改造前相同的访问时机）。
 */
export function toSessionUI(ui: unknown): SessionUI {
  const candidate = (typeof ui === "object" && ui !== null ? ui : null) as {
    setWidget?: unknown;
    setStatus?: unknown;
    theme?: { fg?: unknown; bold?: unknown };
    setEditorComponent?: unknown;
  } | null;
  if (
    !candidate ||
    typeof candidate.setWidget !== "function" ||
    typeof candidate.setStatus !== "function"
  ) {
    throw new TypeError("SessionUI: ui 需要 setWidget / setStatus");
  }
  const raw = candidate as {
    setWidget(key: string, content: unknown): void;
    setStatus(key: string, text: string | undefined): void;
    readonly theme: SessionUI["theme"];
    setEditorComponent?: (factory?: unknown) => void;
  };
  const rawSetEditorComponent =
    typeof raw.setEditorComponent === "function"
      ? (factory: unknown) => raw.setEditorComponent?.(factory)
      : undefined;
  return {
    setWidget: (key, content) => raw.setWidget(key, content),
    setStatus: (key, text) => raw.setStatus(key, text),
    get theme() {
      const theme = raw.theme;
      if (!theme || typeof theme !== "object") {
        throw new TypeError("SessionUI: theme 不可用");
      }
      return theme;
    },
    ...(rawSetEditorComponent ? { setEditorComponent: rawSetEditorComponent } : {}),
  };
}
