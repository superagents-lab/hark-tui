import assert from "node:assert/strict";
import test from "node:test";
import { applyCaptureEvent } from "../src/recording.js";

/** A recording as startRecording leaves it, with only what the reducer reads or sets. */
const recording = (extra = {}) => ({
  id: "r1",
  phase: "preparing",
  downloadPercent: 0,
  startedAt: null,
  pausedMs: 0,
  pausedAt: null,
  levelDb: null,
  draft: "",
  draftFinal: 0,
  error: "",
  ...extra,
});

const kinds = (effects) => effects.map((e) => e.kind);

test("the phases follow the capture's status events", () => {
  assert.equal(applyCaptureEvent(recording(), { type: "status", state: "starting" }).patch.phase, "starting");
  assert.equal(applyCaptureEvent(recording(), { type: "status", state: "preparing" }).patch.phase, "preparing");

  const downloading = applyCaptureEvent(recording(), { type: "status", state: "downloading", percent: 40 });
  assert.deepEqual(downloading.patch, { phase: "downloading", downloadPercent: 40 });
  // A status with no percent leaves the last one showing.
  assert.equal(applyCaptureEvent(recording({ downloadPercent: 40 }), { type: "status", state: "downloading" }).patch.downloadPercent, 40);

  // A phase the capture reports doesn't pull a recording back out of stopping.
  assert.deepEqual(applyCaptureEvent(recording({ phase: "stopping" }), { type: "status", state: "listening" }).patch, {});
  assert.deepEqual(applyCaptureEvent(recording({ phase: "stopping" }), { type: "status", state: "starting" }).patch, {});
  // Pressing pause as it stops is still a pause: the time goes out of the recording, but the
  // phase stays stopping.
  const pausedWhileStopping = applyCaptureEvent(recording({ phase: "stopping" }), { type: "status", state: "paused" }, 7000);
  assert.deepEqual(pausedWhileStopping.patch, { pausedAt: 7000 });
  assert.deepEqual(kinds(pausedWhileStopping.effects), ["paused"]);
});

test("the first listening sets the audio clock every line is timed by, and only the first", () => {
  const first = applyCaptureEvent(recording(), { type: "status", state: "listening", startedAt: 1000, locale: "zh-CN" });
  assert.deepEqual(first.patch, { startedAt: 1000, phase: "listening", locale: "zh-CN" });
  assert.deepEqual(kinds(first.effects), ["started"]);

  // A later one (after a pause, say) keeps the clock, and the locale the helper reported.
  const later = applyCaptureEvent(recording({ startedAt: 1000, phase: "listening", locale: "zh-CN" }), {
    type: "status",
    state: "listening",
    startedAt: 9999,
  });
  assert.deepEqual(later.patch, { phase: "listening" });
  assert.deepEqual(kinds(later.effects), []);
});

test("a pause is measured from when it was seen, and resuming adds it up", () => {
  const paused = applyCaptureEvent(recording({ phase: "listening", startedAt: 0 }), { type: "status", state: "paused" }, 5000);
  assert.deepEqual(paused.patch, { pausedAt: 5000, phase: "paused" });
  assert.deepEqual(kinds(paused.effects), ["paused"]);

  // A second "paused" doesn't move the start of the pause or mark it twice.
  const again = applyCaptureEvent(recording({ phase: "paused", pausedAt: 5000 }), { type: "status", state: "paused" }, 6000);
  assert.deepEqual(again.patch, { phase: "paused" });
  assert.deepEqual(kinds(again.effects), []);

  const resumed = applyCaptureEvent(recording({ phase: "paused", pausedAt: 5000, pausedMs: 1000 }), {
    type: "status",
    state: "listening",
  }, 8000);
  assert.deepEqual(resumed.patch, { pausedMs: 4000, pausedAt: null, phase: "listening" });
  assert.deepEqual(kinds(resumed.effects), ["resumed"]);
});

test("a recording that stops takes no more phases, but its lines still arrive", () => {
  const after = applyCaptureEvent(recording({ phase: "stopping" }), { type: "status", state: "stopped", audioMs: 5000 });
  assert.deepEqual(after.patch, {});
  assert.deepEqual(after.effects, []);

  const line = applyCaptureEvent(recording({ phase: "stopping", draft: "半句" }), { type: "final", text: "一句。", startMs: 0, endMs: 900 });
  assert.deepEqual(line.patch, { draft: "", draftFinal: 0 });
  assert.deepEqual(kinds(line.effects), ["line"]);
});

test("drafts keep their final prefix, and a line clears them", () => {
  const draft = applyCaptureEvent(recording(), { type: "draft", text: "定了还在变", final: 1 });
  assert.deepEqual(draft.patch, { draft: "定了还在变", draftFinal: 1 });
  assert.deepEqual(kinds(draft.effects), ["draft"]);

  // An engine that can't tell leaves the count at zero rather than undefined.
  assert.equal(applyCaptureEvent(recording(), { type: "draft", text: "x" }).patch.draftFinal, 0);
  assert.equal(applyCaptureEvent(recording(), { type: "draft" }).patch.draft, "");
});

test("the meter, an error, and an event hark doesn't know", () => {
  assert.deepEqual(applyCaptureEvent(recording(), { type: "level", db: -32 }).patch, { levelDb: -32 });

  const failed = applyCaptureEvent(recording({ phase: "listening" }), { type: "error", message: "boom" });
  assert.deepEqual(failed.patch, { phase: "error", error: "boom" });
  // An error with nothing in it still says something.
  assert.equal(applyCaptureEvent(recording(), { type: "error" }).patch.error, "Capture failed.");

  assert.deepEqual(applyCaptureEvent(recording(), { type: "log", text: "…" }), { patch: {}, effects: [] });
  assert.deepEqual(applyCaptureEvent(recording(), null), { patch: {}, effects: [] });
});

test("the reducer leaves the recording it read alone", () => {
  const rec = recording({ phase: "paused", pausedAt: 1000, draft: "草稿" });
  const before = structuredClone(rec);
  applyCaptureEvent(rec, { type: "status", state: "listening" }, 3000);
  applyCaptureEvent(rec, { type: "final", text: "一句话。", startMs: 0, endMs: 500 });
  assert.deepEqual(rec, before);
});

test("a whole recording, event by event", () => {
  let rec = recording();
  const at = (event, now) => {
    const { patch } = applyCaptureEvent(rec, event, now);
    rec = { ...rec, ...patch };
    return rec;
  };
  at({ type: "status", state: "preparing" }, 0);
  at({ type: "status", state: "downloading", percent: 100 }, 1000);
  at({ type: "status", state: "starting" }, 2000);
  const listening = at({ type: "status", state: "listening", startedAt: 3000 }, 3000);
  assert.deepEqual([listening.phase, listening.startedAt, listening.downloadPercent], ["listening", 3000, 100]);

  at({ type: "draft", text: "第一", final: 0 }, 4000);
  at({ type: "final", text: "第一句。", startMs: 0, endMs: 800 }, 5000);
  at({ type: "status", state: "paused" }, 6000);
  at({ type: "status", state: "listening" }, 9000);
  assert.deepEqual([rec.phase, rec.pausedMs, rec.pausedAt, rec.draft], ["listening", 3000, null, ""]);

  at({ type: "status", state: "stopped", audioMs: 9000 }, 9500);
  assert.equal(rec.phase, "listening"); // the audio ending isn't the recording ending
});
