import { CustomEditor } from "@earendil-works/pi-coding-agent";

/** Border 渐变实际使用的主题能力（Theme 的结构子集，便于窄接口适配）。 */
export interface BorderTheme {
  getColorMode(): "truecolor" | "256color";
  getFgAnsi(color: string): string;
}

/** 守卫式适配：仅当主题对象提供 getColorMode/getFgAnsi 时返回（真实 Theme 恒满足）。 */
export function toBorderTheme(theme: unknown): BorderTheme {
  const candidate = typeof theme === "object" && theme !== null ? theme : null;
  if (
    !candidate ||
    typeof (candidate as { getColorMode?: unknown }).getColorMode !== "function" ||
    typeof (candidate as { getFgAnsi?: unknown }).getFgAnsi !== "function"
  ) {
    throw new TypeError("TeamModeEditor: theme 需要 getColorMode/getFgAnsi");
  }
  return candidate as BorderTheme;
}
import {
  CYCLE_MS,
  borderAnimationEnabled,
  sharedBorderAnimator,
  type BorderAnimator,
} from "./border-animator";
import {
  BORDER_DASH,
  NEUTRAL_RGB,
  createBorderPainter,
  parseAnsiFg,
  prepareAnchors,
  type PaintContext,
} from "./border-gradient";

/**
 * Team-mode input border colouring.
 *
 * The editor renders its two horizontal borders with a single theme colour. In a
 * team session this subclass repaints them after the base render: the dashes take
 * a gradient computed from six theme semantic colours, everything else (scroll
 * hints such as `↑ 3 more`, blanks) keeps the accent colour.
 *
 * Invariant: **only colours change, characters never do**. Painting per column
 * (instead of rebuilding the line) is what keeps scroll hints intact — an earlier
 * implementation took the hint text length as the whole line width and emitted
 * zero gradient dashes, so the border degraded to one accent-coloured line as
 * soon as the input overflowed the visible area.
 *
 * Phase 2 paints a static gradient; phase 3 makes it flow: the colour phase is
 * `now / CYCLE_MS` and a shared heartbeat asks the TUI for a repaint every frame
 * while the team border is on screen (`border-animator.ts`). No timer lives in
 * this class.
 */

/** Border glyph used by the editor for its horizontal lines. */
const HORIZONTAL = BORDER_DASH;

/**
 * Six theme semantic colours, in cycle order: the gradient anchors. Each render
 * re-reads them from the theme, so switching themes needs no cache invalidation.
 */
const BORDER_COLORS = ["error", "syntaxKeyword", "warning", "accent", "syntaxType", "success"] as const;

/**
 * A line counts as an editor border line when it consists solely of border
 * glyphs, blanks, scroll-hint characters (`↑ N more`, `↓ N more`, `...` / `…`)
 * and digits. Requiring at least one dash keeps a blank content line (all
 * padding) from being mistaken for the bottom border — see `looksLikeBorder`.
 * The dash comes from `BORDER_DASH` so painting and detection cannot drift.
 */
const BORDER_LINE_RE = new RegExp(`^[${HORIZONTAL}\\s↑↓mor.e…\\d]+$`);

const SGR_RE = /\x1b\[[\d;]*m/g;

/** Drop SGR colour sequences; keeps the visible character sequence. */
function stripAnsi(text: string): string {
  return text.replace(SGR_RE, "");
}

/**
 * pi's shell-mode trigger, mirrored from `interactive-mode.js`:
 * `isBashMode = text.trimStart().startsWith("!")`.
 *
 * Implemented as a scan for the first non-whitespace character (no copy of a
 * potentially very long input). Missing text is treated as "not bash mode"
 * (fail-open: the border keeps its colour).
 */
export function isBashModeText(text: string | undefined | null): boolean {
  if (typeof text !== "string") return false;
  // `\S|$` = first non-whitespace char, or the end of the string.
  const firstContent = text.search(/\S|$/);
  return text[firstContent] === "!";
}

export class TeamModeEditor extends CustomEditor {
  private teamModeActive = false;
  private fullTheme: BorderTheme;
  private readonly animator: BorderAnimator;

  constructor(
    tui: ConstructorParameters<typeof CustomEditor>[0],
    theme: ConstructorParameters<typeof CustomEditor>[1],
    keybindings: ConstructorParameters<typeof CustomEditor>[2],
    fullTheme: BorderTheme,
    animator: BorderAnimator = sharedBorderAnimator,
  ) {
    super(tui, theme, keybindings);
    this.fullTheme = fullTheme;
    this.animator = animator;
    // The heartbeat is shared by every editor instance; it always repaints the
    // most recently attached one (the live editor).
    this.animator.attachTui(tui);
  }

  setTeamMode(active: boolean): void {
    if (this.teamModeActive === active) return;
    this.teamModeActive = active;
    // The heartbeat runs only while the team border is on screen. With the
    // animation switched off no timer is created and the border stays static.
    this.animator.setActive(active && borderAnimationEnabled());
    this.invalidate();
  }

  override render(width: number): string[] {
    const lines = super.render(width);
    // Feed the watchdog before any early return: bash mode still renders every
    // frame (with constant output), and a heartbeat paused by the watchdog
    // resumes on the first real render without any extra state.
    this.animator.noteRendered();
    if (!this.teamModeActive || lines.length < 2) return lines;

    // Bash mode: pi paints the border with its single-colour `bashMode` hint and
    // the text is not addressed to the agent. Hand the border back untouched.
    if (isBashModeText(this.currentText())) return lines;

    // Fail-open: colouring must never escape render(). pi calls its render loop
    // without a boundary guard, so a throw here terminates the whole process
    // (`theme.getFgAnsi` throws on an unknown colour name, for instance). Lines
    // are assigned only after every paint succeeded, so a failure leaves the
    // untouched base render: no half-painted frame, just an uncoloured border.
    // Same guard style as currentText().
    try {
      for (const [index, painted] of this.paintedBorders(lines)) lines[index] = painted;
    } catch {
      // Keep the base render.
    }

    return lines;
  }

  /**
   * Colour both horizontal borders.
   *
   * Returns `[lineIndex, paintedLine]` pairs instead of mutating in place so the
   * caller can discard a partial result when the theme throws.
   */
  private paintedBorders(lines: string[]): Array<[number, string]> {
    const theme = this.fullTheme;
    // One colour source for both parsing and emission: `getColorMode()` decides
    // whether `getFgAnsi` hands back `38;2;` or `38;5;`, and the gradient must
    // emit the same form or a truecolor anchor would be printed as a 256 index.
    const mode = theme.getColorMode();
    // Theme tokens → RGB → OKLCH ring (sorted by hue, near-duplicates collapsed).
    // Done once per render: six conversions, then every column reuses the ring.
    const anchors = prepareAnchors(
      BORDER_COLORS.map((name) => parseAnsiFg(theme.getFgAnsi(name)) ?? NEUTRAL_RGB),
    );
    const context: PaintContext = {
      // Colour is a pure function of time: every frame shows the phase of the
      // current instant, so any repaint source draws the same picture. Disabled
      // animation (or no heartbeat) freezes the picture at the start of the ring.
      // The spatial period is a fixed number of characters (CYCLE_CHARS), so the
      // width does not enter the colour at all.
      phase: this.animator.active ? (this.animator.now() / CYCLE_MS) % 1 : 0,
      anchors,
      mode,
      // Raw theme sequence, so the hint keeps the theme's own encoding even when
      // it cannot be parsed into RGB (e.g. a token set to the terminal default).
      labelAnsi: theme.getFgAnsi("accent"),
    };

    // One painter per render: both borders share the per-column colour cache.
    const paint = createBorderPainter(context);

    // The first rendered line is always the top border, with or without a
    // scroll hint (`─── ↑ N more ───…`), so paint it directly.
    const painted: Array<[number, string]> = [[0, paint(stripAnsi(lines[0]!))]];

    // Bottom border: when autocomplete is visible the base editor appends the
    // candidate rows AFTER the bottom border, so scan upward for the first line
    // that is made of border glyphs only. (Rewriting the last line blindly
    // destroyed the last candidate on every keystroke.)
    const bottom = findBottomBorderLine(lines);
    if (bottom >= 0) painted.push([bottom, paint(stripAnsi(lines[bottom]!))]);

    return painted;
  }

  /** `getText()` must never break rendering: fall back to "unknown" (not bash). */
  private currentText(): string | undefined {
    try {
      return typeof this.getText === "function" ? this.getText() : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Tight border-line test: border glyphs only, and at least one dash. */
function looksLikeBorder(plain: string): boolean {
  return plain.includes(HORIZONTAL) && BORDER_LINE_RE.test(plain);
}

/**
 * Index of the bottom border line, or -1 when the render has none (starts at 1:
 * line 0 is the top border).
 */
function findBottomBorderLine(lines: string[]): number {
  for (let i = lines.length - 1; i >= 1; i--) {
    if (looksLikeBorder(stripAnsi(lines[i]!))) return i;
  }
  return -1;
}
