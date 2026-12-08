import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { engineItems, listLocales, resolveEngine, startCapture } from "../src/capture.js";
import { cohereLanguage, cohereSettings, createCohereTranscriber, tidyText } from "../src/engines/cohere.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { findSpeech, installSpeech, MODELS, modelDownloaded, speechDir, startWorker, workerCommand } from "../src/engines/local.js";
import { fakeRelease } from "./fixtures/speech-release.mjs";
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
  // When the words were said: the tones, without the pre-roll and tail around them.
  assert.ok(Math.abs(out[0].speechStartMs - 1000) <= 100, `speech start ${out[0].speechStartMs}`);
  assert.ok(Math.abs(out[0].speechEndMs - 2200) <= 100, `speech end ${out[0].speechEndMs}`);
  assert.ok(Math.abs(out[1].speechStartMs - 3000) <= 100, `speech start ${out[1].speechStartMs}`);
  // So the gap between the lines is the pause itself (800 ms), not less.
  assert.ok(out[1].speechStartMs - out[0].speechEndMs >= 700, "gap");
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
  // A cut mid-speech: one line's speech ends where the next one's starts.
  for (let i = 1; i < out.length; i++) assert.equal(out[i].speechStartMs, out[i - 1].speechEndMs);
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
  const s = cohereSettings({ cohere: { draftEveryMs: 500, speech: "/cfg/speech" } }, { HARK_COHERE_MODEL: "m-env" }, { model: "picked" });
  assert.equal(s.model, "m-env");
  assert.equal(s.speech, "/cfg/speech");
  assert.equal(cohereSettings({ cohere: { speech: "/cfg/speech" } }, { HARK_SPEECH: "/env/speech" }).speech, "/env/speech");
  assert.equal(s.draftEveryMs, 500);
  assert.equal(cohereSettings({}, {}, { model: "picked" }).model, "picked");
  assert.equal(cohereSettings({}, {}).draftEveryMs, 1000);
  // Fillers are left out unless asked for; a mode Cohere doesn't know falls back to that.
  assert.equal(cohereSettings({}, {}).transcriptMode, "clean");
  assert.equal(cohereSettings({ cohere: { transcriptMode: "verbatim" } }, {}).transcriptMode, "verbatim");
  assert.equal(cohereSettings({ cohere: { transcriptMode: "verbatim" } }, { HARK_COHERE_TRANSCRIPT_MODE: "clean" }).transcriptMode, "clean");
  assert.equal(cohereSettings({ cohere: { transcriptMode: "tidy" } }, {}).transcriptMode, "clean");
});

test("engines resolve from the flag, then HARK_ENGINE, then the config", () => {
  assert.equal(resolveEngine(null, {}, {}), "apple");
  assert.equal(resolveEngine(null, { engine: "cohere" }, {}), "cohere");
  assert.equal(resolveEngine(null, { engine: "cohere" }, { HARK_ENGINE: "apple" }), "apple");
  assert.equal(resolveEngine("Cohere", {}, {}), "cohere");
  assert.equal(resolveEngine("cohere-nano", {}, {}), "cohere-nano");
  assert.throws(() => resolveEngine("whisper", {}, {}), /unknown engine/);
});

/** A HARK_HOME and a speech.cpp model folder of a test's own: nothing installed or fetched. */
const emptyEnv = (extra = {}) => ({ HARK_HOME: mkdtempSync(joinPath(tmpdir(), "hark-home-")), SPEECH_MODEL_DIR: mkdtempSync(joinPath(tmpdir(), "hark-models-")), ...extra });

test("the speech model menu says when Cohere needs speech.cpp", () => {
  const env = emptyEnv();
  const labels = engineItems({}, env).map((e) => e.label);
  assert.equal(labels[0], "Apple");
  assert.match(labels[1], /needs speech\.cpp/);
  assert.equal(engineItems({}, env)[1].needsSpeech, true);
  // A speech you set, or hark's own copy once it's installed.
  assert.doesNotMatch(engineItems({ cohere: { speech: "/x/speech" } }, env)[1].label, /needs speech/);
  mkdirSync(speechDir(env), { recursive: true });
  writeFileSync(joinPath(speechDir(env), "speech"), "");
  assert.doesNotMatch(engineItems({}, env)[2].label, /needs speech/);
  assert.equal(findSpeech("", env), joinPath(env.HARK_HOME, "speech", "0.14.0", "speech"));
});

test("the worker is `speech worker <model>`, or says speech.cpp is missing", () => {
  assert.deepEqual(workerCommand("cohere-transcribe-2.0", { speech: "/x/speech" }), { cmd: "/x/speech", args: ["worker", "cohere-transcribe-2.0"] });
  assert.match(workerCommand("cohere-transcribe-2.0", { env: emptyEnv() }).problem, /need speech\.cpp.*hark speech install/);
});

const fakeSpeech = fileURLToPath(new URL("./fixtures/fake-speech.mjs", import.meta.url));

test("the worker fetches and loads once, then answers clips in order", async () => {
  const statuses = [];
  const w = startWorker({ model: "cohere-transcribe-2.0-nano", speech: fakeSpeech, env: { ...process.env, FAKE_SPEECH_FETCH: "1" }, onStatus: (e) => statuses.push(e.type === "downloading" ? `${e.percent}%` : e.type) });
  await w.ready;
  const [a, b] = await Promise.all([w.transcribe(tone(500), "zh"), w.transcribe(tone(250), "zh")]);
  assert.deepEqual([a.text, b.text], ["第1句。", "第2句。"]);
  assert.deepEqual(statuses, ["0%", "20%", "100%", "loading", "ready"]);
  w.close();
});

test("the worker sends long clips in 10 s pieces, with the language", async () => {
  const w = startWorker({ model: "m", speech: fakeSpeech, env: { ...process.env, FAKE_SPEECH_ECHO: "1" } });
  await w.ready;
  assert.equal((await w.transcribe(quiet(25_000), "zh")).text, "400000 zh");
  assert.equal((await w.transcribe(new Int16Array(0), "zh")).text, "");
  // A request the model refuses fails alone; the next one works.
  await assert.rejects(w.transcribe(tone(500), "sv"), /not "sv"/);
  assert.equal((await w.transcribe(tone(500), "auto")).text, "8000 auto");
  // Request options go with the request.
  assert.equal((await w.transcribe(tone(500), "en", { transcript_mode: "clean" })).text, "8000 en clean");
  w.close();
});

test("a worker that can't load, or speaks another protocol, says why", async () => {
  const broken = startWorker({ model: "m", speech: fakeSpeech, env: { ...process.env, FAKE_SPEECH_FAIL: "1" } });
  await assert.rejects(broken.ready, /didn't load: m: not a model file/);
  const other = startWorker({ model: "m", speech: fakeSpeech, env: { ...process.env, FAKE_SPEECH_PROTOCOL: "5" } });
  await assert.rejects(other.ready, /worker protocol 4.*speaks 5/);
  const missing = startWorker({ model: "m", speech: "/nonexistent/speech" });
  await assert.rejects(missing.ready, /Could not start the local model/);
});

/** A backend that answers from a list (an Error rejects; an object is the whole answer), after `ready`. */
function fakeBackend(answers, { ready = Promise.resolve() } = {}) {
  const calls = [];
  return {
    calls,
    ready,
    async transcribe(pcm, language, options) {
      calls.push({ samples: pcm.length, language, options });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return typeof next === "object" ? next : { text: next ?? "", stop: "complete" };
    },
  };
}
const settings = (over = {}) => ({ ...cohereSettings({}, {}), draftEveryMs: 0, reviseWindowMs: 0, ...over });

test("each utterance becomes a final line, in order, with its audio times", async () => {
  const backend = fakeBackend(["第一句。", "第二句。"]);
  const t = createCohereTranscriber({ locale: "zh-CN", settings: settings(), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  t.push(Buffer.from(join(quiet(500), tone(1000), quiet(1000), tone(1000), quiet(200)).buffer));
  const stats = await t.end();
  const finals = events.filter((e) => e.type === "final");
  assert.deepEqual(finals.map((e) => e.text), ["第一句。", "第二句。"]);
  assert.ok(finals[0].endMs <= finals[1].startMs);
  assert.equal(backend.calls[0].language, "zh");
  assert.deepEqual(backend.calls[0].options, { transcript_mode: "clean" });
  assert.equal(stats.segments, 2);
  // A placeholder draft while words are on their way, cleared at the end.
  assert.ok(events.some((e) => e.type === "draft" && e.text === "…"));
  assert.equal(events.filter((e) => e.type === "draft").at(-1).text, "");
});

test("utterances wait for the model to load, and nothing is lost meanwhile", async () => {
  let load;
  const backend = fakeBackend(["一。", "二。"], { ready: new Promise((r) => (load = r)) });
  const t = createCohereTranscriber({ locale: "en-US", settings: settings(), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  t.setStatus("Downloading the Cohere model… 40%");
  t.push(Buffer.from(join(tone(800), quiet(800), tone(800), quiet(800)).buffer));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(backend.calls.length, 0);
  assert.equal(events.filter((e) => e.type === "draft").at(-1).text, "Downloading the Cohere model… 40%");
  load();
  await t.end();
  // Both waited, so they go as one clip.
  assert.deepEqual(events.filter((e) => e.type === "final").map((e) => e.text), ["一。"]);
  assert.equal(backend.calls.length, 1);
});

test("drafts re-transcribe the utterance in progress; its line replaces them", async () => {
  let clock = 0;
  const backend = fakeBackend(["Revenue", "Revenue grew 12%", "Revenue grew 12% last quarter."]);
  const t = createCohereTranscriber({ locale: "en-US", settings: settings({ draftEveryMs: 1000 }), backend, now: () => clock });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  const push = async (pcm) => {
    t.push(Buffer.from(pcm.buffer));
    await new Promise((r) => setImmediate(r));
  };
  await push(join(quiet(300), tone(1000)));
  clock = 1000;
  await push(tone(1000));
  clock = 2000;
  await push(join(tone(200), quiet(700)));
  await t.end();
  const drafts = events.filter((e) => e.type === "draft").map((e) => e.text);
  assert.ok(drafts.includes("Revenue"), drafts.join(" | "));
  assert.ok(drafts.includes("Revenue grew 12%"), drafts.join(" | "));
  assert.deepEqual(events.filter((e) => e.type === "final").map((e) => e.text), ["Revenue grew 12% last quarter."]);
  // The drafts were made from growing prefixes of the utterance.
  assert.ok(backend.calls[0].samples < backend.calls[1].samples);
  // Once there are words, the placeholder doesn't come back over them before the line: audio
  // keeps arriving while someone talks, and each piece used to reset the draft to "…".
  const shown = events.filter((e) => e.type === "draft" || e.type === "final");
  const firstWords = shown.findIndex((e) => e.type === "draft" && e.text === "Revenue");
  const line = shown.findIndex((e) => e.type === "final");
  assert.deepEqual(shown.slice(firstWords, line).filter((e) => e.text === "…" || e.text === ""), []);
});

test("lines are transcribed again in groups, and each line gets its part of the new text", async () => {
  const backend = fakeBackend(["其实呢，贝明塔有一个，", "就是我跟 male friends。", "其实呢，badminton有一个，就是我跟male friends，"]);
  const t = createCohereTranscriber({ locale: "zh-CN", settings: settings({ reviseWindowMs: 20_000 }), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  t.push(Buffer.from(join(quiet(300), tone(1500), quiet(800), tone(1500), quiet(300)).buffer));
  const stats = await t.end();
  const finals = events.filter((e) => e.type === "final");
  assert.deepEqual(finals.map((e) => [e.id, e.revising]), [[1, true], [2, true]]);
  // The second pass heard both lines' audio as one clip.
  assert.equal(backend.calls.length, 3);
  assert.ok(backend.calls[2].samples > backend.calls[0].samples + backend.calls[1].samples - 10);
  const revise = events.find((e) => e.type === "revise");
  // Line 2 only lost a space: it stays as it was.
  assert.deepEqual(revise.lines, [{ id: 1, text: "其实呢，badminton有一个，" }]);
  assert.deepEqual(revise.settled, [1, 2]);
  assert.equal(stats.revised, 1);
  // The revision comes after both lines.
  assert.ok(events.indexOf(revise) > events.indexOf(finals[1]));
});

test("a group of one line isn't transcribed again, and a pass that loops or stops early is dropped", async () => {
  const one = fakeBackend(["Just one line."]);
  const t1 = createCohereTranscriber({ locale: "en-US", settings: settings({ reviseWindowMs: 20_000 }), backend: one });
  const e1 = [];
  t1.emitter.on("event", (e) => e1.push(e));
  await one.ready;
  t1.push(Buffer.from(join(tone(1500), quiet(800)).buffer));
  await t1.end();
  assert.equal(one.calls.length, 1);
  assert.deepEqual(e1.find((e) => e.type === "revise"), { type: "revise", lines: [], settled: [1] });

  for (const bad of ["嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯", { text: "第一句。第二句", stop: "model_limit" }]) {
    const backend = fakeBackend(["第一句。", "第二句。", bad]);
    const t = createCohereTranscriber({ locale: "zh-CN", settings: settings({ reviseWindowMs: 20_000 }), backend });
    const events = [];
    t.emitter.on("event", (e) => events.push(e));
    await backend.ready;
    t.push(Buffer.from(join(tone(1500), quiet(800)).buffer));
    await new Promise((r) => setTimeout(r, 5));
    t.push(Buffer.from(join(tone(1500), quiet(800)).buffer));
    const stats = await t.end();
    assert.deepEqual(events.find((e) => e.type === "revise"), { type: "revise", lines: [], settled: [1, 2] });
    assert.equal(stats.kept, 1);
  }
});

test("a second pass that only moves punctuation or case changes nothing", async () => {
  const backend = fakeBackend(["Right, we're short.", "As in the first days.", "right, we're short, as in the first days,"]);
  const t = createCohereTranscriber({ locale: "en-US", settings: settings({ reviseWindowMs: 20_000 }), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  t.push(Buffer.from(join(tone(1500), quiet(800)).buffer));
  await new Promise((r) => setTimeout(r, 5));
  t.push(Buffer.from(join(tone(1500), quiet(800)).buffer));
  await t.end();
  assert.deepEqual(events.find((e) => e.type === "revise"), { type: "revise", lines: [], settled: [1, 2] });
});

test("a group closes when the next line won't fit in its window, or after a quiet spell", async () => {
  const backend = fakeBackend(["a one.", "b two.", "c three.", "a one. b two.", "c three. d four.", "d four."]);
  const t = createCohereTranscriber({ locale: "en-US", settings: settings({ reviseWindowMs: 4000, reviseQuietMs: 2000 }), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  const push = async (pcm) => {
    t.push(Buffer.from(pcm.buffer));
    await new Promise((r) => setTimeout(r, 5));
  };
  // Lines 1 and 2 fit in 4 s; line 3 doesn't, so 1–2 go as a group.
  for (let i = 0; i < 3; i++) await push(join(tone(1500), quiet(700)));
  assert.deepEqual(events.filter((e) => e.type === "revise").map((e) => e.settled), [[1, 2]]);
  // Line 4, then 2.5 s of quiet: 3–4 go without waiting for more speech.
  await push(join(tone(1000), quiet(700)));
  await push(quiet(2500));
  assert.deepEqual(events.filter((e) => e.type === "revise").map((e) => e.settled), [[1, 2], [3, 4]]);
  await t.end();
});

test("a clip that fails leaves a marked line; a model that fails to load is an error", async () => {
  const backend = fakeBackend([new Error("boom"), "ok"]);
  const t = createCohereTranscriber({ locale: "en-US", settings: settings(), backend });
  const events = [];
  t.emitter.on("event", (e) => events.push(e));
  await backend.ready;
  t.push(Buffer.from(join(tone(800), quiet(800)).buffer));
  await new Promise((r) => setImmediate(r));
  t.push(Buffer.from(join(tone(800), quiet(800)).buffer));
  await t.end();
  const finals = events.filter((e) => e.type === "final");
  assert.match(finals[0].text, /couldn't transcribe.*boom/);
  assert.equal(finals[1].text, "ok");

  const broken = Promise.reject(new Error("The local model didn't load: no mlx"));
  broken.catch(() => {});
  const dead = createCohereTranscriber({ locale: "en-US", settings: settings(), backend: fakeBackend([], { ready: broken }) });
  const errors = [];
  dead.emitter.on("event", (e) => e.type === "error" && errors.push(e));
  dead.push(Buffer.from(join(tone(800), quiet(800)).buffer));
  await dead.end();
  assert.equal(errors[0].code, "local_model");
});

test("startCapture with the Cohere engine reads audio from the helper's fd 3", async () => {
  const binary = fileURLToPath(new URL("./fixtures/fake-raw-capture.mjs", import.meta.url));
  const cap = startCapture({ engine: "cohere-nano", locale: "zh-CN", binary, env: { ...process.env, HARK_SPEECH: fakeSpeech, HARK_COHERE_DRAFT_MS: "0" } });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 0);
  // Both utterances: as two lines, or as one when they arrived before the model was ready.
  const finals = events.filter((e) => e.type === "final");
  assert.match(finals[0].text, /^第1句。$/);
  assert.ok(finals.at(-1).endMs >= 3000, `ends at ${finals.at(-1).endMs}`);
  const listening = events.find((e) => e.state === "listening");
  assert.equal(listening.model, "cohere-transcribe-2.0-nano");
  assert.equal(listening.language, "zh");
  // "stopped" comes after the last line, not when the audio ends.
  assert.equal(events.at(-1).state, "stopped");
});

test("the model menu names a model's download until speech.cpp has fetched it", () => {
  const env = emptyEnv({ HARK_SPEECH: fakeSpeech });
  const labels = () => engineItems({}, env).map((e) => e.label);
  assert.deepEqual(labels(), ["Apple", "Cohere · 2.3 GB download", "Cohere Nano · 0.5 GB download"]);
  const pin = MODELS["cohere-transcribe-2.0-nano"];
  const dir = joinPath(env.SPEECH_MODEL_DIR, "sakasegawa--cohere-transcribe-2.0-nano-GGUF", pin.sha256);
  mkdirSync(dir, { recursive: true });
  writeFileSync(joinPath(dir, pin.file), "");
  assert.deepEqual(labels(), ["Apple", "Cohere · 2.3 GB download", "Cohere Nano"]);
  // A model file you name is there or not; a catalog name hark doesn't know is left to speech.cpp.
  assert.equal(modelDownloaded("/nonexistent/m.gguf", env), false);
  assert.equal(modelDownloaded("parakeet-tdt-0.6b-v3", env), true);
});

test("installSpeech downloads the release, checks it, and unpacks it into hark's folder", async () => {
  const release = await fakeRelease();
  try {
    const env = emptyEnv(release.env);
    const lines = [];
    const path = await installSpeech({ env, onLine: (line) => lines.push(line) }).done;
    assert.equal(path, joinPath(env.HARK_HOME, "speech", "0.14.0", "speech"));
    assert.ok(statSync(path).mode & 0o111, "speech is executable");
    assert.equal(findSpeech("", env), path);
    assert.ok(lines.includes("Downloading speech.cpp 0.14.0… 100%"), lines.join(" | "));
    assert.deepEqual(readdirSync(joinPath(env.HARK_HOME, "speech")), ["0.14.0"]);

    // A download that isn't the release installs nothing.
    const wrong = emptyEnv({ ...release.env, HARK_SPEECH_SHA256: "0".repeat(64) });
    await assert.rejects(installSpeech({ env: wrong }).done, /speech\.cpp didn't install: the download's SHA-256 doesn't match/);
    assert.equal(findSpeech("", wrong), null);
    assert.equal(existsSync(joinPath(wrong.HARK_HOME, "speech")), false);
  } finally {
    release.close();
  }

  // A release without the program: unpacked, refused, and cleaned up.
  const hollow = await fakeRelease({ empty: true });
  const hollowEnv = emptyEnv(hollow.env);
  await assert.rejects(installSpeech({ env: hollowEnv }).done, /has no `speech` program/);
  assert.deepEqual(readdirSync(joinPath(hollowEnv.HARK_HOME, "speech")), []);
  hollow.close();

  const gone = await fakeRelease({ status: 404 });
  await assert.rejects(installSpeech({ env: emptyEnv(gone.env) }).done, /HTTP 404/);
  gone.close();

  const slow = await fakeRelease({ hang: true });
  const env = emptyEnv(slow.env);
  const job = installSpeech({ env });
  setTimeout(() => job.cancel(), 50);
  await assert.rejects(job.done, /Canceled the speech\.cpp install/);
  assert.equal(existsSync(speechDir(env)), false);
  slow.close();
});
