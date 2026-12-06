// Text helpers: untrusted text made safe for the terminal, and times. Pure functions, no I/O.
// Widths come from tui (Unicode 17: CJK, emoji, combining marks).
import { widthOf } from "tui";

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

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Words of Latin text, and every other character on its own: Chinese and Japanese have no
 * spaces, so a line can break between any two of their characters.
 */
function tokens(para) {
  const out = [];
  for (const { segment } of graphemes.segment(para)) {
    const kind = /^\s+$/.test(segment) ? "space" : /^[!-~]$/.test(segment) ? "word" : "char";
    const last = out.at(-1);
    if (last && kind !== "char" && last.kind === kind) last.text += segment;
    else out.push({ kind, text: segment });
  }
  return out;
}

/**
 * Plain text in lines of at most `width` columns. Latin text breaks at spaces; CJK text breaks
 * between characters, so it fills each line. Widths are tui's (Unicode 17: CJK, emoji, marks).
 */
export function wrap(text, width) {
  if (width <= 0) return [];
  const raw = String(text ?? "");
  if (!raw.trim()) return [""];
  const out = [];
  for (const para of raw.split(/\r?\n/)) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    let line = "";
    let used = 0;
    const flush = () => {
      if (line) out.push(line.trimEnd());
      line = "";
      used = 0;
    };
    for (const tok of tokens(para)) {
      if (tok.kind === "space") {
        if (line && used + 1 <= width) {
          line += " ";
          used += 1;
        }
        continue;
      }
      const tw = widthOf(tok.text);
      if (used + tw <= width) {
        line += tok.text;
        used += tw;
        continue;
      }
      flush();
      if (tw <= width) {
        line = tok.text;
        used = tw;
        continue;
      }
      // A word longer than the line: break it where it reaches the edge.
      for (const { segment } of graphemes.segment(tok.text)) {
        const cw = widthOf(segment);
        if (used + cw > width && line) flush();
        line += segment;
        used += cw;
      }
    }
    flush();
  }
  return out;
}
