/**
 * 模式/状态栏 widget 的窄 UI/Theme 契约（阶段 4，替代 any）。
 */

export interface WidgetUI {
  setWidget(key: string, content: unknown): void;
}

export interface WidgetTheme {
  fg(color: string, text: string): string;
  bold?(text: string): string;
}
