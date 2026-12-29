import {
  type EditorTheme,
  getTerminalColorMode,
  indexedColor,
  type MarkdownTheme,
  mixColors,
  type RgbColor,
  rgbColor,
  styleText,
  type TerminalColors,
  type TextStyle,
} from '@earendil-works/pi-tui';

export const bold = style({ bold: true });

const QUIET_MIX = 0.18;

function style(options: TextStyle) {
  return (text: string) => styleText(text, options, getTerminalColorMode());
}

function rgb({ r, g, b }: RgbColor) {
  return rgbColor(r, g, b);
}

export function createTheme() {
  // Keep the callbacks held by Text, Markdown and Editor when the palette arrives.
  const tones: { index: number; ink: TextStyle; fill: TextStyle }[] = [];
  function tone(index: number) {
    const ink = { fg: indexedColor(index) },
      fill: TextStyle = {};
    tones.push({ index, ink, fill });
    return { fg: style(ink), bg: style(fill) };
  }
  const input = tone(4),
    accent = input.fg,
    pending = tone(3);
  const quietInk: TextStyle = { dim: true };
  const quiet = style(quietInk);
  return {
    input, // User messages
    report: tone(5), // Worker reports and command output
    pending, // Running work
    success: tone(2),
    failure: tone(1),
    quiet,
    editor: {
      borderColor: accent,
      selectList: {
        selectedPrefix: accent,
        selectedText: accent,
        description: quiet,
        scrollInfo: quiet,
        noMatch: quiet,
      },
    } satisfies EditorTheme,
    markdown: {
      heading: accent,
      link: accent,
      linkUrl: quiet,
      code: pending.fg,
      codeBlock: (text) => text,
      codeBlockBorder: quiet,
      quote: quiet,
      quoteBorder: accent,
      hr: quiet,
      listBullet: accent,
      bold,
      italic: style({ italic: true }),
      strikethrough: style({ strikethrough: true }),
      underline: style({ underline: true }),
    } satisfies MarkdownTheme,
    apply({ palette, background, foreground }: TerminalColors) {
      if (!palette || !background) return false;
      const base = rgb(background),
        text = foreground && rgb(foreground);
      for (const { index, ink, fill } of tones) {
        const color = rgb(palette[index]);
        ink.fg = text ? mixColors(color, text, 0.5, 'srgb') : color;
        fill.bg = mixColors(base, color, 0.2, 'srgb');
      }
      if (text) {
        quietInk.dim = false;
        quietInk.fg = mixColors(text, base, QUIET_MIX, 'srgb');
      } else {
        quietInk.dim = true;
        quietInk.fg = undefined;
      }
      return true;
    },
  };
}
