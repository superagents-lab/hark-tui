// hark's colors, as tui styles: one set for dark terminals and one for light ones.
import { defaultTheme } from "tui";

/**
 * The styles hark draws with, by what they mean, and the tui theme its components (lists,
 * inputs, dialogs, Markdown) draw with. Each value is a tui `StyleInput`.
 */
export function palette(dark = true) {
  const accent = dark ? "#6AB0FF" : "#1066C6";
  const live = dark ? "#F26D7D" : "#DC2626";
  const ok = dark ? "#5CE08B" : "#15803D";
  const warn = dark ? "#F0B04A" : "#B45309";
  const agent = dark ? "#C3A6FF" : "#6D28D9";
  const border = dark ? "#4A5568" : "#94A3B8";
  const muted = dark ? "#8B98A9" : "#64748B";
  const wash = dark ? "#1B2A3D" : "#E3EEFB";
  const ink = {
    plain: {},
    bold: { bold: true },
    dim: { fg: muted },
    italicDim: { fg: muted, italic: true },
    border: { fg: border },
    brand: { fg: accent },
    brandBold: { fg: accent, bold: true },
    live: { fg: live, bold: true },
    ok: { fg: ok },
    warn: { fg: warn },
    error: { fg: live },
    agent: { fg: agent, bold: true },
    selected: { bg: wash },
  };
  const theme = {
    ...defaultTheme,
    primary: ink.brandBold,
    success: ink.ok,
    destructive: ink.error,
    muted: ink.dim,
    highlight: ink.selected,
    selected: ink.bold,
    code: ink.brand,
    link: { fg: accent, underline: true },
    heading: ink.bold,
    border: ink.border,
  };
  return { dark, ink, theme };
}
