// The terminal app: the recordings list, a recording, the capture helper, the control socket
// agents use, and handing requests to the person's agent. tui runs the terminal (keys, mouse,
// paste, Unicode widths, screen diffing); this file keeps hark's state and draws it with
// `drawHark` from view.js.
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { matchesShortcut, runApp } from "tui";
import { agentServer } from "tui/agent";
import { TASKS, buildPanePrompt, copyToClipboard, harkCommand, inRex, languages, rexPanes, sendToPane } from "./agent.js";
import { cohereNeedsSpeech, engineInfo, engineItems, listLocales, resolveEngine, startCapture } from "./capture.js";
import { installSpeech, SPEECH, speechDir } from "./engines/local.js";
import { serveControl } from "./control.js";
import { NOTES_EXAMPLE, NotesWorker, commandName } from "./notes.js";
import {
  clearCurrent,
  configPath,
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
} from "./store.js";
import { findSegment, rulesFor, segmentLines } from "./segments.js";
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
  const cmd = harkCommand({ entry: options.entry, env });

  let dark = options.theme === "light" ? false : options.theme === "dark" ? true : await detectDark();
  let colors = palette(dark);

  // What's on screen, apart from the session data itself.
  const ui = {
    view: "library",
    scroll: null, // the transcript's first row in view; null follows the newest line
    postScroll: null, // the agent panel's; null follows the newest post
    notice: "",
    error: "",
    modal: null,
    agentTarget: "",
    selectedSegment: null, // a segment picked with [ ]; null follows the live end
    pinSegment: false, // scroll both panes to the selected segment until you scroll
    now: Date.now(),
  };
  const library = { sessions: [], selected: 0 };
  let viewing = null; // { id, meta, lines, posts }: the session open in the session view
  let rec = null; // the recording in progress, if any
  const pending = new Map(); // session id -> requests waiting for an agent post
  const recorded = [];
  let agentBlock = config.agent.block || "";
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
      posts: viewing.posts,
      pending: pending.get(viewing.id) || [],
      runs: runsOf(viewing.meta),
      segments: segmentLines(viewing.lines, rulesFor(viewing.meta)),
      otherRecording: rec && !live ? rec.id : elsewhere,
      notes: notes?.sessionId === viewing.id
        ? { configured: true, enabled: notes.enabled, from: notes.from, ...notes.status }
        : { configured: Boolean(config.notes.command), enabled: false },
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
      const fresh = posts.slice(viewing.posts.length);
      // A post in a section someone is waiting on settles the oldest such request.
      const jobs = pending.get(id) || [];
      for (const post of fresh) {
        const idx = jobs.findIndex((job) => job.section === post.section);
        if (idx >= 0) jobs.splice(idx, 1);
      }
      // Automatic notes arrive every segment; only replies to you get a notice.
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
      source = source || (meta.source === "mic" ? "mic" : "system");
      // More of the same meeting: the same speech model, unless one was asked for.
      engine = engine || askedEngine || meta.engine || "apple";
      requireRunner(engine);
      file = null;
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
    if (config.notes.command && config.notes.auto) setNotes(r.id, true);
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
        r.draft = "";
        if (notes?.sessionId === r.id) notes.kick();
        break;
      }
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
          pending.delete(id);
          showLibrary();
          setNotice(`Deleted ${id}.`);
        } catch (err) {
          setNotice(err.message, true);
        }
      },
    };
    schedule();
  }

  // ---- Agent requests ----

  async function choosePane() {
    const panes = rexPanes(env);
    if (panes.length === 0) return null;
    // Always ask, even with one candidate: typing into a plain shell would run the text.
    return new Promise((resolve) => {
      ui.modal = {
        kind: "pick",
        title: "Which pane is your agent?",
        subtitle: "hark will type its requests into this pane and press Return, so pick the one running your agent, not a shell. Press p later to change.",
        options: panes.map((p) => ({ label: p.label, hint: p.hint, value: p })),
        selected: 0,
        onDone: resolve,
      };
      schedule();
    });
  }

  /** The segment a request is about: the one picked with [ ], else for t the newest. */
  function targetSegment(task) {
    if (ui.selectedSegment != null) return ui.selectedSegment;
    if (task === "translate") return segmentLines(viewing.lines, rulesFor(viewing.meta)).at(-1)?.id ?? null;
    return null;
  }

  async function dispatch(task, question = "", segment = targetSegment(task)) {
    const id = viewing.id;
    const info = TASKS[task];
    const lang = languages(config, viewing.meta.locale || defaultLocale());
    if (viewing.lines.length === 0) {
      setNotice("Nothing transcribed yet.", true);
      return;
    }
    const jobs = (pending.get(id) || []).filter((j) => Date.now() - j.at < 10 * 60_000);
    pending.set(id, jobs);
    if (task !== "ask" && jobs.some((j) => j.task === task && j.segment === segment && j.via !== "clipboard")) {
      setNotice(`Still waiting for the ${info.title.toLowerCase()} you asked for.`, true);
      return;
    }
    const job = { task, segment, section: info.section, title: segment ? `${info.title}, segment ${segment}` : info.title, at: Date.now() };
    const prompt = buildPanePrompt(task, { sessionId: id, cmd, question, segment, ...lang });

    if (inRex(env)) {
      const target = agentBlock ? { id: agentBlock, label: ui.agentTarget || "agent" } : await choosePane();
      if (target) {
        try {
          sendToPane(target.id, prompt, { submit: config.agent.submit !== false });
          agentBlock = target.id;
          ui.agentTarget = target.label;
          jobs.push({ ...job, via: "rex", agent: target.label });
          setNotice(`Sent to ${target.label}`);
          return;
        } catch (err) {
          agentBlock = "";
          setNotice(`Couldn't type into that pane (${err.message}). Copied the request instead.`, true);
        }
      }
    }
    if (copyToClipboard(prompt)) {
      jobs.push({ ...job, via: "clipboard", agent: "agent" });
      setNotice("Request copied: paste it into your agent.");
    } else {
      setNotice("Couldn't copy the request to the clipboard.", true);
    }
  }

  function askFlow() {
    const segment = ui.selectedSegment;
    const seg = segment != null ? findSegment(segmentLines(viewing.lines, rulesFor(viewing.meta)), segment) : null;
    const span = seg ? ` (${new Date(seg.startAt).toTimeString().slice(0, 5)}–${new Date(seg.endAt).toTimeString().slice(0, 5)})` : "";
    ui.modal = {
      kind: "input",
      title: segment != null ? `Ask your agent about segment ${segment}${span}` : "Ask your agent about the meeting",
      subtitle: segment != null
        ? "The answer shows under the segment. Press esc first to ask about the whole meeting."
        : "The question goes to your agent with a pointer to the transcript. Pick a segment with [ ] to ask about just that part.",
      placeholder: "e.g. What did we decide about pricing?",
      value: "",
      onDone: (q) => q && dispatch("ask", q, segment),
    };
    schedule();
  }

  function pickPane() {
    if (!inRex(env)) {
      setNotice("Choosing a pane works inside Rex. Elsewhere, requests are copied to the clipboard.", true);
      return;
    }
    if (rexPanes(env).length === 0) {
      setNotice("No other pane in this Rex tab. Open your agent beside hark first.", true);
      return;
    }
    agentBlock = "";
    choosePane().then((pane) => {
      if (!pane) return;
      agentBlock = pane.id;
      ui.agentTarget = pane.label;
      setNotice(`Agent pane: ${pane.label}`);
    });
  }

  // ---- Automatic notes ----

  /** Turn automatic notes on or off for a session. Returns an error message, or "". */
  function setNotes(sessionId, on) {
    if (on && !config.notes.command) {
      return `Automatic notes need a headless agent command. Set "notes": { "command": "${NOTES_EXAMPLE.replace(/"/g, '\\"')}" } in ${configPath(env)}.`;
    }
    if (notes && (notes.sessionId !== sessionId || !on)) {
      notes.stop();
      notes.removeAllListeners();
      notes = null;
    }
    if (on) {
      const lang = languages(config, readMeta(sessionId, env).locale || defaultLocale());
      notes = new NotesWorker({
        sessionId,
        command: config.notes.command,
        language: lang.replyLanguage,
        env,
        isLive: () => rec?.id === sessionId,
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
      : { ok: true, session: null, enabled: false, configured: Boolean(config.notes.command), command: config.notes.command || null };
  }

  function toggleNotes() {
    const on = !(notes?.sessionId === viewing.id && notes.enabled);
    const problem = setNotes(viewing.id, on);
    if (problem) setNotice(problem, true, true);
    else setNotice(on ? `Automatic notes on: ${commandName(config.notes.command)} writes each segment as it finishes.` : "Automatic notes off.");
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
      if (ui.modal) {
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
      a(seg != null ? `Ask about segment ${seg}` : "Ask about the meeting", "a"),
      a(seg != null ? `Translate segment ${seg}` : "Translate the newest segment", "t"),
      a("Summary of the meeting", "s"),
      a("Action items", "i"),
      a(notesOn ? "Turn automatic notes off" : "Turn automatic notes on", "m"),
      ...(inRex(env) ? [a("Choose your agent's pane", "p")] : []),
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
      onDone: (key) => key && handleKey(keyFor(key)),
    };
    schedule();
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
    else if (ch === "s") dispatch("summary", "", null);
    else if (ch === "t") dispatch("translate");
    else if (ch === "i") dispatch("actions", "", null);
    else if (ch === "a") askFlow();
    else if (ch === "p") pickPane();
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
