// Terminal runtime: alt screen, keys, the recordings list, the capture helper, the
// control socket agents use, and handing requests to the person's agent.
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { basename, join } from "node:path";
import { TASKS, buildPanePrompt, copyToClipboard, harkCommand, inRex, languages, rexPanes, sendToPane } from "./agent.js";
import { startCapture } from "./capture.js";
import { serveControl } from "./control.js";
import { renderScreen } from "./render.js";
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
  segmentsOf,
  sessionDir,
  setCurrent,
  systemLocale,
} from "./store.js";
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
      if (mouse[4] === "M" && btn === 64) found.push({ name: "wheel-up", x: Number(mouse[2]) - 1 });
      else if (mouse[4] === "M" && btn === 65) found.push({ name: "wheel-down", x: Number(mouse[2]) - 1 });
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

  function viewModel() {
    if (ui.view === "library") {
      return {
        ...ui,
        library,
        recording: rec ? { id: rec.id, elapsedMs: rec.priorMs + (rec.startedAt ? Date.now() - rec.startedAt : 0) } : null,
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
      priorMs: live ? rec.priorMs : 0,
      durationMs: recordedMs(viewing.meta),
      levelDb: live ? rec.levelDb : null,
      lines: viewing.lines,
      draft: live ? rec.draft : "",
      posts: viewing.posts,
      pending: pending.get(viewing.id) || [],
      segments: segmentsOf(viewing.meta),
      otherRecording: rec && !live ? rec.id : elsewhere,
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
    Object.assign(ui, { view: "session", follow: true, scroll: 0, postFollow: true, postScroll: 0, focus: "transcript" });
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
      setNotice(`${fresh.at(-1).from} posted ${fresh.at(-1).title || fresh.at(-1).section}`);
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
          if (r.phase !== "stopping") r.phase = "listening";
        } else if (["starting", "paused", "preparing"].includes(event.state) && r.phase !== "stopping") {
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

  async function dispatch(task, question = "") {
    const id = viewing.id;
    const info = TASKS[task];
    const lang = languages(config, viewing.meta.locale || defaultLocale());
    const minutes = lang.translateMinutes;
    const live = rec?.id === id;
    // A finished recording's "last few minutes" are its own last minutes, not the clock's.
    const lastAt = Date.parse(viewing.lines.at(-1)?.at || "") || Date.now();
    const since = task === "translate" ? (live ? Date.now() : lastAt) - minutes * 60_000 : null;
    const lines = readTranscript(id, since != null ? { since } : {}, env);
    if (lines.length === 0) {
      setNotice(task === "translate" ? `Nothing transcribed in the last ${minutes} minutes.` : "Nothing transcribed yet.", true);
      return;
    }
    const jobs = (pending.get(id) || []).filter((j) => Date.now() - j.at < 10 * 60_000);
    pending.set(id, jobs);
    if (task !== "ask" && jobs.some((j) => j.task === task && j.via !== "clipboard")) {
      setNotice(`Still waiting for the ${info.title.toLowerCase()} you asked for.`, true);
      return;
    }
    const job = { task, section: info.section, title: info.title, at: Date.now() };
    const sinceArg = since != null && !live ? new Date(since).toISOString() : null;
    const prompt = buildPanePrompt(task, { sessionId: id, cmd, question, sinceArg, ...lang });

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
    ui.modal = {
      kind: "input",
      title: "Ask your agent about the meeting",
      subtitle: "The question goes to your agent with a pointer to the transcript.",
      placeholder: "e.g. What did we decide about pricing?",
      value: "",
      onDone: (q) => q && dispatch("ask", q),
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
    else if (key.name === "wheel-up") scrollBy(-3);
    else if (key.name === "wheel-down") scrollBy(3);
    else if (key.name === "pageup") scrollBy(-(term.height - 6));
    else if (key.name === "pagedown") scrollBy(term.height - 6);
    else if (key.name === "home" || ch === "g") scrollBy(-1e9);
    else if (key.name === "end" || ch === "G") scrollBy(1e9);
    else if (key.name === "tab" || key.name === "shift-tab") {
      ui.focus = ui.focus === "agent" ? "transcript" : "agent";
      schedule();
    } else if (key.name === "escape") {
      if (ui.error) setNotice("");
      else showLibrary(viewing.id);
    } else if (ch === "s") dispatch("summary");
    else if (ch === "t") dispatch("translate");
    else if (ch === "i") dispatch("actions");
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
