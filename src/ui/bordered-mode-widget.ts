import { visibleWidth } from "@earendil-works/pi-tui";

/** 模式边框 widget 的共用接口（create/edit 模式包装器保持同签名）。 */
export interface BorderedModeWidget {
  install(
    ui: { setWidget: (key: string, content: any) => void },
    theme: { fg: (...args: any[]) => string }
  ): void;
  uninstall(): void;
}

export interface BorderedModeWidgetOptions {
  widgetKey: string;
  title: string;
  hint: string;
}

function repeat(ch: string, n: number): string {
  if (n <= 0) return "";
  return ch.repeat(n);
}

/**
 * 通用三行带边框标题 widget 工厂（create / edit 模式共用）。
 * 输出格式与抽取前逐字节一致：按标题/提示可见宽度计算框宽与填充。
 */
export function createBorderedModeWidget(options: BorderedModeWidgetOptions): BorderedModeWidget {
  const { widgetKey, title, hint } = options;
  let currentUi: { setWidget: (key: string, content: any) => void } | null = null;

  function buildLines(theme: { fg: (...args: any[]) => string }): string[] {
    const titleVw = visibleWidth(title);
    const hintVw = visibleWidth(hint);
    const lineWidth = Math.max(titleVw + 4, hintVw + 2) + 4;
    const titleFill = repeat("─", Math.max(0, lineWidth - titleVw - 4));
    const hintPad = repeat(" ", Math.max(0, lineWidth - hintVw - 2));
    const bottomFill = repeat("─", Math.max(0, lineWidth - 1));

    return [
      `┌─ ${theme.fg("accent", title)} ${titleFill}`,
      `│ ${theme.fg("dim", hint)}${hintPad}`,
      `└${theme.fg("dim", bottomFill)}`,
    ];
  }

  return {
    install(ui, theme) {
      currentUi = ui;
      try {
        ui.setWidget(widgetKey, buildLines(theme));
      } catch {
        // UI may be gone
      }
    },

    uninstall() {
      if (currentUi) {
        try {
          currentUi.setWidget(widgetKey, undefined);
        } catch {
          // ignore
        }
        currentUi = null;
      }
    },
  };
}
