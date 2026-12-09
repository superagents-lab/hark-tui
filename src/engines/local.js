// Runs Cohere Transcribe on this Mac with speech.cpp (https://github.com/nyosegawa/speech.cpp):
// `speech worker <model>` loads the model once, then transcribes one clip per request over JSON
// lines on stdin and stdout (its "worker protocol").
//
// hark uses one release of speech.cpp, pinned with its SHA-256 below, and installs it into its own
// folder (~/.hark/speech/<version>) the first time a Cohere model is picked. HARK_SPEECH (or
// cohere.speech in the settings) points at another `speech` instead. speech.cpp fetches each
// model the first time it is used, into its own cache, and checks its SHA-256.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { harkHome } from "../store.js";

/** The release of speech.cpp hark installs, and the worker protocol it speaks. */
export const SPEECH = {
  version: "0.14.0",
  url: "https://github.com/nyosegawa/speech.cpp/releases/download/v0.14.0/speech-0.14.0-macos-arm64-metal.zip",
  sha256: "b1b75241d7a925b65568080520bf488e3c2664afb475ee92a6d1af0ed5c16a88",
  size: "6.5 MB",
  protocol: 4,
};

/** The model files of that release's catalog, so hark can tell a model is there without running it. */
export const MODELS = {
  "cohere-transcribe-2.0": {
    repo: "sakasegawa/cohere-transcribe-2.0-GGUF",
    sha256: "1c4cd29d85424305b0f9b0b16b730a153e36fd0dd80f1e66a0f2f120c31caf7a",
    file: "cohere-transcribe-2.1B-v2.0-Q8_0.gguf",
  },
  "cohere-transcribe-2.0-nano": {
    repo: "sakasegawa/cohere-transcribe-2.0-nano-GGUF",
    sha256: "5c697c255404e2dfc006c96500d34db677f2c750172065f5ff1ff3ce982fc672",
    file: "cohere-transcribe-456M-v2.0-Q8_0.gguf",
  },
};

/** Where hark installs speech.cpp. */
export function speechDir(env = process.env) {
  return join(harkHome(env), "speech", SPEECH.version);
}

/** The `speech` to run: the one configured, else hark's own copy if it's installed, else null. */
export function findSpeech(configured = "", env = process.env) {
  if (configured) return configured;
  const own = join(speechDir(env), "speech");
  return existsSync(own) ? own : null;
}

/** Where speech.cpp keeps models: SPEECH_MODEL_DIR, else speech.cpp/models in the user's cache. */
export function speechModelDir(env = process.env) {
  return env.SPEECH_MODEL_DIR || join(env.HOME || homedir(), "Library", "Caches", "speech.cpp", "models");
}

/**
 * True if the model is on this Mac: a .gguf file that exists, or a catalog model whose file
 * speech.cpp has fetched. A name hark doesn't know counts as there (speech.cpp fetches it if not).
 */
export function modelDownloaded(model, env = process.env) {
  if (!model) return false;
  if (model.endsWith(".gguf")) return existsSync(model);
  const pin = MODELS[model];
  if (!pin) return true;
  return existsSync(join(speechModelDir(env), pin.repo.replace(/\//g, "--"), pin.sha256, pin.file));
}

/**
 * Download speech.cpp's release, check its SHA-256, and unpack it into hark's folder.
 * HARK_SPEECH_URL and HARK_SPEECH_SHA256 replace the release (for tests). `onLine` gets progress
 * lines. Returns { done, cancel() }: `done` resolves to the installed `speech`, or rejects with
 * why it didn't install. Nothing is left behind when it fails.
 */
export function installSpeech({ env = process.env, onLine = () => {}, timeoutMs = 5 * 60_000 } = {}) {
  const url = env.HARK_SPEECH_URL || SPEECH.url;
  const sha256 = env.HARK_SPEECH_SHA256 || SPEECH.sha256;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timed out")), timeoutMs);
  timer.unref();
  let canceled = false;
  let tmp = null;

  const install = async () => {
    onLine(`Downloading speech.cpp ${SPEECH.version}…`);
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`the download failed (HTTP ${res.status})`);
    const total = Number(res.headers.get("content-length")) || 0;
    const parts = [];
    let got = 0;
    let shown = -1;
    for await (const part of res.body) {
      parts.push(part);
      got += part.length;
      const percent = total ? Math.floor((got * 100) / total) : -1;
      if (percent !== shown && percent % 10 === 0) {
        shown = percent;
        onLine(`Downloading speech.cpp ${SPEECH.version}… ${percent}%`);
      }
    }
    const zip = Buffer.concat(parts);
    if (createHash("sha256").update(zip).digest("hex") !== sha256) throw new Error("the download's SHA-256 doesn't match the release's");
    const root = join(harkHome(env), "speech");
    mkdirSync(root, { recursive: true });
    tmp = mkdtempSync(join(root, ".install-"));
    writeFileSync(join(tmp, "speech.zip"), zip);
    onLine("Unpacking…");
    await run("/usr/bin/ditto", ["-x", "-k", join(tmp, "speech.zip"), join(tmp, "out")], controller.signal);
    if (!existsSync(join(tmp, "out", "speech"))) throw new Error("the release has no `speech` program");
    const dest = speechDir(env);
    rmSync(dest, { recursive: true, force: true });
    renameSync(join(tmp, "out"), dest);
    return join(dest, "speech");
  };

  const done = install().then(
    (path) => {
      cleanup();
      return path;
    },
    (err) => {
      cleanup();
      throw new Error(canceled ? "Canceled the speech.cpp install." : `speech.cpp didn't install: ${err.message}`);
    },
  );
  function cleanup() {
    clearTimeout(timer);
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  done.catch(() => {});
  return {
    done,
    cancel() {
      canceled = true;
      controller.abort();
    },
  };
}

function run(cmd, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], signal });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `${cmd} exited with ${code}`))));
  });
}

/** The command that runs the worker, or { problem } when there is no speech.cpp. */
export function workerCommand(model, { speech = "", env = process.env } = {}) {
  const cmd = findSpeech(speech, env);
  if (!cmd) return { problem: "The Cohere models need speech.cpp: pick one in the New recording dialog (n) to install it, or run `hark speech install`." };
  return { cmd, args: ["worker", model] };
}

// Audio goes to the worker in lines of 10 s each.
const CHUNK_SAMPLES = 16000 * 10;

/**
 * Start the worker. onStatus gets {type:"downloading",percent} while speech.cpp fetches the model,
 * {type:"loading"} once it has it, and {type:"ready"}. Returns { ready, transcribe(pcm, language,
 * options), close(), kill() }, where `options` are speech.cpp request options such as
 * { transcript_mode: "clean", timestamps: true }, and transcribe resolves to { text, stop,
 * tokens } (tokens: the words with their times, with timestamps); `ready` rejects if the worker
 * can't start or load the model.
 */
export function startWorker({ model, speech = "", env = process.env, onStatus = () => {} } = {}) {
  const command = workerCommand(model, { speech, env });
  if (command.problem) {
    const err = Promise.reject(new Error(command.problem));
    err.catch(() => {});
    return { ready: err, transcribe: () => err, close() {}, kill() {} };
  }
  const child = spawn(command.cmd, command.args, { stdio: ["pipe", "pipe", "pipe"], env });
  const waiting = new Map();
  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let progress = "";
  let failed = null;
  let markReady;
  let markFailed;
  const ready = new Promise((resolve, reject) => {
    markReady = resolve;
    markFailed = reject;
  });
  ready.catch(() => {});

  const fail = (message) => {
    if (failed) return;
    failed = new Error(message);
    markFailed(failed);
    for (const { reject } of waiting.values()) reject(failed);
    waiting.clear();
  };
  const settle = (id, err, value) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (err) w.reject(err);
    else w.resolve(value);
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        // The protocol says stdout carries nothing else: a worker that breaks it can't be trusted.
        fail(`The local model wrote something hark can't read: ${line.slice(0, 120)}`);
        child.kill("SIGTERM");
        return;
      }
      if (e.type === "ready") {
        if (e.protocol !== SPEECH.protocol) {
          fail(`hark needs speech.cpp's worker protocol ${SPEECH.protocol}, and this speech (${e.version || "unknown version"}) speaks ${e.protocol}. Use speech.cpp ${SPEECH.version}.`);
          child.kill("SIGTERM");
          return;
        }
        onStatus({ type: "ready" });
        markReady(e);
      } else if (e.type === "fatal") {
        fail(`The local model didn't load: ${e.error?.message || "unknown error"}`);
      } else if (e.type === "end") {
        settle(e.id, null, { text: e.text || "", stop: e.stop, tokens: e.tokens });
      } else if (e.type === "error" && e.id != null) {
        settle(e.id, new Error(e.error?.message || "unknown error"));
      } else if (e.type === "cancelled") {
        settle(e.id, new Error("cancelled"));
      }
    }
  });
  // speech.cpp logs to stderr, the model's download among it: "  66 MB of 323 MB, 20%, 9.5 MB/s".
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
    for (const line of chunk.split(/[\r\n]+/)) {
      if (/^Fetching /.test(line)) {
        progress = "downloading";
        onStatus({ type: "downloading", percent: 0 });
      } else if (progress === "downloading" && /^Fetched /.test(line)) {
        progress = "loading";
        onStatus({ type: "loading" });
      } else if (progress === "downloading") {
        const m = line.match(/ MB of [\d.]+ [KMG]?B, (\d+)%/);
        if (m) onStatus({ type: "downloading", percent: Number(m[1]) });
      }
    }
  });
  child.on("error", (err) => fail(`Could not start the local model: ${err.message}`));
  child.on("exit", (code) => {
    const tail = stderr.trim().split(/[\r\n]+/).filter(Boolean).at(-1) || "";
    fail(`The local model stopped (exit ${code})${tail ? `: ${tail}` : ""}`);
  });
  child.stdin.on("error", () => {});

  return {
    ready,
    pid: child.pid,
    transcribe(pcm, language, options = {}) {
      if (failed) return Promise.reject(failed);
      if (!pcm.length) return Promise.resolve({ text: "" });
      const id = String(nextId++);
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        for (let at = 0, seq = 0; at < pcm.length; at += CHUNK_SAMPLES, seq++) {
          const part = pcm.subarray(at, at + CHUNK_SAMPLES);
          const body = Buffer.from(part.buffer, part.byteOffset, part.length * 2).toString("base64");
          child.stdin.write(JSON.stringify({ type: "chunk", id, seq, pcm: body }) + "\n");
        }
        child.stdin.write(JSON.stringify({ ...options, type: "transcribe", id, sample_rate: 16000, language }) + "\n");
      });
    },
    close() {
      child.stdin.end();
      setTimeout(() => child.kill("SIGTERM"), 2000).unref();
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
}
