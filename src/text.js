// Terminal text helpers: colors, cell widths (CJK-aware), clipping and wrapping.
// Pure functions, no I/O.

const ESC = "\x1b[";

const fgRgb = (hex) => `38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}`;
const sgr = (code) => (text) => (text ? `${ESC}${code}m${text}${ESC}0m` : "");

export function palette(dark = true) {
  const accent = dark ? "#6AB0FF" : "#1066C6";
  const live = dark ? "#F26D7D" : "#DC2626";
  const ok = dark ? "#5CE08B" : "#15803D";
  const warn = dark ? "#F0B04A" : "#B45309";
  const agent = dark ? "#C3A6FF" : "#6D28D9";
  const border = dark ? "#4A5568" : "#94A3B8";
  const muted = dark ? "#8B98A9" : "#64748B";
  const wash = `48;2;${dark ? "27;42;61" : "227;238;251"}`;
  return {
    dark,
    bold: sgr("1"),
    dim: sgr(fgRgb(muted)),
    italicDim: sgr(`3;${fgRgb(muted)}`),
    border: sgr(fgRgb(border)),
    brand: sgr(fgRgb(accent)),
    brandBold: sgr(`1;${fgRgb(accent)}`),
    live: sgr(`1;${fgRgb(live)}`),
    ok: sgr(fgRgb(ok)),
    warn: sgr(fgRgb(warn)),
    error: sgr(fgRgb(live)),
    agent: sgr(`1;${fgRgb(agent)}`),
    selected: (text) => `${ESC}${wash}m${text.replaceAll(`${ESC}0m`, `${ESC}0;${wash}m`)}${ESC}0m`,
  };
}

const identity = (t) => t;
export const PLAIN = Object.fromEntries(
  Object.keys(palette(true)).map((key) => [key, key === "dark" ? true : identity]),
);

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\]8;;[^\x1b]*\x1b\\/g;

export const strip = (text) => String(text ?? "").replace(ANSI_RE, "");

/** Remove control characters (incl. escape sequences) from untrusted text before it reaches the terminal. */
export function sanitize(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function isWide(code) {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

export function cells(text) {
  let width = 0;
  for (const ch of strip(text)) width += isWide(ch.codePointAt(0)) ? 2 : 1;
  return width;
}

export function fit(text, width) {
  if (width <= 0) return "";
  const clean = String(text ?? "");
  if (cells(clean) <= width) return clean;
  if (width === 1) return "…";
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const w = isWide(ch.codePointAt(0)) ? 2 : 1;
    if (used + w > width - 1) break;
    out += ch;
    used += w;
  }
  return out + "…";
}

export function clip(line, width) {
  if (width <= 0) return "";
  const raw = String(line ?? "");
  if (cells(raw) <= width) return raw;
  let out = "";
  let used = 0;
  const token = /\x1b\[[0-9;?]*[A-Za-z]|[\s\S]/gu;
  for (const [part] of raw.matchAll(token)) {
    if (part.startsWith("\x1b")) {
      out += part;
      continue;
    }
    const w = isWide(part.codePointAt(0)) ? 2 : 1;
    if (used + w > width) break;
    out += part;
    used += w;
  }
  return `${out}${ESC}0m`;
}

export function padEnd(text, width) {
  const diff = width - cells(text);
  return diff > 0 ? text + " ".repeat(diff) : clip(text, width);
}

export function spread(left, right, width) {
  const rightW = cells(right);
  if (rightW >= width) return clip(right, width);
  return padEnd(clip(left, width - rightW - 1), width - rightW) + right;
}

/**
 * What to write to redraw a `width` × `height` screen with `lines`, from the top left.
 * A short line clears the rest of its row; rows below the last line are cleared from the
 * start of the next row, so a line that fills its row keeps its last cell.
 */
export function screenFrame(lines, width, height) {
  const body = lines.map((line) => (cells(line) < width ? line + "\x1b[K" : line)).join("\r\n");
  return "\x1b[H" + body + (lines.length < height ? "\r\n\x1b[J" : "");
}

/** Wrap plain text into lines of at most `width` cells (handles CJK without spaces). */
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
    const tokens = para.match(/\s+|[!-~]+|./gu) || [];
    for (const tok of tokens) {
      if (/^\s+$/.test(tok)) {
        if (line && used + 1 <= width) {
          line += " ";
          used += 1;
        }
        continue;
      }
      const tw = cells(tok);
      if (used + tw <= width) {
        line += tok;
        used += tw;
        continue;
      }
      if (line) {
        out.push(line.trimEnd());
        line = "";
        used = 0;
      }
      if (tw <= width) {
        line = tok;
        used = tw;
      } else {
        for (const ch of tok) {
          const cw = isWide(ch.codePointAt(0)) ? 2 : 1;
          if (used + cw > width && line) {
            out.push(line);
            line = "";
            used = 0;
          }
          line += ch;
          used += cw;
        }
      }
    }
    if (line) out.push(line.trimEnd());
  }
  return out;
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
