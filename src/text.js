// Text helpers: untrusted text made safe for the terminal, and times. Pure functions, no I/O.
// Wrapping comes from tui (Unicode 17 widths; CJK breaks between characters).
import { wrap as wrapText } from "tui";

/** Remove control characters (incl. escape sequences) from untrusted text before it reaches the terminal. */
export function sanitize(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function clock(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Plain text in lines of at most `width` columns, by tui: Latin and Korean break at spaces,
 * Chinese and Japanese between characters (keeping closing punctuation off a line's start).
 * Blank text is one empty line, as hark draws it.
 */
export function wrap(text, width) {
  if (width <= 0) return [];
  const lines = wrapText(String(text ?? ""), width);
  return lines.length ? lines : [""];
}
