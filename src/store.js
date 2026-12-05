// Sessions on disk. Everything an agent needs is plain files under HARK_HOME:
//
//   ~/.hark/
//     config.json                 optional settings
//     current.json                { sessionId, pid } while a session is recording
//     hark.sock                   control socket of the open hark TUI (see control.js)
//     trash/<id>/                 deleted sessions, kept until you empty the folder
//     sessions/<id>/
//       meta.json                 { id, title, locale, source, startedAt, endedAt,
//                                   segments: [{ startedAt, endedAt }] }  one per recording run
//       transcript.jsonl          finalized lines: { n, at, startMs, endMs, text }
//       draft.json                the words still being recognized (overwritten)
//       posts.jsonl               agent results: { n, at, from, section, title, text }
//       transcript.md             written when the session ends
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function harkHome(env = process.env) {
  return env.HARK_HOME || join(homedir(), ".hark");
}

export function sessionsDir(env = process.env) {
  return join(harkHome(env), "sessions");
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, file);
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line cut off mid-write is skipped; the next read sees it whole.
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Config

export const DEFAULT_CONFIG = {
  locale: "",
  replyLanguage: "",
  translateTo: "",
  translateMinutes: 5,
  agent: { block: "", submit: true },
};

export function configPath(env = process.env) {
  return join(harkHome(env), "config.json");
}

export function loadConfig(env = process.env) {
  const raw = readJson(configPath(env), {}) || {};
  return { ...DEFAULT_CONFIG, ...raw, agent: { ...DEFAULT_CONFIG.agent, ...(raw.agent || {}) } };
}

/** The language agents should answer in, from config or the system locale. */
export function languageName(tag) {
  const base = String(tag || "").toLowerCase();
  if (base.startsWith("zh-tw") || base.startsWith("zh-hk") || base.includes("hant")) return "Traditional Chinese";
  if (base.startsWith("zh")) return "Simplified Chinese";
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(base.split(/[-_]/)[0]);
    if (name) return name;
  } catch {
    // fall through
  }
  return "English";
}

export function systemLocale() {
  return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
}

// ---------------------------------------------------------------------------
// Sessions

export function newSessionId(now = new Date(), env = process.env) {
  const pad = (n) => String(n).padStart(2, "0");
  const base = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  let id = base;
  for (let i = 2; existsSync(join(sessionsDir(env), id)); i++) id = `${base}-${i}`;
  return id;
}

export function sessionDir(id, env = process.env) {
  return join(sessionsDir(env), id);
}

/** Reopen a finished session to record more into it. */
export function openSession(id, env = process.env) {
  if (!existsSync(join(sessionDir(id, env), "meta.json"))) throw new Error(`No hark session "${id}". Run \`hark sessions\` to list them.`);
  return new SessionWriter(id, env);
}

export function createSession({ title = "", locale, source }, env = process.env) {
  const id = newSessionId(new Date(), env);
  const dir = sessionDir(id, env);
  mkdirSync(dir, { recursive: true });
  const meta = { id, title, locale, source, startedAt: null, endedAt: null, createdAt: new Date().toISOString() };
  writeJsonAtomic(join(dir, "meta.json"), meta);
  writeFileSync(join(dir, "transcript.jsonl"), "");
  return new SessionWriter(id, env);
}

export class SessionWriter {
  constructor(id, env = process.env) {
    this.id = id;
    this.env = env;
    this.dir = sessionDir(id, env);
    this.count = readJsonl(join(this.dir, "transcript.jsonl")).length;
    this.audioStartedAt = null;
  }

  meta() {
    return readJson(join(this.dir, "meta.json"), {});
  }

  updateMeta(patch) {
    const next = { ...this.meta(), ...patch };
    writeJsonAtomic(join(this.dir, "meta.json"), next);
    return next;
  }

  /**
   * The audio clock started (epoch ms): a new recording run begins. Line times are
   * this plus the line's offset.
   */
  markStarted(startedAt) {
    this.audioStartedAt = startedAt;
    const meta = this.meta();
    const iso = new Date(startedAt).toISOString();
    this.updateMeta({ startedAt: meta.startedAt || iso, endedAt: null, segments: [...segmentsOf(meta), { startedAt: iso, endedAt: null }] });
  }

  appendFinal({ text, startMs, endMs }) {
    const clean = String(text || "").trim();
    if (!clean) return null;
    const base = this.audioStartedAt ?? Date.now();
    const line = {
      n: ++this.count,
      at: new Date(base + (startMs || 0)).toISOString(),
      startMs,
      endMs,
      text: clean,
    };
    appendFileSync(join(this.dir, "transcript.jsonl"), JSON.stringify(line) + "\n");
    return line;
  }

  writeDraft(draft) {
    const file = join(this.dir, "draft.json");
    if (!draft || !draft.text) {
      rmSync(file, { force: true });
      return;
    }
    writeJsonAtomic(file, { text: draft.text, updatedAt: new Date().toISOString() });
  }

  finish() {
    this.writeDraft(null);
    const now = new Date().toISOString();
    const segments = segmentsOf(this.meta()).map((seg) => (seg.endedAt ? seg : { ...seg, endedAt: now }));
    const meta = this.updateMeta({ endedAt: now, segments });
    writeFileSync(join(this.dir, "transcript.md"), renderMarkdown(meta, readTranscript(this.id, {}, this.env), readPosts(this.id, this.env)));
    return meta;
  }
}

/** Recording runs; sessions from before segments existed count as one. */
export function segmentsOf(meta) {
  if (Array.isArray(meta.segments)) return meta.segments;
  return meta.startedAt ? [{ startedAt: meta.startedAt, endedAt: meta.endedAt || null }] : [];
}

/** Time actually recorded, across runs. An open run counts up to `now`. */
export function recordedMs(meta, now = Date.now()) {
  return segmentsOf(meta).reduce((sum, seg) => {
    const start = Date.parse(seg.startedAt);
    const end = seg.endedAt ? Date.parse(seg.endedAt) : now;
    return sum + (Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0);
  }, 0);
}

export function setCurrent(id, env = process.env) {
  mkdirSync(harkHome(env), { recursive: true });
  writeJsonAtomic(join(harkHome(env), "current.json"), { sessionId: id, pid: process.pid });
}

export function clearCurrent(id, env = process.env) {
  const file = join(harkHome(env), "current.json");
  const cur = readJson(file);
  if (cur && cur.sessionId === id) rmSync(file, { force: true });
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** The session being recorded right now, if any. */
export function currentSession(env = process.env) {
  const cur = readJson(join(harkHome(env), "current.json"));
  if (!cur || !alive(cur.pid)) return null;
  return cur.sessionId;
}

export function listSessions(env = process.env) {
  const dir = sessionsDir(env);
  if (!existsSync(dir)) return [];
  const recording = currentSession(env);
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "meta.json")))
    .sort()
    .reverse()
    .map((id) => {
      const meta = readJson(join(dir, id, "meta.json"), {});
      const lines = readJsonl(join(dir, id, "transcript.jsonl"));
      const posts = readJsonl(join(dir, id, "posts.jsonl"));
      return {
        ...meta,
        id,
        lines: lines.length,
        posts: posts.length,
        durationMs: recordedMs(meta),
        preview: lines[0]?.text || "",
        lastAt: lines.at(-1)?.at || null,
        recording: id === recording,
      };
    });
}

export function renameSession(id, title, env = process.env) {
  const file = join(sessionDir(id, env), "meta.json");
  if (!id || !existsSync(file)) throw new Error(`No hark session "${id}". Run \`hark sessions\` to list them.`);
  const meta = { ...readJson(file, {}), title: String(title || "").trim() };
  writeJsonAtomic(file, meta);
  return meta;
}

/** Move a session to HARK_HOME/trash. Refuses the one being recorded. */
export function deleteSession(id, env = process.env) {
  if (!id || !existsSync(join(sessionDir(id, env), "meta.json"))) throw new Error(`No hark session "${id}". Run \`hark sessions\` to list them.`);
  if (currentSession(env) === id) throw new Error(`Session ${id} is recording. Stop it first (\`hark stop\`).`);
  const trash = join(harkHome(env), "trash");
  mkdirSync(trash, { recursive: true });
  let dest = join(trash, id);
  for (let i = 2; existsSync(dest); i++) dest = join(trash, `${id}-${i}`);
  renameSync(sessionDir(id, env), dest);
  return dest;
}

/** Resolve `--session`: an explicit id, else the one recording now, else the newest. */
export function resolveSession(id, env = process.env) {
  if (id) {
    if (!existsSync(join(sessionDir(id, env), "meta.json"))) throw new Error(`No hark session "${id}". Run \`hark sessions\` to list them.`);
    return id;
  }
  const current = currentSession(env);
  if (current) return current;
  const newest = listSessions(env)[0];
  if (!newest) throw new Error("No hark sessions yet. Start one with `hark`.");
  return newest.id;
}

export function readMeta(id, env = process.env) {
  return readJson(join(sessionDir(id, env), "meta.json"), {});
}

export function readDraft(id, env = process.env) {
  return readJson(join(sessionDir(id, env), "draft.json"));
}

/**
 * Parse `--since`: "all", a duration ("90s", "10m", "1h", "1h30m"), or an ISO time.
 * Returns the cutoff in epoch ms, or null for everything.
 */
export function parseSince(value, now = Date.now()) {
  if (value == null || value === "" || value === "all") return null;
  const text = String(value).trim();
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(h|m|s)/gi)];
  if (parts.length && parts.map((p) => p[0]).join("").replace(/\s/g, "") === text.replace(/\s/g, "")) {
    const ms = parts.reduce((sum, [, n, unit]) => sum + Number(n) * { h: 3_600_000, m: 60_000, s: 1000 }[unit.toLowerCase()], 0);
    return now - ms;
  }
  if (/^\d+$/.test(text)) return now - Number(text) * 60_000;
  const at = Date.parse(text);
  if (Number.isFinite(at)) return at;
  throw new Error(`Can't read --since "${value}". Use all, 90s, 10m, 1h, or an ISO time.`);
}

export function readTranscript(id, { since = null, after = 0 } = {}, env = process.env) {
  const lines = readJsonl(join(sessionDir(id, env), "transcript.jsonl"));
  return lines.filter((line) => line.n > after && (since == null || Date.parse(line.at) >= since));
}

export function readPosts(id, env = process.env) {
  return readJsonl(join(sessionDir(id, env), "posts.jsonl"));
}

export const SECTIONS = ["summary", "answer", "translation", "note", "action-items"];

export function appendPost(id, { from = "agent", section = "note", title = "", text }, env = process.env) {
  const clean = String(text || "").trim();
  if (!clean) throw new Error("Nothing to post: pass the text as an argument or on stdin.");
  const file = join(sessionDir(id, env), "posts.jsonl");
  const n = readJsonl(file).length + 1;
  const post = { n, at: new Date().toISOString(), from: String(from), section: String(section), title: String(title || ""), text: clean };
  appendFileSync(file, JSON.stringify(post) + "\n");
  return post;
}

function hhmmss(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatTranscriptText(lines) {
  return lines.map((line) => `[${hhmmss(line.at)}] ${line.text}`).join("\n");
}

export function renderMarkdown(meta, lines, posts = []) {
  const out = [`# ${meta.title || `Meeting ${meta.id}`}`, ""];
  const started = meta.startedAt ? new Date(meta.startedAt).toLocaleString() : "—";
  out.push(`- Started: ${started}`);
  if (meta.endedAt) out.push(`- Ended: ${new Date(meta.endedAt).toLocaleString()}`);
  out.push(`- Language: ${meta.locale || "—"} · Source: ${meta.source || "—"}`, "");
  for (const post of posts) {
    out.push(`## ${post.title || post.section} (${post.from}, ${hhmmss(post.at)})`, "", post.text, "");
  }
  out.push("## Transcript", "");
  for (const line of lines) out.push(`**${hhmmss(line.at)}** ${line.text}`, "");
  return out.join("\n");
}
