import assert from "node:assert/strict";
import test from "node:test";
import { levelMeter, markdownRows, renderScreen } from "../src/render.js";
import { segmentLines } from "../src/segments.js";
import { PLAIN, cells, sanitize, strip } from "../src/text.js";

function baseState(overrides = {}) {
  const at = (s) => new Date(Date.parse("2026-12-05T10:00:00Z") + s * 1000).toISOString();
  return {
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
    pending: [],
    follow: true,
    scroll: 0,
    postFollow: true,
    postScroll: 0,
    focus: "transcript",
    notice: "",
    error: "",
    modal: null,
    agentTarget: "",
    ...overrides,
  };
}

for (const [w, h] of [[140, 40], [100, 30], [80, 24], [50, 16], [30, 10]]) {
  test(`renders a full screen at ${w}x${h} without overflowing`, () => {
    const { lines } = renderScreen(baseState(), w, h, PLAIN);
    assert.equal(lines.length, h);
    for (const line of lines) assert.ok(cells(line) <= w, `line too wide (${cells(line)} > ${w}): ${strip(line)}`);
  });
}

test("shows recording time, transcript, draft and the agent hint", () => {
  const text = renderScreen(baseState(), 120, 30, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /● REC 01:05/);
  assert.match(text, /Good morning everyone\./);
  assert.match(text, /大家好/);
  assert.match(text, /…\s+Revenue grew/);
  assert.match(text, /Nothing from your agent yet/);
});

test("follow mode shows the newest lines; scrolling shows older ones", () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ n: i + 1, at: new Date(Date.UTC(2026, 11, 5, 10, 0, i)).toISOString(), text: `line ${i + 1}` }));
  const follow = renderScreen(baseState({ lines, draft: "" }), 120, 20, PLAIN);
  const followText = follow.lines.map(strip).join("\n");
  assert.match(followText, /line 60/);
  assert.doesNotMatch(followText, /line 1\b/);
  const top = renderScreen(baseState({ lines, draft: "", follow: false, scroll: 0 }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(top, /line 1\b/);
  assert.match(top, /G latest/);
});

test("agent posts render with a title and light Markdown; pending jobs show", () => {
  const posts = [{ n: 1, at: "2026-12-05T10:01:00Z", from: "claude", section: "summary", title: "", text: "## Key points\n- Revenue **+12%**\n- Ship `hark` next week" }];
  const pending = [{ title: "Answer", via: "rex", agent: "claude" }];
  const text = renderScreen(baseState({ posts, pending }), 120, 30, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /Summary · claude/);
  assert.match(text, /Key points/);
  assert.match(text, /• Revenue \+12%/);
  assert.doesNotMatch(text, /\*\*/);
  assert.match(text, /⋯ Answer: waiting for claude/);
});

test("phases have their own badges and empty-state guidance", () => {
  const starting = renderScreen(baseState({ phase: "starting", lines: [], draft: "" }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(starting, /waiting for macOS/);
  assert.match(starting, /allow it/);
  const downloading = renderScreen(baseState({ phase: "downloading", downloadPercent: 42, lines: [], draft: "" }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(downloading, /downloading speech model 42%/);
  const error = renderScreen(baseState({ phase: "error", error: "macOS denied system audio recording." }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(error, /✕ error/);
  assert.match(error, /macOS denied/);
});

test("modals draw over the screen", () => {
  const modal = { kind: "input", title: "Ask your agent about the meeting", value: "定价怎么定的", placeholder: "" };
  const text = renderScreen(baseState({ modal }), 100, 24, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /Ask your agent about the meeting/);
  assert.match(text, /定价怎么定的▏/);
});

test("untrusted text can't inject terminal escapes", () => {
  assert.equal(sanitize("ok\x1b]52;c;ZXZpbA==\x07 \x1b[31mred\x1b[0m\x07"), "ok red");
  const lines = [{ n: 1, at: "2026-12-05T10:00:00Z", text: "hi \x1b]8;;http://evil\x1b\\link\x1b]8;;\x1b\\" }];
  const out = renderScreen(baseState({ lines, draft: "" }), 100, 20, PLAIN).lines.join("\n");
  assert.doesNotMatch(out, /\x1b\]/);
});

test("level meter and markdown helpers", () => {
  assert.equal(levelMeter(null, 4), "    ");
  assert.equal(levelMeter(-80, 4), "    ");
  assert.equal(levelMeter(0, 4), "████");
  assert.deepEqual(markdownRows("1. first\n2. second", 40, PLAIN), ["1. first", "2. second"]);
});

test("the recordings list shows each session and the selection", () => {
  const sessions = [
    { id: "2026-12-05-1400", startedAt: "2026-12-05T14:00:00Z", durationMs: 125_000, lines: 12, posts: 2, title: "Weekly sync", preview: "", recording: true },
    { id: "2026-12-04-0900", startedAt: "2026-12-04T09:00:00Z", durationMs: 3_725_000, lines: 340, posts: 0, title: "", preview: "Good morning everyone." },
  ];
  for (const [w, h] of [[120, 20], [60, 12], [30, 8]]) {
    const { lines } = renderScreen({ view: "library", library: { sessions, selected: 1 }, recording: { id: "2026-12-05-1400", elapsedMs: 125_000 } }, w, h, PLAIN);
    assert.equal(lines.length, h);
    for (const line of lines) assert.ok(cells(line) <= w);
  }
  const text = renderScreen({ view: "library", library: { sessions, selected: 1 }, recording: null }, 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /Recordings/);
  assert.match(text, /● .*02:05 .*12 lines ✦2 .*Weekly sync/);
  assert.match(text, /1:02:05 .*340 lines .*Good morning everyone\./);
  assert.match(text, /n new recording/);
  const empty = renderScreen({ view: "library", library: { sessions: [], selected: 0 } }, 100, 12, PLAIN).lines.map(strip).join("\n");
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
  const text = renderScreen(baseState({ phase: "ended", durationMs: 40 * 60_000, lines, runs, segments: segmentLines(lines), draft: "" }), 150, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /■ 40:00/);
  assert.match(text, /Before the break\.[^\n]*\n[^\n]*\n[^\n]*── 2 · \d\d:\d\d · continued[^\n]*\n[^\n]*After the break\./);
  assert.match(text, /c continue recording/);
  assert.doesNotMatch(text, /space pause/);
  const live = renderScreen(baseState({ elapsedMs: 125_000 }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(live, /● REC 02:05/);
  assert.match(live, /x stop/);
});

test("transcript lines have a blank row between them", () => {
  const rows = renderScreen(baseState({ draft: "" }), 120, 20, PLAIN).lines.map(strip);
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
  const pending = [{ title: "Translation, segment 2", segment: 2, via: "rex", agent: "claude" }];
  const state = baseState({ lines, draft: "", segments, posts, pending, selectedSegment: 1, pinSegment: true, notes: { configured: true, enabled: true, state: "working", job: "segment 3" } });
  const text = renderScreen(state, 140, 40, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /▶─ 1 · \d\d:\d\d/);
  assert.match(text, /line 1\b/);
  assert.match(text, /So far · claude/);
  assert.match(text, /▶ Segment 1/);
  assert.match(text, /• Opening remarks/);
  assert.match(text, /Q: who\? · you/);
  assert.match(text, /Segment 2[\s\S]*⋯ Translation, segment 2: waiting for claude/);
  assert.match(text, /notes ⋯ segment 3/);
  assert.match(text, /segment 1 · esc back to live/);
  const failed = renderScreen(baseState({ notes: { configured: true, enabled: true, state: "error", error: "segment 2: claude exited with code 1" } }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(failed, /✕ notes: segment 2: claude exited/);
});

test("clicks: footer buttons, segments, recordings and dialog buttons", () => {
  const at = (s) => new Date(Date.parse("2026-12-05T10:00:00Z") + s * 1000).toISOString();
  const lines = [{ n: 1, at: at(0), text: "one" }, { n: 2, at: at(60), text: "two" }];
  const segments = segmentLines(lines);
  const posts = [{ n: 1, at: at(70), from: "claude", section: "recap", segment: 2, text: "- two" }];
  const res = renderScreen(baseState({ lines, segments, posts, draft: "" }), 120, 20, PLAIN);
  const text = res.lines.map(strip);
  const footer = text.at(-1);
  const hitAt = (x, y) => [...res.hits].reverse().find((h) => h.y === y && x >= h.x0 && x < h.x1);
  assert.deepEqual(hitAt(footer.indexOf("a ask"), 19).key, { name: "text", text: "a" });
  assert.deepEqual(hitAt(footer.indexOf("space"), 19).key, { name: "text", text: " " });
  assert.deepEqual(hitAt(footer.indexOf("? more"), 19).key, { name: "text", text: "?" });
  const lineTwo = text.findIndex((r) => /\d\d:\d\d:\d\d two/.test(r));
  assert.equal(hitAt(5, lineTwo).segment, 2);
  const card = text.findIndex((r) => r.includes("Segment 2"));
  assert.equal(hitAt(100, card).segment, 2);

  const lib = renderScreen({ view: "library", library: { sessions: [{ id: "a", lines: 1, posts: 0 }, { id: "b", lines: 2, posts: 0 }], selected: 0 } }, 80, 12, PLAIN);
  assert.equal([...lib.hits].find((h) => h.y === 3).session, 1);

  const modal = renderScreen(baseState({ modal: { kind: "confirm", title: "Stop recording?" } }), 100, 24, PLAIN);
  const row = modal.lines.map(strip).findIndex((r) => r.includes("[ Yes ]"));
  const yes = modal.hits.find((h) => h.y === row && h.key?.name === "enter");
  const no = modal.hits.find((h) => h.y === row && h.key?.name === "escape");
  assert.ok(yes && no && yes.x1 <= no.x0);
  assert.ok(modal.hits.every((h) => h.y === row), "only the dialog is clickable while it's open");
  const pick = renderScreen(baseState({ modal: { kind: "pick", title: "Pick", options: [{ label: "A" }, { label: "B" }], selected: 0 } }), 100, 24, PLAIN);
  assert.deepEqual(pick.hits.filter((h) => h.option != null).map((h) => h.option), [0, 1]);
});
