// Sessions on disk. Everything an agent needs is plain files under HARK_HOME:
//
//   ~/.hark/
//     config.json                 optional settings
//     current.json                { sessionId, pid } while a session is recording
//     hark.sock                   control socket of the open hark TUI (see control.js)
//     trash/<id>/                 deleted sessions, kept until you empty the folder
//     sessions/<id>/
//       meta.json                 { id, title, locale, source, startedAt, endedAt,
//                                   runs: [{ startedAt, endedAt, pausedMs, pausedAt }] }
//                                   one per recording run; pauses don't count as recorded
//       transcript.jsonl          finalized lines: { n, at, startMs, endMs, text }; a line
//                                   transcribed again comes again with the same n, its new
//                                   text and revisedAt (readTranscript keeps the newest)
//       draft.json                the words still being recognized (overwritten)
//       posts.jsonl               agent results: { n, at, from, section, title, text, segment }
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
import { rulesFor, segmentLines, SEGMENTATION } from "./segments.js";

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

/**
 * The lines of a transcript file: one per n, in order, each with its newest text. A revision is
 * appended as the line again, so the first text stays in the file.
 */
function linesOf(records) {
  const byN = new Map();
  for (const r of records) byN.set(r.n, byN.has(r.n) ? { ...byN.get(r.n), ...r } : r);
  return [...byN.values()];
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
  // Automatic notes, run once per finished segment (see notes.js): one of the agents hark knows
  // (agent, model: "" for its default, effort: how hard it thinks), whether every recording takes
  // them (auto), and whether hark has asked about them (asked: it does once, the first time a
  // recording is on screen).
  notes: { agent: "", model: "", effort: "low", command: "", auto: false, asked: false },
};

export function configPath(env = process.env) {
  return join(harkHome(env), "config.json");
}

export function loadConfig(env = process.env) {
  const raw = readJson(configPath(env), {}) || {};
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    notes: { ...DEFAULT_CONFIG.notes, ...(raw.notes || {}) },
  };
}

/**
 * Change settings in config.json, keeping what's there: each key of `patch` merges into the
 * object of that name, or replaces a plain value. Returns the settings as loadConfig reads them.
 */
export function saveConfig(patch, env = process.env) {
  const file = configPath(env);
  const raw = readJson(file, {}) || {};
  for (const [key, value] of Object.entries(patch)) {
    raw[key] = value && typeof value === "object" && !Array.isArray(value) ? { ...(raw[key] || {}), ...value } : value;
  }
  mkdirSync(harkHome(env), { recursive: true });
  writeJsonAtomic(file, raw);
  return loadConfig(env);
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

/** The language notes are written in: config.replyLanguage, else this Mac's. */
export function replyLanguage(config = {}) {
  return config.replyLanguage || languageName(systemLocale());
}

export function systemLocale() {
  return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
}

/** The language meetings are in until someone picks another: most meetings hark hears are in English. */
export const DEFAULT_LOCALE = "en-US";

/** A locale as people read it: "English (United States)", "Chinese (China)". */
export function localeLabel(tag) {
  try {
    return new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" }).of(tag) || tag;
  } catch {
    return tag;
  }
}

/** The languages earlier recordings listened for, newest first, each once. */
export function recentLocales(env = process.env) {
  const dir = sessionsDir(env);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const id of readdirSync(dir).sort().reverse()) {
    const locale = readJson(join(dir, id, "meta.json"), {}).locale;
    if (locale && !out.includes(locale)) out.push(locale);
  }
  return out;
}

/** The speech models earlier recordings used, newest first, each once ("apple" for older ones). */
export function recentEngines(env = process.env) {
  const dir = sessionsDir(env);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const id of readdirSync(dir).sort().reverse()) {
    const engine = readJson(join(dir, id, "meta.json"), {}).engine || "apple";
    if (!out.includes(engine)) out.push(engine);
  }
  return out;
}

/** The language a new recording listens for: the last one picked, else config's, else English. */
export function defaultLocale(config = {}, env = process.env) {
  return recentLocales(env)[0] || config.locale || DEFAULT_LOCALE;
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

export function createSession({ title = "", locale, source, engine = "apple" }, env = process.env) {
  const id = newSessionId(new Date(), env);
  const dir = sessionDir(id, env);
  mkdirSync(dir, { recursive: true });
  const meta = { id, title, locale, source, engine, segmentation: SEGMENTATION, startedAt: null, endedAt: null, createdAt: new Date().toISOString() };
  writeJsonAtomic(join(dir, "meta.json"), meta);
  writeFileSync(join(dir, "transcript.jsonl"), "");
  return new SessionWriter(id, env);
}

export class SessionWriter {
  constructor(id, env = process.env) {
    this.id = id;
    this.env = env;
    this.dir = sessionDir(id, env);
    this.count = linesOf(readJsonl(join(this.dir, "transcript.jsonl"))).reduce((n, line) => Math.max(n, line.n || 0), 0);
    this.audioStartedAt = null;
    this.recent = new Map(); // lines written by this run, by n, for revisions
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
    this.updateMeta({ startedAt: meta.startedAt || iso, endedAt: null, runs: [...runsOf(meta), { startedAt: iso, endedAt: null }] });
  }

  /** Pausing and resuming: paused time isn't recorded time. */
  markPaused(at = Date.now()) {
    this.updateLastRun((run) => (run.pausedAt ? run : { ...run, pausedAt: new Date(at).toISOString() }));
  }

  markResumed(at = Date.now()) {
    this.updateLastRun(closePause(at));
  }

  updateLastRun(change) {
    const runs = runsOf(this.meta());
    if (!runs.length || runs.at(-1).endedAt) return;
    this.updateMeta({ runs: [...runs.slice(0, -1), change(runs.at(-1))] });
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
    this.recent.set(line.n, line);
    return line;
  }

  /** Line n was transcribed again: append it with its new text. Returns the line, or null. */
  reviseLine(n, text) {
    const clean = String(text || "").trim();
    const before = this.recent.get(n) || readTranscript(this.id, {}, this.env).find((l) => l.n === n);
    if (!clean || !before || clean === before.text) return null;
    const line = { ...before, text: clean, revisedAt: new Date().toISOString() };
    appendFileSync(join(this.dir, "transcript.jsonl"), JSON.stringify(line) + "\n");
    this.recent.set(n, line);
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
    const runs = runsOf(this.meta()).map((run) => (run.endedAt ? run : { ...closePause(Date.parse(now))(run), endedAt: now }));
    const meta = this.updateMeta({ endedAt: now, runs });
    writeMarkdown(this.id, this.env);
    return meta;
  }
}

/** Recording runs (one per start or continue); older sessions count as one. */
export function runsOf(meta) {
  if (Array.isArray(meta.runs)) return meta.runs;
  if (Array.isArray(meta.segments)) return meta.segments; // what runs were called at first
  return meta.startedAt ? [{ startedAt: meta.startedAt, endedAt: meta.endedAt || null }] : [];
}

/** End a run's pause in progress, adding it to the run's paused time. */
function closePause(at) {
  return (run) => {
    if (!run.pausedAt) return run;
    const { pausedAt, ...rest } = run;
    return { ...rest, pausedMs: (run.pausedMs || 0) + Math.max(0, at - Date.parse(pausedAt)) };
  };
}

/** One run's recorded time: start to end (or `now`), less its pauses. */
export function runMs(run, now = Date.now()) {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  const pausing = run.pausedAt ? Math.max(0, end - Date.parse(run.pausedAt)) : 0;
  return Math.max(0, end - start - (run.pausedMs || 0) - pausing);
}

/** Time actually recorded, across runs, without pauses. An open run counts up to `now`. */
export function recordedMs(meta, now = Date.now()) {
  return runsOf(meta).reduce((sum, run) => sum + runMs(run, now), 0);
}

/**
 * How long a session is: its recorded time, except for a file, which is transcribed
 * faster than it plays, so its length is the audio's.
 */
export function sessionLength(meta, lines) {
  if (meta.source !== "file") return recordedMs(meta);
  if (!lines.length) return 0;
  const last = lines.at(-1);
  return Math.max(0, Date.parse(last.at) + ((last.endMs ?? 0) - (last.startMs ?? 0)) - Date.parse(lines[0].at));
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
      const lines = linesOf(readJsonl(join(dir, id, "transcript.jsonl")));
      const posts = readJsonl(join(dir, id, "posts.jsonl"));
      return {
        ...meta,
        id,
        lines: lines.length,
        posts: posts.length,
        durationMs: sessionLength(meta, lines),
        preview: lines[0]?.text || "",
        lastAt: lines.at(-1)?.at || null,
        recording: id === recording,
      };
    });
}

/**
 * Name a session. `by: "notes"` marks a name the meeting notes gave it, which later notes may
 * replace (a meeting recorded again into its session gets new notes); a name given any other
 * way is the person's, and stays.
 */
export function renameSession(id, title, env = process.env, { by = "" } = {}) {
  const file = join(sessionDir(id, env), "meta.json");
  if (!id || !existsSync(file)) throw new Error(`No hark session "${id}". Run \`hark sessions\` to list them.`);
  const { titleBy, ...rest } = readJson(file, {});
  const meta = { ...rest, title: String(title || "").trim(), ...(by ? { titleBy: by } : {}) };
  writeJsonAtomic(file, meta);
  if (meta.endedAt) writeMarkdown(id, env);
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
  const lines = linesOf(readJsonl(join(sessionDir(id, env), "transcript.jsonl")));
  return lines.filter((line) => line.n > after && (since == null || Date.parse(line.at) >= since));
}

export function readPosts(id, env = process.env) {
  return readJsonl(join(sessionDir(id, env), "posts.jsonl"));
}

// recap: notes on one segment · overview: the meeting so far, written by earlier versions (not shown)
// summary: notes on the whole meeting · answer, translation: replies to a request
export const SECTIONS = ["recap", "overview", "summary", "answer", "translation", "action-items", "note"];

export function appendPost(id, { from = "agent", section = "note", title = "", text, segment = null }, env = process.env) {
  const clean = String(text || "").trim();
  if (!clean) throw new Error("Nothing to post: pass the text as an argument or on stdin.");
  if (!SECTIONS.includes(section)) throw new Error(`Unknown section "${section}". Use one of: ${SECTIONS.join(", ")}.`);
  const seg = segment == null || segment === "" ? null : Number(segment);
  if (seg != null && !(Number.isInteger(seg) && seg > 0)) throw new Error(`--segment must be a segment number, not "${segment}".`);
  if (section === "recap" && seg == null) throw new Error("A recap is about one segment: add --segment <n>.");
  const file = join(sessionDir(id, env), "posts.jsonl");
  const n = readJsonl(file).length + 1;
  const post = { n, at: new Date().toISOString(), from: String(from), section, title: String(title || ""), text: clean };
  if (seg != null) post.segment = seg;
  appendFileSync(file, JSON.stringify(post) + "\n");
  // transcript.md is written when the session ends, but its meeting notes come after: keep it up to date.
  const meta = readMeta(id, env);
  if (meta.endedAt) writeMarkdown(id, env, meta);
  return post;
}

/** Write the session's transcript.md from its files. */
export function writeMarkdown(id, env = process.env, meta = readMeta(id, env)) {
  writeFileSync(join(sessionDir(id, env), "transcript.md"), renderMarkdown(meta, readTranscript(id, {}, env), readPosts(id, env)));
}

function hhmm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function hhmmss(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatTranscriptText(lines) {
  return lines.map((line) => `[${hhmmss(line.at)}] ${line.text}`).join("\n");
}

/** The newest post of a section, e.g. the current overview. */
export function latestPost(posts, section) {
  return posts.filter((p) => p.section === section).at(-1) || null;
}

/**
 * The session as one Markdown document: notes first (the newest summary, else the
 * newest overview), then each segment's recap and the answers about it, then the rest
 * of what agents posted, then the transcript by segment.
 */
/**
 * Meeting notes as a part of the session's page: their first heading, which names the meeting,
 * goes when it's the page's title already, and their headings go a level down, under "Notes".
 */
function nestNotes(text, title = "") {
  const lines = String(text).trim().split("\n");
  const first = lines[0]?.match(/^#\s+(.*?)\s*#*$/);
  if (first && first[1].replace(/\*\*/g, "").trim() === String(title).trim()) {
    lines.shift();
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  let fenced = false;
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      return !fenced && /^#{1,5}\s/.test(line) ? `#${line}` : line;
    })
    .join("\n");
}

export function renderMarkdown(meta, lines, posts = []) {
  const out = [`# ${meta.title || `Meeting ${meta.id}`}`, ""];
  const started = meta.startedAt ? new Date(meta.startedAt).toLocaleString() : "—";
  out.push(`- Started: ${started}`);
  if (meta.endedAt) out.push(`- Ended: ${new Date(meta.endedAt).toLocaleString()}`);
  out.push(`- Language: ${meta.locale || "—"} · Source: ${meta.source || "—"}`, "");

  const segments = segmentLines(lines, rulesFor(meta));
  const span = (seg) => `${hhmm(seg.startAt)}–${hhmm(seg.endAt)}`;
  const heading = (post) => `${post.title || post.section} (${post.from}, ${hhmmss(post.at)})`;
  const notes = latestPost(posts, "summary") || latestPost(posts, "overview");
  if (notes) out.push("## Notes", "", nestNotes(notes.text, meta.title), "");

  const bySegment = segments.filter((seg) => posts.some((p) => p.segment === seg.id));
  if (bySegment.length) {
    out.push("## Segments", "");
    for (const seg of bySegment) {
      out.push(`### ${seg.id} · ${span(seg)}`, "");
      for (const post of posts.filter((p) => p.segment === seg.id)) {
        if (post.section === "recap") out.push(post.text, "");
        else out.push(`**${heading(post)}**`, "", post.text, "");
      }
    }
  }
  const rest = posts.filter((p) => p.segment == null && p !== notes && p.section !== "overview");
  if (rest.length) {
    out.push("## From agents", "");
    for (const post of rest) out.push(`### ${heading(post)}`, "", post.text, "");
  }

  out.push("## Transcript", "");
  for (const seg of segments) {
    out.push(`### ${seg.id} · ${span(seg)}`, "");
    for (const line of seg.lines) out.push(`**${hhmmss(line.at)}** ${line.text}`, "");
  }
  return out.join("\n");
}
