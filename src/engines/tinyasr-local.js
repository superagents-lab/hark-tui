// Runs TinyASR on this Mac with hark's own helper (native-src/tinyasr-worker.c), which links
// tinyasr (https://github.com/dkaraush/tinyasr): one quantized Zipformer language pack per
// process, ~30-38 MiB each, read straight from disk.
//
// The helper reads 16 kHz mono s16 audio on file descriptor 3 and writes one JSON event line per
// model step on stdout. This module owns the other half: which pack a locale needs, fetching it
// from Hugging Face once (pinned by sha256, like speech.cpp in local.js), and the protocol.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { harkHome } from "../store.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The model files, at the release this package is pinned to. */
export const TINYASR = {
  repo: "TelegramMessenger/TinyASR",
  // The language packs, as shipped: gzipped .tzf, unpacked into hark's own folder on install.
  // `sha256` is the file's, as Hugging Face publishes it; a locale's pack is the one that holds
  // that language, so several locales share one pack (en-es-it-pt holds four).
  packs: {
    zh: {
      file: "zh.tzf.gz",
      sha256: "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
      size: "36 MB",
      // The pack carries both scripts, and which one to write in is the model's own choice.
      locales: { "zh-CN": "zh-Hans", "zh-TW": "zh-Hant" },
    },
    yue: {
      file: "yue.tzf.gz",
      sha256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
      size: "38 MB",
      locales: { "zh-HK": "yue" },
    },
    "en-es-it-pt": {
      file: "en-es-it-pt.tzf.gz",
      sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
      size: "31 MB",
      locales: { "en-US": "en", "en-GB": "en", "es-ES": "es", "it-IT": "it", "pt-BR": "pt" },
    },
    "fr-de": {
      file: "fr-de.tzf.gz",
      sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
      size: "31 MB",
      locales: { "fr-FR": "fr", "de-DE": "de" },
    },
    ja: { file: "ja.tzf.gz", sha256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7", size: "37 MB", locales: { "ja-JP": "ja" } },
    ko: { file: "ko.tzf.gz", sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0", size: "36 MB", locales: { "ko-KR": "ko" } },
    "en-ru-uk": {
      file: "en-ru-uk.tzf.gz",
      sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
      size: "32 MB",
      locales: { "ru-RU": "ru", "uk-UA": "uk" },
    },
    "th-lo": {
      file: "th-lo.tzf.gz",
      sha256: "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8",
      size: "35 MB",
      locales: { "th-TH": "th", "lo-LA": "lo" },
    },
    vi: { file: "vi.tzf.gz", sha256: "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe", size: "35 MB", locales: { "vi-VN": "vi" } },
    ar: { file: "ar.tzf.gz", sha256: "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3", size: "30 MB", locales: { "ar-SA": "ar" } },
    he: { file: "he.tzf.gz", sha256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365", size: "36 MB", locales: { "he-IL": "he" } },
    "hi-mr-ur": {
      file: "hi-mr-ur.tzf.gz",
      sha256: "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed",
      size: "30 MB",
      locales: { "hi-IN": "hi", "mr-IN": "mr", "ur-PK": "ur" },
    },
    "id-ms": { file: "id-ms.tzf.gz", sha256: "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac", size: "30 MB", locales: { "id-ID": "id", "ms-MY": "ms" } },
    "nl-sv-no-da-is-af": {
      file: "nl-sv-no-da-is-af.tzf.gz",
      sha256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
      size: "37 MB",
      locales: { "nl-NL": "nl", "sv-SE": "sv", "nb-NO": "nb", "da-DK": "da", "is-IS": "is", "af-ZA": "af" },
    },
    "pl-cs-sk": { file: "pl-cs-sk.tzf.gz", sha256: "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd", size: "30 MB", locales: { "pl-PL": "pl", "cs-CZ": "cs", "sk-SK": "sk" } },
    "tr-az": { file: "tr-az.tzf.gz", sha256: "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78", size: "30 MB", locales: { "tr-TR": "tr", "az-AZ": "az" } },
    "ta-te-kn-ml": {
      file: "ta-te-kn-ml.tzf.gz",
      sha256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
      size: "37 MB",
      locales: { "ta-IN": "ta", "te-IN": "te", "kn-IN": "kn", "ml-IN": "ml" },
    },
    "hu-fi-et": {
      file: "hu-fi-et.tzf.gz",
      sha256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
      size: "36 MB",
      locales: { "hu-HU": "hu", "fi-FI": "fi", "et-EE": "et" },
    },
    "ro-sq": { file: "ro-sq.tzf.gz", sha256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91", size: "35 MB", locales: { "ro-RO": "ro", "sq-AL": "sq" } },
    el: { file: "el.tzf.gz", sha256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361", size: "34 MB", locales: { "el-GR": "el" } },
    fa: { file: "fa.tzf.gz", sha256: "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f", size: "34 MB", locales: { "fa-IR": "fa" } },
    bn: { file: "bn.tzf.gz", sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791", size: "34 MB", locales: { "bn-BD": "bn" } },
    "gu-bn-pa-si-or-as": {
      file: "gu-bn-pa-si-or-as.tzf.gz",
      sha256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
      size: "37 MB",
      locales: { "gu-IN": "gu", "pa-IN": "pa", "si-LK": "si", "or-IN": "or", "as-IN": "as" },
    },
  },
  // The voice detector the helper runs alongside every pack (Silero VAD), and the optional
  // paragraph model used for whole-file transcriptions.
  vad: { file: "silero_vad.onnx.gz", sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13", size: "1.9 MB" },
  para: { file: "tinypar.tpar.gz", sha256: "cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50", size: "700 KB" },
};

/** Every locale the engine can transcribe, as hark offers them. */
export const TINYASR_LOCALES = Object.values(TINYASR.packs).flatMap((p) => Object.keys(p.locales));

/** The languages card is a many-to-one map from locale to pack; first match wins. */
export function tinyasrPack(locale) {
  const tag = String(locale || "").replace("_", "-");
  for (const [id, pack] of Object.entries(TINYASR.packs)) {
    const lang = pack.locales[tag];
    if (lang) return { id, lang, ...pack };
  }
  return null;
}

/** Where the unpacked models live: HARK_TINYASR_PACK_DIR, else ~/.hark/tinyasr/models. */
export function tinyasrDir(env = process.env) {
  return env.HARK_TINYASR_PACK_DIR || join(harkHome(env), "tinyasr", "models");
}

/**
 * Where the helper is: $HARK_TINYASR when it names one (and only that one — a path you set that
 * isn't there is a fault, not a reason to use another), else the prebuilt copy in the package, or
 * a local build.
 */
export function findWorker(env = process.env) {
  if (env.HARK_TINYASR) return executable(env.HARK_TINYASR);
  const candidates = [
    resolve(packageRoot, "native", "hark-tinyasr"),
    resolve(packageRoot, "native-src", "hark-tinyasr"),
  ];
  for (const file of candidates) {
    const found = executable(file);
    if (found) return found;
  }
  return null;
}

/** The file when it's there, with the executable bit npm can drop when it unpacks a package. */
function executable(file) {
  if (!file || !existsSync(file)) return null;
  try {
    if ((statSync(file).mode & 0o111) === 0) chmodSync(file, 0o755);
  } catch {
    // Let spawn report it.
  }
  return file;
}

/** The unpacked path of a model file (`zh.tzf.gz` → `<dir>/zh.tzf`). */
export function modelPath(spec, env = process.env) {
  return join(tinyasrDir(env), spec.file.replace(/\.gz$/, ""));
}

export function modelInstalled(spec, env = process.env) {
  return existsSync(modelPath(spec, env));
}

/**
 * What a recording in this locale still has to fetch: its language pack, and the voice detector
 * the helper needs for any of them. Empty when everything is on this Mac.
 */
export function tinyasrMissing(locale, env = process.env) {
  const pack = tinyasrPack(locale);
  const missing = [];
  if (!modelInstalled(TINYASR.vad, env)) missing.push({ kind: "voice detector", ...TINYASR.vad });
  if (pack && !modelInstalled(pack, env)) missing.push({ kind: `the ${locale} model`, ...pack });
  return missing;
}

function modelUrl(spec, env) {
  return env.HARK_TINYASR_URL || `https://huggingface.co/${TINYASR.repo}/resolve/main/models/${spec.file}`;
}

/**
 * Fetches one model file, checks its sha256, unpacks it beside the others. Reports progress as
 * text lines ("Downloading the zh-CN model… 40%"), and returns { done, cancel }: cancelling
 * leaves nothing behind, as local.js does for speech.cpp.
 */
export function installModel(spec, { env = process.env, onLine = () => {} } = {}) {
  const controller = new AbortController();
  let canceled = false;
  let tmp = null;
  const timer = setTimeout(() => controller.abort(), 10 * 60_000);

  const done = (async () => {
    const dir = tinyasrDir(env);
    mkdirSync(dir, { recursive: true });
    const url = modelUrl(spec, env);
    onLine(`Downloading ${spec.kind ?? "the TinyASR model"}… 0%`);
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`the download failed (HTTP ${res.status})`);
    const total = Number(res.headers.get("content-length")) || 0;
    const parts = [];
    let got = 0;
    let lastPct = 0;
    for await (const chunk of res.body) {
      if (canceled) throw new Error("Canceled");
      parts.push(chunk);
      got += chunk.length;
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct >= lastPct + 10) {
        lastPct = pct - (pct % 10);
        onLine(`Downloading ${spec.kind ?? "the TinyASR model"}… ${lastPct}%`);
      }
    }
    const body = Buffer.concat(parts);
    if (spec.sha256) {
      const sha = createHash("sha256").update(body).digest("hex");
      if (sha !== spec.sha256) throw new Error(`the download didn't match its checksum (${sha})`);
    }
    onLine("Unpacking…");
    const unpacked = gunzipSync(body);
    tmp = `${modelPath(spec, env)}.part`;
    writeFileSync(tmp, unpacked);
    renameSync(tmp, modelPath(spec, env));
    tmp = null;
    return modelPath(spec, env);
  })().then(
    (path) => {
      clearTimeout(timer);
      return path;
    },
    (err) => {
      clearTimeout(timer);
      if (tmp) rmSync(tmp, { force: true });
      throw new Error(canceled ? "Canceled the TinyASR download." : `the TinyASR model didn't install: ${err.message}`);
    },
  );
  done.catch(() => {});
  return {
    done,
    cancel() {
      canceled = true;
      controller.abort();
    },
  };
}

/**
 * Starts the helper for one language and feeds it audio. Audio goes to the helper's file
 * descriptor 3, as hark-capture's `--engine raw` does; its events come back on `emitter`.
 * `ready` resolves once the model is in memory, so nothing is fed before that.
 */
export function startWorker({ locale, pack = null, env = process.env, worker = findWorker(env), threads = 0 } = {}) {
  const model = pack || tinyasrPack(locale);
  if (!model) throw new Error(`TinyASR doesn't know the language of "${locale}"`);
  const vad = modelPath(TINYASR.vad, env);
  const args = ["worker", "--pack", modelPath(model, env), "--vad", vad, "--lang", model.lang];
  if (threads) args.push("--threads", String(threads));

  const emitter = new EventEmitter();
  const child = spawn(worker, args, { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });

  let buffer = "";
  let stderr = "";
  let resolveReady;
  let rejectReady;
  let ready = new Promise((ok, no) => {
    resolveReady = ok;
    rejectReady = no;
  });
  ready.catch(() => {});
  let settled = false;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        emitter.emit("log", line);
        continue;
      }
      if (Array.isArray(event)) {
        for (const one of event) emitter.emit("event", one);
        continue;
      }
      if (event.type === "ready") {
        settled = true;
        resolveReady(event);
      } else if (event.type === "error") {
        if (!settled) {
          settled = true;
          const err = new Error(event.message);
          err.code = event.code;
          rejectReady(err);
        }
        emitter.emit("error", event);
      } else if (event.type === "loading") {
        emitter.emit("loading");
      } else if (event.type === "stopped") {
        emitter.emit("stopped");
      } else {
        // The model's own events (commit, partial, eou, and whatever it adds later), whether
        // they arrived in one of its arrays or on their own line.
        emitter.emit("event", event);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  child.on("error", (err) => {
    if (!settled) {
      settled = true;
      rejectReady(err);
    }
    emitter.emit("error", { type: "error", code: "spawn_failed", message: `Could not start the TinyASR helper: ${err.message}` });
  });
  child.on("close", (code, signal) => {
    if (!settled) {
      settled = true;
      rejectReady(new Error(`the TinyASR helper stopped before it was ready (${signal || code})`));
    }
    emitter.emit("close", code ?? (signal ? 1 : 0), stderr);
  });

  return {
    emitter,
    ready,
    get stderr() {
      return stderr;
    },
    push(chunk) {
      const fd = child.stdio[3];
      if (!fd || fd.destroyed || !fd.writable) return;
      fd.write(chunk);
    },
    /** Ends the audio: the helper finishes the last sentence and writes what it heard. */
    stop() {
      const fd = child.stdio[3];
      if (fd && !fd.destroyed && fd.writable) fd.end();
    },
    close() {
      if (!child.killed) child.kill("SIGTERM");
    },
    kill() {
      if (!child.killed) child.kill("SIGKILL");
    },
  };
}

/** Reads a model file into memory (the helper takes paths, so this is only for tests). */
export function readModel(spec, env = process.env) {
  return readFileSync(modelPath(spec, env));
}
