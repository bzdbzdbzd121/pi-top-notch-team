import { createBorderedModeWidget } from "./bordered-mode-widget";

// ── Widget Factory ────────────────────────────────────────

export interface CreateModeWidget {
  /** Install the widget. Call when /team create enters. */
  install(ui: { setWidget: (key: string, content: any) => void }, theme: { fg: (...args: any[]) => string }): void;
  /** Uninstall the widget. Call when create mode exits. */
  uninstall(): void;
}

export function createCreateModeWidget(): CreateModeWidget {
  return createBorderedModeWidget({
    widgetKey: "team-create-mode",
    title: `🆕 CREATE MODE`,
    hint: "描述你的团队, TL 引导完成",
  });
}
