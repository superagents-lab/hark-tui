import assert from "node:assert/strict";
import test from "node:test";
import { createTestApp, widthOf } from "tui";
import { segmentLines } from "../src/segments.js";
import { sanitize, wrap } from "../src/text.js";
import { palette } from "../src/theme.js";
import { drawHark, levelRatio } from "../src/view.js";

function baseState(overrides = {}) {
  const at = (s) => new Date(Date.parse("2026-12-05T10:00:00Z") + s * 1000).toISOString();
  return {
    view: "session",
    sessionId: "2026-12-05-1000",
    locale: "en-US",
    source: "system",
    phase: "listening",
    startedAt: Date.parse("2026-12-05T10:00:00Z"),
    now: Date.parse("2026-12-05T10:01:05Z"),
    elapsedMs: 65_000,
    levelDb: -20,
    lines: [
      { n: 1, at: at(0), text: "Good morning everyone." },
      { n: 2, at: at(5), text: "大家好，今天我们讨论一下下个季度的产品计划。" },
    ],
    draft: "Revenue grew",
    posts: [],
    scroll: null,
    postScroll: null,
    notice: "",
    error: "",
    modal: null,
    ...overrides,
  };
}

/** hark drawn from a state on a test screen; `calls` records what the handlers heard. */
function draw(state, columns, rows) {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, args[0]]);
  const handlers = Object.fromEntries(
    ["press", "scrollTranscript", "scrollPosts", "pressSegment", "highlightSession", "openSession", "modalInput", "modalHighlight", "modalDone"].map((n) => [n, record(n)]),
  );
  handlers.notesEfforts = () => ["low", "medium", "high"].map((value) => ({ value, label: value }));
  handlers.notesEffort = (modal) => modal.effort;
  const app = createTestApp({ columns, rows, mouse: true, view: (frame) => drawHark(frame, state, palette(true), handlers) });
  return { app, calls, text: app.screen().join("\n"), lines: app.screen() };
}

for (const [w, h] of [[140, 40], [100, 30], [80, 24], [50, 16], [30, 10]]) {
  test(`draws a full screen at ${w}x${h} without overflowing`, () => {
    const { lines } = draw(baseState(), w, h);
    assert.equal(lines.length, h);
    for (const line of lines) assert.ok(widthOf(line) <= w, `line too wide (${widthOf(line)} > ${w}): ${line}`);
  });
}

test("shows recording time, transcript, draft and the notes hint", () => {
  const { text } = draw(baseState(), 120, 30);
  assert.match(text, /● REC 01:05/);
  assert.match(text, /Good morning everyone\./);
  assert.match(text, /大家好/);
  assert.match(text, /…\s+Revenue grew/);
  assert.match(text, /No notes yet/);
  assert.match(text, /ask your own/);
});

test("follow mode shows the newest lines; scrolling shows older ones", () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, at: new Date(Date.UTC(2026, 11, 5, 10, 0, i)).toISOString(), text: `line ${i + 1}` }));
  const follow = draw(baseState({ lines, draft: "" }), 120, 20).text;
  assert.match(follow, /line 60/);
  assert.doesNotMatch(follow, /line 1\b/);
  const top = draw(baseState({ lines, draft: "", scroll: 0 }), 120, 20).text;
  assert.match(top, /line 1\b/);
  assert.match(top, /G latest/);
});

test("the transcript scrolls with its keys and the wheel, and says where it is", () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, at: new Date(Date.UTC(2026, 11, 5, 10, 0, i)).toISOString(), text: `line ${i + 1}` }));
  const { app, calls } = draw(baseState({ lines, draft: "" }), 120, 20);
  app.press("k");
  assert.equal(calls.at(-1)[0], "scrollTranscript");
  assert.equal(typeof calls.at(-1)[1], "number");
  app.press("G");
  assert.deepEqual(calls.at(-1), ["scrollTranscript", null]);
  app.wheel(10, 5, "up");
  assert.equal(calls.at(-1)[0], "scrollTranscript");
  app.wheel(110, 5, "up");
  assert.deepEqual(calls.at(-1), ["scrollPosts", null], "the wheel scrolls the pane under the pointer");
  app.press("tab");
  assert.equal(app.focused(), "agent/viewport");
});

test("scrolling down past the newest post's start doesn't jump back to it", () => {
  const long = Array.from({ length: 30 }, (_, i) => `- point ${i + 1}`).join("\n");
  const posts = [1, 2].map((n) => ({ n, at: "2026-12-05T10:01:00Z", from: "claude", section: "summary", title: "", text: long }));
  // A live state, as tui.js keeps it: what the panel reports is where it's drawn next.
  const state = baseState({ posts });
  const seen = [];
  const noop = () => {};
  const handlers = new Proxy({ scrollPosts: (offset) => { seen.push(offset); state.postScroll = offset; } }, { get: (t, k) => t[k] || noop });
  const app = createTestApp({ columns: 120, rows: 20, mouse: true, view: (frame) => drawHark(frame, state, palette(true), handlers) });
  const bottom = () => app.screen().join("\n");
  // Following, the panel shows the newest post from its start, well above the end. Wheel to
  // the end: it must stay there, not turn back into "follow" and jump up to the post's start.
  for (let i = 0; i < 20; i++) app.wheel(110, 5, "down");
  assert.equal(typeof seen.at(-1), "number", "at the end, past the anchor, the view stays where it was scrolled");
  assert.match(bottom(), /point 30/);
  app.press("tab");
  app.press("G");
  assert.equal(seen.at(-1), null, "G follows again");
});

test("posts render with a title and Markdown", () => {
  const posts = [{ n: 1, at: "2026-12-05T10:01:00Z", from: "claude", section: "summary", title: "", text: "## Key points\n- Revenue **+12%**\n- Ship `hark` next week" }];
  const { text } = draw(baseState({ posts }), 120, 30);
  assert.match(text, /Summary · claude/);
  assert.match(text, /Key points/);
  assert.match(text, /• Revenue \+12%/);
  assert.doesNotMatch(text, /\*\*/);
});

test("phases have their own badges and empty-state guidance", () => {
  const starting = draw(baseState({ phase: "starting", lines: [], draft: "" }), 120, 20).text;
  assert.match(starting, /waiting for macOS/);
  assert.match(starting, /allow it/);
  const downloading = draw(baseState({ phase: "downloading", downloadPercent: 42, lines: [], draft: "" }), 120, 20).text;
  assert.match(downloading, /downloading speech model 42%/);
  const error = draw(baseState({ phase: "error", error: "macOS denied system audio recording." }), 120, 20).text;
  assert.match(error, /✕ error/);
  assert.match(error, /macOS denied/);
});

test("dialogs draw over the screen and take the keys", () => {
  const modal = { kind: "input", title: "Ask your agent about the meeting", value: "定价怎么定的", placeholder: "" };
  const { app, text, calls } = draw(baseState({ modal }), 100, 24);
  assert.match(text, /Ask your agent about the meeting/);
  assert.match(text, /定价怎么定的/);
  assert.match(text, /\[ Send \]\s+\[ Cancel \]/);
  app.press("enter");
  assert.deepEqual(calls.at(-1), ["modalDone", "定价怎么定的"]);
  app.press("escape");
  assert.deepEqual(calls.at(-1), ["modalDone", null]);
  app.type("x");
  assert.deepEqual(calls.at(-1), ["modalInput", "定价怎么定的x"]);
  const confirm = draw(baseState({ modal: { kind: "confirm", title: "Stop recording?" } }), 100, 24);
  confirm.app.press("y");
  assert.deepEqual(confirm.calls.at(-1), ["modalDone", true]);
  confirm.app.press("n");
  assert.deepEqual(confirm.calls.at(-1), ["modalDone", null]);
  const yes = confirm.app.find("[ Yes ]");
  confirm.app.click(yes.x + 2, yes.y);
  assert.deepEqual(confirm.calls.at(-1), ["modalDone", true]);
  const before = confirm.calls.length;
  const footer = confirm.app.find("x stop");
  confirm.app.click(footer.x, footer.y);
  assert.equal(confirm.calls.length, before, "only the dialog is clickable while it's open");
  const pick = draw(baseState({ modal: { kind: "pick", title: "Pick", options: [{ label: "A", value: "a" }, { label: "B", hint: "the second", value: "b" }], selected: 0 } }), 100, 24);
  assert.match(pick.text, /B {2}the second/);
  pick.app.press("down");
  assert.deepEqual(pick.calls.at(-1), ["modalHighlight", 1]);
  const b = pick.app.find("B  the second");
  pick.app.click(b.x, b.y);
  assert.deepEqual(pick.calls.at(-1), ["modalDone", "b"]);
});

test("untrusted text can't inject terminal escapes", () => {
  assert.equal(sanitize("ok\x1b]52;c;ZXZpbA==\x07 \x1b[31mred\x1b[0m\x07"), "ok red");
  const lines = [{ n: 1, at: "2026-12-05T10:00:00Z", text: "hi \x1b]8;;http://evil\x1b\\link\x1b]8;;\x1b\\" }];
  const posts = [{ n: 1, at: "2026-12-05T10:01:00Z", from: "x\x1b[2J", section: "note", text: "\x1b]52;c;ZXZpbA==\x07boom" }];
  const { text } = draw(baseState({ lines, posts, draft: "" }), 100, 20);
  assert.doesNotMatch(text, /\x1b/);
  assert.match(text, /hi link/);
  assert.match(text, /boom/);
});

test("level meter and CJK-aware wrapping", () => {
  assert.equal(levelRatio(null), 0);
  assert.equal(levelRatio(-80), 0);
  assert.equal(levelRatio(0), 1);
  assert.deepEqual(wrap("大家好，今天我们讨论 pricing 和定价。", 10), ["大家好，今", "天我们讨论", "pricing 和", "定价。"]);
  assert.deepEqual(wrap("👩‍💻👩‍💻👩‍💻", 4), ["👩‍💻👩‍💻", "👩‍💻"]);
  assert.deepEqual(wrap("a\n\nb", 10), ["a", "", "b"]);
  assert.ok(wrap("日本語のテキストを折り返します。カタカナもテスト。", 8).every((line) => !line.startsWith("。")), "closing punctuation never starts a line");
  assert.deepEqual(wrap("안녕하세요 여러분 오늘은", 10), ["안녕하세요", "여러분", "오늘은"], "Korean breaks at spaces");
  assert.deepEqual(wrap("", 10), [""]);
});

test("the recordings list shows each session and the selection", () => {
  const sessions = [
    { id: "2026-12-05-1400", startedAt: "2026-12-05T14:00:00Z", durationMs: 125_000, lines: 12, posts: 2, title: "Weekly sync", preview: "", recording: true },
    { id: "2026-12-04-0900", startedAt: "2026-12-04T09:00:00Z", durationMs: 3_725_000, lines: 340, posts: 0, title: "", preview: "Good morning everyone." },
  ];
  for (const [w, h] of [[120, 20], [60, 12], [30, 8]]) {
    const { lines } = draw({ view: "library", library: { sessions, selected: 1 }, recording: { id: "2026-12-05-1400", elapsedMs: 125_000 } }, w, h);
    assert.equal(lines.length, h);
    for (const line of lines) assert.ok(widthOf(line) <= w);
  }
  const { text, app, calls } = draw({ view: "library", library: { sessions, selected: 1 }, recording: null }, 120, 20);
  assert.match(text, /Recordings/);
  assert.match(text, /● .*02:05 .*12 lines ✦2 .*Weekly sync/);
  assert.match(text, /1:02:05 .*340 lines .*Good morning everyone\./);
  assert.match(text, /n new recording/);
  app.press("up");
  assert.deepEqual(calls.at(-1), ["highlightSession", "2026-12-05-1400"]);
  app.press("enter");
  assert.deepEqual(calls.at(-1), ["openSession", "2026-12-04-0900"], "the list is controlled: hark moves the selection");
  const row = app.find("Weekly sync");
  app.click(row.x, row.y);
  assert.deepEqual(calls.slice(-2).map((c) => c[0]), ["highlightSession", "openSession"]);
  const empty = draw({ view: "library", library: { sessions: [], selected: 0 } }, 100, 12).text;
  assert.match(empty, /No recordings yet/);
});

test("a finished session shows its length, continue dividers and its own keys", () => {
  const lines = [
    { n: 1, at: "2026-12-05T10:00:00Z", text: "Before the break." },
    { n: 2, at: "2026-12-05T11:00:05Z", text: "After the break." },
  ];
  const runs = [
    { startedAt: "2026-12-05T10:00:00Z", endedAt: "2026-12-05T10:30:00Z" },
    { startedAt: "2026-12-05T11:00:00Z", endedAt: "2026-12-05T11:10:00Z" },
  ];
  const { text } = draw(baseState({ phase: "ended", durationMs: 40 * 60_000, lines, runs, segments: segmentLines(lines), draft: "" }), 150, 20);
  assert.match(text, /■ 40:00/);
  assert.match(text, /Before the break\.[^\n]*\n[^\n]*\n[^\n]*── 2 · \d\d:\d\d · continued[^\n]*\n[^\n]*After the break\./);
  assert.match(text, /c continue recording/);
  assert.doesNotMatch(text, /space pause/);
  const live = draw(baseState({ elapsedMs: 125_000 }), 120, 20).text;
  assert.match(live, /● REC 02:05/);
  assert.match(live, /x stop/);
});

test("the draft's final words are plain, the words still to change are dim, across a wrap", () => {
  const draft = "Revenue grew twelve percent over the quarter and we expect more";
  const final = "Revenue grew twelve percent over the quarter".length;
  const { app } = draw(baseState({ draft, draftFinal: final }), 40, 24);
  const line = app.cell(app.find("Good morning").x, app.find("Good morning").y);
  const firm = (word) => app.cell(app.find(word).x, app.find(word).y);
  // Final words, also on the row the draft wraps to, read like a transcript line.
  assert.equal(firm("Revenue").fg, line.fg);
  assert.equal(firm("quarter").fg, line.fg);
  assert.notEqual(firm("expect").fg, line.fg);
  // An engine that doesn't tell: all of it is the draft.
  const { app: all } = draw(baseState({ draft }), 40, 24);
  assert.notEqual(all.cell(all.find("Revenue").x, all.find("Revenue").y).fg, line.fg);
});

test("transcript lines have a blank row between them", () => {
  const rows = draw(baseState({ draft: "" }), 120, 20).lines;
  const first = rows.findIndex((r) => /Good morning everyone\./.test(r));
  assert.match(rows[first + 1], /^ +│/);
  assert.match(rows[first + 2], /大家好/);
});

test("segments: rules in the transcript, notes grouped under them, the selection pinned", () => {
  const at = (s) => new Date(Date.parse("2026-12-05T10:00:00Z") + s * 1000).toISOString();
  const lines = Array.from({ length: 40 }, (_, i) => ({ n: i + 1, at: at(i * 10), startMs: i * 10_000, endMs: i * 10_000 + 8000, text: `line ${i + 1}` }));
  const segments = segmentLines(lines);
  assert.ok(segments.length >= 3);
  const posts = [
    { n: 1, at: at(130), from: "claude", section: "recap", segment: 1, text: "- Opening remarks" },
    { n: 2, at: at(140), from: "claude", section: "overview", text: "- The meeting so far" },
    { n: 3, at: at(150), from: "you", section: "answer", segment: 1, title: "Q: who?", text: "Dana." },
    { n: 4, at: at(160), from: "claude", section: "summary", text: "Whole meeting." },
  ];
  const state = baseState({ lines, draft: "", segments, posts, selectedSegment: 1, pinSegment: true, notes: { configured: true, enabled: true, state: "working", job: "segment 3" } });
  const { text } = draw(state, 140, 40);
  assert.match(text, /▶─ 1 · \d\d:\d\d/);
  assert.match(text, /line 1\b/);
  assert.doesNotMatch(text, /The meeting so far/, "an old session's overview isn't shown");
  assert.match(text, /▶ Segment 1/);
  assert.match(text, /• Opening remarks/);
  assert.match(text, /Q: who\? · you/);
  assert.match(text, /notes ⋯ segment 3/);
  assert.match(text, /segment 1 · esc back to live/);
  const failed = draw(baseState({ notes: { configured: true, enabled: true, state: "error", error: "segment 2: claude exited with code 1" } }), 120, 20).text;
  assert.match(failed, /✕ notes: segment 2: claude exited/);
});

test("clicks: footer keys and segments, not the notes title", () => {
  const at = (s) => new Date(Date.parse("2026-12-05T10:00:00Z") + s * 1000).toISOString();
  const lines = [{ n: 1, at: at(0), text: "one" }, { n: 2, at: at(60), text: "two" }];
  const segments = segmentLines(lines);
  const posts = [{ n: 1, at: at(70), from: "claude", section: "recap", segment: 2, text: "- two" }];
  const { app, calls } = draw(baseState({ lines, segments, posts, draft: "", notes: { configured: true, enabled: false } }), 120, 20);
  const click = (needle, dx = 0) => {
    const at = app.find(needle);
    assert.ok(at, `${needle} is on screen`);
    app.click(at.x + dx, at.y);
    return calls.at(-1);
  };
  assert.deepEqual(click("m notes"), ["press", "m"]);
  assert.deepEqual(click("space pause"), ["press", "space"]);
  assert.deepEqual(click("? more"), ["press", "?"]);
  assert.deepEqual(click("[ ] segment", 2), ["press", "]"]);
  assert.deepEqual(click(":01:00 two"), ["pressSegment", 2]);
  assert.deepEqual(click("Segment 2"), ["pressSegment", 2]);
  // The notes panel's title only shows the notes' state; m (or the footer's key) turns them on.
  const before = calls.length;
  click("notes off");
  assert.equal(calls.length, before);
});

test("the Notes dialog is fields like New recording's, and says how the check went", () => {
  const modal = {
    kind: "notes",
    title: "Automatic notes",
    agents: [{ value: "claude", label: "Claude Code" }, { value: "pi", label: "Pi" }],
    agent: "claude",
    models: { claude: [{ value: "haiku", label: "haiku" }, { value: "sonnet", label: "sonnet" }] },
    model: "haiku",
    other: "",
    effort: "low",
    language: "Simplified Chinese",
    languages: [{ value: "English", label: "English" }, { value: "Simplified Chinese", label: "简体中文" }],
    auto: true,
    result: { ok: false, text: "✕ Claude Code · haiku: Not logged in" },
  };
  const { text, app, calls } = draw(baseState({ modal }), 100, 30);
  assert.match(text, /Written by: Claude Code/);
  assert.match(text, /Model: haiku/);
  assert.match(text, /Thinking: low/);
  assert.match(text, /Notes in: 简体中文/);
  assert.match(text, /━━● Take notes in every recording/);
  assert.match(text, /Not logged in/);
  assert.doesNotMatch(text, /Pi/, "the other agents stay in the closed list");
  // The model list ends with Other…, which asks for a name.
  const open = draw(baseState({ modal: { ...modal, modelOpen: true } }), 100, 30).text;
  assert.match(open, /sonnet[\s\S]*Other…/);
  assert.match(draw(baseState({ modal: { ...modal, model: "\u0000other" } }), 100, 30).text, /--model takes it/);
  // Still loading the models: the field waits.
  assert.match(draw(baseState({ modal: { ...modal, models: { claude: null }, result: null } }), 100, 30).text, /Asking for its models/);
  app.press("escape");
  assert.deepEqual(calls.at(-1), ["modalDone", null]);
  assert.match(draw(baseState({ notes: { configured: false } }), 100, 30).text, /set up notes · m/);
});
