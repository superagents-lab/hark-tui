// Runs Cohere Transcribe on this Mac: a Python worker (cohere_worker.py) with mlx-audio, which
// loads the model once and then transcribes one clip per request.
//
// By default `uv` provides Python and mlx-audio (cached after the first run), so nothing needs
// installing by hand besides uv itself. HARK_PYTHON (or cohere.python in the settings) points at
// a Python that already has mlx-audio instead.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { splitEvents } from "../capture.js";

export const MLX_AUDIO = "mlx-audio==0.6.10";
const WORKER = join(dirname(fileURLToPath(import.meta.url)), "cohere_worker.py");

/** Where uv is: on PATH, or where its installer and Homebrew put it. */
export function findUv(env = process.env) {
  if (env.HARK_UV) return env.HARK_UV;
  const home = env.HOME || homedir();
  // The installer's own choices first (UV_INSTALL_DIR, XDG_BIN_HOME), then its default.
  for (const dir of [...String(env.PATH || "").split(":"), env.UV_INSTALL_DIR, env.XDG_BIN_HOME, join(home, ".local", "bin"), join(home, ".cargo", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (dir && existsSync(join(dir, "uv"))) return join(dir, "uv");
  }
  return null;
}

/** Where huggingface_hub keeps models, as the worker will see it. */
export function hubCache(env = process.env) {
  if (env.HF_HUB_CACHE) return env.HF_HUB_CACHE;
  return join(env.HF_HOME || join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "huggingface"), "hub");
}

/** True if the model's weights are already on this Mac (a folder, or a finished Hugging Face download). */
export function modelDownloaded(model, env = process.env) {
  if (!model) return false;
  if (existsSync(model)) return true;
  const repo = join(hubCache(env), "models--" + model.replace(/\//g, "--"));
  try {
    const snapshot = readFileSync(join(repo, "refs", "main"), "utf8").trim();
    return readdirSync(join(repo, "snapshots", snapshot)).some((name) => name.endsWith(".safetensors") && existsSync(join(repo, "snapshots", snapshot, name)));
  } catch {
    return false;
  }
}

/** uv's official installer. It puts uv in ~/.local/bin, where findUv looks. */
export const UV_INSTALLER = "curl -LsSf https://astral.sh/uv/install.sh | sh";

/**
 * Install uv with its official installer (HARK_UV_INSTALLER replaces the command), leaving the
 * shell's profile alone. `onLine` gets the installer's output line by line. Returns
 * { done, cancel() }: `done` resolves to uv's path, or rejects with why it didn't install.
 */
export function installUv({ env = process.env, onLine = () => {}, timeoutMs = 5 * 60_000 } = {}) {
  const child = spawn("/bin/sh", ["-c", env.HARK_UV_INSTALLER || UV_INSTALLER], {
    env: { ...env, UV_NO_MODIFY_PATH: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let tail = "";
  let canceled = false;
  const take = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
      if (!clean) continue;
      tail = clean;
      onLine(clean);
    }
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
  timer.unref();
  const done = new Promise((resolve, reject) => {
    child.on("error", (err) => reject(new Error(`Couldn't run the uv installer: ${err.message}`)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (canceled) return reject(new Error("Canceled the uv install."));
      const uv = findUv(env);
      if (code === 0 && uv) return resolve(uv);
      reject(new Error(code === 0 ? "The installer finished, but uv isn't in ~/.local/bin." : `uv didn't install${tail ? `: ${tail}` : ` (exit ${code})`}`));
    });
  });
  done.catch(() => {});
  return {
    done,
    cancel() {
      canceled = true;
      child.kill("SIGTERM");
    },
  };
}

/** The command that runs the worker, or null with why not. */
export function workerCommand(model, { python = "", env = process.env } = {}) {
  if (python) return { cmd: python, args: ["-I", WORKER, model] };
  const uv = findUv(env);
  if (!uv) return { problem: "Local Cohere needs uv (https://docs.astral.sh/uv/) or HARK_PYTHON set to a Python with mlx-audio." };
  return { cmd: uv, args: ["run", "--quiet", "--no-project", "--python", "3.12", "--with", MLX_AUDIO, "python", "-I", WORKER, model] };
}

/** True if the Python the worker would use has mlx-audio (only for a configured Python). */
export function pythonHasMlxAudio(python) {
  const r = spawnSync(python, ["-c", "import mlx_audio"], { encoding: "utf8", timeout: 20_000 });
  return r.status === 0;
}

/**
 * Start the worker. onStatus gets {type:"downloading",percent} / {type:"loading"} /
 * {type:"ready",loadMs}. Returns { ready, transcribe(pcm, language), close() }; `ready`
 * rejects if the worker can't start or load the model.
 */
export function startWorker({ model, python = "", env = process.env, onStatus = () => {} } = {}) {
  const command = workerCommand(model, { python, env });
  if (command.problem) {
    const err = Promise.reject(new Error(command.problem));
    err.catch(() => {});
    return { ready: err, transcribe: () => err, close() {} };
  }
  const child = spawn(command.cmd, command.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...env, PYTHONUNBUFFERED: "1" } });
  const waiting = new Map();
  let nextId = 1;
  let buffer = "";
  let stderr = "";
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

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const [events, rest] = splitEvents(buffer + chunk);
    buffer = rest;
    for (const e of events) {
      if (e.id != null && waiting.has(e.id)) {
        const { resolve, reject } = waiting.get(e.id);
        waiting.delete(e.id);
        if (e.error) reject(new Error(e.error));
        else resolve({ text: e.text || "", ms: e.ms });
      } else if (e.type === "ready") {
        onStatus(e);
        markReady(e);
      } else if (e.type === "fatal") {
        fail(`The local model didn't load: ${e.error}`);
      } else if (e.type === "downloading" || e.type === "loading") {
        onStatus(e);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
  child.on("error", (err) => fail(`Could not start the local model: ${err.message}`));
  child.on("exit", (code) => {
    const tail = stderr.trim().split("\n").filter(Boolean).at(-1) || "";
    fail(`The local model stopped (exit ${code})${tail ? `: ${tail}` : ""}`);
  });
  child.stdin.on("error", () => {});

  return {
    ready,
    pid: child.pid,
    transcribe(pcm, language) {
      if (failed) return Promise.reject(failed);
      const id = nextId++;
      const body = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length * 2).toString("base64");
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, language, pcm: body }) + "\n");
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
