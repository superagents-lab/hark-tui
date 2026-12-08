// Runs the native hark-capture helper and turns its JSON lines into events.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COHERE_LOCALES, cohereSettings, createCohereTranscriber } from "./engines/cohere.js";
import { findSpeech, modelDownloaded, startWorker } from "./engines/local.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where the helper is: $HARK_CAPTURE, the prebuilt copy in the package, or a local Swift build. */
export function findCaptureBinary(env = process.env) {
  const candidates = [
    env.HARK_CAPTURE,
    resolve(packageRoot, "native", "hark-capture"),
    resolve(packageRoot, "swift", ".build", "release", "hark-capture"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    // npm can drop the executable bit when it unpacks a package.
    try {
      if ((statSync(file).mode & 0o111) === 0) chmodSync(file, 0o755);
    } catch {
      // Let spawn report it.
    }
    return file;
  }
  return null;
}

/**
 * The speech models a recording can use, all on this Mac: Apple's recognizer (built into macOS),
 * or Cohere Transcribe 2 through speech.cpp (more accurate, especially on Chinese and on speech
 * that mixes languages; the model downloads on first use).
 */
export const ENGINES = [
  { value: "apple", label: "Apple", engine: "apple" },
  { value: "cohere", label: "Cohere", engine: "cohere", model: "cohere-transcribe-2.0", size: "2.3 GB" },
  { value: "cohere-nano", label: "Cohere Nano", engine: "cohere", model: "cohere-transcribe-2.0-nano", size: "0.5 GB" },
];

export function engineInfo(value) {
  return ENGINES.find((e) => e.value === value) || ENGINES[0];
}

/** The flag, else HARK_ENGINE, else the settings, else Apple. Throws on a name hark doesn't know. */
export function resolveEngine(requested, config = {}, env = process.env) {
  const engine = String(requested || env.HARK_ENGINE || config.engine || "apple").toLowerCase();
  if (!ENGINES.some((e) => e.value === engine)) throw new Error(`unknown engine "${engine}" (use ${ENGINES.map((e) => e.value).join(", ")})`);
  return engine;
}

/** True when the Cohere models can't run: speech.cpp isn't installed, and no `speech` is set. */
export function cohereNeedsSpeech(config = {}, env = process.env) {
  return !findSpeech(cohereSettings(config, env).speech, env);
}

/**
 * The engine menu, with what's missing to use each one: speech.cpp (`needsSpeech`, which the
 * dialog offers to install), or the model's download (its size) when it isn't on this Mac yet.
 */
export function engineItems(config = {}, env = process.env) {
  const c = cohereSettings(config, env);
  const needsSpeech = cohereNeedsSpeech(config, env);
  return ENGINES.map((e) => {
    if (e.engine !== "cohere") return { value: e.value, label: e.label };
    const notes = [];
    if (needsSpeech) notes.push("needs speech.cpp");
    if (!modelDownloaded(c.model || e.model, env)) notes.push(`${e.size} download`);
    return { value: e.value, label: notes.length ? `${e.label} · ${notes.join(", ")}` : e.label, needsSpeech };
  });
}

/** The languages the helper can transcribe, and those whose speech model is already on this Mac. */
export function listLocales({ env = process.env, binary = findCaptureBinary(env), timeoutMs = 30_000, engine = "apple" } = {}) {
  if (engineInfo(engine).engine === "cohere") return Promise.resolve({ supported: COHERE_LOCALES, installed: COHERE_LOCALES });
  if (!binary) return Promise.reject(new Error("the hark-capture helper is missing"));
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, ["locales"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const { supported = [], installed = [] } = JSON.parse(out.trim().split("\n").at(-1));
        resolvePromise({ supported, installed });
      } catch {
        reject(new Error("couldn't list the languages speech recognition supports"));
      }
    });
  });
}

export function platformProblem(platform = process.platform, arch = process.arch, release = null) {
  if (platform !== "darwin") return "hark runs on macOS only: it uses Apple's on-device speech recognition.";
  if (arch !== "arm64") return "hark needs a Mac with Apple silicon.";
  if (release) {
    const major = Number(String(release).split(".")[0]);
    // Darwin 25 is macOS 26.
    if (Number.isFinite(major) && major < 25) return "hark needs macOS 26 or later for on-device speech recognition.";
  }
  return null;
}

/** Parse a chunk stream into complete JSON lines. Returns [events, leftover]. */
export function splitEvents(buffer) {
  const events = [];
  const parts = buffer.split("\n");
  const rest = parts.pop();
  for (const part of parts) {
    if (!part.trim()) continue;
    try {
      events.push(JSON.parse(part));
    } catch {
      events.push({ type: "log", text: part });
    }
  }
  return [events, rest];
}

/**
 * Start capturing. Emits "event" for every helper event and "exit" with the exit code.
 * Returns { emitter, pause(), resume(), stop() }.
 */
export function startCapture({ locale, source = "system", file = null, realtime = false, env = process.env, binary = findCaptureBinary(env), engine = "apple", config = {}, backend } = {}) {
  const info = engineInfo(engine);
  if (info.engine === "cohere") return startCohereCapture({ locale, source, file, realtime, env, binary, config, model: info.model, backend });
  const emitter = new EventEmitter();
  if (!binary) {
    queueMicrotask(() => {
      emitter.emit("event", { type: "error", code: "missing_helper", message: "The hark-capture helper is missing. Reinstall hark-tui, or run `npm run build:native` in a source checkout." });
      emitter.emit("exit", 1);
    });
    return { emitter, pause() {}, resume() {}, stop() {}, kill() {} };
  }
  const args = file ? ["file", file, ...(realtime ? ["--realtime"] : [])] : ["listen", "--source", source];
  if (locale) args.push("--locale", locale);
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], env });
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const [events, rest] = splitEvents(buffer + chunk);
    buffer = rest;
    for (const event of events) emitter.emit("event", event);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.on("error", (err) => {
    emitter.emit("event", { type: "error", code: "spawn_failed", message: `Could not start hark-capture: ${err.message}` });
  });
  child.on("exit", (code, signal) => {
    emitter.emit("exit", code ?? (signal ? 1 : 0), stderr);
  });
  child.stdin.on("error", () => {});
  const send = (line) => {
    if (child.stdin.writable) child.stdin.write(line + "\n");
  };
  return {
    emitter,
    pid: child.pid,
    pause: () => send("pause"),
    resume: () => send("resume"),
    stop: () => send("stop"),
    kill: () => child.kill("SIGKILL"),
  };
}

/**
 * The Cohere engine: hark-capture records as usual but skips Apple's recognizer
 * (`--engine raw`) and writes 16 kHz audio to fd 3; a local worker transcribes it utterance by
 * utterance. Status, level and pause/resume work as with the Apple engine.
 */
function startCohereCapture({ locale, source, file, realtime, env, binary, config, model, backend }) {
  const settings = cohereSettings(config, env, { model });
  const emitter = new EventEmitter();
  if (!binary) {
    queueMicrotask(() => {
      emitter.emit("event", { type: "error", code: "missing_helper", message: "The hark-capture helper is missing. Reinstall hark-tui, or run `npm run build:native` in a source checkout." });
      emitter.emit("exit", 1);
    });
    return { emitter, pause() {}, resume() {}, stop() {}, kill() {} };
  }
  let transcriber = null;
  const worker = backend || startWorker({
    model: settings.model,
    speech: settings.speech,
    env,
    onStatus: (e) => {
      if (e.type === "downloading") transcriber?.setStatus(`Downloading the Cohere model (first time only)… ${e.percent ?? 0}%`);
      else if (e.type === "loading") transcriber?.setStatus("Loading the Cohere model…");
    },
  });
  transcriber = createCohereTranscriber({ locale, settings, backend: worker });
  transcriber.setStatus("Starting the Cohere model…");
  transcriber.emitter.on("event", (event) => emitter.emit("event", event));

  const args = file ? ["file", file, ...(realtime ? ["--realtime"] : [])] : ["listen", "--source", source];
  if (locale) args.push("--locale", locale);
  args.push("--engine", "raw");
  const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe", "pipe"], env });
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const [events, rest] = splitEvents(buffer + chunk);
    buffer = rest;
    for (const event of events) {
      if (event.type === "status" && event.state === "listening") Object.assign(event, { model: settings.model, language: transcriber.language });
      // The helper's "stopped" means the audio ended; the last lines may still be on their way.
      if (event.type === "status" && event.state === "stopped") continue;
      emitter.emit("event", event);
    }
  });
  child.stdio[3].on("data", (chunk) => transcriber.push(chunk));
  child.stdio[3].on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.on("error", (err) => {
    emitter.emit("event", { type: "error", code: "spawn_failed", message: `Could not start hark-capture: ${err.message}` });
  });
  let exited = false;
  child.on("close", (code, signal) => {
    if (exited) return;
    exited = true;
    transcriber.end().then((stats) => {
      worker.close?.();
      emitter.emit("event", { type: "status", state: "stopped", segments: stats.segments, requests: stats.requests });
      emitter.emit("exit", code ?? (signal ? 1 : 0), stderr);
    });
  });
  child.stdin.on("error", () => {});
  const send = (line) => {
    if (child.stdin.writable) child.stdin.write(line + "\n");
  };
  return {
    emitter,
    pid: child.pid,
    transcriber,
    pause: () => send("pause"),
    resume: () => send("resume"),
    stop: () => send("stop"),
    kill: () => {
      worker.kill?.();
      child.kill("SIGKILL");
    },
  };
}
