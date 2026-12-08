import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { engineItems, listLocales, resolveEngine, startCapture } from "../src/capture.js";
import { cohereLanguage, cohereSettings, createCohereTranscriber, tidyText, transcribeClip } from "../src/engines/cohere.js";
import { Segmenter, wavFile } from "../src/engines/segmenter.js";

const rate = 16000;
const tone = (ms, amp = 8000) => Int16Array.from({ length: (rate * ms) / 1000 }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / rate)));
const quiet = (ms) => new Int16Array((rate * ms) / 1000);
const join = (...parts) => {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
};

test("the segmenter cuts at pauses and keeps time", () => {
  const seg = new Segmenter();
  const out = [...seg.push(join(quiet(1000), tone(1200), quiet(800), tone(600), quiet(700))), ...seg.flush()];
  assert.equal(out.length, 2);
  // Pre-roll before speech, a short tail after it.
  assert.ok(out[0].startMs >= 600 && out[0].startMs <= 1000, `start ${out[0].startMs}`);
  assert.ok(out[0].endMs >= 2200 && out[0].endMs <= 2500, `end ${out[0].endMs}`);
  assert.ok(out[1].startMs >= 2700 && out[1].startMs < 3000, `start ${out[1].startMs}`);
  assert.equal(out[0].pcm.length, ((out[0].endMs - out[0].startMs) * rate) / 1000);
});

test("the segmenter drops blips and cuts long speech at its quietest point", () => {
  const blips = new Segmenter();
  assert.deepEqual([...blips.push(join(quiet(500), tone(80), quiet(1000))), ...blips.flush()], []);

  const long = new Segmenter({ maxSegmentMs: 4000 });
  // 10 s of speech with brief dips (too short to end an utterance).
  const parts = [quiet(300)];
  for (let i = 0; i < 10; i++) parts.push(tone(900), tone(100, 300));
  const out = [...long.push(join(...parts)), ...long.flush()];
  assert.ok(out.length >= 3, `got ${out.length} segments`);
  for (const s of out) assert.ok(s.endMs - s.startMs <= 4000);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].startMs, out[i - 1].endMs);
});

test("the segmenter accepts chunks of any size", () => {
  const audio = join(quiet(500), tone(1000), quiet(800));
  const whole = new Segmenter().push(audio);
  const seg = new Segmenter();
  const pieces = [];
  for (let i = 0; i < audio.length; i += 333) pieces.push(...seg.push(audio.subarray(i, i + 333)));
  assert.deepEqual(pieces.map((s) => [s.startMs, s.endMs]), whole.map((s) => [s.startMs, s.endMs]));
});

test("wavFile writes a 16 kHz mono header", () => {
  const wav = wavFile(new Int16Array([1, -1, 2]));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 6);
  assert.equal(wav.length, 50);
});

test("locales map to Cohere's language codes", () => {
  assert.equal(cohereLanguage("zh-CN"), "zh");
  assert.equal(cohereLanguage("en-US"), "en");
  assert.equal(cohereLanguage("sv-SE"), "auto");
  assert.equal(cohereLanguage("zh-CN", "auto"), "auto");
});

test("CJK text gets full-width punctuation, Latin text keeps its own", () => {
  assert.equal(tidyText("深圳啊,或者是上海这种城市会有更多opportunity。"), "深圳啊，或者是上海这种城市会有更多opportunity。");
  assert.equal(tidyText("所以我的parents,我的妈妈是chemistry老师."), "所以我的parents,我的妈妈是chemistry老师。");
  assert.equal(tidyText(" Hello, world. "), "Hello, world.");
});

test("settings come from the environment before the config", () => {
  const s = cohereSettings({ cohere: { model: "m-config", requestsPerMinute: 5 } }, { COHERE_API_KEY: "k", HARK_COHERE_MODEL: "m-env" });
  assert.equal(s.model, "m-env");
  assert.equal(s.apiKey, "k");
  assert.equal(s.requestsPerMinute, 5);
  assert.equal(s.url, "https://api.cohere.com/v2/audio/transcriptions");
});

test("engines resolve from the flag, then HARK_ENGINE, then the config", () => {
  assert.equal(resolveEngine(null, {}, {}), "apple");
  assert.equal(resolveEngine(null, { engine: "cohere" }, {}), "cohere");
  assert.equal(resolveEngine(null, { engine: "cohere" }, { HARK_ENGINE: "apple" }), "apple");
  assert.equal(resolveEngine("Cohere", {}, {}), "cohere");
  assert.equal(resolveEngine("cohere-nano", {}, {}), "cohere-nano");
  assert.throws(() => resolveEngine("whisper", {}, {}), /unknown engine/);
});

test("the speech model menu says when Cohere needs a key", () => {
  assert.deepEqual(engineItems({}, {}).map((e) => e.label), ["Apple (on this Mac)", "Cohere Transcribe 2 (needs COHERE_API_KEY)", "Cohere Transcribe 2 Nano (needs COHERE_API_KEY)"]);
  assert.equal(engineItems({}, { COHERE_API_KEY: "k" })[2].label, "Cohere Transcribe 2 Nano");
  // A server of your own needs no key.
  assert.equal(engineItems({ cohere: { url: "http://localhost:8000/v1/audio/transcriptions" } }, {})[1].label, "Cohere Transcribe 2");
});

test("the Cohere engine lists the languages Cohere knows", async () => {
  const { supported } = await listLocales({ engine: "cohere" });
  assert.ok(supported.includes("zh-CN") && supported.includes("en-US"));
  assert.equal(supported.length, 14);
});

function fakeFetch(answers, calls = []) {
  return async (url, init) => {
    const form = init.body;
    calls.push({ url, auth: init.headers.Authorization, model: form.get("model"), language: form.get("language"), bytes: (await form.get("file").arrayBuffer()).byteLength });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "number") return new Response(JSON.stringify({ message: "nope" }), { status: next });
    return new Response(JSON.stringify({ text: next }), { status: 200 });
  };
}

test("transcribeClip posts the multipart request Cohere documents", async () => {
  const calls = [];
  const text = await transcribeClip(wavFile(tone(500)), { url: "https://x/v2/audio/transcriptions", apiKey: "k", model: "cohere-transcribe-2.0", language: "zh", fetchImpl: fakeFetch(["你好,世界"], calls) });
  assert.equal(text, "你好，世界");
  assert.deepEqual({ ...calls[0], bytes: undefined }, { url: "https://x/v2/audio/transcriptions", auth: "Bearer k", model: "cohere-transcribe-2.0", language: "zh", bytes: undefined });
  assert.equal(calls[0].bytes, 44 + 16000);
});

const settings = (over = {}) => ({ ...cohereSettings({}, {}), apiKey: "k", requestsPerMinute: 0, ...over });
const noSleep = async () => {};

test("each utterance becomes a final line, in order, with its audio times", async () => {
  const calls = [];
  const t = createCohereTranscriber({ locale: "zh-CN", settings: settings(), fetchImpl: fakeFetch(["第一句。", "第二句。"], calls), sleepImpl: noSleep });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  const audio = join(quiet(500), tone(1000), quiet(1000), tone(1000), quiet(200));
  t.push(Buffer.from(audio.buffer));
  const stats = await t.end();
  const finals = events.filter((e) => e.type === "final");
  assert.deepEqual(finals.map((e) => e.text), ["第一句。", "第二句。"]);
  assert.ok(finals[0].endMs <= finals[1].startMs);
  assert.equal(calls[0].language, "zh");
  assert.equal(stats.segments, 2);
  // A placeholder draft while words are on their way, cleared at the end.
  assert.ok(events.some((e) => e.type === "draft" && e.text === "…"));
  assert.equal(events.filter((e) => e.type === "draft").at(-1).text, "");
});

test("rate limits and server errors are retried; a failed clip leaves a marked line", async () => {
  const t = createCohereTranscriber({ locale: "en-US", settings: settings(), fetchImpl: fakeFetch([429, "ok then", 500, 500, 500, 500]), sleepImpl: noSleep });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  t.push(Buffer.from(join(tone(800), quiet(800)).buffer));
  t.push(Buffer.from(join(tone(800), quiet(800)).buffer));
  await t.end();
  const finals = events.filter((e) => e.type === "final");
  assert.equal(finals[0].text, "ok then");
  assert.match(finals[1].text, /couldn't transcribe.*HTTP 500/);
  assert.equal(finals[1].failed, true);
});

test("a rejected key stops the engine with an error", async () => {
  const t = createCohereTranscriber({ locale: "en-US", settings: settings(), fetchImpl: fakeFetch([401]), sleepImpl: noSleep });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  t.push(Buffer.from(join(tone(800), quiet(800), tone(800), quiet(800)).buffer));
  await t.end();
  assert.equal(events.filter((e) => e.type === "error")[0].code, "cohere_auth");
});

test("startCapture with the Cohere engine reads audio from the helper's fd 3", async () => {
  const binary = fileURLToPath(new URL("./fixtures/fake-raw-capture.mjs", import.meta.url));
  const calls = [];
  const cap = startCapture({ engine: "cohere", locale: "zh-CN", binary, env: { ...process.env, COHERE_API_KEY: "k", HARK_COHERE_RPM: "0" }, fetchImpl: fakeFetch(["一。", "二。"], calls) });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 0);
  assert.deepEqual(events.filter((e) => e.type === "final").map((e) => e.text), ["一。", "二。"]);
  const listening = events.find((e) => e.state === "listening");
  assert.equal(listening.engine, "cohere");
  assert.equal(listening.language, "zh");
  // "stopped" comes after the last line, not when the audio ends.
  assert.equal(events.at(-1).state, "stopped");
});

test("the Cohere engine without a key says how to set one", async () => {
  const cap = startCapture({ engine: "cohere", binary: "/bin/true", env: {} });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  assert.equal(await new Promise((resolve) => cap.emitter.on("exit", resolve)), 1);
  assert.equal(events[0].code, "cohere_no_key");
});
