import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { engineItems, listLocales, resolveEngine, startCapture } from "../src/capture.js";
import { cohereLanguage, cohereSettings, createCohereTranscriber, tidyText } from "../src/engines/cohere.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { findUv, installUv, modelDownloaded, startWorker, workerCommand } from "../src/engines/local.js";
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
  const s = cohereSettings({ cohere: { draftEveryMs: 500, python: "/py" } }, { HARK_COHERE_MODEL: "m-env" }, { model: "picked" });
  assert.equal(s.model, "m-env");
  assert.equal(s.python, "/py");
  assert.equal(s.draftEveryMs, 500);
  assert.equal(cohereSettings({}, {}, { model: "picked" }).model, "picked");
  assert.equal(cohereSettings({}, {}).draftEveryMs, 1000);
});

test("engines resolve from the flag, then HARK_ENGINE, then the config", () => {
  assert.equal(resolveEngine(null, {}, {}), "apple");
  assert.equal(resolveEngine(null, { engine: "cohere" }, {}), "cohere");
  assert.equal(resolveEngine(null, { engine: "cohere" }, { HARK_ENGINE: "apple" }), "apple");
  assert.equal(resolveEngine("Cohere", {}, {}), "cohere");
  assert.equal(resolveEngine("cohere-nano", {}, {}), "cohere-nano");
  assert.throws(() => resolveEngine("whisper", {}, {}), /unknown engine/);
});

test("the speech model menu says when Cohere needs uv", () => {
  const none = { PATH: "/nonexistent", HOME: "/nonexistent" };
  const labels = engineItems({}, none).map((e) => e.label);
  assert.equal(labels[0], "Apple");
  // uv may also be found in ~/.local/bin or Homebrew's folder on this machine.
  if (!workerCommand("m", { env: none }).cmd) assert.match(labels[1], /needs uv/);
  assert.doesNotMatch(engineItems({ cohere: { python: "/py" } }, none)[1].label, /needs uv/);
  assert.doesNotMatch(engineItems({}, { HARK_UV: "/x/uv" })[2].label, /needs uv/);
});

test("the worker runs through uv with mlx-audio, or the Python you name", () => {
  const uv = workerCommand("mlx-community/x", { env: { HARK_UV: "/bin/uv" } });
  assert.equal(uv.cmd, "/bin/uv");
  assert.deepEqual(uv.args.slice(0, 7), ["run", "--quiet", "--no-project", "--python", "3.12", "--with", "mlx-audio==0.6.10"]);
  assert.match(uv.args.at(-2), /cohere_worker\.py$/);
  assert.equal(uv.args.at(-1), "mlx-community/x");
  assert.deepEqual(workerCommand("m", { python: "/py" }).args.slice(0, 1), ["-I"]);
});

const fakePython = fileURLToPath(new URL("./fixtures/fake-python.mjs", import.meta.url));

test("the worker loads once, then answers clips in order", async () => {
  const statuses = [];
  const w = startWorker({ model: "repo/m", python: fakePython, onStatus: (e) => statuses.push(e.type) });
  await w.ready;
  const [a, b] = await Promise.all([w.transcribe(tone(500), "zh"), w.transcribe(tone(250), "zh")]);
  assert.deepEqual([a.text, b.text], ["第1句。", "第2句。"]);
  assert.deepEqual(statuses, ["loading", "ready"]);
  w.close();
});

test("a worker that can't load says why", async () => {
  const w = startWorker({ model: "m", python: fakePython, env: { ...process.env, FAKE_WORKER_FAIL: "1" } });
  await assert.rejects(w.ready, /didn't load: ModuleNotFoundError/);
});

/** A backend that answers from a list (an Error rejects), after `ready`. */
function fakeBackend(answers, { ready = Promise.resolve() } = {}) {
  const calls = [];
  return {
    calls,
    ready,
    async transcribe(pcm, language) {
      calls.push({ samples: pcm.length, language });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { text: next ?? "" };
    },
  };
}
const settings = (over = {}) => ({ ...cohereSettings({}, {}), draftEveryMs: 0, ...over });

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
  const cap = startCapture({ engine: "cohere-nano", locale: "zh-CN", binary, env: { ...process.env, HARK_PYTHON: fakePython, HARK_COHERE_DRAFT_MS: "0" } });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 0);
  // Both utterances: as two lines, or as one when they arrived before the model was ready.
  const finals = events.filter((e) => e.type === "final");
  assert.match(finals[0].text, /^第1句。$/);
  assert.ok(finals.at(-1).endMs >= 3000, `ends at ${finals.at(-1).endMs}`);
  const listening = events.find((e) => e.state === "listening");
  assert.equal(listening.model, "mlx-community/cohere-transcribe-2.0-nano-8bit");
  assert.equal(listening.language, "zh");
  // "stopped" comes after the last line, not when the audio ends.
  assert.equal(events.at(-1).state, "stopped");
});

test("the model menu names a model's download until its weights are on this Mac", () => {
  const cache = mkdtempSync(joinPath(tmpdir(), "hark-hub-"));
  const env = { HF_HUB_CACHE: cache, HARK_PYTHON: "/usr/bin/python3" };
  const labels = () => engineItems({}, env).map((e) => e.label);
  assert.deepEqual(labels(), ["Apple", "Cohere · 2.5 GB download", "Cohere Nano · 0.5 GB download"]);
  // A download cut short: the snapshot is there, the weights aren't.
  const repo = joinPath(cache, "models--mlx-community--cohere-transcribe-2.0-nano-8bit");
  mkdirSync(joinPath(repo, "refs"), { recursive: true });
  mkdirSync(joinPath(repo, "snapshots", "abc"), { recursive: true });
  writeFileSync(joinPath(repo, "refs", "main"), "abc");
  writeFileSync(joinPath(repo, "snapshots", "abc", "config.json"), "{}");
  assert.equal(modelDownloaded("mlx-community/cohere-transcribe-2.0-nano-8bit", env), false);
  writeFileSync(joinPath(repo, "snapshots", "abc", "model.safetensors"), "");
  assert.deepEqual(labels(), ["Apple", "Cohere · 2.5 GB download", "Cohere Nano"]);
});

test("installUv runs the installer, finds uv in ~/.local/bin, and says why when it fails", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/fake-uv-installer.mjs", import.meta.url));
  const env = { PATH: "/usr/bin:/bin", HOME: mkdtempSync(joinPath(tmpdir(), "hark-home-")), HARK_UV_INSTALLER: `"${process.execPath}" "${fixture}"` };
  assert.equal(findUv(env), null);
  const lines = [];
  const uv = await installUv({ env, onLine: (line) => lines.push(line) }).done;
  assert.equal(uv, joinPath(env.HOME, ".local", "bin", "uv"));
  assert.equal(findUv(env), uv);
  assert.equal(lines.at(-1), "everything's installed!");

  const failing = { ...env, HOME: mkdtempSync(joinPath(tmpdir(), "hark-home-")), FAKE_UV_FAIL: "1" };
  await assert.rejects(installUv({ env: failing }).done, /uv didn't install: ERROR: failed to download/);

  const slow = { ...env, HARK_UV_INSTALLER: "sleep 30" };
  const job = installUv({ env: slow });
  job.cancel();
  await assert.rejects(job.done, /Canceled/);
});
