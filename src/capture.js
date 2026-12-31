// Runs the native hark-capture helper and turns its JSON lines into events.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COHERE_LOCALES, cohereSettings, createCohereTranscriber } from "./engines/cohere.js";
import { findSpeech, installSpeech, modelDownloaded, SPEECH, speechDir, startWorker } from "./engines/local.js";
import { createTinyasrTranscriber, TINYASR_LOCALES, tinyasrSettings } from "./engines/tinyasr.js";
import { tildePath } from "./store.js";
import { findWorker, installModel, modelInstalled, modelPath, TINYASR, tinyasrDir, tinyasrMissing, tinyasrPack, startWorker as startTinyasrWorker } from "./engines/tinyasr-local.js";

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
 * Cohere Transcribe 2 through speech.cpp (more accurate, especially on Chinese and on speech that
 * mixes languages; the model downloads on first use), or TinyASR (a 30-38 MB language pack per
 * language, quick and light, but weaker than Cohere on Chinese and English).
 */
export const ENGINES = [
  { value: "apple", label: "Apple", engine: "apple", header: "" },
  { value: "cohere", label: "Cohere", engine: "cohere", model: "cohere-transcribe-2.0", size: "2.3 GB", header: " · Cohere" },
  { value: "cohere-nano", label: "Cohere Nano", engine: "cohere", model: "cohere-transcribe-2.0-nano", size: "0.5 GB", header: " · Cohere Nano" },
  { value: "tinyasr", label: "TinyASR", engine: "tinyasr", size: "31–38 MB", header: " · TinyASR" },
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
 * Fetches what a TinyASR recording needs (the voice detector, then the language pack), reporting
 * the lines as they come. Cancelling stops the one in flight and leaves nothing behind.
 */
export function installModels(specs, { env = process.env, onLine = () => {} } = {}) {
  let canceled = false;
  let current = null;
  const done = (async () => {
    for (const spec of specs) {
      if (canceled) throw new Error("Canceled");
      current = installModel(spec, { env, onLine });
      await current.done;
    }
    return specs.map((spec) => modelPath(spec, env));
  })().then(
    (paths) => paths,
    (err) => {
      throw canceled ? new Error("Canceled the TinyASR download.") : err;
    },
  );
  done.catch(() => {});
  return {
    done,
    cancel() {
      canceled = true;
      current?.cancel();
    },
  };
}

/** True when TinyASR can't run: hark's helper isn't built, and the settings name none. */
export function tinyasrNeedsWorker(config = {}, env = process.env) {
  const named = config.tinyasr?.worker;
  // A named helper has to be there; HARK_TINYASR is checked with the other places hark looks.
  if (named) return !existsSync(named);
  return !findWorker(env);
}

/**
 * What each engine family does, as data. An engine value picks a row of ENGINES, whose `engine`
 * is one of these; every call site asks the family instead of testing the name, so a new family
 * is a row plus an entry here, and nothing else.
 *
 * `needs` is what's missing before a recording can run: a `note` for the model menu, and either
 * `blocking` (with the `hint` a recording says instead of starting) or a way to install it.
 */
export const FAMILIES = {
  apple: {
    // The helper finishes its last words quickly, and nothing is left to transcribe after it.
    stopMs: 8_000,
    startCapture: startAppleCapture,
    // Apple's helper lists the languages it knows; there is nothing for hark to list here.
    locales: () => null,
    needs: () => [],
    doctor: () => {
      const others = ENGINES.filter((e) => e.value !== "apple").map((e) => e.value).join(" | ");
      return [true, `apple. Pick another in the New recording dialog, or with --engine ${others}`];
    },
  },
  cohere: {
    // speech.cpp may still be transcribing the last utterances, or still loading its model.
    stopMs: 30_000,
    // The model is part of the engine value (cohere vs cohere-nano), so it comes from the row.
    startCapture: (args) => startCohereCapture({ ...args, model: engineInfo(args.engine ?? "cohere").model }),
    locales: () => ({ supported: COHERE_LOCALES, installed: COHERE_LOCALES }),
    needs: (config, env, engine) => {
      const needs = [];
      if (cohereNeedsSpeech(config, env)) {
        needs.push({
          note: "needs speech.cpp",
          blocking: true,
          hint: "Cohere needs speech.cpp: pick it in the New recording dialog (n) to install it, or run `hark speech install`.",
          start: ({ env: at, onLine }) => installSpeech({ env: at, onLine }),
          button: "Install speech.cpp & Start",
          installing: "Installing speech.cpp…",
          installNote: `Installs speech.cpp ${SPEECH.version} (${SPEECH.size}) to ${tildePath(speechDir(env), env)}.`,
        });
      }
      const c = cohereSettings(config, env, { model: engineInfo(engine).model });
      if (!modelDownloaded(c.model || engineInfo(engine).model, env)) needs.push({ note: `${engineInfo(engine).size} download` });
      return needs;
    },
    doctor: (config, env, engine) => {
      const c = cohereSettings(config, env, { model: engineInfo(engine).model });
      const speech = findSpeech(c.speech, env);
      const model = `${c.model}${modelDownloaded(c.model, env) ? "" : " (downloads on first use)"}`;
      if (speech && !existsSync(speech)) return [false, `${engine}, but the speech you set (${speech}) isn't there`];
      if (!speech) return [false, `${engine}, but speech.cpp isn't installed. Run \`hark speech install\`, or pick ${engine} in the New recording dialog (n).`];
      return [true, `${engine}: ${model} with ${speech}`];
    },
  },
  tinyasr: {
    // It still finishes the sentence it heard.
    stopMs: 15_000,
    startCapture: startTinyasrCapture,
    // One pack serves several locales, so a language counts as installed once its pack is here.
    locales: (env) => ({
      supported: TINYASR_LOCALES,
      installed: TINYASR_LOCALES.filter((tag) => {
        const pack = tinyasrPack(tag);
        return pack && modelInstalled(pack, env);
      }),
    }),
    needs: (config, env, engine, locale) => {
      if (tinyasrNeedsWorker(config, env)) {
        return [{ note: "needs the TinyASR helper", blocking: true, hint: "TinyASR needs its helper: run `npm run build:tinyasr` in a source checkout, or set HARK_TINYASR to one." }];
      }
      // Before a language is picked, there is nothing to say about the model.
      if (!locale) return [];
      const pack = tinyasrPack(locale);
      if (!pack) {
        const which = locale;
        return [{ note: `doesn't know ${which}`, blocking: true, hint: `TinyASR doesn't know the language of "${locale}". Pick another language, or another speech model.` }];
      }
      const missing = tinyasrMissing(locale, env);
      if (!missing.length) return [];
      const size = missing.map((m) => m.size).join(" + ");
      return [{
        note: `${size} download`,
        blocking: true,
        hint: `TinyASR hasn't downloaded the ${locale} model yet: pick TinyASR in the New recording dialog (n) to download it, or run \`hark tinyasr install ${locale}\`.`,
        start: ({ env: at, onLine }) => installModels(missing, { env: at, onLine }),
        button: "Download the model & Start",
        installNote: `Downloads ${missing.map((m) => m.kind).join(" and ")} (${size}) to ${tildePath(tinyasrDir(env), env)}.`,
        installing: "Downloading the TinyASR model…",
      }];
    },
    doctor: (config, env, engine) => {
      const helper = findWorker(env);
      const locale = config.locale || "en-US";
      const pack = tinyasrPack(locale);
      const there = pack && modelInstalled(pack, env);
      if (!helper) return [false, `${engine}, but hark's TinyASR helper isn't built. Run \`npm run build:tinyasr\`, or set HARK_TINYASR to one.`];
      if (!pack) return [true, `${engine} with ${helper}, which doesn't know ${locale}`];
      return [true, `${engine}: the ${locale} model${there ? "" : " (downloads on first use)"} with ${helper}`];
    },
  },
};

/** The family that runs an engine value: an engine hark doesn't know is Apple, as engineInfo has it. */
export function familyFor(engine) {
  return FAMILIES[engineInfo(engine).engine] ?? FAMILIES.apple;
}

/** What an engine still needs before it can transcribe here. */
export function engineNeeds(engine, config = {}, env = process.env, locale = "") {
  return familyFor(engine).needs(config, env, engine, locale);
}

/** How long to wait for the engine to finish after a recording stops. */
export function engineStopMs(engine) {
  return familyFor(engine).stopMs;
}

/** What the header shows for an engine: "" for Apple's, " · Cohere Nano" for the small one. */
export function engineHeader(engine) {
  return engineInfo(engine).header ?? "";
}

/**
 * The engine menu: each row's label carries what's missing, and `needs` is what the dialog reads
 * to offer an install.
 */
export function engineItems(config = {}, env = process.env, locale = "") {
  return ENGINES.map((e) => {
    const needs = engineNeeds(e.value, config, env, locale);
    const label = needs.length ? `${e.label} · ${needs.map((n) => n.note).join(", ")}` : e.label;
    return { value: e.value, label, needs };
  });
}

/** The languages an engine can transcribe, and those whose model is already on this Mac. */
export function listLocales({ env = process.env, binary = findCaptureBinary(env), timeoutMs = 30_000, engine = "apple" } = {}) {
  const fixed = familyFor(engine).locales(env);
  if (fixed) return Promise.resolve(fixed);
  if (!binary) return Promise.reject(new Error("the hark-capture helper is missing"));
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
 * Start capturing with the engine picked. Emits "event" for every helper event and "exit" with
 * the exit code. Returns { emitter, pause(), resume(), stop() }.
 */
export function startCapture(args = {}) {
  return familyFor(args.engine ?? "apple").startCapture(args);
}

/** Apple's recognizer: the helper does the transcribing, and hark only reads its lines. */
function startAppleCapture({ locale, source = "system", file = null, realtime = false, env = process.env, binary = findCaptureBinary(env), engine = "apple", config = {}, backend } = {}) {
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

/**
 * TinyASR: hark-capture streams the raw audio (as for Cohere), and hark's own helper — the model
 * itself — turns it into words, on this Mac. The model must be here already: `needs` says when it
 * isn't, and the dialog (or `hark tinyasr install`) fetches it, so a recording never begins
 * without one and no audio waits on a download.
 */
function startTinyasrCapture({ locale, source = "system", file = null, realtime = false, env, binary, config = {} }) {
  const emitter = new EventEmitter();
  const settings = tinyasrSettings(config, env);
  const pack = tinyasrPack(locale);

  const refuse = (code, message) => {
    queueMicrotask(() => {
      emitter.emit("event", { type: "error", code, message });
      emitter.emit("exit", 1);
    });
    return { emitter, pause() {}, resume() {}, stop() {}, kill() {} };
  };

  if (!pack) return refuse("unsupported_locale", `TinyASR doesn't know the language of "${locale}".`);
  if (binary == null && !findCaptureBinary(env)) return refuse("missing_helper", "The hark-capture helper is missing. Reinstall hark-tui, or run `npm run build:native` in a source checkout.");
  const worker = settings.worker || findWorker(env);
  if (!worker) return refuse("missing_worker", "The TinyASR helper is missing. Run `npm run build:tinyasr` in a source checkout.");
  if (tinyasrMissing(locale, env).length) {
    return refuse("local_model", `The ${locale} model isn't on this Mac yet: pick TinyASR in the New recording dialog (n), or run \`hark tinyasr install ${locale}\`.`);
  }

  const backend = startTinyasrWorker({ locale, env, worker, threads: settings.threads });
  const transcriber = createTinyasrTranscriber({ locale, settings, backend });
  transcriber.emitter.on("event", (event) => emitter.emit("event", event));
  transcriber.setStatus("Loading the TinyASR model…");

  const args = file ? ["file", file, ...(realtime ? ["--realtime"] : [])] : ["listen", "--source", source];
  if (locale) args.push("--locale", locale);
  args.push("--engine", "raw");
  const child = spawn(binary ?? findCaptureBinary(env), args, { stdio: ["pipe", "pipe", "pipe", "pipe"], env });
  let exited = false;
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const [events, rest] = splitEvents(buffer + chunk);
    buffer = rest;
    for (const event of events) {
      if (event.type === "status" && event.state === "listening") Object.assign(event, { model: "tinyasr", language: transcriber?.language || pack.lang });
      if (event.type === "status" && event.state === "stopped") continue;
      emitter.emit("event", event);
    }
  });
  child.stdio[3].on("data", (chunk) => transcriber.push(chunk));
  child.stdio[3].on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  child.on("error", (err) => {
    report({ type: "error", code: "spawn_failed", message: `Could not start hark-capture: ${err.message}` });
  });
  child.on("close", (code, signal) => {
    if (exited) return;
    exited = true;
    transcriber.end().then((stats) => {
      backend.close();
      emitter.emit("event", { type: "status", state: "stopped", segments: stats.lines });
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
      backend.kill();
      child.kill("SIGKILL");
    },
  };
}
