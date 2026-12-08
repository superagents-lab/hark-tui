import assert from "node:assert/strict";
import test from "node:test";
import { endsSentence, isClosed, LEGACY_SEGMENT_RULES, rulesFor, segmentInfo, segmentLines, SEGMENT_RULES } from "../src/segments.js";

const t0 = Date.parse("2026-12-05T10:00:00Z");
// A line every `step` seconds lasting `len` seconds, as the capture helper reports them. Each ends a
// sentence unless `ended` says which don't.
function speech(count, { step = 6, len = 5, from = 0, n = 1, ended = () => true } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    n: n + i,
    at: new Date(t0 + (from + i * step) * 1000).toISOString(),
    startMs: (from + i * step) * 1000,
    endMs: (from + i * step + len) * 1000,
    text: ended(n + i) ? `line ${n + i}.` : `line ${n + i}, and`,
  }));
}

test("continuous talk is cut at the next sentence after two minutes", () => {
  const segs = segmentLines(speech(60, { step: 5, len: 4.8 })); // 0.2 s between sentences: no real pause
  assert.equal(segs[0].startN, 1);
  assert.equal(segs[0].lines.length, 24); // the line at 120 s starts segment 2
  assert.equal(segs[1].startN, 25);
  assert.equal(segs.length, 3);
});

test("past two minutes, the cut waits for a line that ends a sentence", () => {
  // Lines 25 to 27 run on (a line cut mid-sentence), so segment 2 starts after line 27 ends one.
  const segs = segmentLines(speech(60, { step: 5, len: 4.8, ended: (n) => n < 24 || n > 26 }));
  assert.equal(segs[0].lines.length, 27);
  assert.equal(segs[1].startN, 28);
  // The legacy rules cut at the line at 120 s, sentence or not.
  assert.equal(segmentLines(speech(60, { step: 5, len: 4.8, ended: (n) => n < 24 || n > 26 }), LEGACY_SEGMENT_RULES)[1].startN, 25);
});

test("past three minutes, a segment is cut even mid-sentence", () => {
  const segs = segmentLines(speech(60, { step: 5, len: 4.8, ended: () => false }));
  assert.equal(segs[0].lines.length, 36); // the line at 180 s starts segment 2
  assert.equal(segs[1].startN, 37);
});

test("a line ends a sentence at a full stop, question or exclamation mark, in any script", () => {
  for (const text of ["Done.", "Really?", "好的。", "是吗？", "他说“走吧。”", "(yes!)", "So…"]) assert.ok(endsSentence({ text }), text);
  for (const text of ["and then", "我们的", "the U.S", ""]) assert.ok(!endsSentence({ text }), text);
});

test("sessions keep the rules they were recorded with", () => {
  assert.equal(rulesFor({ segmentation: 2 }), SEGMENT_RULES);
  assert.equal(rulesFor({}), LEGACY_SEGMENT_RULES);
  assert.equal(rulesFor(undefined), LEGACY_SEGMENT_RULES);
});

test("a pause after a minute ends a segment; before a minute it doesn't", () => {
  const early = segmentLines([...speech(5, { step: 6, len: 5 }), ...speech(3, { from: 33, n: 6 })]); // 3 s pause at 30 s
  assert.equal(early.length, 1);
  const later = segmentLines([...speech(12, { step: 6, len: 5 }), ...speech(3, { from: 75, n: 13 })]); // 3 s pause at 72 s
  assert.equal(later.length, 2);
  assert.equal(later[1].startN, 13);
});

test("a long silence or a continued recording always starts a segment", () => {
  const segs = segmentLines([...speech(3), ...speech(2, { from: 60, n: 4 })]); // 40 s silence
  assert.deepEqual(segs.map((s) => [s.id, s.startN, s.endN]), [[1, 1, 3], [2, 4, 5]]);
});

test("earlier segments never change as lines are added", () => {
  const all = speech(80, { step: 4, len: 3.5 });
  const before = segmentLines(all.slice(0, 50)).slice(0, -1);
  const after = segmentLines(all).slice(0, before.length);
  assert.deepEqual(after.map((s) => [s.startN, s.endN]), before.map((s) => [s.startN, s.endN]));
});

test("only the newest segment of a live recording can be open, until a long silence", () => {
  const segs = segmentLines(speech(30, { step: 5 }));
  const last = segs.at(-1);
  const lastEnd = last.endAt;
  assert.equal(isClosed(segs[0], segs, { live: true, now: lastEnd }), true);
  assert.equal(isClosed(last, segs, { live: true, now: lastEnd + 1000 }), false);
  assert.equal(isClosed(last, segs, { live: true, now: lastEnd + 31_000 }), true);
  assert.equal(isClosed(last, segs, { live: false, now: lastEnd }), true);
  assert.deepEqual(Object.keys(segmentInfo(last, segs, { live: true, now: lastEnd })), ["id", "from", "to", "lines", "startAt", "endAt", "closed"]);
  assert.deepEqual(segmentLines([]), []);
});
