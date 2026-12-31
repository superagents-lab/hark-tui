import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { engineItems, listLocales, startCapture } from "../src/capture.js";
import { createTinyasrTranscriber, tinyasrSettings } from "../src/engines/tinyasr.js";
import { installModel, modelInstalled, modelPath, startWorker, TINYASR, tinyasrDir, tinyasrMissing, tinyasrPack } from "../src/engines/tinyasr-local.js";

const fakeWorker = fileURLToPath(new URL("./fixtures/fake-tinyasr.mjs", import.meta.url));
const fakeRaw = fileURLToPath(new URL("./fixtures/fake-raw-capture.mjs", import.meta.url));

/** A temp HARK_HOME with the helper named, and the model files a recording in `locale` needs. */
function env({ packs = true, worker = fakeWorker, locale = "zh-CN" } = {}) {
  const home = mkdtempSync(joinPath(tmpdir(), "hark-tinyasr-"));
  const dir = joinPath(home, "tinyasr", "models");
  mkdirSync(dir, { recursive: true });
  if (packs) {
    writeFileSync(joinPath(dir, TINYASR.vad.file.replace(/\.gz$/, "")), "");
    const pack = tinyasrPack(locale);
    if (pack) writeFileSync(joinPath(dir, pack.file.replace(/\.gz$/, "")), "");
  }
  return { ...process.env, HARK_HOME: home, HARK_TINYASR: worker };
}

/** Silence, as the audio the helper takes: 16 kHz mono s16le. */
const silence = (ms) => Buffer.alloc((16_000 * ms) / 1000 * 2);

test("a locale picks its language pack, and a locale it doesn't know picks none", () => {
  const zh = tinyasrPack("zh-CN");
  assert.equal(zh.id, "zh");
  // The pack holds both scripts, and the model's code for them differs.
  assert.equal(tinyasrPack("zh-TW").lang, "zh-Hant");
  // One pack, several locales.
  assert.equal(tinyasrPack("en-GB").id, "en-es-it-pt");
  assert.equal(tinyasrPack("en-GB").lang, "en");
  assert.equal(tinyasrPack("pt-BR").lang, "pt");
  assert.equal(tinyasrPack("zh-HK").id, "yue");
  assert.equal(tinyasrPack("xx-YY"), null);
  // Every pack has a checksum, so nothing is installed unverified.
  for (const pack of Object.values(TINYASR.packs)) assert.match(pack.sha256, /^[0-9a-f]{64}$/, pack.file);
});

test("the languages offered are the packs' locales, and only present packs count as installed", async () => {
  const bare = env({ packs: false });
  const before = await listLocales({ env: bare, engine: "tinyasr" });
  assert.ok(before.supported.includes("zh-CN"));
  assert.ok(before.supported.includes("ja-JP"));
  assert.deepEqual(before.installed, []);

  const withZh = env();
  const after = await listLocales({ env: withZh, engine: "tinyasr" });
  // The zh pack serves two locales, so both count as installed once it's here.
  assert.deepEqual(after.installed.sort(), ["zh-CN", "zh-TW"]);
  assert.ok(!after.installed.includes("ja-JP"));
});

test("the model menu says when the helper is missing", () => {
  const labels = (e) => engineItems({}, e).map((i) => i.label);
  const bare = { ...process.env, HARK_HOME: mkdtempSync(joinPath(tmpdir(), "hark-tinyasr-")), HARK_TINYASR: "/nonexistent/tinyasr" };
  assert.equal(labels(bare).at(-1), "TinyASR · needs the TinyASR helper");
  assert.equal(labels(env()).at(-1), "TinyASR");
});

test("what a recording still needs is its pack and the voice detector", () => {
  assert.deepEqual(tinyasrMissing("zh-CN", env()), []);
  const missing = tinyasrMissing("ja-JP", env()).map((m) => m.file);
  assert.deepEqual(missing, ["ja.tzf.gz"]);
});

test("installing a pack checks its checksum and leaves nothing behind when it's wrong", async () => {
  const body = gzipSync(Buffer.from("a model"));
  const sha = createHash("sha256").update(body).digest("hex");
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address();
  const e = { ...env({ packs: false }), HARK_TINYASR_URL: `http://127.0.0.1:${port}/x.tzf.gz` };

  const good = { file: "x.tzf.gz", sha256: sha, kind: "the x model" };
  const lines = [];
  const path = await installModel(good, { env: e, onLine: (line) => lines.push(line) }).done;
  assert.equal(path, joinPath(tinyasrDir(e), "x.tzf"));
  assert.equal(readFileSync(path, "utf8"), "a model"); // unpacked
  assert.ok(lines.some((l) => /0%$/.test(l)), "reports progress");

  const bad = { file: "y.tzf.gz", sha256: "00".repeat(32), kind: "the y model" };
  await assert.rejects(() => installModel(bad, { env: e }).done, /checksum/);
  // A failed install leaves no file and no half-written one.
  assert.deepEqual(readdirSync(tinyasrDir(e)).sort(), ["x.tzf"]);

  server.close();
});

test("the model's commits become lines, and its drafts become the draft line", async () => {
  const e = env();
  const worker = startWorker({ locale: "zh-CN", env: e });
  const transcriber = createTinyasrTranscriber({ locale: "zh-CN", settings: tinyasrSettings({}, e), backend: worker });
  const events = [];
  transcriber.emitter.on("event", (ev) => events.push(ev));
  await worker.ready;

  // 12 s of audio, pushed as a live capture would.
  for (let i = 0; i < 12; i++) transcriber.push(silence(1000));
  const stats = await transcriber.end();

  const drafts = events.filter((ev) => ev.type === "draft");
  const finals = events.filter((ev) => ev.type === "final");
  assert.ok(drafts.length > 0, "the draft line updated");
  assert.ok(finals.length >= 2, `lines: ${finals.length}`);

  // Every sentence appears once, in order, over the lines (the contract's "nothing lost,
  // nothing said twice"), and no line runs past 15 s.
  const said = finals.flatMap((line) => line.text.match(/第\d+句。/g) ?? []);
  assert.deepEqual(said, Array.from({ length: said.length }, (_, i) => `第${i + 1}句。`));
  assert.ok(said.length >= 12, `sentences: ${said.length}`);
  for (const line of finals) assert.ok(line.endMs - line.startMs <= 15_000, `line ${line.endMs - line.startMs} ms`);
  // A draft's final part is a prefix of its text, as the view keeps it in the reader's colours.
  for (const draft of drafts) {
    assert.ok(draft.text.startsWith(draft.text.slice(0, draft.final)));
    assert.ok(draft.final <= draft.text.length);
  }
  assert.equal(stats.lines, finals.length);
  assert.ok(stats.audioMs >= 12_000);
});

test("a line never runs past 15 s, even when no sentence ends in it", async () => {
  const e = { ...env(), FAKE_TINYASR_PLAIN: "1" };
  const worker = startWorker({ locale: "zh-CN", env: e });
  const transcriber = createTinyasrTranscriber({ locale: "zh-CN", backend: worker });
  const finals = [];
  transcriber.emitter.on("event", (ev) => ev.type === "final" && finals.push(ev));
  await worker.ready;
  for (let i = 0; i < 40; i++) transcriber.push(silence(1000));
  await transcriber.end();
  assert.ok(finals.length >= 3, `lines: ${finals.length}`);
  for (const line of finals) assert.ok(line.endMs - line.startMs <= 15_000, `${line.endMs - line.startMs} ms: ${line.text}`);
  // Nothing is lost at the cut, and the lines follow each other.
  let previous = -1;
  for (const line of finals) {
    assert.ok(line.startMs >= previous, "in order");
    previous = line.endMs;
  }
});

test("a model that can't load says so, and end() still resolves", async () => {
  const e = { ...env(), FAKE_TINYASR_FAIL: "1" };
  const worker = startWorker({ locale: "zh-CN", env: e });
  const transcriber = createTinyasrTranscriber({ locale: "zh-CN", backend: worker });
  const events = [];
  transcriber.emitter.on("event", (ev) => events.push(ev));
  await assert.rejects(() => worker.ready, /TinyASR model/);
  const stats = await transcriber.end();
  assert.ok(events.some((ev) => ev.type === "error" && ev.code === "local_model"));
  assert.equal(stats.lines, 0);
});

test("startCapture with TinyASR reads the helper's fd 3 and names the model", async () => {
  const cap = startCapture({ engine: "tinyasr", locale: "zh-CN", binary: fakeRaw, env: env() });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 0);

  const finals = events.filter((e) => e.type === "final");
  assert.ok(finals.length >= 1, "lines");
  assert.match(finals[0].text, /^第1句。/);
  // Times are the model's own, in ms of audio since the recording started.
  assert.ok(finals[0].startMs >= 500 && finals[0].startMs <= 1200, `start ${finals[0].startMs}`);

  const listening = events.find((e) => e.state === "listening");
  assert.equal(listening.model, "tinyasr");
  assert.equal(listening.language, "zh-Hans");
  // "stopped" comes after the last line, not when the audio ends.
  assert.equal(events.at(-1).state, "stopped");
  assert.equal(events.at(-1).segments, finals.length);
});

test("a locale the model doesn't know is refused before anything records", () => {
  const cap = startCapture({ engine: "tinyasr", locale: "xx-YY", binary: fakeRaw, env: env() });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  return new Promise((resolve) =>
    cap.emitter.on("exit", (code) => {
      assert.equal(code, 1);
      assert.equal(events[0].code, "unsupported_locale");
      resolve();
    }),
  );
});

test("the settings come from config.tinyasr, and the environment overrides them", () => {
  assert.equal(tinyasrSettings({}, {}).draft, "stream");
  assert.equal(tinyasrSettings({ tinyasr: { draft: "lines" } }, {}).draft, "lines");
  assert.equal(tinyasrSettings({}, { HARK_TINYASR_THREADS: "8" }).threads, 8);
  assert.equal(tinyasrSettings({ tinyasr: { threads: 2 } }, { HARK_TINYASR_THREADS: "8" }).threads, 8);
  // The packs are unpacked beside each other, and an unpacked pack is a present one.
  const e = env();
  assert.ok(modelInstalled(tinyasrPack("zh-CN"), e));
  assert.ok(existsSync(modelPath(TINYASR.vad, e)));
  assert.ok(!existsSync(joinPath(tinyasrDir(e), "ja.tzf")));
});

test("a recording refuses to start when the language's model isn't here", async () => {
  // No pack on this Mac: hark says so and records nothing, rather than buffering audio behind a
  // download (a file is read in milliseconds, so that lost everything).
  const cap = startCapture({ engine: "tinyasr", locale: "zh-CN", binary: fakeRaw, env: env({ packs: false }) });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].code, "local_model");
  assert.match(events[0].message, /hark tinyasr install zh-CN/);
});

test("the model menu says which download a language needs, and offers it", () => {
  const item = engineItems({}, env({ packs: false }), "zh-CN").find((i) => i.value === "tinyasr");
  assert.match(item.label, /TinyASR · .*download/);
  const need = item.needs.find((n) => n.start);
  assert.ok(need, "an install the dialog can run");
  assert.equal(need.blocking, true);
  assert.equal(need.button, "Download the model & Start");
  assert.match(need.installNote, /to ~?\/?.*tinyasr\/models/);
  // With everything here, there is nothing to say about TinyASR at all.
  assert.equal(engineItems({}, env(), "zh-CN").find((i) => i.value === "tinyasr").label, "TinyASR");
});

test("a language the model doesn't know is a need of its own", () => {
  const item = engineItems({}, env(), "xx-YY").find((i) => i.value === "tinyasr");
  assert.match(item.label, /doesn't know xx-YY/);
  assert.equal(item.needs[0].blocking, true);
  // Before a language is picked, the menu says nothing about one.
  assert.equal(engineItems({}, env()).find((i) => i.value === "tinyasr").label, "TinyASR");
});
