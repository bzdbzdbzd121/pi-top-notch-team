import { createBorderedModeWidget } from "./bordered-mode-widget";

// ── Widget Factory ────────────────────────────────────────

export interface EditModeWidget {
  /** Install the widget. Call when /team edit enters. */
  install(ui: { setWidget: (key: string, content: any) => void }, theme: { fg: (...args: any[]) => string }): void;
  /** Uninstall the widget. Call when edit mode exits. */
  uninstall(): void;
}

export function createEditModeWidget(teamName: string): EditModeWidget {
  return createBorderedModeWidget({
    widgetKey: "team-edit-mode",
    title: `✏ EDIT MODE — ${teamName}`,
    hint: "用自然语言描述修改, TL 引导完成 | /team done 退出",
  });
}
