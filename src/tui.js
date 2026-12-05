// Terminal runtime: alt screen, keys, the recordings list, the capture helper, the
// control socket agents use, and handing requests to the person's agent.
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { basename, join } from "node:path";
import { TASKS, buildPanePrompt, copyToClipboard, harkCommand, inRex, languages, rexPanes, sendToPane } from "./agent.js";
import { startCapture } from "./capture.js";
import { serveControl } from "./control.js";
import { NOTES_EXAMPLE, NotesWorker, commandName } from "./notes.js";
import { keyEvent, renderScreen } from "./render.js";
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
  systemLocale,
} from "./store.js";
import { findSegment, segmentLines } from "./segments.js";
import { palette, screenFrame } from "./text.js";

const out = (text) => process.stdout.write(text);

function createScreen() {
  const { stdin, stdout } = process;
  let open = false;
  return {
    get width() { return stdout.columns || 100; },
    get height() { return stdout.rows || 30; },
    start() {
      open = true;
      out("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.resume();
    },
    draw(lines) {
      out(screenFrame(lines, stdout.columns || 100, stdout.rows || 30));
    },
    stop() {
      if (!open) return;
      open = false;
      out("\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l");
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

/** Terminal background brightness via OSC 11 (defaults to dark). */
function detectDark(timeoutMs = 150) {
  const { stdin } = process;
  if (!stdin.isTTY) return Promise.resolve(true);
  return new Promise((resolve) => {
    let reply = "";
    const done = (dark) => {
      clearTimeout(timer);
      stdin.off("data", listen);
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
    out("\x1b]11;?\x1b\\");
  });
}

export function parseKeys(data) {
  const found = [];
  let rest = String(data);
  const named = [
    ["\x1b[A", "up"], ["\x1bOA", "up"],
    ["\x1b[B", "down"], ["\x1bOB", "down"],
    ["\x1b[5~", "pageup"], ["\x1b[6~", "pagedown"],
    ["\x1b[H", "home"], ["\x1b[F", "end"],
    ["\x1b[Z", "shift-tab"],
    ["\t", "tab"],
    ["\r", "enter"], ["\n", "enter"],
    ["\x7f", "backspace"], ["\b", "backspace"],
    ["\x03", "interrupt"],
    ["\x15", "clear-line"],
  ];
  while (rest.length > 0) {
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
    if (mouse) {
      const btn = Number(mouse[1]);
      const x = Number(mouse[2]) - 1;
      const y = Number(mouse[3]) - 1;
      if (mouse[4] === "M" && btn === 64) found.push({ name: "wheel-up", x, y });
      else if (mouse[4] === "M" && btn === 65) found.push({ name: "wheel-down", x, y });
      else if (mouse[4] === "M" && btn === 0) found.push({ name: "click", x, y });
      rest = rest.slice(mouse[0].length);
      continue;
    }
    const hit = named.find(([seq]) => rest.startsWith(seq));
    if (hit) {
      found.push({ name: hit[1] });
      rest = rest.slice(hit[0].length);
      continue;
    }
    if (rest[0] === "\x1b") {
      const other = /^\x1b(\[[0-9;?<>]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|O.)/.exec(rest);
      if (other) {
        rest = rest.slice(other[0].length);
        continue;
      }
      found.push({ name: "escape" });
      rest = rest.slice(1);
      continue;
    }
    const ch = String.fromCodePoint(rest.codePointAt(0));
    if (ch >= " ") found.push({ name: "text", text: ch });
    rest = rest.slice(ch.length);
  }
  return found;
}


/** Recorded time of a recording in progress: earlier runs, plus this one without its pauses. */
function elapsedMs(r, now = Date.now()) {
  if (!r.startedAt) return r.priorMs;
  const pausing = r.pausedAt ? now - r.pausedAt : 0;
  return r.priorMs + Math.max(0, now - r.startedAt - r.pausedMs - pausing);
}

const popCodePoint = (str) => [...String(str || "")].slice(0, -1).join("");
const RECORDING_PHASES = new Set(["preparing", "downloading", "starting", "listening", "paused", "stopping"]);

/**
 * Opens on the recordings list, or straight into a recording with `start` (and
 * `continueId` to record more into an existing session). Resolves when hark quits,
 * with the ids of the sessions recorded into.
 */
export async function runTui(options = {}) {
  const env = options.env || process.env;
  const config = loadConfig(env);
  const cmd = harkCommand({ entry: options.entry, env });

  const term = createScreen();
  let dark = options.theme === "light" ? false : options.theme === "dark" ? true : await detectDark();
  let colors = palette(dark);

  // What's on screen, apart from the session data itself.
  const ui = {
    view: "library",
    follow: true,
    scroll: 0,
    postFollow: true,
    postScroll: 0,
    focus: "transcript",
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
  let layout = { transcriptMax: 0, transcriptTop: 0, postsMax: 0, postsTop: 0 };
  let closed = false;
  let quitting = false;
  let drawTimer = null;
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
      segments: segmentLines(viewing.lines),
      otherRecording: rec && !live ? rec.id : elsewhere,
      notes: notes?.sessionId === viewing.id
        ? { configured: true, enabled: notes.enabled, from: notes.from, ...notes.status }
        : { configured: Boolean(config.notes.command), enabled: false },
    };
  }

  function draw() {
    if (closed) return;
    drawTimer = null;
    ui.now = Date.now();
    layout = renderScreen(viewModel(), term.width, term.height, colors);
    term.draw(layout.lines);
  }
  const schedule = () => {
    if (!drawTimer && !closed) drawTimer = setTimeout(draw, 33);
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
    ui.focus = "transcript";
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
    Object.assign(ui, { view: "session", follow: true, scroll: 0, postFollow: true, postScroll: 0, focus: "transcript", selectedSegment: null, pinSegment: false });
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

  function defaultLocale() {
    return options.locale || config.locale || listSessions(env).find((s) => s.locale)?.locale || systemLocale();
  }

  /** Start a new session, or continue `continueId`. Throws if one is already recording. */
  function startRecording({ continueId = null, locale = "", source = "", file = null, realtime = false, title = "" } = {}) {
    if (rec) throw new Error(`Already recording ${rec.id}. Stop it first (x, or \`hark stop\`).`);
    const other = currentSession(env);
    if (other) throw new Error(`Session ${other} is recording in another hark. Stop that one first.`);
    let writer;
    if (continueId) {
      writer = openSession(continueId, env);
      const meta = writer.meta();
      locale = locale || meta.locale || defaultLocale();
      source = source || (meta.source === "mic" ? "mic" : "system");
      file = null;
    } else {
      locale = locale || defaultLocale();
      source = file ? "file" : source || "system";
      writer = createSession({ title: title || (file ? basename(file) : ""), locale, source }, env);
    }
    setCurrent(writer.id, env);
    const r = {
      id: writer.id,
      writer,
      locale,
      source,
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
    r.capture = startCapture({ locale, source, file, realtime, env });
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
    r.killTimer = setTimeout(() => {
      r.capture.kill();
      setTimeout(() => endRecording(r), 2000).unref();
    }, 8000);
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

  function chooseNewRecording() {
    const locale = defaultLocale();
    ui.modal = {
      kind: "pick",
      title: "New recording",
      subtitle: `Language: ${locale}. To change it, start with \`hark start --locale <tag>\` or set "locale" in ${configPath(env)}.`,
      options: [
        { label: "This Mac's audio", hint: "calls, videos, anything playing", value: "system" },
        { label: "Microphone", hint: "a conversation in the room", value: "mic" },
      ],
      selected: 0,
      onDone: (source) => source && tryStart({ source, locale }),
    };
    schedule();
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
    if (task === "translate") return segmentLines(viewing.lines).at(-1)?.id ?? null;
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
    const seg = segment != null ? findSegment(segmentLines(viewing.lines), segment) : null;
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
    const segments = segmentLines(viewing.lines);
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
    ui.follow = id == null;
    ui.postFollow = id == null;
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
        const id = startRecording({ continueId: req.continue || null, locale: req.locale || "", source: req.source || "", title: req.title || "" });
        return { ok: true, session: id, continued: Boolean(req.continue) };
      }
      default:
        return fail(`Unknown command "${req?.cmd}".`);
    }
  }

  // ---- Keys ----

  function scrollBy(delta) {
    ui.pinSegment = false;
    if (ui.focus === "agent") {
      const top = ui.postFollow ? layout.postsMax : layout.postsTop;
      const next = Math.max(0, Math.min(layout.postsMax, top + delta));
      ui.postFollow = next >= layout.postsMax;
      ui.postScroll = next;
    } else {
      const top = ui.follow ? layout.transcriptMax : layout.transcriptTop;
      const next = Math.max(0, Math.min(layout.transcriptMax, top + delta));
      ui.follow = next >= layout.transcriptMax;
      ui.scroll = next;
    }
    schedule();
  }

  function moveSelection(delta) {
    if (!library.sessions.length) return;
    library.selected = Math.max(0, Math.min(library.sessions.length - 1, library.selected + delta));
    schedule();
  }

  function handleModalKey(key) {
    const m = ui.modal;
    if (key.name === "escape" || key.name === "interrupt") {
      ui.modal = null;
      m.onDone?.(null);
      schedule();
      return;
    }
    if (m.kind === "input") {
      if (key.name === "enter") {
        const value = m.value.trim();
        if (value || m.allowEmpty) {
          ui.modal = null;
          m.onDone?.(value);
        }
      } else if (key.name === "backspace") m.value = popCodePoint(m.value);
      else if (key.name === "clear-line") m.value = "";
      else if (key.name === "text") m.value += key.text;
    } else if (m.kind === "pick") {
      if (key.name === "up" || (key.name === "text" && key.text === "k")) m.selected = Math.max(0, m.selected - 1);
      else if (key.name === "down" || (key.name === "text" && key.text === "j")) m.selected = Math.min(m.options.length - 1, m.selected + 1);
      else if (key.name === "enter") {
        ui.modal = null;
        m.onDone?.(m.options[m.selected].value);
      }
    } else if (m.kind === "confirm") {
      if (key.name === "enter" || (key.name === "text" && key.text.toLowerCase() === "y")) {
        ui.modal = null;
        m.onDone?.(true);
      } else if (key.name === "text" && key.text.toLowerCase() === "n") {
        ui.modal = null;
        m.onDone?.(false);
      }
    }
    schedule();
  }

  // ---- Mouse and the actions menu ----

  /** A click does what its target's key does, or selects what's under it. */
  function handleClick(x, y) {
    const hit = [...(layout.hits || [])].reverse().find((h) => h.y === y && x >= h.x0 && x < h.x1);
    if (ui.modal) {
      if (!hit) return;
      if (hit.option != null) {
        ui.modal.selected = hit.option;
        handleModalKey({ name: "enter" });
      } else if (hit.key) handleModalKey(hit.key);
      return;
    }
    if (!hit) return;
    if (hit.key) handleKey(hit.key);
    else if (hit.session != null) {
      // First click selects, a click on the selected row opens it.
      if (library.selected === hit.session) {
        const s = selectedSession();
        if (s) showSession(s.id);
      } else {
        library.selected = hit.session;
        schedule();
      }
    } else if (hit.segment != null) selectSegment(hit.segment === ui.selectedSegment ? null : hit.segment);
  }

  /** Every action for where you are, with its key: for when you don't remember the key. */
  function menuActions() {
    const a = (label, key) => ({ label, hint: key, value: keyEvent(key) });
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
      onDone: (key) => key && handleKey(key),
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

  function handleLibraryKey(key, ch) {
    if (key.name === "up" || ch === "k" || key.name === "wheel-up") moveSelection(-1);
    else if (key.name === "down" || ch === "j" || key.name === "wheel-down") moveSelection(1);
    else if (key.name === "pageup") moveSelection(-(term.height - 6));
    else if (key.name === "pagedown") moveSelection(term.height - 6);
    else if (key.name === "home" || ch === "g") moveSelection(-1e9);
    else if (key.name === "end" || ch === "G") moveSelection(1e9);
    else if (key.name === "enter" || key.name === "tab") {
      const s = selectedSession();
      if (s) showSession(s.id);
    } else if (ch === "n") chooseNewRecording();
    else if (ch === "c") continueSession(selectedSession()?.id);
    else if (ch === "e") renameFlow(selectedSession()?.id);
    else if (ch === "d") deleteFlow(selectedSession()?.id);
    else if (key.name === "escape") {
      if (ui.error) setNotice("");
      else if (rec) showSession(rec.id);
    } else if (ch === "q") quit();
  }

  function handleSessionKey(key, ch) {
    const live = rec?.id === viewing.id;
    if (key.name === "up" || ch === "k") scrollBy(-1);
    else if (key.name === "down" || ch === "j") scrollBy(1);
    else if (key.name === "wheel-up" || key.name === "wheel-down") {
      // The wheel scrolls the pane under the pointer.
      const a = layout.agentArea;
      if (a && key.x != null) ui.focus = key.x >= a.x && key.y >= a.y ? "agent" : "transcript";
      scrollBy(key.name === "wheel-up" ? -3 : 3);
    } else if (key.name === "pageup") scrollBy(-(term.height - 6));
    else if (key.name === "pagedown") scrollBy(term.height - 6);
    else if (key.name === "home" || ch === "g") scrollBy(-1e9);
    else if (key.name === "end" || ch === "G") scrollBy(1e9);
    else if (key.name === "tab" || key.name === "shift-tab") {
      ui.focus = ui.focus === "agent" ? "transcript" : "agent";
      schedule();
    } else if (key.name === "escape") {
      if (ui.error) setNotice("");
      else if (ui.selectedSegment != null || !ui.follow || !ui.postFollow) selectSegment(null);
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
    else if (live) {
      if (ch === " ") {
        if (rec.phase === "listening") rec.capture.pause();
        else if (rec.phase === "paused") rec.capture.resume();
      } else if (ch === "x") {
        confirm("Stop recording?", "You can continue it later with c.", () => stopRecording());
      }
    } else if (ch === "c") continueSession(viewing.id);
    else if (ch === "e") renameFlow(viewing.id);
    else if (ch === "d") deleteFlow(viewing.id);
  }

  function handleKey(key) {
    if (quitting) return;
    if (key.name === "interrupt") {
      quit({ ask: false });
      return;
    }
    if (key.name === "click") {
      handleClick(key.x, key.y);
      schedule();
      return;
    }
    if (ui.modal) {
      handleModalKey(key);
      return;
    }
    const ch = key.name === "text" ? key.text : null;
    if (ch === "T") {
      dark = !dark;
      colors = palette(dark);
      schedule();
      return;
    }
    if (ch === "?") {
      openMenu();
      return;
    }
    if (ui.view === "library") handleLibraryKey(key, ch);
    else handleSessionKey(key, ch);
  }

  // ---- Lifecycle ----

  let exitResolve;
  const exited = new Promise((resolve) => (exitResolve = resolve));

  function shutdown() {
    if (closed) return;
    closed = true;
    if (drawTimer) clearTimeout(drawTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterval(clock);
    clearInterval(libraryTimer);
    unwatchViewing();
    notes?.stop();
    control?.close();
    process.stdout.off("resize", onResize);
    process.stdin.off("data", onData);
    term.stop();
    exitResolve({ recorded });
  }

  const onResize = () => schedule();
  const onData = (buf) => {
    for (const key of parseKeys(buf.toString("utf8"))) handleKey(key);
  };

  term.start();
  process.stdout.on("resize", onResize);
  process.stdin.on("data", onData);
  const clock = setInterval(schedule, 1000);
  // Other processes add and delete sessions; keep the list current while it's shown.
  const libraryTimer = setInterval(() => {
    if (ui.view === "library" && !ui.modal) {
      refreshLibrary();
      schedule();
    }
  }, 2000);
  process.once("SIGTERM", () => quit({ ask: false }));
  process.once("SIGHUP", () => quit({ ask: false }));

  try {
    control = await serveControl(onControl, env);
  } catch {
    control = null;
  }
  refreshLibrary();
  if (options.continueId || options.start) {
    const started = tryStart({ continueId: options.continueId, locale: options.locale, source: options.source, file: options.file, realtime: options.realtime, title: options.title });
    if (!started) showLibrary();
  }
  if (!control) setNotice("Another hark is open: `hark stop`, `hark pause` and `hark record` go to that one.", true);
  draw();
  return exited;
}
