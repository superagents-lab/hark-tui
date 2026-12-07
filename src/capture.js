// Runs the native hark-capture helper and turns its JSON lines into events.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

/** The languages the helper can transcribe, and those whose speech model is already on this Mac. */
export function listLocales({ env = process.env, binary = findCaptureBinary(env), timeoutMs = 30_000 } = {}) {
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
export function startCapture({ locale, source = "system", file = null, realtime = false, env = process.env, binary = findCaptureBinary(env) } = {}) {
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
