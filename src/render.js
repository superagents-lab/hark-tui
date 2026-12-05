// Pure renderer: state in, screen lines out. No I/O, so tests can render any size.
import { cells, clip, clock, duration, fit, padEnd, palette, sanitize, spread, strip, wrap } from "./text.js";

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

/** Recorded time so far, without pauses (the TUI works it out). */
function elapsed(state) {
  return state.elapsedMs ?? 0;
}

export function statusBadge(state, colors) {
  switch (state.phase) {
    case "listening":
      return colors.live(`● REC ${duration(elapsed(state))}`);
    case "paused":
      return colors.warn(`❚❚ PAUSED ${duration(elapsed(state))}`);
    case "ended":
      return colors.dim(`■ ${duration(state.durationMs || 0)}`);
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

const hm = (ms) => clock(ms).slice(0, 5);

/**
 * Rows for the transcript: a rule where each segment starts, finalized lines with
 * their time, then the live draft. The selected segment's rule and times stand out.
 * `rows.segStart[id]` is the row of segment id's rule, for scrolling to it.
 */
export function transcriptRows(lines, draft, width, colors, { runs = [], segments = [], selected = null } = {}) {
  const rows = [];
  rows.segStart = {};
  const gutter = 9;
  const textW = Math.max(8, width - gutter);
  const resumes = runs.slice(1).map((run) => Date.parse(run.startedAt)).filter(Number.isFinite);
  const starts = new Map(segments.map((seg) => [seg.startN, seg]));
  const sel = selected ? segments.find((seg) => seg.id === selected) : null;
  let next = 0;
  // A blank row between lines (and before each rule) keeps sentences apart.
  const space = () => rows.length && rows.push("");
  for (const line of lines) {
    let resumedAt = null;
    while (next < resumes.length && Date.parse(line.at) >= resumes[next]) resumedAt = resumes[next++];
    const seg = starts.get(line.n);
    space();
    if (seg) {
      rows.segStart[seg.id] = rows.length;
      const mine = seg.id === selected;
      const label = `${mine ? "▶" : "─"}─ ${seg.id} · ${hm(seg.startAt)}${resumedAt != null && rows.length ? " · continued" : ""} `;
      rows.push((mine ? colors.brandBold : colors.dim)(fit(label + "─".repeat(Math.max(0, width - cells(label))), width)));
    } else if (resumedAt != null && rows.length) {
      const label = `──── continued ${clock(resumedAt)} `;
      rows.push(colors.dim(fit(label + "─".repeat(Math.max(0, width - cells(label))), width)));
    }
    const inSel = sel && line.n >= sel.startN && line.n <= sel.endN;
    const time = (text) => (inSel ? colors.brand(text) : colors.dim(text));
    wrap(sanitize(line.text), textW).forEach((part, i) => {
      rows.push((i === 0 ? time(clock(Date.parse(line.at)) + " ") : " ".repeat(gutter)) + part);
    });
  }
  if (draft) {
    space();
    wrap(sanitize(draft), textW).forEach((part, i) => {
      rows.push((i === 0 ? colors.dim("   …     ") : " ".repeat(gutter)) + colors.italicDim(part));
    });
  }
  return rows;
}

const SECTION_TITLES = {
  recap: "Notes",
  overview: "So far",
  summary: "Summary",
  answer: "Answer",
  translation: "Translation",
  note: "Note",
  "action-items": "Action items",
};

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

/**
 * Rows for the agent panel: the newest overview pinned on top, then one block per
 * segment that has notes or answers (in the order they arrived), and posts about the
 * whole meeting on their own. `rows.segStart[id]` is where segment id's block starts.
 */
export function postRows(posts, pending, width, colors, { segments = [], selected = null, notesError = "" } = {}) {
  const rows = [];
  rows.lastStart = 0;
  rows.segStart = {};
  rows.segOf = []; // the segment each row belongs to, for clicks
  const byId = new Map(segments.map((seg) => [seg.id, seg]));
  const gap = () => rows.length && rows.push("");
  const header = (post) => fit(`${colors.agent(sanitize(post.title || SECTION_TITLES[post.section] || post.section))} ${colors.dim(`· ${sanitize(post.from)} · ${clock(Date.parse(post.at))}`)}`, width);
  const body = (text, indent = "") => {
    for (const part of markdownRows(text, width - cells(indent), colors)) rows.push(indent + part);
  };
  const waiting = (job) => colors.warn(fit(`⋯ ${job.title}: ${job.via === "clipboard" ? "request copied, paste it into your agent" : `waiting for ${job.agent}`}`, width));

  if (notesError) rows.push(colors.error(fit(`✕ notes: ${sanitize(notesError)}`, width)), "");

  const overview = posts.filter((p) => p.section === "overview").at(-1);
  if (overview) {
    rows.push(header(overview));
    body(overview.text);
  }

  const blocks = [];
  const segBlocks = new Map();
  const segBlock = (id) => {
    if (!segBlocks.has(id)) {
      const block = { segment: id, posts: [], pending: [] };
      segBlocks.set(id, block);
      blocks.push(block);
    }
    return segBlocks.get(id);
  };
  for (const post of posts) {
    if (post.section === "overview") continue;
    if (post.segment != null) segBlock(post.segment).posts.push(post);
    else blocks.push({ post });
  }
  const loose = [];
  for (const job of pending) {
    if (job.segment) segBlock(job.segment).pending.push(job);
    else loose.push(job);
  }

  for (const block of blocks) {
    gap();
    rows.lastStart = rows.length;
    if (block.post) {
      rows.push(header(block.post));
      body(block.post.text);
      continue;
    }
    rows.segStart[block.segment] = rows.length;
    const from = rows.length;
    const seg = byId.get(block.segment);
    const mine = block.segment === selected;
    const title = `${mine ? "▶ " : ""}Segment ${block.segment}`;
    rows.push(fit(`${mine ? colors.brandBold(title) : colors.bold(title)}${seg ? colors.dim(`  ${hm(seg.startAt)}–${hm(seg.endAt)}`) : ""}`, width));
    for (const post of block.posts) {
      if (post.section === "recap") body(post.text);
      else {
        rows.push(header(post));
        body(post.text, "  ");
      }
    }
    for (const job of block.pending) rows.push(waiting(job));
    for (let i = from; i < rows.length; i++) rows.segOf[i] = block.segment;
  }
  for (const job of loose) {
    gap();
    rows.push(waiting(job));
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
    case "ended":
      return [colors.dim("Nothing was transcribed in this session."), colors.dim("Press c to record more into it.")];
    default:
      return [colors.dim("Preparing speech recognition…")];
  }
}

function emptyAgent(state, colors, width) {
  const k = (key, label) => `${colors.brand(key)} ${colors.dim(label)}`;
  const lines = [colors.dim("Nothing from your agent yet."), ""];
  lines.push(k("m", "automatic notes, segment by segment"));
  lines.push(`${k("a", "ask")}   ${k("t", "translate")}   ${k("s", "summary")}`);
  lines.push(k("[ ]", "pick a segment to ask about"));
  lines.push("");
  const hint = state.notes?.configured === false
    ? "For automatic notes, set notes.command in hark's config (see `hark notes`)."
    : "Agents can also post here themselves with `hark post`.";
  for (const part of wrap(hint, width)) lines.push(colors.dim(part));
  return lines;
}

/** The key event a footer button stands for, so a click does what the key does. */
export function keyEvent(key) {
  switch (key) {
    case "space":
      return { name: "text", text: " " };
    case "esc":
      return { name: "escape" };
    case "enter":
      return { name: "enter" };
    case "tab":
      return { name: "tab" };
    default:
      return [...key].length === 1 ? { name: "text", text: key } : null;
  }
}

/**
 * The first set of keys that fits; later sets are shorter. Returns the text and its
 * buttons: { x0, x1, key } with x relative to the start of the text.
 */
function fitKeys(sets, width, colors) {
  const build = (set, labels) => {
    let text = "";
    const buttons = [];
    set.forEach(([key, label], i) => {
      if (i) text += labels ? "  " : " ";
      const start = cells(text);
      text += labels && label ? `${colors.brand(key)} ${colors.dim(label)}` : colors.brand(key);
      if (key === "[ ]") {
        buttons.push({ x0: start, x1: start + 1, key: keyEvent("[") }, { x0: start + 2, x1: start + 3, key: keyEvent("]") });
      } else {
        const event = keyEvent(key);
        if (event) buttons.push({ x0: start, x1: cells(text), key: event });
      }
    });
    return { text, buttons };
  };
  for (const set of sets) {
    const built = build(set, true);
    if (cells(built.text) <= width - 2) return built;
  }
  return build(sets.at(-1), false);
}

const RECORDING = new Set(["preparing", "downloading", "starting", "listening", "paused", "stopping"]);

function footerKeys(state, width, colors) {
  if (RECORDING.has(state.phase)) {
    const pause = ["space", state.phase === "paused" ? "resume" : "pause"];
    return fitKeys([
      [pause, ["[ ]", "segment"], ["a", "ask"], ["t", "translate"], ["s", "summary"], ["m", "notes"], ["x", "stop"], ["esc", "back"], ["?", "more"]],
      [pause, ["[ ]", "segment"], ["a", "ask"], ["t", "translate"], ["x", "stop"], ["?", "more"]],
      [["space"], ["[ ]"], ["a"], ["t"], ["m"], ["x"], ["esc"], ["?"]],
    ], width, colors);
  }
  return fitKeys([
    [["[ ]", "segment"], ["a", "ask"], ["t", "translate"], ["s", "summary"], ["m", "notes"], ["c", "continue recording"], ["e", "rename"], ["d", "delete"], ["esc", "back"], ["?", "more"]],
    [["[ ]", "segment"], ["a", "ask"], ["t", "translate"], ["c", "continue"], ["d", "delete"], ["?", "more"]],
    [["[ ]"], ["a"], ["t"], ["m"], ["c"], ["d"], ["esc"], ["?"]],
  ], width, colors);
}

export function renderScreen(state, width, height, colors = palette(true)) {
  if (state.view === "library") return renderLibrary(state, width, height, colors);
  const W = Math.max(20, width);
  const H = Math.max(8, height);
  const lines = [];

  // Header
  const left = ` ${colors.brandBold("hark")}  ${statusBadge(state, colors)}${colors.dim(`  ${state.locale || ""} · ${sourceName(state.source)}`)}`;
  const name = state.title ? sanitize(state.title) : state.sessionId || "";
  const elsewhere = state.otherRecording ? `${colors.live("●")} ${colors.dim(`recording ${state.otherRecording}  `)}` : "";
  const right = `${state.phase === "listening" ? colors.ok(levelMeter(state.levelDb)) : ""} ${elsewhere}${colors.dim(fit(name, Math.max(10, Math.floor(W / 3))))} `;
  lines.push(spread(left, right, W));
  lines.push(colors.border("─".repeat(W)));

  const bodyH = H - 4;
  const wide = W >= 100;
  const agentW = wide ? Math.max(34, Math.min(60, Math.round(W * 0.38))) : W;
  const transcriptW = wide ? W - agentW - 3 : W - 2;

  const hits = []; // click targets: { y, x0, x1, key | segment | session | option }
  const segView = { runs: state.runs || [], segments: state.segments || [], selected: state.selectedSegment ?? null };
  const tRows = transcriptRows(state.lines, state.draft, transcriptW, colors, segView);
  const notes = state.notes || null;
  const pRows = postRows(state.posts, state.pending, wide ? agentW - 2 : W - 2, colors, { ...segView, notesError: notes?.state === "error" ? notes.error : "" });

  const agentTitle = (w) => {
    const focus = state.focus === "agent";
    const label = focus ? colors.brandBold("Agent") : colors.bold("Agent");
    let right = state.agentTarget ? colors.dim(`→ ${state.agentTarget}`) : "";
    if (notes?.enabled) {
      if (notes.state === "working") right = colors.warn(`notes ⋯ ${notes.job || ""}`);
      else if (notes.state === "error") right = colors.error("notes ✕");
      else right = colors.ok(`notes ● ${notes.from || ""}`);
    } else if (notes?.configured) right = colors.dim("notes off · m");
    return spread(label, right, w);
  };

  // A selected segment pins both panes to it until you scroll yourself.
  const pin = (rowsArr, follow, scroll) => {
    const at = state.selectedSegment != null && state.pinSegment ? rowsArr.segStart?.[state.selectedSegment] : undefined;
    return at != null ? [false, Math.max(0, at - 1)] : [follow, scroll];
  };
  const [tFollow, tScroll] = pin(tRows, state.follow, state.scroll);
  const [pFollow, pScroll] = pin(pRows, state.postFollow, state.postScroll);
  let tWin;
  let pWin;
  if (wide) {
    const pBodyH = bodyH - 1;
    tWin = tRows.length ? windowRows(tRows, bodyH, tFollow, tScroll) : windowRows(emptyTranscript(state, colors), bodyH, false, 0);
    pWin = pRows.length ? windowRows(pRows, pBodyH, pFollow, pScroll, pRows.lastStart) : windowRows(emptyAgent(state, colors, agentW - 2), pBodyH, false, 0);
    for (let row = 0; row < bodyH; row++) {
      const t = padEnd(" " + (tWin.visible[row] ?? ""), transcriptW + 1);
      const p = row === 0 ? agentTitle(agentW - 1) : pWin.visible[row - 1] ?? "";
      lines.push(`${t} ${colors.border("│")} ${padEnd(p, agentW - 1)}`);
    }
    const agentX = transcriptW + 3;
    addRowHits(hits, tRows.length ? tWin : null, tRows, 2, bodyH, 0, transcriptW + 1, segmentOfRow);
    addRowHits(hits, pRows.length ? pWin : null, pRows, 3, bodyH - 1, agentX, W, (rows, i) => rows.segOf[i]);
    if (notes?.configured) hits.push({ y: 2, x0: agentX, x1: W, key: keyEvent("m") });
  } else {
    const agentH = Math.max(4, Math.min(Math.round(bodyH * 0.4), pRows.length ? pRows.length + 1 : 4));
    const tH = bodyH - agentH - 1;
    tWin = tRows.length ? windowRows(tRows, tH, tFollow, tScroll) : windowRows(emptyTranscript(state, colors), tH, false, 0);
    pWin = pRows.length ? windowRows(pRows, agentH - 1, pFollow, pScroll, pRows.lastStart) : windowRows(emptyAgent(state, colors, W - 2), agentH - 1, false, 0);
    for (let row = 0; row < tH; row++) lines.push(" " + (tWin.visible[row] ?? ""));
    addRowHits(hits, tRows.length ? tWin : null, tRows, 2, tH, 0, W, segmentOfRow);
    addRowHits(hits, pRows.length ? pWin : null, pRows, 2 + tH + 2, agentH - 1, 0, W, (rows, i) => rows.segOf[i]);
    if (notes?.configured) hits.push({ y: 2 + tH + 1, x0: 0, x1: W, key: keyEvent("m") });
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
    const scrollHint = state.selectedSegment != null
      ? colors.warn(` segment ${state.selectedSegment} · esc back to live `)
      : !state.follow && state.focus !== "agent" ? colors.warn(" paused scroll · G latest ") : "";
    const keys = footerKeys(state, W - cells(scrollHint), colors);
    footer = spread(` ${keys.text}`, scrollHint, W);
    for (const b of keys.buttons) hits.push({ y: H - 1, x0: b.x0 + 1, x1: b.x1 + 1, key: b.key });
    if (scrollHint) hits.push({ y: H - 1, x0: W - cells(scrollHint), x1: W, key: keyEvent("esc") });
  }
  lines.push(footer);

  let out = lines.slice(0, H).map((line) => clip(line, W));
  let modalHits = null;
  if (state.modal) ({ lines: out, hits: modalHits } = renderModal(out, state.modal, W, H, colors));
  const agentArea = wide ? { x: transcriptW + 2, y: 2 } : { x: 0, y: H - 2 - (pWin.visible.length + 1) };
  return { lines: out, hits: modalHits || hits, agentArea, transcriptMax: tWin.maxScroll, transcriptTop: tWin.top, postsMax: pWin.maxScroll, postsTop: pWin.top };
}

/** Buttons on one line: [ Label ] each, with their click targets. */
function buttonRow(buttons, colors) {
  let text = "";
  const targets = [];
  buttons.forEach(([label, key, primary], i) => {
    if (i) text += "  ";
    const start = cells(text);
    const face = `[ ${label} ]`;
    text += primary ? colors.brandBold(face) : colors.dim(face);
    targets.push({ x0: start, x1: cells(text), key });
  });
  return { text, targets };
}

/** A dialog over the screen. Returns its lines and its click targets (only those count). */
export function renderModal(base, modal, W, H, colors) {
  const boxW = Math.min(W - 4, 72);
  const inner = boxW - 4;
  const body = [];
  const bodyHits = []; // per body row: [{ x0, x1, key | option }]
  const add = (text, targets = null) => {
    if (targets) bodyHits[body.length] = targets;
    body.push(text);
  };
  const buttons = (list, hint = "") => {
    const row = buttonRow(list, colors);
    add(row.text + (hint ? colors.dim(`   ${hint}`) : ""), row.targets);
  };
  add(colors.bold(modal.title));
  if (modal.subtitle) for (const part of wrap(modal.subtitle, inner)) add(colors.dim(part));
  add("");
  if (modal.kind === "input") {
    const value = modal.value || "";
    const shown = cells(value) > inner - 2 ? "…" + [...value].slice(-(inner - 4)).join("") : value;
    add(colors.selected(padEnd(`${shown}▏`, inner)));
    if (!value && modal.placeholder) add(colors.dim(fit(modal.placeholder, inner)));
    add("");
    buttons([[modal.action || "Send", { name: "enter" }, true], ["Cancel", { name: "escape" }]], "enter · esc");
  } else if (modal.kind === "pick") {
    modal.options.forEach((opt, i) => {
      const row = padEnd(fit(`${opt.label}${opt.hint ? colors.dim(`  ${opt.hint}`) : ""}`, inner), inner);
      add(i === modal.selected ? colors.selected(row) : row, [{ x0: 0, x1: inner, option: i }]);
    });
    add("");
    buttons([["Select", { name: "enter" }, true], ["Cancel", { name: "escape" }]], "↑↓ enter · esc");
  } else if (modal.kind === "confirm") {
    buttons([["Yes", { name: "enter" }, true], ["No", { name: "escape" }]], "y · n");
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
  const hits = [];
  bodyHits.forEach((targets, i) => {
    for (const t of targets || []) hits.push({ ...t, y: top + 1 + i, x0: left + 2 + t.x0, x1: left + 2 + t.x1 });
  });
  return { lines: out, hits };
}

/** The segment a transcript row is in: the last segment that starts at or before it. */
function segmentOfRow(rows, index) {
  let found;
  for (const [id, start] of Object.entries(rows.segStart || {})) if (start <= index && (found == null || start >= rows.segStart[found])) found = id;
  return found == null ? undefined : Number(found);
}

/** Click targets for the visible rows of a pane that belong to a segment. */
function addRowHits(hits, win, rows, y0, height, x0, x1, segmentOf) {
  if (!win) return;
  for (let r = 0; r < Math.min(height, win.visible.length); r++) {
    const segment = segmentOf(rows, win.top + r);
    if (segment != null) hits.push({ y: y0 + r, x0, x1, segment });
  }
}

function shortDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One row per session: when, how long, how much, and its title or first words. */
export function libraryRows(sessions, width, colors, selected = -1) {
  return sessions.map((s, i) => {
    const mark = s.recording ? colors.live("●") : " ";
    const when = shortDate(s.startedAt || s.createdAt);
    const len = duration(s.durationMs || 0).padStart(7);
    const count = `${String(s.lines).padStart(4)} lines`;
    const posts = s.posts ? colors.agent(` ✦${s.posts}`) : "   ";
    const head = `${mark} ${when}  ${len}  ${count}${posts}  `;
    const text = s.title ? sanitize(s.title) : sanitize(s.preview || "(empty)");
    // The selected row is drawn plain on the highlight, so its colors don't fight it.
    if (i === selected) return colors.selected(padEnd(fit(strip(head) + text, width), width));
    return padEnd(fit(head + (s.title ? colors.bold(text) : colors.dim(text)), width), width);
  });
}

export function renderLibrary(state, width, height, colors = palette(true)) {
  const W = Math.max(20, width);
  const H = Math.max(8, height);
  const lib = state.library || { sessions: [], selected: 0 };
  const lines = [];
  const hits = [];
  const rec = state.recording;
  const right = rec ? `${rec.paused ? colors.warn(`❚❚ PAUSED ${duration(rec.elapsedMs || 0)}`) : colors.live(`● REC ${duration(rec.elapsedMs || 0)}`)} ${colors.dim(rec.id)} ` : "";
  lines.push(spread(` ${colors.brandBold("hark")}  ${colors.bold("Recordings")}${colors.dim(`  ${lib.sessions.length}`)}`, right, W));
  lines.push(colors.border("─".repeat(W)));

  const bodyH = H - 4;
  let body;
  if (!lib.sessions.length) {
    body = ["", ` ${colors.dim("No recordings yet.")}`, ` ${colors.dim("Press")} ${colors.brand("n")} ${colors.dim("to transcribe this Mac's audio, or start with")} ${colors.brand("hark start")}${colors.dim(".")}`];
  } else {
    const rows = libraryRows(lib.sessions, W - 2, colors, lib.selected);
    const top = Math.max(0, Math.min(lib.selected - Math.floor(bodyH / 2), rows.length - bodyH));
    body = rows.slice(top, top + bodyH).map((r) => " " + r);
    body.forEach((_, i) => hits.push({ y: 2 + i, x0: 0, x1: W, session: top + i }));
  }
  for (let i = 0; i < bodyH; i++) lines.push(body[i] ?? "");

  lines.push(colors.border("─".repeat(W)));
  let footer;
  if (state.error) footer = colors.error(` ${fit(sanitize(state.error), W - 2)}`);
  else if (state.notice) footer = ` ${colors.ok(fit(state.notice, W - 2))}`;
  else {
    const open = rec ? [["n", "new"], ["enter", "open"]] : [["n", "new recording"], ["enter", "open"]];
    const keys = fitKeys([
      [...open, ["c", "continue"], ["e", "rename"], ["d", "delete"], ["q", "quit"], ["?", "more"]],
      [["n", "new"], ["enter", "open"], ["c", "continue"], ["d", "delete"], ["?", "more"]],
      [["n"], ["enter"], ["c"], ["d"], ["q"], ["?"]],
    ], W - 1, colors);
    footer = " " + keys.text;
    for (const b of keys.buttons) hits.push({ y: H - 1, x0: b.x0 + 1, x1: b.x1 + 1, key: b.key });
  }
  lines.push(footer);
  let out = lines.slice(0, H).map((line) => clip(line, W));
  let modalHits = null;
  if (state.modal) ({ lines: out, hits: modalHits } = renderModal(out, state.modal, W, H, colors));
  return { lines: out, hits: modalHits || hits, transcriptMax: 0, transcriptTop: 0, postsMax: 0, postsTop: 0 };
}
