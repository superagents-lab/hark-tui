// Pure renderer: state in, screen lines out. No I/O, so tests can render any size.
import { cells, clip, clock, duration, fit, padEnd, palette, sanitize, spread, wrap } from "./text.js";

const LEVELS = "▁▂▃▄▅▆▇█";

export function levelMeter(db, width = 6) {
  if (db == null || !Number.isFinite(db)) return " ".repeat(width);
  // -60 dB (quiet) … -6 dB (loud) across the meter.
  const ratio = Math.max(0, Math.min(1, (db + 60) / 54));
  let out = "";
  for (let i = 0; i < width; i++) {
    const slot = ratio * width - i;
    out += slot <= 0 ? " " : LEVELS[Math.min(LEVELS.length - 1, Math.floor(Math.min(1, slot) * (LEVELS.length - 1)))];
  }
  return out;
}

export function statusBadge(state, colors) {
  switch (state.phase) {
    case "listening":
      return colors.live(`● REC ${duration(Math.max(0, state.now - (state.startedAt || state.now)))}`);
    case "paused":
      return colors.warn(`❚❚ PAUSED ${duration(Math.max(0, state.now - (state.startedAt || state.now)))}`);
    case "downloading":
      return colors.warn(`↓ downloading speech model ${state.downloadPercent ?? 0}%`);
    case "starting":
      return colors.warn("◌ waiting for macOS");
    case "stopping":
      return colors.warn("◌ finishing…");
    case "stopped":
      return colors.dim("■ stopped");
    case "error":
      return colors.error("✕ error");
    default:
      return colors.dim("◌ preparing…");
  }
}

function sourceName(source) {
  return { system: "system audio", mic: "microphone", file: "file" }[source] || source || "";
}

/** Rows for the transcript: finalized lines with their time, then the live draft. */
export function transcriptRows(lines, draft, width, colors) {
  const rows = [];
  const gutter = 9;
  const textW = Math.max(8, width - gutter);
  for (const line of lines) {
    const wrapped = wrap(sanitize(line.text), textW);
    wrapped.forEach((part, i) => {
      rows.push((i === 0 ? colors.dim(clock(Date.parse(line.at)) + " ") : " ".repeat(gutter)) + part);
    });
  }
  if (draft) {
    const wrapped = wrap(sanitize(draft), textW);
    wrapped.forEach((part, i) => {
      rows.push((i === 0 ? colors.dim("   …     ") : " ".repeat(gutter)) + colors.italicDim(part));
    });
  }
  return rows;
}

const SECTION_TITLES = { summary: "Summary", answer: "Answer", translation: "Translation", note: "Note", "action-items": "Action items" };

/** Just enough Markdown for a terminal: headings, bullets, bold, inline code. */
export function markdownRows(text, width, colors) {
  const rows = [];
  for (const raw of sanitize(text).split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.*)$/.exec(raw);
    if (heading) {
      for (const part of wrap(heading[1].replace(/\*\*/g, ""), width)) rows.push(colors.bold(part));
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    const numbered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(raw);
    let indent = "";
    let marker = "";
    let body = raw;
    if (bullet) {
      indent = " ".repeat(Math.min(bullet[1].length, 6));
      marker = "• ";
      body = bullet[2];
    } else if (numbered) {
      indent = " ".repeat(Math.min(numbered[1].length, 6));
      marker = `${numbered[2]} `;
      body = numbered[3];
    }
    const lead = indent + marker;
    const parts = wrap(body, Math.max(8, width - cells(lead)));
    parts.forEach((part, i) => {
      const styled = part
        .replace(/\*\*([^*]+)\*\*/g, (_, t) => colors.bold(t))
        .replace(/`([^`]+)`/g, (_, t) => colors.brand(t));
      rows.push((i === 0 ? lead : " ".repeat(cells(lead))) + styled);
    });
  }
  return rows;
}

/** Rows for the agent panel: each post with a header, newest last. */
export function postRows(posts, pending, width, colors) {
  const rows = [];
  rows.lastStart = 0;
  for (const post of posts) {
    if (rows.length) rows.push("");
    rows.lastStart = rows.length;
    const title = post.title || SECTION_TITLES[post.section] || post.section;
    rows.push(fit(`${colors.agent(sanitize(title))} ${colors.dim(`· ${sanitize(post.from)} · ${clock(Date.parse(post.at))}`)}`, width));
    for (const part of markdownRows(post.text, width, colors)) rows.push(part);
  }
  for (const job of pending) {
    if (rows.length) rows.push("");
    rows.push(colors.warn(fit(`⋯ ${job.title}: ${job.via === "clipboard" ? "prompt copied, paste it into your agent" : `waiting for ${job.agent}`}`, width)));
  }
  return rows;
}

/** In follow mode, show the end, or from `anchor` (the newest post's start) if that's earlier. */
function windowRows(rows, height, follow, scroll, anchor = Infinity) {
  const maxScroll = Math.max(0, rows.length - height);
  const top = follow ? Math.min(maxScroll, anchor) : Math.min(Math.max(0, scroll), maxScroll);
  return { visible: rows.slice(top, top + height), top, maxScroll };
}

function emptyTranscript(state, colors) {
  switch (state.phase) {
    case "starting":
      return [colors.warn("Starting capture."), colors.dim("If macOS asks to let your terminal record system audio, allow it.")];
    case "downloading":
      return [colors.warn("Downloading Apple's on-device speech model for " + (state.locale || "this language") + "…"), colors.dim("This happens once per language.")];
    case "listening":
      return [colors.dim(state.source === "mic" ? "Listening to the microphone. Start talking." : "Listening to this Mac's audio. Start the meeting or play something.")];
    case "paused":
      return [colors.dim("Paused. Press space to resume.")];
    case "error":
      return [];
    default:
      return [colors.dim("Preparing speech recognition…")];
  }
}

function emptyAgent(state, colors, width) {
  const lines = [
    colors.dim("Nothing from your agent yet."),
    "",
    `${colors.brand("s")} summarize   ${colors.brand("t")} translate`,
    `${colors.brand("a")} ask         ${colors.brand("i")} action items`,
    "",
  ];
  for (const part of wrap("Agents can also post here themselves with `hark post`.", width)) lines.push(colors.dim(part));
  return lines;
}

function footerKeys(state, width, colors) {
  const k = (key, label) => `${colors.brand(key)} ${colors.dim(label)}`;
  const full = [
    k("space", state.phase === "paused" ? "resume" : "pause"),
    k("s", "summary"),
    k("t", "translate"),
    k("a", "ask"),
    k("i", "actions"),
    k("tab", "focus"),
    k("↑↓", "scroll"),
    k("q", "stop"),
  ];
  const line = full.join("  ");
  if (cells(line) <= width - 2) return line;
  const mid = [full[0], k("s", "summary"), k("t", "translate"), k("a", "ask"), k("q", "stop")].join("  ");
  if (cells(mid) <= width - 2) return mid;
  return [k("space", ""), k("s", ""), k("t", ""), k("a", ""), k("q", "")].join(" ").replace(/ +/g, " ");
}

export function renderScreen(state, width, height, colors = palette(true)) {
  const W = Math.max(20, width);
  const H = Math.max(8, height);
  const lines = [];

  // Header
  const left = ` ${colors.brandBold("hark")}  ${statusBadge(state, colors)}${colors.dim(`  ${state.locale || ""} · ${sourceName(state.source)}`)}`;
  const right = `${state.phase === "listening" ? colors.ok(levelMeter(state.levelDb)) : ""} ${colors.dim(state.sessionId || "")} `;
  lines.push(spread(left, right, W));
  lines.push(colors.border("─".repeat(W)));

  const bodyH = H - 4;
  const wide = W >= 100;
  const agentW = wide ? Math.max(34, Math.min(60, Math.round(W * 0.38))) : W;
  const transcriptW = wide ? W - agentW - 3 : W - 2;

  const tRows = transcriptRows(state.lines, state.draft, transcriptW, colors);
  const pRows = postRows(state.posts, state.pending, wide ? agentW - 2 : W - 2, colors);

  const agentTitle = (w) => {
    const focus = state.focus === "agent";
    const label = focus ? colors.brandBold("Agent") : colors.bold("Agent");
    const target = state.agentTarget ? colors.dim(`→ ${state.agentTarget}`) : "";
    return spread(label, target, w);
  };

  let tWin;
  let pWin;
  if (wide) {
    const pBodyH = bodyH - 1;
    tWin = tRows.length ? windowRows(tRows, bodyH, state.follow, state.scroll) : windowRows(emptyTranscript(state, colors), bodyH, false, 0);
    pWin = pRows.length ? windowRows(pRows, pBodyH, state.postFollow, state.postScroll, pRows.lastStart) : windowRows(emptyAgent(state, colors, agentW - 2), pBodyH, false, 0);
    for (let row = 0; row < bodyH; row++) {
      const t = padEnd(" " + (tWin.visible[row] ?? ""), transcriptW + 1);
      const p = row === 0 ? agentTitle(agentW - 1) : pWin.visible[row - 1] ?? "";
      lines.push(`${t} ${colors.border("│")} ${padEnd(p, agentW - 1)}`);
    }
  } else {
    const agentH = Math.max(4, Math.min(Math.round(bodyH * 0.4), pRows.length ? pRows.length + 1 : 4));
    const tH = bodyH - agentH - 1;
    tWin = tRows.length ? windowRows(tRows, tH, state.follow, state.scroll) : windowRows(emptyTranscript(state, colors), tH, false, 0);
    pWin = pRows.length ? windowRows(pRows, agentH - 1, state.postFollow, state.postScroll, pRows.lastStart) : windowRows(emptyAgent(state, colors, W - 2), agentH - 1, false, 0);
    for (let row = 0; row < tH; row++) lines.push(" " + (tWin.visible[row] ?? ""));
    lines.push(colors.border("─".repeat(W)));
    lines.push(" " + agentTitle(W - 2));
    for (let row = 0; row < agentH - 1; row++) lines.push(" " + (pWin.visible[row] ?? ""));
  }

  // Footer
  lines.push(colors.border("─".repeat(W)));
  let footer;
  if (state.error) footer = colors.error(` ${fit(sanitize(state.error), W - 2)}`);
  else if (state.notice) footer = ` ${colors.ok(fit(state.notice, W - 2))}`;
  else {
    const scrollHint = !state.follow && state.focus !== "agent" ? colors.warn(" paused scroll · G latest ") : "";
    footer = spread(` ${footerKeys(state, W - cells(scrollHint), colors)}`, scrollHint, W);
  }
  lines.push(footer);

  let out = lines.slice(0, H).map((line) => clip(line, W));
  if (state.modal) out = renderModal(out, state.modal, W, H, colors);
  return { lines: out, transcriptMax: tWin.maxScroll, transcriptTop: tWin.top, postsMax: pWin.maxScroll, postsTop: pWin.top };
}

export function renderModal(base, modal, W, H, colors) {
  const boxW = Math.min(W - 4, 72);
  const inner = boxW - 4;
  const body = [];
  body.push(colors.bold(modal.title));
  if (modal.subtitle) for (const part of wrap(modal.subtitle, inner)) body.push(colors.dim(part));
  body.push("");
  if (modal.kind === "input") {
    const value = modal.value || "";
    const shown = cells(value) > inner - 2 ? "…" + [...value].slice(-(inner - 4)).join("") : value;
    body.push(colors.selected(padEnd(`${shown}▏`, inner)));
    if (!value && modal.placeholder) body.push(colors.dim(fit(modal.placeholder, inner)));
    body.push("");
    body.push(colors.dim("enter send · esc cancel"));
  } else if (modal.kind === "pick") {
    modal.options.forEach((opt, i) => {
      const row = padEnd(fit(`${opt.label}${opt.hint ? colors.dim(`  ${opt.hint}`) : ""}`, inner), inner);
      body.push(i === modal.selected ? colors.selected(row) : row);
    });
    body.push("");
    body.push(colors.dim("↑↓ choose · enter select · esc cancel"));
  } else if (modal.kind === "confirm") {
    body.push(colors.dim("enter/y yes · esc/n no"));
  }
  const top = Math.max(1, Math.floor((H - body.length - 2) / 2));
  const left = Math.max(0, Math.floor((W - boxW) / 2));
  const out = [...base];
  const b = colors.border;
  const put = (row, text) => {
    if (row < 0 || row >= out.length) return;
    out[row] = " ".repeat(left) + text;
  };
  put(top, b("╭" + "─".repeat(boxW - 2) + "╮"));
  body.forEach((line, i) => put(top + 1 + i, `${b("│")} ${padEnd(line, inner)} ${b("│")}`));
  put(top + 1 + body.length, b("╰" + "─".repeat(boxW - 2) + "╯"));
  return out;
}
