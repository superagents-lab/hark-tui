// Terminal runtime: alt screen, keys, the capture helper, and handing tasks to agents.
import { unwatchFile, watchFile } from "node:fs";
import { basename, join } from "node:path";
import {
  TASKS,
  agentName,
  buildCommandPrompt,
  buildPanePrompt,
  copyToClipboard,
  harkCommand,
  inRex,
  languages,
  rexPanes,
  runAgentCommand,
  sendToPane,
} from "./agent.js";
import { startCapture } from "./capture.js";
import { renderScreen } from "./render.js";
import {
  appendPost,
  clearCurrent,
  createSession,
  loadConfig,
  readPosts,
  readTranscript,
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

export async function runTui(options = {}) {
  const env = options.env || process.env;
  const config = loadConfig(env);
  const locale = options.locale || config.locale || systemLocale();
  const source = options.file ? "file" : options.source || "system";
  const cmd = harkCommand({ entry: options.entry, env });
  const lang = languages(config, locale);

  const writer = createSession({ title: options.title || (options.file ? basename(options.file) : ""), locale, source }, env);
  setCurrent(writer.id, env);

  const term = createScreen();
  let dark = options.theme === "light" ? false : options.theme === "dark" ? true : await detectDark();
  let colors = palette(dark);

  const state = {
    sessionId: writer.id,
    locale,
    source,
    phase: "preparing",
    downloadPercent: 0,
    startedAt: null,
    levelDb: null,
    lines: [],
    draft: "",
    posts: [],
    pending: [],
    follow: true,
    scroll: 0,
    postFollow: true,
    postScroll: 0,
    focus: "transcript",
    notice: "",
    error: "",
    modal: null,
    agentTarget: config.agent.command ? agentName(config.agent.command) : "",
    now: Date.now(),
  };
  let agentBlock = config.agent.block || "";
  let layout = { transcriptMax: 0, transcriptTop: 0, postsMax: 0, postsTop: 0 };
  let closed = false;
  let drawTimer = null;
  let noticeTimer = null;
  let draftTimer = null;
  let finishing = null;

  function draw() {
    if (closed) return;
    drawTimer = null;
    state.now = Date.now();
    const res = renderScreen(state, term.width, term.height, colors);
    layout = res;
    term.draw(res.lines);
  }
  const schedule = () => {
    if (!drawTimer) drawTimer = setTimeout(draw, 33);
  };

  function setNotice(message, isError = false) {
    if (noticeTimer) clearTimeout(noticeTimer);
    state.notice = isError ? "" : message;
    state.error = isError ? message : state.phase === "error" ? state.error : "";
    noticeTimer = setTimeout(() => {
      state.notice = "";
      if (state.phase !== "error") state.error = "";
      schedule();
    }, isError ? 8000 : 4000);
    noticeTimer.unref();
    schedule();
  }

  // ---- Capture ----

  const capture = startCapture({ locale, source, file: options.file, realtime: options.realtime, env });
  capture.emitter.on("event", (event) => {
    switch (event.type) {
      case "status":
        if (event.state === "downloading") {
          state.phase = "downloading";
          state.downloadPercent = event.percent ?? state.downloadPercent;
        } else if (event.state === "starting") {
          state.phase = "starting";
        } else if (event.state === "listening") {
          if (event.startedAt && !state.startedAt) {
            state.startedAt = event.startedAt;
            writer.markStarted(event.startedAt);
          }
          if (event.locale) state.locale = event.locale;
          state.phase = "listening";
        } else if (event.state === "paused") {
          state.phase = "paused";
        } else if (event.state === "preparing") {
          state.phase = "preparing";
        } else if (event.state === "stopped") {
          state.phase = "stopped";
        }
        break;
      case "draft":
        state.draft = event.text || "";
        if (!draftTimer) {
          draftTimer = setTimeout(() => {
            draftTimer = null;
            writer.writeDraft({ text: state.draft });
          }, 500);
        }
        break;
      case "final": {
        const line = writer.appendFinal({ text: event.text, startMs: event.startMs, endMs: event.endMs });
        if (line) state.lines.push(line);
        state.draft = "";
        break;
      }
      case "level":
        state.levelDb = event.db;
        break;
      case "error":
        state.phase = "error";
        state.error = event.message || "Capture failed.";
        break;
      default:
        break;
    }
    schedule();
  });
  capture.emitter.on("exit", (code, stderr) => {
    if (finishing) {
      finishing.resolve();
      return;
    }
    if (code === 0 && options.file) {
      state.phase = "stopped";
      state.draft = "";
      setNotice("Finished transcribing the file. Ask your agent, or press q to quit.");
      return;
    }
    if (state.phase !== "error") {
      state.phase = "error";
      const tail = String(stderr || "").trim().split("\n").at(-1) || "";
      state.error = `Capture stopped unexpectedly (exit ${code}). ${tail}`.trim();
    }
    state.draft = "";
    schedule();
  });

  // ---- Agent posts ----

  const postsFile = join(writer.dir, "posts.jsonl");
  const reloadPosts = () => {
    const posts = readPosts(writer.id, env);
    if (posts.length !== state.posts.length) {
      const fresh = posts.slice(state.posts.length);
      state.posts = posts;
      // A post in a section someone is waiting on settles the oldest such job.
      for (const post of fresh) {
        const idx = state.pending.findIndex((job) => job.section === post.section);
        if (idx >= 0) state.pending.splice(idx, 1);
      }
      if (fresh.length) setNotice(`${fresh.at(-1).from} posted ${fresh.at(-1).title || fresh.at(-1).section}`);
      schedule();
    }
  };
  watchFile(postsFile, { interval: 400 }, reloadPosts);

  async function choosePane() {
    const panes = rexPanes(env);
    if (panes.length === 0) return null;
    // Always ask, even with one candidate: typing into a plain shell would run the text.
    return new Promise((resolve) => {
      state.modal = {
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
    const info = TASKS[task];
    const minutes = lang.translateMinutes;
    const lines = readTranscript(writer.id, task === "translate" ? { since: Date.now() - minutes * 60_000 } : {}, env);
    if (lines.length === 0) {
      setNotice(task === "translate" ? `Nothing transcribed in the last ${minutes} minutes yet.` : "Nothing transcribed yet.", true);
      return;
    }
    const job = { task, section: info.section, title: info.title, at: Date.now() };
    // Forget requests nobody answered; don't send the same one twice while it's out.
    state.pending = state.pending.filter((j) => Date.now() - j.at < 10 * 60_000);
    if (task !== "ask" && state.pending.some((j) => j.task === task && j.via !== "clipboard")) {
      setNotice(`Still waiting for the ${info.title.toLowerCase()} you asked for.`, true);
      return;
    }

    if (config.agent.command) {
      const name = agentName(config.agent.command);
      state.pending.push({ ...job, via: "command", agent: name });
      schedule();
      try {
        const text = await runAgentCommand(config.agent.command, buildCommandPrompt(task, { question, ...lang }), lines, { env });
        // Posting fires the watcher, which settles the pending job.
        appendPost(writer.id, { from: name, section: info.section, title: question ? `Q: ${question}` : info.title, text }, env);
      } catch (err) {
        const idx = state.pending.findIndex((j) => j.at === job.at);
        if (idx >= 0) state.pending.splice(idx, 1);
        setNotice(`${name}: ${err.message.split("\n")[0]}`, true);
      }
      return;
    }

    const prompt = buildPanePrompt(task, { sessionId: writer.id, cmd, question, ...lang });

    if (inRex(env)) {
      let target = agentBlock ? { id: agentBlock, label: state.agentTarget || "agent" } : await choosePane();
      if (target) {
        try {
          sendToPane(target.id, prompt, { submit: config.agent.submit !== false });
          agentBlock = target.id;
          state.agentTarget = target.label;
          state.pending.push({ ...job, via: "rex", agent: target.label });
          setNotice(`Sent to ${target.label}`);
          return;
        } catch (err) {
          agentBlock = "";
          setNotice(`Couldn't type into that pane (${err.message}). Copied the prompt instead.`, true);
        }
      }
    }

    if (copyToClipboard(prompt)) {
      state.pending.push({ ...job, via: "clipboard", agent: "agent" });
      setNotice("Prompt copied: paste it into your agent.");
    } else {
      setNotice("Couldn't copy the prompt to the clipboard.", true);
    }
  }

  // ---- Lifecycle ----

  async function stopAndQuit() {
    if (finishing) return;
    let resolveFinish;
    const done = new Promise((resolve) => (resolveFinish = resolve));
    finishing = { resolve: resolveFinish };
    if (state.phase === "error" || state.phase === "stopped") {
      resolveFinish();
    } else {
      state.phase = "stopping";
      schedule();
      capture.stop();
      const timer = setTimeout(() => {
        capture.kill();
        resolveFinish();
      }, 8000);
      await done;
      clearTimeout(timer);
    }
    await done;
    shutdown();
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    if (drawTimer) clearTimeout(drawTimer);
    if (draftTimer) clearTimeout(draftTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterval(clock);
    unwatchFile(postsFile, reloadPosts);
    process.stdout.off("resize", onResize);
    process.stdin.off("data", onData);
    term.stop();
    const meta = writer.finish();
    clearCurrent(writer.id, env);
    exitResolve({ meta, lines: state.lines.length, dir: writer.dir });
  }

  // ---- Keys ----

  function scrollBy(delta) {
    if (state.focus === "agent") {
      const top = state.postFollow ? layout.postsMax : layout.postsTop;
      const next = Math.max(0, Math.min(layout.postsMax, top + delta));
      state.postFollow = next >= layout.postsMax;
      state.postScroll = next;
    } else {
      const top = state.follow ? layout.transcriptMax : layout.transcriptTop;
      const next = Math.max(0, Math.min(layout.transcriptMax, top + delta));
      state.follow = next >= layout.transcriptMax;
      state.scroll = next;
    }
    schedule();
  }

  function handleModalKey(key) {
    const m = state.modal;
    if (key.name === "escape" || key.name === "interrupt") {
      state.modal = null;
      m.onDone?.(null);
      schedule();
      return;
    }
    if (m.kind === "input") {
      if (key.name === "enter") {
        const value = m.value.trim();
        state.modal = null;
        if (value) m.onDone?.(value);
      } else if (key.name === "backspace") m.value = popCodePoint(m.value);
      else if (key.name === "clear-line") m.value = "";
      else if (key.name === "text") m.value += key.text;
    } else if (m.kind === "pick") {
      if (key.name === "up" || (key.name === "text" && key.text === "k")) m.selected = Math.max(0, m.selected - 1);
      else if (key.name === "down" || (key.name === "text" && key.text === "j")) m.selected = Math.min(m.options.length - 1, m.selected + 1);
      else if (key.name === "enter") {
        state.modal = null;
        m.onDone?.(m.options[m.selected].value);
      }
    } else if (m.kind === "confirm") {
      if (key.name === "enter" || (key.name === "text" && key.text.toLowerCase() === "y")) {
        state.modal = null;
        m.onDone?.(true);
      } else if (key.name === "text" && key.text.toLowerCase() === "n") {
        state.modal = null;
        m.onDone?.(false);
      }
    }
    schedule();
  }

  function handleKey(key) {
    if (finishing) return;
    if (key.name === "interrupt") {
      stopAndQuit();
      return;
    }
    if (state.modal) {
      handleModalKey(key);
      return;
    }
    const ch = key.name === "text" ? key.text : null;
    if (key.name === "up" || ch === "k") scrollBy(-1);
    else if (key.name === "down" || ch === "j") scrollBy(1);
    else if (key.name === "wheel-up") scrollBy(-3);
    else if (key.name === "wheel-down") scrollBy(3);
    else if (key.name === "pageup") scrollBy(-(term.height - 6));
    else if (key.name === "pagedown") scrollBy(term.height - 6);
    else if (key.name === "home" || ch === "g") scrollBy(-1e9);
    else if (key.name === "end" || ch === "G") scrollBy(1e9);
    else if (key.name === "tab" || key.name === "shift-tab") {
      state.focus = state.focus === "agent" ? "transcript" : "agent";
      schedule();
    } else if (ch === " ") {
      if (state.phase === "listening") capture.pause();
      else if (state.phase === "paused") capture.resume();
    } else if (ch === "s") dispatch("summary");
    else if (ch === "t") dispatch("translate");
    else if (ch === "i") dispatch("actions");
    else if (ch === "a") {
      state.modal = {
        kind: "input",
        title: "Ask your agent about the meeting",
        subtitle: "The question goes to your agent with a pointer to the transcript.",
        placeholder: "e.g. What did we decide about pricing?",
        value: "",
        onDone: (q) => dispatch("ask", q),
      };
      schedule();
    } else if (ch === "p") {
      if (!inRex(env)) {
        setNotice("Choosing a pane works inside Rex. Elsewhere, prompts are copied to the clipboard.", true);
        return;
      }
      agentBlock = "";
      choosePane().then((pane) => {
        if (pane) {
          agentBlock = pane.id;
          state.agentTarget = pane.label;
          setNotice(`Agent pane: ${pane.label}`);
        } else if (pane === null && rexPanes(env).length === 0) {
          setNotice("No other pane in this Rex tab. Open your agent beside hark first.", true);
        }
      });
    } else if (ch === "T") {
      dark = !dark;
      colors = palette(dark);
      schedule();
    } else if (ch === "q") {
      state.modal = {
        kind: "confirm",
        title: "Stop recording and quit?",
        subtitle: `The transcript stays in ${writer.dir}`,
        onDone: (yes) => yes && stopAndQuit(),
      };
      schedule();
    } else if (key.name === "escape" && state.error && state.phase !== "error") {
      state.error = "";
      schedule();
    }
  }

  const onResize = () => schedule();
  const onData = (buf) => {
    for (const key of parseKeys(buf.toString("utf8"))) handleKey(key);
  };

  let exitResolve;
  const exited = new Promise((resolve) => (exitResolve = resolve));

  term.start();
  process.stdout.on("resize", onResize);
  process.stdin.on("data", onData);
  const clock = setInterval(schedule, 1000);
  process.once("SIGTERM", () => stopAndQuit());
  process.once("SIGHUP", () => stopAndQuit());
  draw();
  return exited;
}
