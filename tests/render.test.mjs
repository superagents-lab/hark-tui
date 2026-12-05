import assert from "node:assert/strict";
import test from "node:test";
import { levelMeter, markdownRows, renderScreen } from "../src/render.js";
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
  const segments = [
    { startedAt: "2026-12-05T10:00:00Z", endedAt: "2026-12-05T10:30:00Z" },
    { startedAt: "2026-12-05T11:00:00Z", endedAt: "2026-12-05T11:10:00Z" },
  ];
  const text = renderScreen(baseState({ phase: "ended", durationMs: 40 * 60_000, lines, segments, draft: "" }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(text, /■ 40:00/);
  assert.match(text, /Before the break\.[^\n]*\n[^\n]*continued \d\d:\d\d:\d\d[^\n]*\n[^\n]*After the break\./);
  assert.match(text, /c continue recording/);
  assert.doesNotMatch(text, /space pause/);
  const live = renderScreen(baseState({ priorMs: 60_000 }), 120, 20, PLAIN).lines.map(strip).join("\n");
  assert.match(live, /● REC 02:05/);
  assert.match(live, /x stop/);
});
