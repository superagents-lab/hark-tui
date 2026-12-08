// What hark draws, from its state: the recordings list, a session (transcript and agent
// panel), the footer's keys and the dialogs. No I/O: a view is a function of the state, so
// tests draw any state at any size with tui's test app.
import { Dialog, Input, Listbox, Select, Switch, createMarkdown, drawMeter, scrollIntoView, split, text, truncate, widthOf } from "tui";
import { clock, duration, sanitize, wrap } from "./text.js";
import { Buttons, Clickable, Pane, drawSpans, spansWidth } from "./ui.js";

/** Style ids for hark's ink in this frame's style table. */
export function inkOf(frame, ink) {
  const out = {};
  for (const [name, input] of Object.entries(ink)) out[name] = frame.styles.style(input);
  return out;
}

const span = (textValue, style = 0) => ({ text: textValue, style });

/** A rule across a width with a label in front: `── 2 · 10:02 ────`. */
function rule(label, width, style) {
  return [span(truncate(label + "─".repeat(Math.max(0, width - widthOf(label))), width, ""), style)];
}

export function levelRatio(db) {
  if (db == null || !Number.isFinite(db)) return 0;
  // -60 dB (quiet) … -6 dB (loud) across the meter.
  return Math.max(0, Math.min(1, (db + 60) / 54));
}

function statusBadge(state, ink) {
  const t = duration(state.elapsedMs ?? 0);
  switch (state.phase) {
    case "listening":
      return span(`● REC ${t}`, ink.live);
    case "paused":
      return span(`❚❚ PAUSED ${t}`, ink.warn);
    case "ended":
      return span(`■ ${duration(state.durationMs || 0)}`, ink.dim);
    case "downloading":
      return span(`↓ downloading speech model ${state.downloadPercent ?? 0}%`, ink.warn);
    case "starting":
      return span("◌ waiting for macOS", ink.warn);
    case "stopping":
      return span("◌ finishing…", ink.warn);
    case "error":
      return span("✕ error", ink.error);
    default:
      return span("◌ preparing…", ink.dim);
  }
}

function sourceName(source) {
  return { system: "system audio", mic: "microphone", file: "file" }[source] || source || "";
}

/** The speech model in the header: nothing for Apple's, the default. */
function engineName(engine) {
  return { cohere: " · Cohere", "cohere-nano": " · Cohere Nano" }[engine] || "";
}

const hm = (ms) => clock(ms).slice(0, 5);

/**
 * A line's text as rows of spans, the parts in `ranges` ([start, end) of `text`) in `mark`: the
 * words a second pass just changed. Wrapping only drops and joins spaces, so each character of
 * a row is found again in the text by skipping spaces.
 */
function markedRows(text, ranges, width, mark) {
  const pieces = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) pieces.push({ text: text.slice(at, start), on: false });
    pieces.push({ text: text.slice(start, end), on: true });
    at = end;
  }
  pieces.push({ text: text.slice(at), on: false });
  let src = "";
  const on = [];
  for (const piece of pieces) {
    const clean = sanitize(piece.text);
    src += clean;
    for (let i = 0; i < clean.length; i++) on.push(piece.on);
  }
  let k = 0;
  return wrap(src, width).map((row) => {
    const spans = [];
    for (const ch of row) {
      let lit = false;
      if (/\s/.test(ch)) lit = /\s/.test(src[k] || "") ? on[k++] : false;
      else {
        while (k < src.length && /\s/.test(src[k])) k++;
        lit = on[k];
        k += ch.length;
      }
      const last = spans.at(-1);
      if (last && last.lit === lit) last.text += ch;
      else spans.push({ text: ch, lit });
    }
    return spans.map((sp) => (sp.lit ? span(sp.text, mark) : span(sp.text)));
  });
}

/**
 * Rows for the transcript: a rule where each segment starts, finalized lines with their
 * time, then the live draft. The selected segment's rule and times stand out, and so do the
 * words of a line a second pass just changed (`marks`: n → ranges of its text).
 * `rows.segStart[id]` is the row of segment id's rule; `rows.segOf[i]` the segment of row i.
 */
export function transcriptRows(lines, draft, width, ink, { runs = [], segments = [], selected = null, marks = null } = {}) {
  const rows = [];
  rows.segStart = {};
  rows.segOf = [];
  const gutter = 9;
  const textW = Math.max(8, width - gutter);
  const resumes = runs.slice(1).map((run) => Date.parse(run.startedAt)).filter(Number.isFinite);
  const starts = new Map(segments.map((seg) => [seg.startN, seg]));
  const sel = selected ? segments.find((seg) => seg.id === selected) : null;
  let next = 0;
  let current;
  const push = (row) => {
    rows.segOf[rows.length] = current;
    rows.push(row);
  };
  // A blank row between lines (and before each rule) keeps sentences apart.
  const space = () => rows.length && push([]);
  for (const line of lines) {
    let resumedAt = null;
    while (next < resumes.length && Date.parse(line.at) >= resumes[next]) resumedAt = resumes[next++];
    const seg = starts.get(line.n);
    space();
    if (seg) {
      current = seg.id;
      rows.segStart[seg.id] = rows.length;
      const mine = seg.id === selected;
      const label = `${mine ? "▶" : "─"}─ ${seg.id} · ${hm(seg.startAt)}${resumedAt != null && rows.length ? " · continued" : ""} `;
      push(rule(label, width, mine ? ink.brandBold : ink.dim));
    } else if (resumedAt != null && rows.length) {
      push(rule(`──── continued ${clock(resumedAt)} `, width, ink.dim));
    }
    const inSel = sel && line.n >= sel.startN && line.n <= sel.endN;
    const ranges = marks?.get(line.n);
    const parts = ranges ? markedRows(line.text, ranges, textW, ink.brand) : wrap(sanitize(line.text), textW).map((part) => [span(part)]);
    parts.forEach((part, i) => {
      push([i === 0 ? span(clock(Date.parse(line.at)) + " ", inSel ? ink.brand : ink.dim) : span(" ".repeat(gutter)), ...part]);
    });
  }
  if (draft) {
    space();
    wrap(sanitize(draft), textW).forEach((part, i) => {
      push([span(i === 0 ? "   …     " : " ".repeat(gutter), ink.dim), span(part, ink.italicDim)]);
    });
  }
  return rows;
}

const SECTION_TITLES = {
  recap: "Notes",
  summary: "Summary",
  answer: "Answer",
  translation: "Translation",
  note: "Note",
  "action-items": "Action items",
};

// Markdown layouts, one per theme: each keeps its own cache of laid out posts.
const markdowns = new WeakMap();
function markdownOf(frame) {
  let md = markdowns.get(frame.theme);
  if (!md) {
    md = createMarkdown(frame.styles, frame.theme);
    markdowns.set(frame.theme, md);
  }
  return md;
}

/** A post's Markdown as rows of a width, laid out by tui (headings, lists, code, tables…). */
export function markdownRows(frame, source, width) {
  return markdownOf(frame).lines(sanitize(source), Math.max(8, width));
}

/**
 * Rows for the notes panel: one block per segment
 * that has notes or answers (in the order they arrived), and posts about the whole meeting
 * on their own. `rows.segStart[id]` is where segment id's block starts, `rows.segOf[i]` the
 * segment of row i, and `rows.lastStart` where the newest block starts.
 */
export function postRows(frame, posts, width, ink, { segments = [], selected = null, notesError = "" } = {}) {
  const rows = [];
  rows.lastStart = 0;
  rows.segStart = {};
  rows.segOf = [];
  const byId = new Map(segments.map((seg) => [seg.id, seg]));
  const gap = () => rows.length && rows.push([]);
  const header = (post) => [
    span(truncate(sanitize(post.title || SECTION_TITLES[post.section] || post.section), width), ink.agent),
    span(` · ${sanitize(post.from)} · ${clock(Date.parse(post.at))}`, ink.dim),
  ];
  const body = (source, indent = "") => {
    for (const line of markdownRows(frame, source, width - widthOf(indent))) rows.push(indent ? [span(indent), ...line] : line);
  };

  if (notesError) rows.push([span(truncate(`✕ notes: ${sanitize(notesError)}`, width), ink.error)], []);

  const blocks = [];
  const segBlocks = new Map();
  const segBlock = (id) => {
    if (!segBlocks.has(id)) {
      const block = { segment: id, posts: [] };
      segBlocks.set(id, block);
      blocks.push(block);
    }
    return segBlocks.get(id);
  };
  for (const post of posts) {
    if (post.section === "overview") continue; // written by earlier versions; not shown
    if (post.segment != null) segBlock(post.segment).posts.push(post);
    else blocks.push({ post });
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
    rows.push([
      span(`${mine ? "▶ " : ""}Segment ${block.segment}`, mine ? ink.brandBold : ink.bold),
      ...(seg ? [span(`  ${hm(seg.startAt)}–${hm(seg.endAt)}`, ink.dim)] : []),
    ]);
    for (const post of block.posts) {
      if (post.section === "recap") body(post.text);
      else {
        rows.push(header(post));
        body(post.text, "  ");
      }
    }
    for (let i = from; i < rows.length; i++) rows.segOf[i] = block.segment;
  }
  return rows;
}

function emptyTranscript(state, ink) {
  const dim = (t) => [span(t, ink.dim)];
  const warn = (t) => [span(t, ink.warn)];
  switch (state.phase) {
    case "starting":
      return [warn("Starting capture."), dim("If macOS asks to let your terminal record system audio, allow it.")];
    case "downloading":
      return [warn("Downloading Apple's on-device speech model for " + (state.locale || "this language") + "…"), dim("This happens once per language.")];
    case "listening":
      return [dim(state.source === "mic" ? "Listening to the microphone. Start talking." : "Listening to this Mac's audio. Start the meeting or play something.")];
    case "paused":
      return [dim("Paused. Press space to resume.")];
    case "error":
      return [];
    case "ended":
      return [dim("Nothing was transcribed in this session."), dim("Press c to record more into it.")];
    default:
      return [dim("Preparing speech recognition…")];
  }
}

function emptyAgent(state, ink, width) {
  const k = (key, label) => [span(key, ink.brand), span(` ${label}`, ink.dim)];
  const rows = [[span("No notes yet.", ink.dim)], []];
  rows.push(k("m", state.notes?.configured === false ? "set up automatic notes, segment by segment" : "automatic notes, segment by segment"));
  rows.push([]);
  const hint = "To ask about the meeting, ask your own agent: it reads it with `hark transcript` and can post here with `hark post`.";
  for (const part of wrap(hint, width)) rows.push([span(part, ink.dim)]);
  return rows;
}

/**
 * The first set of keys that fits; later sets are shorter. Returns its spans and its
 * buttons: { x0, x1, value } with x relative to the start, value the shortcut it stands for.
 */
export function fitKeys(sets, width, ink) {
  const build = (set, labels) => {
    const spans = [];
    const buttons = [];
    let x = 0;
    const add = (s) => {
      spans.push(s);
      x += widthOf(s.text);
    };
    set.forEach(([key, label], i) => {
      if (i) add(span(labels ? "  " : " "));
      const start = x;
      add(span(key, ink.brand));
      if (labels && label) add(span(` ${label}`, ink.dim));
      if (key === "[ ]") buttons.push({ x0: start, x1: start + 1, value: "[" }, { x0: start + 2, x1: start + 3, value: "]" });
      else buttons.push({ x0: start, x1: x, value: key });
    });
    return { spans, buttons, width: x };
  };
  for (const set of sets) {
    const built = build(set, true);
    if (built.width <= width - 2) return built;
  }
  return build(sets.at(-1), false);
}

const RECORDING = new Set(["preparing", "downloading", "starting", "listening", "paused", "stopping"]);

function footerKeys(state, width, ink) {
  if (RECORDING.has(state.phase)) {
    const pause = ["space", state.phase === "paused" ? "resume" : "pause"];
    return fitKeys([
      [pause, ["[ ]", "segment"], ["m", "notes"], ["x", "stop"], ["esc", "back"], ["?", "more"]],
      [pause, ["[ ]", "segment"], ["m", "notes"], ["x", "stop"], ["?", "more"]],
      [["space"], ["[ ]"], ["m"], ["x"], ["esc"], ["?"]],
    ], width, ink);
  }
  return fitKeys([
    [["[ ]", "segment"], ["m", "notes"], ["c", "continue recording"], ["e", "rename"], ["d", "delete"], ["esc", "back"], ["?", "more"]],
    [["[ ]", "segment"], ["m", "notes"], ["c", "continue"], ["d", "delete"], ["?", "more"]],
    [["[ ]"], ["m"], ["c"], ["d"], ["esc"], ["?"]],
  ], width, ink);
}

/** A row of key buttons at (x, y): each click presses its key, through `h.press`. */
function drawKeys(frame, x, y, keys, h, id) {
  drawSpans(frame, x, y, keys.spans, { x, y, columns: frame.rect.columns - x, rows: 1 });
  Clickable.Root(frame, { id, label: "Keys", onPress: h.press }, (root) => {
    for (const b of keys.buttons) {
      Clickable.Spot(root, { x: x + b.x0, y, columns: b.x1 - b.x0, rows: 1 }, () => {}, { value: b.value, label: b.value });
    }
  });
}

/** The bottom row: an error, a notice, or the keys. */
function drawFooter(frame, y, state, ink, h, keys, hint = null) {
  const W = frame.rect.columns;
  const row = { x: 0, y, columns: W, rows: 1 };
  if (state.error) {
    text(frame, 1, y, truncate(sanitize(state.error), W - 2), ink.error, row);
    return;
  }
  if (state.notice) {
    text(frame, 1, y, truncate(state.notice, W - 2), ink.ok, row);
    return;
  }
  drawKeys(frame, 1, y, keys, h, "footer");
  if (hint) {
    const w = widthOf(hint);
    const x = W - w;
    text(frame, x, y, hint, ink.warn, row);
    Clickable.Root(frame, { id: "hint", label: "Back to live", onPress: () => h.press("esc") }, (root) =>
      Clickable.Spot(root, { x, y, columns: w, rows: 1 }, () => {}, { value: "esc", label: "esc" }),
    );
  }
}

/** Draws hark: the recordings list or a session, and the open dialog over either. */
export function drawHark(frame, state, palette, h) {
  const ink = inkOf(frame, palette.ink);
  if (frame.rect.columns < 20 || frame.rect.rows < 8) {
    text(frame, 0, 0, "hark: make the window larger", ink.dim);
    return;
  }
  if (state.view === "library") drawLibrary(frame, state, ink, h);
  else drawSession(frame, state, ink, h);
  if (state.modal) drawModal(frame, state.modal, ink, h);
}

function drawSession(frame, state, ink, h) {
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const [headerRow, , body, , footerRow] = split(frame.rect, "rows", [1, 1, -1, 1, 1]);

  // Header: the badge and language on the left; level, other recording and the name on the right.
  drawSpans(frame, 1, 0, [span("hark", ink.brandBold), span("  "), statusBadge(state, ink), span(`  ${state.locale || ""} · ${sourceName(state.source)}${engineName(state.engine)}`, ink.dim)], headerRow);
  const name = truncate(state.title ? sanitize(state.title) : state.sessionId || "", Math.max(10, Math.floor(W / 3)));
  const right = [
    ...(state.otherRecording ? [span("●", ink.live), span(` recording ${state.otherRecording}  `, ink.dim)] : []),
    span(name, ink.dim),
  ];
  const rightX = W - 1 - spansWidth(right);
  drawSpans(frame, rightX, 0, right, headerRow);
  if (state.phase === "listening") drawMeter(frame, { x: rightX - 8, y: 0, columns: 6, rows: 1 }, levelRatio(state.levelDb), { style: ink.ok, track: ink.border });
  text(frame, 0, 1, "─".repeat(W), ink.border);
  text(frame, 0, H - 2, "─".repeat(W), ink.border);

  // Wide: the transcript on the left, its scroll bar the line between it and the notes panel.
  // Narrow: the transcript above the notes panel. A pane's rows leave two columns for its bar.
  const wide = W >= 100;
  const agentW = wide ? Math.max(34, Math.min(60, Math.round(W * 0.38))) : W;
  const transcriptW = wide ? W - agentW - 3 : W - 2;
  const tWidth = wide ? transcriptW : W - 3;
  const pWidth = wide ? agentW - 3 : W - 3;
  const segView = { runs: state.runs || [], segments: state.segments || [], selected: state.selectedSegment ?? null, marks: state.marks || null };
  const notes = state.notes || null;
  const tRows = transcriptRows(state.lines, state.draft, tWidth, ink, segView);
  const pRows = postRows(frame, state.posts, pWidth, ink, { ...segView, notesError: notes?.state === "error" ? notes.error : "" });

  // A selected segment pins both panes to it until you scroll yourself.
  const pin = (rows, offset) => {
    const at = state.selectedSegment != null && state.pinSegment ? rows.segStart?.[state.selectedSegment] : undefined;
    return at != null ? Math.max(0, at - 1) : offset;
  };

  let tRect;
  let titleRect;
  let pRect;
  if (wide) {
    const [left, , right] = split(body, "columns", [transcriptW + 3, 1, -1]);
    tRect = { ...left, x: 1, columns: transcriptW + 2 };
    [titleRect, pRect] = split(right, "rows", [1, -1]);
  } else {
    const agentH = Math.max(4, Math.min(Math.round(body.rows * 0.4), pRows.length ? pRows.length + 1 : 4));
    const [top, , title, bottom] = split(body, "rows", [body.rows - agentH - 1, 1, 1, -1]);
    text(frame, 0, top.y + top.rows, "─".repeat(W), ink.border);
    tRect = { ...top, x: 1, columns: W - 1 };
    titleRect = { ...title, x: 1, columns: W - 2 };
    pRect = { ...bottom, x: 1, columns: W - 1 };
  }

  // The transcript first: it takes the focus when the session opens.
  const tLines = tRows.length ? tRows : emptyTranscript(state, ink);
  Pane.Root(frame, {
    id: "transcript",
    label: "Transcript",
    lines: tLines,
    track: wide,
    offset: tRows.length ? pin(tRows, state.scroll) : 0,
    onScroll: h.scrollTranscript,
    onRowPress: (row) => tRows.segOf[row] != null && h.pressSegment(tRows.segOf[row]),
  }, (root) => Pane.Viewport(root, tRect));

  const pLines = pRows.length ? pRows : emptyAgent(state, ink, pWidth);
  let agentFocused = false;
  Pane.Root(frame, {
    id: "agent",
    label: "Notes",
    lines: pLines,
    offset: pRows.length ? pin(pRows, state.postScroll) : 0,
    anchor: pRows.length ? pRows.lastStart : 0,
    onScroll: h.scrollPosts,
    onRowPress: (row) => pRows.segOf[row] != null && h.pressSegment(pRows.segOf[row]),
  }, (root) => {
    agentFocused = root.focusWithin;
    Pane.Viewport(root, pRect);
  });

  // The notes panel's title: the automatic notes' state.
  let status = null;
  if (notes?.enabled) {
    if (notes.state === "working") status = span(`notes ⋯ ${notes.job || ""}`, ink.warn);
    else if (notes.state === "error") status = span("notes ✕", ink.error);
    else status = span(`notes ● ${notes.from || ""}`, ink.ok);
  } else if (notes?.configured) status = span("notes off · m", ink.dim);
  else status = span("set up notes · m", ink.dim);
  text(frame, titleRect.x, titleRect.y, "Notes", agentFocused ? ink.brandBold : ink.bold, titleRect);
  if (status) text(frame, titleRect.x + titleRect.columns - widthOf(status.text), titleRect.y, status.text, status.style, titleRect);

  const following = state.scroll == null || (state.selectedSegment != null && state.pinSegment);
  const hint = state.selectedSegment != null
    ? ` segment ${state.selectedSegment} · esc back to live `
    : !following && !agentFocused ? " paused scroll · G latest " : null;
  drawFooter(frame, footerRow.y, state, ink, h, footerKeys(state, W - (hint ? widthOf(hint) : 0), ink), hint);
}

function shortDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One row of the list: when, how long, how much, and its title or first words. */
export function libraryRow(s, ink) {
  return [
    s.recording ? span("●", ink.live) : span(" "),
    span(` ${shortDate(s.startedAt || s.createdAt)}  ${duration(s.durationMs || 0).padStart(7)}  ${String(s.lines).padStart(4)} lines`),
    s.posts ? span(` ✦${s.posts}`, ink.agent) : span("   "),
    span("  "),
    s.title ? span(sanitize(s.title), ink.bold) : span(sanitize(s.preview || "(empty)"), ink.dim),
  ];
}

function drawLibrary(frame, state, ink, h) {
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const lib = state.library || { sessions: [], selected: 0 };
  const rec = state.recording;
  const [headerRow, , body, , footerRow] = split(frame.rect, "rows", [1, 1, -1, 1, 1]);
  drawSpans(frame, 1, 0, [span("hark", ink.brandBold), span("  "), span("Recordings", ink.bold), span(`  ${lib.sessions.length}`, ink.dim)], headerRow);
  if (rec) {
    const right = [span(`${rec.paused ? "❚❚ PAUSED" : "● REC"} ${duration(rec.elapsedMs || 0)}`, rec.paused ? ink.warn : ink.live), span(` ${rec.id}`, ink.dim)];
    drawSpans(frame, W - 1 - spansWidth(right), 0, right, headerRow);
  }
  text(frame, 0, 1, "─".repeat(W), ink.border);
  text(frame, 0, H - 2, "─".repeat(W), ink.border);

  const list = { ...body, x: 1, columns: W - 2 };
  if (!lib.sessions.length) {
    text(frame, 1, list.y + 1, "No recordings yet.", ink.dim);
    drawSpans(frame, 1, list.y + 2, [span("Press", ink.dim), span(" n ", ink.brand), span("to transcribe this Mac's audio, or start with", ink.dim), span(" hark start", ink.brand), span(".", ink.dim)], list);
  } else {
    const items = lib.sessions.map((s) => ({
      value: s.id,
      label: `${shortDate(s.startedAt || s.createdAt)}  ${sanitize(s.title || s.preview || "(empty)")}`,
    }));
    const selected = lib.sessions[lib.selected]?.id ?? "";
    Listbox.Root(frame, { id: "recordings", label: "Recordings", items, highlighted: selected, value: "", onHighlight: h.highlightSession, onValueChange: h.openSession }, (root) =>
      Listbox.Content(root, list, (content) => {
        const at = Math.max(0, lib.selected);
        // Keep the selection near the middle as it moves.
        const offset = scrollIntoView(Math.max(0, at - Math.floor(list.rows / 2)), at, list.rows, items.length);
        for (let row = 0; row < list.rows && offset + row < items.length; row++) {
          const s = lib.sessions[offset + row];
          Listbox.Item(content, { x: list.x, y: list.y + row, columns: list.columns, rows: 1 }, (item) => {
            const highlighted = offset + row === lib.selected;
            if (highlighted) {
              // The selected row is drawn plain on the highlight, so its colors don't fight it.
              const plain = libraryRow(s, ink).map((piece) => piece.text).join("");
              text(frame, item.rect.x, item.rect.y, plain.padEnd(item.rect.columns + plain.length - widthOf(plain)), ink.selected, item.rect);
            } else drawSpans(frame, item.rect.x, item.rect.y, libraryRow(s, ink), item.rect);
          }, items[offset + row]);
        }
      }),
    );
  }

  const open = rec ? [["n", "new"], ["enter", "open"]] : [["n", "new recording"], ["enter", "open"]];
  drawFooter(frame, footerRow.y, state, ink, h, fitKeys([
    [...open, ["c", "continue"], ["e", "rename"], ["d", "delete"], ["q", "quit"], ["?", "more"]],
    [["n", "new"], ["enter", "open"], ["c", "continue"], ["d", "delete"], ["?", "more"]],
    [["n"], ["enter"], ["c"], ["d"], ["q"], ["?"]],
  ], W - 1, ink));
}

/** A dialog over the screen: a question with an input, a list to pick from, or yes and no. */
function drawModal(frame, modal, ink, h) {
  if (modal.kind === "record") return drawRecordModal(frame, modal, ink, h);
  if (modal.kind === "notes") return drawNotesModal(frame, modal, ink, h);
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const boxW = Math.min(W - 4, 72);
  const inner = boxW - 4;
  const subtitle = modal.subtitle ? wrap(modal.subtitle, inner) : [];
  const options = modal.kind === "pick" ? modal.options : [];
  const listRows = Math.min(options.length, Math.max(1, H - subtitle.length - 8));
  // Rows inside the border: the subtitle and a blank row, the input or the list, the buttons.
  const middle = modal.kind === "input" ? 2 : modal.kind === "pick" ? listRows + 1 : 0;
  const boxH = Math.min(H, 2 + subtitle.length + (subtitle.length ? 1 : 0) + middle + 1);
  const rect = { x: Math.floor((W - boxW) / 2), y: Math.max(0, Math.floor((H - boxH) / 2)), columns: boxW, rows: boxH };
  const buttons = modal.kind === "input"
    ? [{ value: "ok", label: modal.action || "Send", key: "", primary: true }, { value: "cancel", label: "Cancel" }]
    : modal.kind === "pick"
      ? [{ value: "ok", label: "Select", primary: true }, { value: "cancel", label: "Cancel" }]
      : [{ value: "ok", label: "Yes", key: "y", primary: true }, { value: "cancel", label: "No", key: "n" }];
  const hint = modal.kind === "input" ? "enter · esc" : modal.kind === "pick" ? "↑↓ enter · esc" : "y · n";

  Dialog.Root(frame, { id: `modal-${modal.kind}`, label: modal.title, open: true, title: truncate(modal.title, boxW - 4), onOpenChange: (open) => !open && h.modalDone(null) }, (root) =>
    Dialog.Content(root, rect, (content) => {
      const box = { ...content.rect, x: content.rect.x + 1, columns: content.rect.columns - 2 };
      let y = box.y;
      for (const part of subtitle) text(frame, box.x, y++, part, ink.dim, box);
      if (subtitle.length) y++;
      if (modal.kind === "input") {
        Input.Root(frame, {
          id: "dialog-input",
          label: modal.title,
          value: modal.value || "",
          placeholder: modal.placeholder || "",
          onValueChange: h.modalInput,
          onSubmit: (value) => h.modalDone(value),
        }, (input) => Input.Field(input, { x: box.x, y, columns: box.columns, rows: 1 }));
        y += 2;
      } else if (modal.kind === "pick") {
        const items = options.map((opt, i) => ({ value: String(i), label: opt.label }));
        Listbox.Root(frame, {
          id: "dialog-options",
          label: modal.title,
          items,
          highlighted: String(modal.selected ?? 0),
          onHighlight: (value) => h.modalHighlight(Number(value)),
          onValueChange: (value) => h.modalDone(options[Number(value)]?.value ?? null),
        }, (list) =>
          Listbox.Content(list, { x: box.x, y, columns: box.columns, rows: listRows }, (contentPart) => {
            const at = Math.max(0, modal.selected ?? 0);
            const offset = scrollIntoView(0, at, listRows, items.length);
            for (let row = 0; row < listRows && offset + row < items.length; row++) {
              const opt = options[offset + row];
              Listbox.Item(contentPart, { x: box.x, y: y + row, columns: box.columns, rows: 1 }, (item) => {
                const mine = offset + row === at;
                if (mine) text(frame, item.rect.x, item.rect.y, " ".repeat(item.rect.columns), ink.selected, item.rect);
                const x = text(frame, item.rect.x, item.rect.y, opt.label, mine ? ink.selected : 0, item.rect);
                if (opt.hint) text(frame, x, item.rect.y, `  ${opt.hint}`, mine ? ink.selected : ink.dim, item.rect);
              }, items[offset + row]);
            }
          }),
        );
        y += listRows + 1;
      }
      Buttons.Root(frame, {
        id: "dialog-buttons",
        label: "Buttons",
        items: buttons,
        onPress: (value) => {
          if (value === "cancel") h.modalDone(null);
          else if (modal.kind === "input") h.modalDone(modal.value || "");
          else if (modal.kind === "pick") h.modalDone(options[modal.selected ?? 0]?.value ?? null);
          else h.modalDone(true);
        },
      }, (row) => Buttons.Row(row, { x: box.x, y, columns: box.columns, rows: 1 }));
      const used = buttons.reduce((sum, b) => sum + widthOf(`[ ${b.label} ]`) + 2, 0);
      text(frame, box.x + used + 1, y, hint, ink.dim, box);
    }),
  );
}

/**
 * New recording: three separate choices, what to record, the speech model and the language
 * spoken, each a field that opens its list below it, then Start. Start has the focus first, so
 * n then Enter records with the defaults; Tab goes to the fields. A model that needs speech.cpp
 * turns Start into "Install speech.cpp & Start": the dialog stays open while it installs.
 */
function drawRecordModal(frame, modal, ink, h) {
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const boxW = Math.min(W - 4, 48);
  const sources = modal.sources;
  const languages = modal.languages;
  const engines = modal.engines || [];
  // A list opens below its field, inside the dialog, which grows to hold it.
  const room = H - 12;
  const rowsOf = (items, open) => (items.length && open ? Math.max(1, Math.min(items.length, 8, room)) : 0);
  const sourceRows = rowsOf(sources, modal.sourceOpen);
  const engineRows = rowsOf(engines, modal.engineOpen);
  const listRows = rowsOf(languages, modal.languageOpen);
  // A model that needs speech.cpp: Start installs it first, and a line says so (or how it's going).
  const needsSpeech = Boolean(engines.find((e) => e.value === modal.engine)?.needsSpeech);
  const status = modal.installing
    ? [modal.installLine || "Installing speech.cpp…", ink.warn]
    : modal.installError
      ? [modal.installError, ink.error]
      : needsSpeech
        ? [modal.installNote || "Installs speech.cpp.", ink.dim]
        : null;
  // Inside the border: each field (and its list) and a gap after it, the status line and a gap,
  // then the buttons.
  const engineH = engines.length ? 1 + engineRows + 1 : 0;
  // Up to two lines, so an installer's error isn't cut short.
  const statusLines = status ? wrap(status[0], boxW - 4).slice(0, 2) : [];
  const statusH = status ? statusLines.length + 1 : 0;
  const boxH = Math.min(H, 2 + 1 + sourceRows + 1 + engineH + 1 + listRows + 1 + statusH + 1);
  const rect = { x: Math.floor((W - boxW) / 2), y: Math.max(0, Math.floor((H - boxH) / 2)), columns: boxW, rows: boxH };
  const choice = { source: modal.source, locale: modal.locale, engine: modal.engine };
  const start = () => {
    if (modal.installing) return;
    if (needsSpeech) h.installSpeech(choice);
    else h.modalDone(choice);
  };
  const closed = { sourceOpen: false, engineOpen: false, languageOpen: false };

  Dialog.Root(frame, { id: "modal-record", label: modal.title, open: true, title: truncate(modal.title, boxW - 4), onOpenChange: (open) => !open && h.modalDone(null) }, (root) =>
    Dialog.Content(root, rect, (content) => {
      const box = { ...content.rect, x: content.rect.x + 1, columns: content.rect.columns - 2 };
      let y = box.y;
      Select.Root(frame, {
        id: "record-source",
        label: "Audio",
        items: sources,
        value: modal.source,
        open: Boolean(modal.sourceOpen),
        onOpenChange: (open) => h.modalChange({ ...closed, sourceOpen: open }),
        onValueChange: (value) => h.modalChange({ source: value, sourceOpen: false }),
      }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + sourceRows }));
      y += 1 + sourceRows + 1;
      if (engines.length) {
        Select.Root(frame, {
          id: "record-engine",
          label: "Speech model",
          items: engines,
          value: modal.engine,
          open: Boolean(modal.engineOpen),
          onOpenChange: (open) => h.modalChange({ ...closed, engineOpen: open }),
          onValueChange: (value) => h.modalChange({ engine: value, engineOpen: false }),
        }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + engineRows }));
        y += 1 + engineRows + 1;
      }
      Select.Root(frame, {
        id: "record-language",
        label: "Language",
        items: languages,
        value: modal.locale,
        open: Boolean(modal.languageOpen),
        onOpenChange: (open) => h.modalChange({ ...closed, languageOpen: open }),
        onValueChange: (value) => h.modalChange({ locale: value, languageOpen: false }),
      }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + listRows }));
      y += 1 + listRows + 1;
      if (status) {
        for (const line of statusLines) text(frame, box.x, y++, truncate(line, box.columns), status[1], box);
        y += 1;
      }
      const buttons = [{ value: "ok", label: needsSpeech ? "Install speech.cpp & Start" : "Start", primary: true }, { value: "cancel", label: "Cancel" }];
      Buttons.Root(frame, {
        id: "dialog-buttons",
        label: "Buttons",
        items: buttons,
        autoFocus: true,
        onPress: (value) => (value === "cancel" ? h.modalDone(null) : start()),
      }, (row) => Buttons.Row(row, { x: box.x, y, columns: box.columns, rows: 1 }));
      const used = buttons.reduce((sum, b) => sum + widthOf(`[ ${b.label} ]`) + 2, 0);
      text(frame, box.x + used + 1, y, "tab · enter · esc", ink.dim, box);
    }),
  );
}

/**
 * Automatic notes, the same kind of dialog as New recording: who writes them (the agents installed
 * here), the model (as the agent lists them; Other types one in), how hard it thinks (low unless
 * picked: notes don't need more), the language, and notes in every
 * recording, each a field that opens its list below it. Test asks the agent for a word and the
 * line above the buttons says how that went; Done saves and starts the notes.
 */
const OTHER_MODEL = "\u0000other";
// The agent's own default model is "" in the settings; a Select takes "" for nothing chosen.
const DEFAULT_MODEL = "\u0000default";

function drawNotesModal(frame, modal, ink, h) {
  const W = frame.rect.columns;
  const H = frame.rect.rows;
  const boxW = Math.min(W - 4, 62);
  const loaded = modal.models[modal.agent];
  const models = Array.isArray(loaded) ? [...loaded.map((m) => ({ ...m, value: m.value || DEFAULT_MODEL })), { value: OTHER_MODEL, label: "Other…" }] : [];
  const room = H - 14;
  const rowsOf = (items, open) => (items.length && open ? Math.max(1, Math.min(items.length, 8, room)) : 0);
  const agentRows = rowsOf(modal.agents, modal.agentOpen);
  const modelRows = rowsOf(models, modal.modelOpen);
  const efforts = h.notesEfforts ? h.notesEfforts(modal) : [];
  const effort = h.notesEffort ? h.notesEffort(modal) : modal.effort;
  const effortRows = rowsOf(efforts, modal.effortOpen);
  const effortH = efforts.length ? 1 + effortRows : 0;
  const languageRows = rowsOf(modal.languages, modal.languageOpen);
  const other = modal.model === OTHER_MODEL;
  const status = modal.checking
    ? [modal.result?.text || "Checking…", ink.warn]
    : modal.result
      ? [modal.result.text, modal.result.ok ? ink.ok : ink.error]
      : loaded === null
        ? ["Asking for its models…", ink.dim]
        : loaded?.error
          ? [`Couldn't list its models: ${loaded.error}`, ink.error]
          : null;
  const statusLines = status ? wrap(status[0], boxW - 4).slice(0, 3) : [];
  // Inside the border, two groups with a gap between them: what writes the notes (agent, model,
  // Other's input, thinking) and how they come out (language, every recording); a gap, the
  // status and a gap, the buttons. A field's list opens right below it.
  const writer = 1 + agentRows + 1 + modelRows + (other ? 1 : 0) + effortH;
  const output = 1 + languageRows + 1;
  const boxH = Math.min(H, 2 + writer + 1 + output + 1 + (statusLines.length ? statusLines.length + 1 : 0) + 1);
  const rect = { x: Math.floor((W - boxW) / 2), y: Math.max(0, Math.floor((H - boxH) / 2)), columns: boxW, rows: boxH };
  const closed = { agentOpen: false, modelOpen: false, effortOpen: false, languageOpen: false };

  Dialog.Root(frame, { id: "modal-notes", label: modal.title, open: true, title: truncate(modal.title, boxW - 4), onOpenChange: (open) => !open && h.modalDone(null) }, (root) =>
    Dialog.Content(root, rect, (content) => {
      const box = { ...content.rect, x: content.rect.x + 1, columns: content.rect.columns - 2 };
      let y = box.y;
      Select.Root(frame, {
        id: "notes-agent",
        label: "Written by",
        items: modal.agents,
        value: modal.agent,
        placeholder: "nothing installed",
        disabled: !modal.agents.length,
        open: Boolean(modal.agentOpen),
        onOpenChange: (open) => h.modalChange({ ...closed, agentOpen: open }),
        onValueChange: (value) => h.modalChange({ agent: value, agentOpen: false }),
      }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + agentRows }));
      y += 1 + agentRows;
      Select.Root(frame, {
        id: "notes-model",
        label: "Model",
        items: models,
        value: models.length ? modal.model || DEFAULT_MODEL : "",
        placeholder: loaded === null ? "loading…" : "",
        disabled: !models.length,
        open: Boolean(modal.modelOpen),
        onOpenChange: (open) => h.modalChange({ ...closed, modelOpen: open }),
        onValueChange: (value) => h.modalChange({ model: value === DEFAULT_MODEL ? "" : value, modelOpen: false }),
      }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + modelRows }));
      y += 1 + modelRows;
      if (other) {
        Input.Root(frame, {
          id: "notes-other-model",
          label: "Model name",
          value: modal.other,
          placeholder: "the model's name, as the agent's --model takes it",
          onValueChange: (value) => h.modalChange({ other: value, result: null }),
        }, (input) => Input.Field(input, { x: box.x, y, columns: box.columns, rows: 1 }));
        y += 1;
      }
      if (efforts.length) {
        Select.Root(frame, {
          id: "notes-effort",
          label: "Thinking",
          items: efforts,
          value: effort,
          open: Boolean(modal.effortOpen),
          onOpenChange: (open) => h.modalChange({ ...closed, effortOpen: open }),
          onValueChange: (value) => h.modalChange({ effort: value, effortOpen: false }),
        }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + effortRows }));
        y += 1 + effortRows;
      }
      y += 1;
      Select.Root(frame, {
        id: "notes-language",
        label: "Notes in",
        items: modal.languages,
        value: modal.language,
        open: Boolean(modal.languageOpen),
        onOpenChange: (open) => h.modalChange({ ...closed, languageOpen: open }),
        onValueChange: (value) => h.modalChange({ language: value, languageOpen: false }),
      }, (select) => Select.Content(select, { x: box.x, y, columns: box.columns, rows: 1 + languageRows }));
      y += 1 + languageRows;
      Switch.Root(frame, {
        id: "notes-auto",
        label: "Take notes in every recording",
        checked: modal.auto,
        onCheckedChange: (checked) => h.modalChange({ auto: checked }),
      }, (sw) => Switch.Content(sw, { x: box.x, y, columns: box.columns, rows: 1 }));
      y += 2;
      if (statusLines.length) {
        for (const line of statusLines) text(frame, box.x, y++, truncate(line, box.columns), status[1], box);
        y += 1;
      }
      const buttons = [
        { value: "done", label: modal.sessionId ? "Start notes" : "Done", primary: true },
        { value: "test", label: modal.checking ? "Testing…" : "Test" },
        { value: "cancel", label: "Cancel" },
      ];
      Buttons.Root(frame, {
        id: "dialog-buttons",
        label: "Buttons",
        items: buttons,
        autoFocus: true,
        onPress: (value) => (value === "cancel" ? h.modalDone(null) : value === "test" ? h.testNotes() : h.saveNotes()),
      }, (row) => Buttons.Row(row, { x: box.x, y, columns: box.columns, rows: 1 }));
      const used = buttons.reduce((sum, b) => sum + widthOf(`[ ${b.label} ]`) + 2, 0);
      text(frame, box.x + used + 1, y, "tab · enter · esc", ink.dim, box);
    }),
  );
}
