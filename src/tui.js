// The terminal app: the recordings list, a recording, the capture helper, the control socket
// agents use, and handing requests to the person's agent. tui runs the terminal (keys, mouse,
// paste, Unicode widths, screen diffing); this file keeps hark's state and draws it with
// `drawHark` from view.js.
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { matchesShortcut, runApp } from "tui";
import { agentServer } from "tui/agent";
import { cohereNeedsSpeech, engineInfo, engineItems, listLocales, resolveEngine, startCapture } from "./capture.js";
import { changedRanges } from "./align.js";
import { installSpeech, SPEECH, speechDir } from "./engines/local.js";
import { serveControl } from "./control.js";
import { installSkill, removeSkill, skillStatus } from "./skill.js";
import { DEFAULT_EFFORT, NOTE_AGENTS, NOTE_LANGUAGES, NotesWorker, effortsFor, installed, listModels, notesRunner, testRunner } from "./notes.js";
import {
  clearCurrent,
  createSession,
  currentSession,
  deleteSession,
  listSessions,
  loadConfig,
  openSession,
  readMeta,
  readPosts,
  readTranscript,
  recordedMs,
  renameSession,
  sessionLength,
  runsOf,
  sessionDir,
  setCurrent,
  defaultLocale as lastLocale,
  localeLabel,
  recentEngines,
  recentLocales,
  replyLanguage,
  saveConfig,
} from "./store.js";
import { rulesFor, segmentLines } from "./segments.js";
import { palette } from "./theme.js";
import { drawHark } from "./view.js";

/** Terminal background brightness via OSC 11 (defaults to dark). Asked before tui takes the terminal. */
function detectDark(timeoutMs = 150) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return Promise.resolve(true);
  return new Promise((resolve) => {
    let reply = "";
    const done = (dark) => {
      clearTimeout(timer);
      stdin.off("data", listen);
      stdin.setRawMode(false);
      stdin.pause();
      resolve(dark);
    };
    const listen = (data) => {
      reply += data.toString();
      const m = /\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(reply);
      if (!m) return;
      const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
      done(0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", listen);
    stdout.write("\x1b]11;?\x1b\\");
  });
}

/** A key as the terminal sends it, from a shortcut: what a click on a footer key presses. */
export function keyFor(shortcut) {
  const name = { esc: "escape", space: " " }[shortcut] ?? shortcut;
  const single = [...name].length === 1;
  return {
    name: single ? "char" : name,
    text: single ? name : "",
    base: single ? (name === " " ? "space" : name.toLowerCase()) : name,
    event: "press",
    ctrl: false,
    alt: false,
    shift: false,
    alone: true,
  };
}

/** Recorded time of a recording in progress: earlier runs, plus this one without its pauses. */
function elapsedMs(r, now = Date.now()) {
  if (!r.startedAt) return r.priorMs;
  const pausing = r.pausedAt ? now - r.pausedAt : 0;
  return r.priorMs + Math.max(0, now - r.startedAt - r.pausedMs - pausing);
}

const RECORDING_PHASES = new Set(["preparing", "downloading", "starting", "listening", "paused", "stopping"]);
// How long the words a second pass changed stay lit.
const REVISION_MARK_MS = 3000;

/** MCP agent bridge (`hark mcp`): lets AI agents inspect (`snapshot`) and drive (`act`) a running hark. */
export const harkAgent = () => agentServer({ name: "hark", allow: () => true });

/**
 * Opens on the recordings list, or straight into a recording with `start` (and
 * `continueId` to record more into an existing session). Resolves when hark quits,
 * with the ids of the sessions recorded into.
 */
export async function runTui(options = {}) {
  const env = options.env || process.env;
  const config = loadConfig(env);
  // The speech model asked for with --engine, HARK_ENGINE or the settings; without any, a new
  // recording uses the one picked last time (see defaultEngine).
  let askedEngine = null;
  let engineProblem = "";
  try {
    if (options.engine || env.HARK_ENGINE || config.engine) askedEngine = resolveEngine(options.engine, config, env);
  } catch (err) {
    engineProblem = err.message;
  }

  let dark = options.theme === "light" ? false : options.theme === "dark" ? true : await detectDark();
  let colors = palette(dark);

  // What's on screen, apart from the session data itself.
  const ui = {
    view: "library",
    scroll: null, // the transcript's first row in view; null follows the newest line
    postScroll: null, // the notes panel's; null follows the newest post
    notice: "",
    error: "",
    modal: null,
    selectedSegment: null, // a segment picked with [ ]; null follows the live end
    pinSegment: false, // scroll both panes to the selected segment until you scroll
    now: Date.now(),
  };
  const library = { sessions: [], selected: 0 };
  let viewing = null; // { id, meta, lines, posts }: the session open in the session view
  let rec = null; // the recording in progress, if any
  const recorded = [];
  let app = null; // tui's app, once it runs
  let closed = false;
  let quitting = false;
  let noticeTimer = null;
  let control = null;
  let notes = null; // the NotesWorker, for one session at a time

  function viewModel() {
    if (ui.view === "library") {
      return {
        ...ui,
        library,
        recording: rec ? { id: rec.id, elapsedMs: elapsedMs(rec), paused: rec.phase === "paused" } : null,
      };
    }
    const live = Boolean(rec && rec.id === viewing.id);
    const elsewhere = !live && currentSession(env) === viewing.id ? viewing.id : null;
    return {
      ...ui,
      view: "session",
      sessionId: viewing.id,
      title: viewing.meta.title || "",
      locale: live ? rec.locale : viewing.meta.locale,
      source: live ? rec.source : viewing.meta.source,
      engine: live ? rec.engine : viewing.meta.engine || "apple",
      phase: live ? rec.phase : "ended",
      downloadPercent: live ? rec.downloadPercent : 0,
      startedAt: live ? rec.startedAt : null,
      elapsedMs: live ? elapsedMs(rec) : 0,
      durationMs: sessionLength(viewing.meta, viewing.lines),
      levelDb: live ? rec.levelDb : null,
      lines: viewing.lines,
      draft: live ? rec.draft : "",
      marks: live ? rec.marks : null,
      posts: viewing.posts,
      runs: runsOf(viewing.meta),
      segments: segmentLines(viewing.lines, rulesFor(viewing.meta)),
      otherRecording: rec && !live ? rec.id : elsewhere,
      notes: notes?.sessionId === viewing.id
        ? { configured: true, enabled: notes.enabled, from: notes.from, ...notes.status }
        : { configured: Boolean(notesRunner(config.notes)), enabled: false },
    };
  }

  /** Draws the change: tui draws once for any number of changes in one turn of the event loop. */
  const schedule = () => {
    if (!closed) app?.frame.redraw();
  };

  /** A message in the footer. Errors from a failed recording stay until dismissed. */
  function setNotice(message, isError = false, sticky = false) {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    ui.notice = isError ? "" : message;
    ui.error = isError ? message : "";
    if (!sticky) {
      noticeTimer = setTimeout(() => {
        ui.notice = "";
        ui.error = "";
        schedule();
      }, isError ? 8000 : 4000);
      noticeTimer.unref();
    }
    schedule();
  }

  // ---- Recordings list ----

  function refreshLibrary() {
    library.sessions = listSessions(env);
    library.selected = Math.max(0, Math.min(library.selected, library.sessions.length - 1));
  }

  function showLibrary(selectId) {
    unwatchViewing();
    viewing = null;
    ui.view = "library";
    refreshLibrary();
    const idx = selectId ? library.sessions.findIndex((s) => s.id === selectId) : -1;
    if (idx >= 0) library.selected = idx;
    schedule();
  }

  const selectedSession = () => library.sessions[library.selected] || null;

  // ---- Session view ----

  let watched = [];
  function unwatchViewing() {
    for (const file of watched) unwatchFile(file, reloadViewing);
    watched = [];
  }

  function showSession(id) {
    unwatchViewing();
    viewing = { id, meta: readMeta(id, env), lines: readTranscript(id, {}, env), posts: readPosts(id, env) };
    Object.assign(ui, { view: "session", scroll: null, postScroll: null, selectedSegment: null, pinSegment: false });
    const dir = sessionDir(id, env);
    watched = ["transcript.jsonl", "posts.jsonl", "meta.json"].map((f) => join(dir, f));
    for (const file of watched) watchFile(file, { interval: 400 }, reloadViewing);
    // The first time a recording is on screen, hark asks how to take notes, once: after Done or
    // Cancel, m (or the ? menu) opens the dialog again.
    if (!config.notes.asked && !notesRunner(config.notes) && !ui.modal) notesSettings(id);
    schedule();
  }

  /** Files changed: an agent posted, another process wrote, or the session was deleted. */
  function reloadViewing() {
    if (!viewing) return;
    const { id } = viewing;
    if (!existsSync(join(sessionDir(id, env), "meta.json"))) {
      showLibrary();
      setNotice(`Session ${id} was deleted.`);
      return;
    }
    viewing.meta = readMeta(id, env);
    viewing.lines = readTranscript(id, {}, env);
    const posts = readPosts(id, env);
    if (posts.length > viewing.posts.length) {
      // Automatic notes arrive every segment; a post from someone's agent gets a notice.
      const fresh = posts.slice(viewing.posts.length);
      const reply = fresh.filter((p) => !["recap", "overview"].includes(p.section)).at(-1);
      if (reply) setNotice(`${reply.from} posted ${reply.title || reply.section}${reply.segment ? ` on segment ${reply.segment}` : ""}`);
    }
    viewing.posts = posts;
    schedule();
  }

  // ---- Recording ----

  /** The language a new recording listens for: the last one picked, else config's, else English. */
  function defaultLocale() {
    return lastLocale(config, env);
  }

  /** The speech model a new recording uses: the one asked for, else the last one picked, else Apple. */
  function defaultEngine() {
    if (askedEngine) return askedEngine;
    const last = recentEngines(env)[0];
    return last && engineInfo(last).value === last ? last : "apple";
  }

  // The languages each engine supports, for the language list. Apple's come from the helper,
  // asked once in the background.
  const locales = { apple: null };
  listLocales({ env, engine: "apple" }).then((found) => {
    locales.apple = found;
    if (ui.modal?.kind === "record") {
      ui.modal.languages = languageItems(ui.modal.locale, ui.modal.engine);
      schedule();
    }
  }, () => {});
  listLocales({ engine: "cohere" }).then((found) => (locales.cohere = found));

  /** Throws when the speech model can't run here, so nothing is recorded without a transcript. */
  function requireRunner(engine) {
    if (engineInfo(engine).engine === "cohere" && cohereNeedsSpeech(config, env)) {
      throw new Error("Cohere needs speech.cpp: pick it in the New recording dialog (n) to install it, or run `hark speech install`.");
    }
  }

  /** Start a new session, or continue `continueId`. Throws if one is already recording. */
  function startRecording({ continueId = null, locale = "", source = "", file = null, realtime = false, title = "", engine = "" } = {}) {
    if (rec) throw new Error(`Already recording ${rec.id}. Stop it first (x, or \`hark stop\`).`);
    const other = currentSession(env);
    if (other) throw new Error(`Session ${other} is recording in another hark. Stop that one first.`);
    let writer;
    if (continueId) {
      writer = openSession(continueId, env);
      const meta = writer.meta();
      locale = locale || meta.locale || defaultLocale();
      source = file ? "file" : source || (meta.source === "mic" ? "mic" : "system");
      // More of the same meeting: the same speech model, unless one was asked for.
      engine = engine || askedEngine || meta.engine || "apple";
      requireRunner(engine);
      // A file read into an earlier session (hark start --continue <id> --file …) is its source.
      if (file) source = "file";
    } else {
      locale = locale || defaultLocale();
      source = file ? "file" : source || "system";
      engine = engine || defaultEngine();
      requireRunner(engine);
      writer = createSession({ title: title || (file ? basename(file) : ""), locale, source, engine }, env);
    }
    setCurrent(writer.id, env);
    const r = {
      id: writer.id,
      writer,
      locale,
      source,
      engine,
      file,
      phase: "preparing",
      downloadPercent: 0,
      startedAt: null,
      priorMs: recordedMs(writer.meta()),
      pausedMs: 0,
      pausedAt: null,
      levelDb: null,
      draft: "",
      draftTimer: null,
      lineOf: new Map(), // the engine's line ids → line numbers in the transcript
      unsettled: new Set(), // lines the engine may still transcribe again
      marks: new Map(), // n → the ranges of its text a second pass just changed, shown for a while
      error: "",
      stopping: null,
    };
    rec = r;
    if (!recorded.includes(r.id)) recorded.push(r.id);
    if ((writer.meta().engine || "apple") !== engine) writer.updateMeta({ engine });
    r.capture = startCapture({ locale, source, file, realtime, env, engine, config });
    r.capture.emitter.on("event", (event) => onCaptureEvent(r, event));
    r.capture.emitter.on("exit", (code, stderr) => onCaptureExit(r, code, stderr));
    showSession(r.id);
    if (continueId) setNotice(`Continuing ${r.id}.`);
    if (notesRunner(config.notes) && config.notes.auto) setNotes(r.id, true);
    return r.id;
  }

  function onCaptureEvent(r, event) {
    if (rec !== r) return;
    switch (event.type) {
      case "status":
        if (event.state === "downloading") {
          r.phase = "downloading";
          r.downloadPercent = event.percent ?? r.downloadPercent;
        } else if (event.state === "listening") {
          if (event.startedAt && !r.startedAt) {
            r.startedAt = event.startedAt;
            r.writer.markStarted(event.startedAt);
          }
          if (event.locale) r.locale = event.locale;
          if (r.pausedAt) {
            const now = Date.now();
            r.pausedMs += now - r.pausedAt;
            r.pausedAt = null;
            r.writer.markResumed(now);
          }
          if (r.phase !== "stopping") r.phase = "listening";
        } else if (event.state === "paused") {
          if (!r.pausedAt) {
            r.pausedAt = Date.now();
            r.writer.markPaused(r.pausedAt);
          }
          if (r.phase !== "stopping") r.phase = "paused";
        } else if (["starting", "preparing"].includes(event.state) && r.phase !== "stopping") {
          r.phase = event.state;
        }
        break;
      case "draft":
        r.draft = event.text || "";
        if (!r.draftTimer) {
          r.draftTimer = setTimeout(() => {
            r.draftTimer = null;
            if (rec === r) r.writer.writeDraft({ text: r.draft });
          }, 500);
        }
        break;
      case "final": {
        const line = r.writer.appendFinal({ text: event.text, startMs: event.startMs, endMs: event.endMs });
        if (line && viewing?.id === r.id) viewing.lines.push(line);
        if (line && event.id != null) r.lineOf.set(event.id, line.n);
        if (line && event.revising) r.unsettled.add(line.n);
        r.draft = "";
        if (notes?.sessionId === r.id) notes.kick();
        break;
      }
      case "revise":
        onRevise(r, event);
        break;
      case "level":
        r.levelDb = event.db;
        break;
      case "error":
        r.phase = "error";
        r.error = event.message || "Capture failed.";
        break;
      default:
        break;
    }
    schedule();
  }

  /**
   * A second pass over some lines: write their new text, and light up the words it changed for a
   * few seconds, so the change is seen without moving anything.
   */
  function onRevise(r, event) {
    for (const { id, text } of event.lines || []) {
      const n = r.lineOf.get(id);
      const before = n != null ? r.writer.recent.get(n)?.text : null;
      const line = n != null ? r.writer.reviseLine(n, text) : null;
      if (!line) continue;
      if (viewing?.id === r.id) {
        const i = viewing.lines.findIndex((l) => l.n === n);
        if (i >= 0) viewing.lines[i] = line;
      }
      const ranges = changedRanges(before, line.text);
      if (!ranges.length) continue;
      r.marks.set(n, ranges);
      setTimeout(() => {
        if (r.marks.get(n) !== ranges) return;
        r.marks.delete(n);
        schedule();
      }, REVISION_MARK_MS).unref();
    }
    for (const id of event.settled || []) {
      r.unsettled.delete(r.lineOf.get(id));
      r.lineOf.delete(id);
    }
    if (notes?.sessionId === r.id) notes.kick();
  }

  function onCaptureExit(r, code, stderr) {
    if (rec !== r) return;
    let problem = "";
    if (r.stopping) problem = "";
    else if (code === 0 && r.file) setNotice("Finished transcribing the file.");
    else if (r.error) problem = r.error;
    else {
      const tail = String(stderr || "").trim().split("\n").at(-1) || "";
      problem = `Capture stopped unexpectedly (exit ${code}). ${tail}`.trim();
    }
    endRecording(r);
    if (problem) setNotice(problem, true, true);
  }

  /** Close the run: write the Markdown, release current.json, update the views. */
  function endRecording(r) {
    if (rec !== r) return;
    if (r.draftTimer) clearTimeout(r.draftTimer);
    clearTimeout(r.killTimer);
    rec = null;
    r.writer.finish();
    clearCurrent(r.id, env);
    r.stopped?.();
    // The last segment is finished now; notes can write it and the meeting notes.
    if (notes?.sessionId === r.id) notes.kick();
    if (viewing?.id === r.id) reloadViewing();
    if (ui.view === "library") refreshLibrary();
    schedule();
  }

  /** Ask the helper to finish (it flushes the last words), killing it if it hangs. */
  function stopRecording() {
    const r = rec;
    if (!r) return Promise.resolve();
    if (r.stopping) return r.stopping;
    r.stopping = new Promise((resolve) => (r.stopped = resolve));
    r.phase = "stopping";
    r.capture.stop();
    // Cohere may still be transcribing the last utterances (or still loading its model).
    r.killTimer = setTimeout(() => {
      r.capture.kill();
      setTimeout(() => endRecording(r), 2000).unref();
    }, engineInfo(r.engine).engine === "cohere" ? 30_000 : 8000);
    schedule();
    return r.stopping;
  }

  function tryStart(args) {
    try {
      return startRecording(args);
    } catch (err) {
      setNotice(err.message, true);
      return null;
    }
  }

  /** New recording: what to record, the speech model, and the language (the last ones picked). */
  function chooseNewRecording() {
    const locale = defaultLocale();
    const engine = defaultEngine();
    const modal = {
      kind: "record",
      title: "New recording",
      sources: [
        { value: "system", label: "System audio" },
        { value: "mic", label: "Microphone" },
      ],
      source: "system",
      sourceOpen: false,
      engine,
      engines: engineItems(config, env),
      engineOpen: false,
      locale,
      languages: languageItems(locale, engine),
      languageOpen: false,
      installing: null,
      // Where Start installs speech.cpp when a Cohere model needs it.
      installNote: `Installs speech.cpp ${SPEECH.version} (${SPEECH.size}) to ${tildePath(speechDir(env), env)}.`,
      // Cancel (or esc) while speech.cpp installs stops the download.
      onDone: (choice) => (choice ? tryStart(choice) : modal.installing?.cancel()),
    };
    ui.modal = modal;
    schedule();
  }

  /**
   * "Install speech.cpp & Start" in the New recording dialog: install it, then start as picked.
   * The dialog stays open meanwhile, showing how the download goes; Cancel stops it. If it
   * fails, the dialog says why and nothing is recorded.
   */
  function installSpeechAndStart(choice) {
    const modal = ui.modal;
    if (modal?.kind !== "record" || modal.installing) return;
    Object.assign(modal, { installLine: "", installError: "", sourceOpen: false, engineOpen: false, languageOpen: false });
    const job = installSpeech({
      env,
      onLine: (line) => {
        modal.installLine = line;
        schedule();
      },
    });
    modal.installing = job;
    schedule();
    job.done.then(
      () => {
        modal.installing = null;
        modal.engines = engineItems(config, env);
        if (ui.modal === modal) modalDone(choice);
      },
      (err) => {
        modal.installing = null;
        modal.installError = err.message;
        schedule();
      },
    );
  }

  /** The languages the engine supports, the ones used before first. */
  function languageItems(current, engine = "apple") {
    const supported = locales[engineInfo(engine).engine]?.supported;
    const recent = recentLocales(env).filter((tag) => !supported || supported.includes(tag));
    const rest = (supported || []).filter((tag) => !recent.includes(tag)).sort((a, b) => localeLabel(a).localeCompare(localeLabel(b)));
    const tags = [...new Set([...recent, current, ...rest])];
    return tags.map((tag) => ({ value: tag, label: localeLabel(tag) }));
  }

  function continueSession(id) {
    if (!id) return;
    if (rec?.id === id) {
      showSession(id);
      return;
    }
    tryStart({ continueId: id });
  }

  function renameFlow(id) {
    if (!id) return;
    ui.modal = {
      kind: "input",
      title: "Rename recording",
      action: "Save",
      subtitle: id,
      placeholder: "e.g. Weekly product sync",
      value: readMeta(id, env).title || "",
      allowEmpty: true,
      onDone: (title) => {
        if (title == null) return;
        try {
          renameSession(id, title, env);
          if (viewing?.id === id) reloadViewing();
          refreshLibrary();
          setNotice(title ? `Renamed to "${title}".` : "Title cleared.");
        } catch (err) {
          setNotice(err.message, true);
        }
      },
    };
    schedule();
  }

  function deleteFlow(id) {
    if (!id) return;
    if (rec?.id === id) {
      setNotice("This session is recording. Stop it first (x).", true);
      return;
    }
    const meta = readMeta(id, env);
    ui.modal = {
      kind: "confirm",
      title: `Delete ${meta.title ? `"${meta.title}"` : id}?`,
      subtitle: `It moves to ${join(env.HARK_HOME || "~/.hark", "trash")}, where you can still get it back.`,
      onDone: (yes) => {
        if (!yes) return;
        try {
          if (notes?.sessionId === id) setNotes(id, false);
          deleteSession(id, env);
          showLibrary();
          setNotice(`Deleted ${id}.`);
        } catch (err) {
          setNotice(err.message, true);
        }
      },
    };
    schedule();
  }

  // ---- Automatic notes ----

  /** Turn automatic notes on or off for a session. Returns an error message, or "". */
  function setNotes(sessionId, on) {
    const runner = notesRunner(config.notes);
    if (on && !runner) return "Automatic notes aren't set up yet: press m in hark to choose who writes them.";
    // Always stop the worker being replaced: a second one on the same session (recording
    // again into it) would run alongside it and post every recap twice.
    if (notes) {
      notes.stop();
      notes.removeAllListeners();
      notes = null;
    }
    if (on) {
      notes = new NotesWorker({
        sessionId,
        runner,
        language: replyLanguage(config),
        env,
        isLive: () => rec?.id === sessionId,
        // Notes on a segment wait for its lines' second pass.
        pendingFrom: () => (rec?.id === sessionId && rec.unsettled.size ? Math.min(...rec.unsettled) : Infinity),
      });
      notes.on("change", () => schedule());
      notes.setEnabled(true);
    }
    schedule();
    return "";
  }

  function notesStatus() {
    return notes
      ? { ok: true, session: notes.sessionId, enabled: notes.enabled, from: notes.from, ...notes.status }
      : { ok: true, session: null, enabled: false, configured: Boolean(notesRunner(config.notes)), command: notesRunner(config.notes)?.label || null };
  }

  /** m: notes on or off; the first time, or after they failed, the Notes dialog first. */
  /** m: notes off when they're on and working; otherwise the Notes dialog, whose Done starts them. */
  function toggleNotes() {
    const mine = notes?.sessionId === viewing.id ? notes : null;
    if (mine?.enabled && mine.status.state !== "error") {
      setNotes(viewing.id, false);
      setNotice("Automatic notes off.");
    } else notesSettings(viewing.id);
  }

  /**
   * The Notes dialog: who writes the notes (an agent installed here), its model (as the agent's
   * CLI lists them, or one typed in), the language, and whether every recording takes notes.
   * Test asks the agent for one word, so a missing sign-in shows here. Done keeps the settings
   * and, with `sessionId`, starts notes in it. Shown once, hark doesn't ask again by itself.
   */
  function notesSettings(sessionId = null) {
    const n = config.notes;
    const agents = NOTE_AGENTS.filter((a) => installed(a.bin, env)).map((a) => ({ value: a.id, label: a.label }));
    const agent = agents.some((a) => a.value === n.agent) ? n.agent : agents[0]?.value || "";
    const language = replyLanguage(config);
    const languages = NOTE_LANGUAGES.some((l) => l.value === language) ? NOTE_LANGUAGES : [{ value: language, label: language }, ...NOTE_LANGUAGES];
    const failed = notes?.sessionId === sessionId && notes?.status.state === "error" ? notes.status.error : "";
    const modal = {
      kind: "notes",
      title: "Automatic notes",
      sessionId,
      agents,
      agent,
      models: {}, // agent → its models, null while they load, or { error }
      model: agent === n.agent ? n.model || "" : null, // null: the agent's default
      other: "",
      effort: n.effort || DEFAULT_EFFORT,
      language,
      languages,
      auto: Boolean(n.auto),
      agentOpen: false,
      modelOpen: false,
      effortOpen: false,
      languageOpen: false,
      checking: false,
      result: !agents.length
        ? { ok: false, text: "Install Claude Code, Codex or Pi to write notes; hark runs it in the background." }
        : failed
          ? { ok: false, text: `Notes failed: ${failed}` }
          : null,
      // Done or Cancel: hark has asked.
      onDone: () => {
        if (!config.notes.asked) Object.assign(config, saveConfig({ notes: { asked: true } }, env));
      },
    };
    ui.modal = modal;
    if (agent) loadModels(modal, agent);
    schedule();
  }

  /** Fill in an agent's models (its CLI lists them), then settle the model picked for it. */
  async function loadModels(modal, agent) {
    if (modal.models[agent] !== undefined) return settleModel(modal);
    modal.models[agent] = null;
    try {
      modal.models[agent] = await listModels(agent, { env });
    } catch (err) {
      modal.models[agent] = { error: err.message };
    }
    settleModel(modal);
    schedule();
  }

  // The Model list's last item: type a model the list doesn't have.
  const OTHER_MODEL = "\u0000other";

  /** The model the dialog stands for; one the list doesn't know goes in Other. */
  function settleModel(modal) {
    const list = modal.models[modal.agent];
    if (!Array.isArray(list)) return;
    if (modal.model == null) modal.model = list[0]?.value ?? "";
    else if (modal.model !== OTHER_MODEL && !list.some((m) => m.value === modal.model)) {
      modal.other = modal.model;
      modal.model = OTHER_MODEL;
    }
  }

  /** How hard the chosen agent can think with the chosen model. */
  function effortItems(modal) {
    const list = modal.models[modal.agent];
    const model = Array.isArray(list) ? list.find((m) => m.value === modal.model) : null;
    return effortsFor(modal.agent, model).map((e) => ({ value: e, label: e }));
  }

  /** The notes settings the dialog stands for; an effort the model can't do becomes one it can. */
  function notesDraft(modal) {
    const efforts = effortItems(modal).map((e) => e.value);
    const effort = !efforts.length || efforts.includes(modal.effort) ? modal.effort : efforts.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : efforts[0];
    return {
      agent: modal.agent,
      model: modal.model === OTHER_MODEL ? modal.other.trim() : modal.model || "",
      effort,
      auto: modal.auto,
    };
  }

  /** Test: ask the chosen agent for one word, and say how that went. */
  async function testNotes() {
    const modal = ui.modal;
    if (modal?.kind !== "notes" || !modal.agent || modal.checking) return;
    const draft = notesDraft(modal);
    if (modal.model === OTHER_MODEL && !draft.model) return Object.assign(modal, { result: { ok: false, text: "Type the model's name." } }), schedule();
    const runner = notesRunner(draft);
    Object.assign(modal, { checking: true, result: { ok: true, text: `Asking ${runner.label} for a test reply…` } });
    schedule();
    const got = await testRunner(runner, { env });
    modal.checking = false;
    modal.result = got.ok
      ? { ok: true, text: `✓ ${runner.label} answered in ${(got.ms / 1000).toFixed(1)} s.` }
      : { ok: false, text: `✕ ${runner.label}: ${got.error}` };
    schedule();
  }

  /** Done: keep the settings, and start notes in the recording the dialog was opened from. */
  function saveNotes() {
    const modal = ui.modal;
    if (modal?.kind !== "notes") return;
    if (!modal.agent) return modalDone(null);
    const draft = notesDraft(modal);
    if (modal.model === OTHER_MODEL && !draft.model) return Object.assign(modal, { result: { ok: false, text: "Type the model's name." } }), schedule();
    Object.assign(config, saveConfig({ notes: { ...draft, asked: true }, replyLanguage: modal.language }, env));
    modalDone(null);
    const runner = notesRunner(config.notes);
    // Notes running elsewhere start again with the new settings.
    const running = notes?.enabled && notes.sessionId !== modal.sessionId ? notes.sessionId : null;
    if (running) {
      setNotes(running, false);
      setNotes(running, true);
    }
    if (modal.sessionId) {
      setNotes(modal.sessionId, false);
      const problem = setNotes(modal.sessionId, true);
      if (problem) return setNotice(problem, true, true);
      setNotice(`Automatic notes on: ${runner.label} writes each segment as it finishes.`);
    } else setNotice(`Notes settings saved: ${runner.label}.`);
  }

  // ---- Segments ----

  /**
   * Step the selection. From live, [ picks the newest segment and ] the first;
   * stepping past the newest goes back to following live.
   */
  function stepSegment(delta) {
    const segments = segmentLines(viewing.lines, rulesFor(viewing.meta));
    if (!segments.length) return;
    const last = segments.at(-1).id;
    let next = ui.selectedSegment == null ? (delta < 0 ? last : 1) : ui.selectedSegment + delta;
    if (next != null && next > last) next = null;
    if (next != null) next = Math.max(1, next);
    selectSegment(next);
  }

  function selectSegment(id) {
    ui.selectedSegment = id;
    ui.pinSegment = id != null;
    if (id == null) {
      ui.scroll = null;
      ui.postScroll = null;
    }
    schedule();
  }

  // ---- Control socket: the CLI side of every recording action ----

  async function onControl(req) {
    const fail = (error) => ({ ok: false, error });
    switch (req?.cmd) {
      case "status":
        return {
          ok: true,
          pid: process.pid,
          view: ui.view,
          viewing: viewing?.id ?? null,
          recording: rec ? { session: rec.id, phase: rec.phase, locale: rec.locale, source: rec.source } : null,
        };
      case "pause":
        if (!rec) return fail("Not recording.");
        if (rec.phase === "paused") return { ok: true, session: rec.id, already: true };
        if (rec.phase !== "listening") return fail(`Can't pause while ${rec.phase}.`);
        rec.capture.pause();
        return { ok: true, session: rec.id };
      case "resume":
        if (!rec) return fail("Not recording.");
        if (rec.phase === "listening") return { ok: true, session: rec.id, already: true };
        if (rec.phase !== "paused") return fail(`Can't resume while ${rec.phase}.`);
        rec.capture.resume();
        return { ok: true, session: rec.id };
      case "stop": {
        if (!rec) return fail("Not recording.");
        const id = rec.id;
        await stopRecording();
        setNotice(`Recording stopped by \`hark stop\`.`);
        return { ok: true, session: id, lines: readTranscript(id, {}, env).length, dir: sessionDir(id, env) };
      }
      case "notes": {
        if (req.action === "status") return notesStatus();
        const target = req.session || (req.action === "off" ? notes?.sessionId : null) || rec?.id || viewing?.id;
        if (!target) return fail("No session to take notes on: start recording, or pass --session.");
        if (!existsSync(join(sessionDir(target, env), "meta.json"))) return fail(`No hark session "${target}".`);
        const problem = setNotes(target, req.action === "on");
        if (problem) return fail(problem);
        return notesStatus();
      }
      case "record": {
        ui.modal = null;
        const id = startRecording({ continueId: req.continue || null, locale: req.locale || "", source: req.source || "", title: req.title || "", engine: req.engine ? resolveEngine(req.engine, {}, {}) : "" });
        return { ok: true, session: id, continued: Boolean(req.continue) };
      }
      default:
        return fail(`Unknown command "${req?.cmd}".`);
    }
  }

  // ---- Keys and the mouse ----

  function moveSelection(delta) {
    if (!library.sessions.length) return;
    library.selected = Math.max(0, Math.min(library.sessions.length - 1, library.selected + delta));
    schedule();
  }

  /** Closes the dialog with its answer: null when canceled. */
  function modalDone(value) {
    const m = ui.modal;
    if (!m) return;
    if (m.kind === "input" && value != null) {
      value = value.trim();
      if (!value && !m.allowEmpty) return;
    }
    ui.modal = null;
    m.onDone?.(value);
    schedule();
  }

  // A click on a recording selects it; a click on the selected one opens it.
  let pressedNew = false;
  const handlers = {
    press: (shortcut) => handleKey(keyFor(shortcut)),
    scrollTranscript: (offset) => {
      ui.pinSegment = false;
      ui.scroll = offset;
      schedule();
    },
    scrollPosts: (offset) => {
      ui.pinSegment = false;
      ui.postScroll = offset;
      schedule();
    },
    pressSegment: (id) => selectSegment(id === ui.selectedSegment ? null : id),
    highlightSession: (id, details) => {
      const idx = library.sessions.findIndex((s) => s.id === id);
      if (idx < 0) return;
      pressedNew = details?.source === "mouse" && idx !== library.selected;
      library.selected = idx;
      schedule();
    },
    openSession: (id) => {
      if (pressedNew) {
        pressedNew = false;
        return;
      }
      if (library.sessions.some((s) => s.id === id)) showSession(id);
    },
    modalInput: (value) => {
      if (ui.modal) ui.modal.value = value;
      schedule();
    },
    modalChange: (patch) => {
      if (ui.modal?.kind === "notes") {
        const m = ui.modal;
        // Choosing what's already chosen changes nothing.
        if ("agent" in patch && patch.agent === m.agent) delete patch.agent;
        if ("model" in patch && patch.model === m.model) delete patch.model;
        Object.assign(m, patch);
        if ("agent" in patch) {
          m.model = patch.agent === config.notes.agent ? config.notes.model || "" : null;
          m.other = "";
          m.result = null;
          loadModels(m, patch.agent);
        } else if ("model" in patch || "other" in patch || "effort" in patch) m.result = null;
      } else if (ui.modal) {
        Object.assign(ui.modal, patch);
        // Another speech model may know other languages.
        if (patch.engine && ui.modal.kind === "record") ui.modal.languages = languageItems(ui.modal.locale, patch.engine);
      }
      schedule();
    },
    modalHighlight: (index) => {
      if (ui.modal) ui.modal.selected = index;
      schedule();
    },
    modalDone,
    installSpeech: installSpeechAndStart,
    testNotes,
    saveNotes,
    notesEfforts: effortItems,
    notesEffort: (modal) => notesDraft(modal).effort,
  };

  /** Every action for where you are, with its key: for when you don't remember the key. */
  function menuActions() {
    const a = (label, key) => ({ label, hint: key, value: key });
    if (ui.view === "library") {
      const s = selectedSession();
      return [
        a("New recording", "n"),
        ...(s ? [a("Open the selected recording", "enter"), a("Continue recording into it", "c"), a("Rename it", "e"), a("Delete it", "d")] : []),
        ...(rec ? [a("Back to the recording", "esc")] : []),
        a("Automatic notes", "m"),
        ...skillAction(),
        a("Light or dark colors", "T"),
        a("Quit hark", "q"),
      ];
    }
    const live = rec?.id === viewing.id;
    const seg = ui.selectedSegment;
    const notesOn = notes?.sessionId === viewing.id && notes.enabled;
    return [
      ...(live ? [a(rec.phase === "paused" ? "Resume recording" : "Pause recording", "space"), a("Stop recording", "x")] : [a("Continue recording", "c")]),
      a("Previous segment", "["),
      a("Next segment", "]"),
      a(notesOn ? "Turn automatic notes off" : "Automatic notes…", "m"),
      ...skillAction(),
      ...(live ? [] : [a("Rename", "e"), a("Delete", "d")]),
      a(seg != null ? "Back to live" : "Back to recordings", "esc"),
      a("Light or dark colors", "T"),
      a("Quit hark", "q"),
    ];
  }

  function openMenu() {
    ui.modal = {
      kind: "pick",
      title: "Actions",
      subtitle: "Click one, or press its key next time.",
      options: menuActions(),
      selected: 0,
      onDone: (key) => (key === SKILL_ACTION ? skillFlow() : key && handleKey(keyFor(key))),
    };
    schedule();
  }

  // The ? menu's one action without a key: teaching the person's agents to use hark.
  const SKILL_ACTION = "\u0000skill";

  function skillAction() {
    const agents = skillStatus(env).filter((t) => t.agent);
    if (!agents.length) return [];
    const missing = agents.some((t) => t.state === "missing" || t.state === "outdated");
    return [{ label: missing ? "Teach your agents to use hark" : "Your agents know hark (skill)", hint: "", value: SKILL_ACTION }];
  }

  /**
   * Teach your agents to use hark: say which agents get the hark skill and where it goes, then
   * write it. When they all have it, say so and offer to take it out.
   */
  function skillFlow() {
    const agents = skillStatus(env).filter((t) => t.agent);
    const home = env.HOME || "";
    const where = (t) => `${t.label} (${home ? t.dir.replace(home, "~") : t.dir})`;
    const todo = agents.filter((t) => t.state === "missing" || t.state === "outdated");
    const names = (list) => list.map((t) => t.label).join(", ").replace(/, ([^,]*)$/, " and $1");
    if (todo.length) {
      confirm(
        "Teach your agents to use hark?",
        `Adds a skill that tells them to read your meetings with hark when you ask about one: ${todo.map(where).join(", ")}. It lets them do nothing new; \`hark skill remove\` takes it out.`,
        () => {
          const written = installSkill(env);
          setNotice(written.length ? `${names(written)} can read your meetings now: ask them about one.` : "Nothing to add.");
        },
      );
      return;
    }
    const mine = agents.filter((t) => t.state === "current");
    if (!mine.length) return setNotice("A skill named hark that hark didn't write is already there; hark leaves it alone.", true);
    confirm(
      "Take the hark skill out of your agents?",
      `${mine.map(where).join(", ")} have it. Without it, they read your meetings only when you name hark.`,
      () => {
        const removed = removeSkill(env);
        setNotice(`Removed the hark skill from ${names(removed)}.`);
      },
    );
  }

  function confirm(title, subtitle, action) {
    ui.modal = { kind: "confirm", title, subtitle, onDone: (yes) => yes && action() };
    schedule();
  }

  async function quit({ ask = true } = {}) {
    if (quitting) return;
    if (rec && ask) {
      confirm("Stop recording and quit?", `${rec.id} is saved as it goes, in ${sessionDir(rec.id, env)}`, () => quit({ ask: false }));
      return;
    }
    quitting = true;
    await stopRecording();
    shutdown();
  }

  // The list moves with the arrows itself (it's a tui Listbox); these are hark's own keys.
  function handleLibraryKey(key, ch) {
    if (ch === "k") moveSelection(-1);
    else if (ch === "j") moveSelection(1);
    else if (ch === "g") moveSelection(-1e9);
    else if (ch === "G") moveSelection(1e9);
    else if (key.name === "tab" || key.name === "enter") {
      // Enter reaches here from the footer or the menu; the list takes the key itself.
      const s = selectedSession();
      if (s) showSession(s.id);
    } else if (ch === "n") chooseNewRecording();
    else if (ch === "c") continueSession(selectedSession()?.id);
    else if (ch === "e") renameFlow(selectedSession()?.id);
    else if (ch === "d") deleteFlow(selectedSession()?.id);
    else if (ch === "m") notesSettings(null);
    else if (key.name === "escape") {
      if (ui.error) setNotice("");
      else if (rec) showSession(rec.id);
      else return false;
    } else if (ch === "q") quit();
    else return false;
    return true;
  }

  // The panes scroll with their keys themselves (tab moves between them); these are hark's own.
  function handleSessionKey(key, ch) {
    const live = rec?.id === viewing.id;
    if (key.name === "escape") {
      if (ui.error) setNotice("");
      else if (ui.selectedSegment != null || ui.scroll != null || ui.postScroll != null) selectSegment(null);
      else showLibrary(viewing.id);
    } else if (ch === "[") stepSegment(-1);
    else if (ch === "]") stepSegment(1);
    else if (ch === "m") toggleNotes();
    else if (ch === "q") quit();
    else if (live && ch === " ") {
      if (rec.phase === "listening") rec.capture.pause();
      else if (rec.phase === "paused") rec.capture.resume();
    } else if (live && ch === "x") {
      confirm("Stop recording?", "You can continue it later with c.", () => stopRecording());
    } else if (!live && ch === "c") continueSession(viewing.id);
    else if (!live && ch === "e") renameFlow(viewing.id);
    else if (!live && ch === "d") deleteFlow(viewing.id);
    else return false;
    return true;
  }

  /** Keys no focused part took: true when hark did something with it. */
  function handleKey(key) {
    if (quitting) return true;
    if (matchesShortcut(key, "ctrl+c")) {
      quit({ ask: false });
      return true;
    }
    if (ui.modal) {
      // Dialog parts take their own keys; a footer click while one is open means nothing.
      return false;
    }
    if (key.name === "mouse") return false;
    // A character typed alone: inside a paste, letters are text, never commands.
    const ch = key.name === "char" && !key.ctrl && !key.alt && key.alone !== false ? key.text : null;
    if (ch === "T") {
      dark = !dark;
      colors = palette(dark);
      if (app) app.frame.theme = colors.theme;
      schedule();
      return true;
    }
    if (ch === "?") {
      openMenu();
      return true;
    }
    return ui.view === "library" ? handleLibraryKey(key, ch) : handleSessionKey(key, ch);
  }

  // ---- Lifecycle ----

  let exitResolve;
  const exited = new Promise((resolve) => (exitResolve = resolve));

  function shutdown() {
    if (closed) return;
    closed = true;
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterval(clock);
    clearInterval(libraryTimer);
    unwatchViewing();
    notes?.stop();
    control?.close();
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    app?.stop?.();
    exitResolve({ recorded });
  }

  const onSignal = () => quit({ ask: false });

  // tui takes the terminal: the alternate screen, raw keys, paste, the mouse. It ends a
  // process on SIGTERM and SIGHUP; hark stops its recording first (the helper flushes its
  // last words), so those signals are hark's own.
  const signals = ["SIGTERM", "SIGHUP"];
  const before = new Map(signals.map((name) => [name, new Set(process.listeners(name))]));
  refreshLibrary();
  const agent = options.agent === false ? undefined : (options.agent ?? (options.runApp ? undefined : harkAgent()));
  app = (options.runApp || runApp)({
    view: (frame) => {
      ui.now = Date.now();
      drawHark(frame, viewModel(), colors, handlers);
    },
    keys: (key) => handleKey(key),
    mouse: true,
    theme: colors.theme,
    ...(agent ? { agent } : {}),
  });
  for (const name of signals) {
    for (const listener of process.listeners(name)) if (!before.get(name).has(listener)) process.off(name, listener);
    process.on(name, onSignal);
  }
  // Ctrl+C that nothing took (a dialog is open): tui gives the terminal back; stop cleanly.
  app.done?.().then(() => {
    if (!closed) {
      quitting = true;
      stopRecording().then(shutdown);
    }
  });
  const clock = setInterval(schedule, 1000);
  // Other processes add and delete sessions; keep the list current while it's shown.
  const libraryTimer = setInterval(() => {
    if (ui.view === "library" && !ui.modal) {
      refreshLibrary();
      schedule();
    }
  }, 2000);

  try {
    control = options.control === false ? null : await serveControl(onControl, env);
  } catch {
    control = null;
  }
  refreshLibrary();
  if (options.continueId || options.start) {
    const started = tryStart({ continueId: options.continueId, locale: options.locale, source: options.source, file: options.file, realtime: options.realtime, title: options.title, engine: askedEngine || "" });
    if (!started) showLibrary();
  }
  if (engineProblem) setNotice(`${engineProblem}. Using Apple's recognizer.`, true);
  if (!control && options.control !== false) setNotice("Another hark is open: `hark stop`, `hark pause` and `hark record` go to that one.", true);
  schedule();
  if (options.onApp) options.onApp(app, { quit: () => quit({ ask: false }) });
  return exited;
}

/** A path with the home folder shown as ~. */
function tildePath(path, env = process.env) {
  const home = env.HOME || homedir();
  return home && path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}
