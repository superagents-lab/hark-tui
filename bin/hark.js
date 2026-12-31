#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, watchFile } from "node:fs";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { engineInfo, familyFor, findCaptureBinary, installModels, platformProblem, resolveEngine } from "../src/capture.js";
import { cohereSettings } from "../src/engines/cohere.js";
import { findSpeech, installSpeech, SPEECH } from "../src/engines/local.js";
import { modelPath, tinyasrMissing, tinyasrPack } from "../src/engines/tinyasr-local.js";
import { sendControl } from "../src/control.js";
import { NOTE_AGENTS, installed, notesRunner } from "../src/notes.js";
import { installSkill, removeSkill, skillStatus } from "../src/skill.js";
import { findSegment, isClosed, rulesFor, segmentInfo, segmentLines } from "../src/segments.js";
import { installRex, uninstallRex } from "../src/install.js";
import {
  SECTIONS,
  appendPost,
  configPath,
  currentSession,
  deleteSession,
  formatTranscriptText,
  harkHome,
  listSessions,
  loadConfig,
  parseSince,
  readDraft,
  recentEngines,
  readMeta,
  readPosts,
  readTranscript,
  sessionLength,
  renameSession,
  renderMarkdown,
  resolveSession,
  sessionDir,
  defaultLocale,
} from "../src/store.js";
import { duration } from "../src/text.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, "..");
const entryPath = resolve(packageRoot, "bin", "hark.js");
const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));

function printHelp() {
  console.log(`hark ${pkg.version}: live meeting transcripts in your terminal, for you and your agents.

Transcription runs on this Mac. Notes on each segment come from an agent you choose; for
anything else, ask your own agent, which reads the meeting with the commands below
(\`hark skill install\` teaches Claude Code, Codex and Pi to).

Open hark (needs a terminal):
  hark                               Your recordings: open, continue, rename, delete
  hark start [options]               Start recording right away
  hark start --continue <id>         Record more into an earlier session

Everything you can do in hark, an agent can do from the command line:
  hark status [--json]               Is hark open, is it recording, which session
  hark sessions [--json]             List recordings (--json: an array)
  hark show [<id>] [--json]          A session's details, agent posts and transcript
  hark segments [--json]             A session's segments: the unit notes and questions are about (--json: an array)
  hark transcript [options]          Print a transcript, or one segment of it
  hark post [options] [text]         Post a result beside a session's transcript (text or stdin)
  hark notes on | off | status       Automatic notes in the open hark (a headless command per segment)
  hark record [options]              Have the open hark start recording
  hark continue <id>                 Have the open hark record more into <id>
  hark pause | resume | stop         Control the recording in the open hark
  hark rename <id> <title>           Rename a session ("" clears the title)
  hark delete <id>                   Move a session to the trash (${join(harkHome(), "trash")})
  hark mcp                           Serve an MCP server (snapshot, act) for the open hark screen

Setup:
  hark locales                       Languages speech recognition supports here
  hark doctor                        Check macOS, the capture helper, and the speech model
  hark speech install                Install speech.cpp, which runs the Cohere models
  hark tinyasr install <locale>      Download the TinyASR model a language needs (e.g. zh-CN)
  hark skill install | remove        Teach your agents (Claude Code, Codex, Pi) to read meetings with hark
  hark rex install | uninstall       Add or remove hark actions in Rex's command palette

Recording options (start, record):
  --locale <tag>      Language spoken in the meeting, e.g. en-US, zh-CN (default: the last one used, else en-US)
  --mic               Listen to the microphone instead of this Mac's audio
  --file <path>       Transcribe an audio file instead (start only; add --realtime to play it at speed)
  --engine <name>     Speech model, all on this Mac: apple, cohere, cohere-nano or tinyasr
                      (Cohere Transcribe 2 through speech.cpp: more accurate; speech.cpp installs
                      from the New recording dialog or \`hark speech install\`, the model downloads
                      on first use. TinyASR: a 31-38 MB language pack per language, light and
                      quick, which the New recording dialog or hark tinyasr install fetches).
                      Default: the one used last, as in the New recording dialog
  --title <text>      Session title
  --theme dark|light  (start only)

Transcript options:
  --session <id>      Default: the session recording now, else the newest
  --segment <n>       Only segment n (see \`hark segments\`)
  --since <when>      all (default), 90s, 10m, 1h, or an ISO time
  --json              One JSON object per line
  --follow            Keep printing new lines until the recording stops
  --draft             Also print the words still being recognized

Post options:
  --session <id>      Default: the session recording now, else the newest
  --section <name>    ${SECTIONS.join(", ")} (default: note)
  --segment <n>       What segment it's about: it shows under that segment (recap needs one)
  --from <name>       Who is posting, e.g. claude (default: agent)
  --title <text>      Heading shown above the post

Keys in hark: n new · enter open · c continue · e rename · d delete · esc back ·
space pause · x stop · [ ] pick a segment · m automatic notes · tab focus · ↑↓ scroll ·
? all actions · q quit. Footer keys are buttons; click recordings, lines and notes to select.

Automatic notes run an agent of yours headless once per finished segment: Claude Code,
Codex or Pi. m opens the Notes dialog to pick it and its model, and starts them.

Files live in ${harkHome()} (set HARK_HOME to move them). Settings: ${configPath()}`);
}

function parseArgs(argv) {
  const args = { _: [] };
  const flags = new Set(["json", "follow", "draft", "mic", "realtime", "help", "version"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") args.help = true;
    else if (a === "-v") args.version = true;
    else if (a.startsWith("--")) {
      const [key, inline] = a.slice(2).split(/=(.*)/s);
      if (flags.has(key)) args[key] = true;
      else args[key] = inline ?? argv[++i];
    } else args._.push(a);
  }
  return args;
}

function fail(message, code = 1) {
  process.stderr.write(`hark: ${message}\n`);
  process.exit(code);
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function printLines(lines, json) {
  if (!lines.length) return;
  if (json) for (const line of lines) process.stdout.write(JSON.stringify(line) + "\n");
  else process.stdout.write(formatTranscriptText(lines) + "\n");
}

async function cmdTranscript(args) {
  const id = resolveSession(args.session);
  if (args.segment != null) {
    const segments = segmentLines(readTranscript(id), rulesFor(readMeta(id)));
    const seg = findSegment(segments, args.segment);
    if (!seg) fail(`session ${id} has no segment ${args.segment} (it has ${segments.length}). See \`hark segments --session ${id}\`.`);
    printLines(seg.lines, args.json);
    if (!isClosed(seg, segments, { live: currentSession() === id })) process.stderr.write(`hark: segment ${seg.id} is still being recorded.\n`);
    return;
  }
  const since = parseSince(args.since);
  let lines = readTranscript(id, { since });
  printLines(lines, args.json);
  let last = lines.at(-1)?.n ?? readTranscript(id).filter((l) => since != null && Date.parse(l.at) < since).at(-1)?.n ?? 0;

  const printDraft = () => {
    const draft = readDraft(id);
    if (!draft?.text) return;
    if (args.json) process.stdout.write(JSON.stringify({ draft: true, text: draft.text, at: draft.updatedAt }) + "\n");
    else process.stdout.write(`[draft] ${draft.text}\n`);
  };

  if (!args.follow) {
    if (args.draft) printDraft();
    if (!lines.length && !args.draft) {
      const meta = readMeta(id);
      process.stderr.write(`hark: no transcript lines${args.since ? ` since ${args.since}` : ""} in session ${id}${meta.endedAt ? "" : currentSession() === id ? " (recording)" : ""}.\n`);
    }
    return;
  }

  const file = join(sessionDir(id), "transcript.jsonl");
  await new Promise((done) => {
    const tick = () => {
      const fresh = readTranscript(id, { after: last });
      if (fresh.length) {
        printLines(fresh, args.json);
        last = fresh.at(-1).n;
      }
      if (readMeta(id).endedAt || currentSession() !== id) done();
    };
    watchFile(file, { interval: 300 }, tick);
    const timer = setInterval(tick, 2000);
    process.once("SIGINT", () => {
      clearInterval(timer);
      done();
    });
  });
  process.exit(0);
}

async function cmdPost(args) {
  const id = resolveSession(args.session);
  const text = args._.slice(1).join(" ") || (await readStdin());
  const section = args.section || "note";
  if (args.segment != null && !findSegment(segmentLines(readTranscript(id), rulesFor(readMeta(id))), args.segment)) fail(`session ${id} has no segment ${args.segment}.`);
  const post = appendPost(id, { from: args.from || "agent", section, title: args.title || "", text, segment: args.segment ?? null });
  if (args.json) console.log(JSON.stringify(post));
  else console.log(`Posted ${section}${post.segment ? ` on segment ${post.segment}` : ""} (#${post.n}) to hark session ${id}.`);
}

async function cmdStatus(args) {
  const id = currentSession();
  const latest = listSessions()[0];
  let open = null;
  try {
    open = await sendControl({ cmd: "status" }, process.env, 2000);
  } catch {
    open = null;
  }
  const info = {
    open: Boolean(open?.ok),
    phase: open?.recording?.phase ?? null,
    recording: Boolean(id),
    session: id || latest?.id || null,
    dir: id || latest ? sessionDir(id || latest.id) : null,
    lines: id ? readTranscript(id).length : latest?.lines ?? 0,
    posts: id ? readPosts(id).length : latest?.posts ?? 0,
  };
  if (args.json) {
    console.log(JSON.stringify(info));
    return;
  }
  if (id) console.log(`Recording ${id}${info.phase === "paused" ? " (paused)" : ""}: ${info.lines} lines so far.\nFiles: ${info.dir}`);
  else if (latest) console.log(`Not recording. Newest session: ${latest.id} (${latest.lines} lines).\nFiles: ${info.dir}`);
  else console.log("Not recording, and no sessions yet.");
  console.log(info.open ? "hark is open: `hark record`, `hark pause`, `hark stop` control it." : "hark isn't open. Start it in a terminal pane with `hark` or `hark start`.");
}

function cmdSessions(args) {
  const sessions = listSessions();
  const current = currentSession();
  // A list that's whole when printed: one JSON array. (Transcript lines, which --follow keeps
  // printing, are one object per line.)
  if (args.json) {
    console.log(JSON.stringify(sessions.map((s) => ({ ...s, recording: s.id === current }))));
    return;
  }
  if (!sessions.length) {
    console.log("No sessions yet.");
    return;
  }
  for (const s of sessions) {
    const mark = s.id === current ? "●" : " ";
    const label = s.title || (s.preview ? `“${s.preview.slice(0, 60)}”` : "");
    console.log(`${mark} ${s.id.padEnd(17)} ${duration(s.durationMs).padStart(7)} ${String(s.lines).padStart(5)} lines ${String(s.posts).padStart(3)} posts  ${(s.locale || "").padEnd(6)}  ${label}`);
  }
}

function cmdSegments(args) {
  const id = resolveSession(args._[1] || args.session);
  const segments = segmentLines(readTranscript(id), rulesFor(readMeta(id)));
  const live = currentSession() === id;
  const posts = readPosts(id);
  const infos = segments.map((seg) => ({
    ...segmentInfo(seg, segments, { live }),
    recap: posts.some((p) => p.section === "recap" && p.segment === seg.id),
    first: seg.lines[0].text,
  }));
  if (args.json) {
    console.log(JSON.stringify(infos));
    return;
  }
  if (!infos.length) {
    console.log(`Session ${id} has no transcript yet.`);
    return;
  }
  const hm = (iso) => new Date(iso).toTimeString().slice(0, 5);
  for (const s of infos) {
    const state = !s.closed ? " (recording)" : s.recap ? " ✓ notes" : "";
    console.log(`${String(s.id).padStart(3)}  ${hm(s.startAt)}–${hm(s.endAt)}  lines ${s.from}–${s.to}${state}  ${s.first.slice(0, 60)}`);
  }
}

function cmdShow(args) {
  const id = resolveSession(args._[1] || args.session);
  const meta = readMeta(id);
  const lines = readTranscript(id);
  const posts = readPosts(id);
  if (args.json) {
    console.log(JSON.stringify({ ...meta, recording: currentSession() === id, durationMs: sessionLength(meta, lines), dir: sessionDir(id), posts, lines }));
    return;
  }
  process.stdout.write(renderMarkdown(meta, lines, posts) + "\n");
}

function cmdRename(args) {
  const id = args._[1];
  if (!id || args._.length < 3) fail('usage: hark rename <id> <title>   (use "" to clear it)');
  const meta = renameSession(id, args._.slice(2).join(" "));
  console.log(meta.title ? `Renamed ${id} to "${meta.title}".` : `Cleared the title of ${id}.`);
}

function cmdDelete(args) {
  const id = args._[1];
  if (!id) fail("usage: hark delete <id>   (see `hark sessions`)");
  const dest = deleteSession(id);
  console.log(`Moved ${id} to ${dest}.`);
}

/** hark skill install | remove | status: teach the agents installed here to read meetings with hark. */
function cmdSkill(action) {
  const where = (t) => `${t.label} (${t.dir.replace(process.env.HOME || "~", "~")})`;
  if (action === "install") {
    const written = installSkill();
    const status = skillStatus().filter((t) => t.agent);
    if (!status.length) return console.log("No Claude Code, Codex or Pi here to teach hark to.");
    for (const t of written) console.log(`✓ ${where(t)}`);
    for (const t of status.filter((t) => t.state === "other")) console.log(`✗ ${where(t)}: a skill named hark that hark didn't write is there; left as it is`);
    if (!written.length) console.log("Your agents already have the hark skill.");
    else console.log("Ask them about your meetings now: they read them with hark.");
    return;
  }
  if (action === "remove") {
    const removed = removeSkill();
    for (const t of removed) console.log(`Removed ${where(t)}`);
    if (!removed.length) console.log("No agent has hark's skill.");
    return;
  }
  if (action !== "status") fail("usage: hark skill install | remove | status");
  const words = { current: "installed", outdated: "an older version: `hark skill install` updates it", missing: "not installed", other: "a skill named hark that hark didn't write" };
  for (const t of skillStatus()) console.log(`${t.label}: ${t.agent ? words[t.state] : "not on this Mac"}${t.agent && t.state !== "missing" ? ` (${t.dir})` : ""}`);
}

async function cmdNotes(action, args) {
  let reply;
  try {
    reply = await sendControl({ cmd: "notes", action, session: args.session }, process.env, 5000);
  } catch (err) {
    if (err.code !== "not_running") fail(err.message);
    const runner = notesRunner(loadConfig().notes);
    if (action !== "status") fail(`${err.message} Automatic notes run inside hark.`);
    reply = { ok: true, open: false, enabled: false, configured: Boolean(runner), command: runner?.label || null };
  }
  if (args.json) return console.log(JSON.stringify(reply));
  if (!reply.ok) fail(reply.error);
  const command = notesRunner(loadConfig().notes)?.label;
  if (!command) return console.log("Automatic notes aren't set up. In hark, press m to choose who writes them.");
  if (reply.open === false) return console.log(`hark isn't open. Notes are written by ${command}.`);
  if (!reply.enabled) return console.log(`Automatic notes are off. Turn them on with \`hark notes on\` (written by ${command}).`);
  const doing = reply.state === "working" ? `writing ${reply.job}` : reply.state === "error" ? `last attempt failed: ${reply.error}` : "waiting for the next segment";
  console.log(`Automatic notes are on for ${reply.session} (${reply.from}): ${doing}.`);
}

/** Commands that act on the recording in the open hark, over its control socket. */
async function cmdControl(request, args) {
  let reply;
  try {
    reply = await sendControl(request, process.env, request.cmd === "stop" ? 15_000 : 5000);
  } catch (err) {
    const hint = err.code === "not_running" && process.env.REX_BLOCK
      ? ` In Rex you can open it beside you: rex split -- ${request.cmd === "record" ? "hark start" : "hark"}`
      : "";
    fail(err.message + hint);
  }
  if (args.json) console.log(JSON.stringify(reply));
  if (!reply.ok) fail(reply.error);
  if (args.json) return;
  const id = reply.session;
  switch (request.cmd) {
    case "record":
      console.log(reply.continued ? `Continuing ${id} in hark.` : `Recording ${id} in hark.`);
      break;
    case "pause":
      console.log(reply.already ? `${id} was already paused.` : `Paused ${id}.`);
      break;
    case "resume":
      console.log(reply.already ? `${id} is already recording.` : `Resumed ${id}.`);
      break;
    case "stop":
      console.log(`Stopped ${id}: ${reply.lines} lines.\nFiles: ${reply.dir}`);
      break;
    default:
      console.log(JSON.stringify(reply));
  }
}

function runHelper(args) {
  const binary = findCaptureBinary();
  if (!binary) fail("the hark-capture helper is missing. Reinstall hark-tui, or run `npm run build:native` in a source checkout.");
  return spawnSync(binary, args, { encoding: "utf8", timeout: 600_000 });
}

function cmdLocales() {
  const result = runHelper(["locales"]);
  const line = result.stdout.trim().split("\n").at(-1);
  try {
    const { supported, installed } = JSON.parse(line);
    console.log(`Installed: ${installed.join(", ") || "none"}`);
    console.log(`Supported: ${supported.join(", ")}`);
  } catch {
    fail(result.stderr || result.stdout || "could not list locales");
  }
}

function cmdDoctor() {
  const checks = [];
  const problem = platformProblem(process.platform, process.arch, release());
  checks.push([!problem, "macOS 26+ on Apple silicon", problem]);
  const binary = findCaptureBinary();
  checks.push([Boolean(binary), "capture helper", binary || "missing: reinstall hark-tui or run `npm run build:native`"]);
  if (binary && !problem) {
    const locale = defaultLocale(loadConfig());
    const listed = spawnSync(binary, ["locales"], { encoding: "utf8", timeout: 30_000 });
    try {
      const { installed, supported } = JSON.parse(listed.stdout.trim().split("\n").at(-1));
      const base = locale.replace("_", "-");
      const ok = installed.some((l) => l.toLowerCase() === base.toLowerCase());
      const known = supported.some((l) => l.toLowerCase() === base.toLowerCase() || l.toLowerCase().startsWith(base.toLowerCase().split("-")[0]));
      checks.push([ok || known, `speech model for ${locale}`, ok ? "installed" : known ? "will download on first use (or run `hark-capture prepare`)" : "not supported; see `hark locales`"]);
    } catch {
      checks.push([false, "speech recognition", (listed.stderr || "could not query").trim()]);
    }
  }
  const config = loadConfig();
  let engine = "apple";
  try {
    engine = process.env.HARK_ENGINE || config.engine ? resolveEngine(null, config) : recentEngines()[0] || "apple";
  } catch (err) {
    checks.push([false, "speech engine", err.message]);
  }
  // Whether the engine can run here is the engine's own answer, as the rest of its behaviour is.
  const [ready, message] = familyFor(engine).doctor(config, process.env, engine);
  checks.push([ready, "speech engine", message]);
  const runner = notesRunner(config.notes);
  if (runner) {
    const bin = runner.argv[0];
    const found = installed(bin);
    checks.push([found, "automatic notes", found ? runner.label : `${runner.label}, but ${bin} isn't installed. Pick another in hark's Notes dialog (m).`]);
  } else {
    const agents = NOTE_AGENTS.filter((a) => installed(a.bin)).map((a) => a.label);
    checks.push([true, "automatic notes", `not set up: press m in hark to choose who writes them${agents.length ? ` (found ${agents.join(", ")})` : ""}`]);
  }
  const skills = skillStatus().filter((t) => t.agent);
  const missing = skills.filter((t) => t.state !== "current");
  if (skills.length) {
    checks.push([true, "agent skill", missing.length ? `not in ${missing.map((t) => t.label).join(", ")}: run \`hark skill install\` so they know to read meetings with hark` : `in ${skills.map((t) => t.label).join(", ")}`]);
  }
  checks.push([true, "data folder", harkHome()]);
  for (const [ok, name, detail] of checks) console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `: ${detail}` : ""}`);
  process.exitCode = checks.every(([ok]) => ok) ? 0 : 1;
}

/** `hark tinyasr install <locale>`: fetch the model that language needs, and say where it went. */
async function cmdTinyasrInstall(locale) {
  if (!locale) fail("usage: hark tinyasr install <locale>   (e.g. zh-CN, en-US)");
  const pack = tinyasrPack(locale);
  if (!pack) fail(`TinyASR doesn't know the language of "${locale}".`);
  const missing = tinyasrMissing(locale);
  if (!missing.length) return console.log(`The ${locale} model is already here: ${modelPath(pack)}`);
  let last = "";
  const paths = await installModels(missing, {
    onLine: (line) => {
      if (line !== last) console.error((last = line));
    },
  }).done;
  console.log(`Installed the ${locale} model: ${paths.at(-1)}`);
}

async function cmdSpeechInstall() {
  const configured = cohereSettings(loadConfig()).speech;
  if (configured) return console.log(`hark runs the speech you set (${configured}): there's nothing to install.`);
  const existing = findSpeech();
  if (existing) return console.log(`speech.cpp ${SPEECH.version} is installed: ${existing}`);
  let last = "";
  const path = await installSpeech({
    onLine: (line) => {
      if (line !== last) console.error((last = line));
    },
  }).done;
  console.log(`Installed speech.cpp ${SPEECH.version}: ${path}`);
}

async function cmdOpen(args, { start }) {
  const problem = platformProblem(process.platform, process.arch, release());
  if (problem) fail(problem);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail("hark's screen needs a terminal. From a script or agent, use `hark record`, `hark transcript`, `hark post` (see `hark --help`).");
  }
  if (args.file && !existsSync(resolve(args.file))) fail(`no such file: ${args.file}`);
  if (args.continue) resolveSession(args.continue);
  const running = currentSession();
  if (start && running) fail(`session ${running} is already recording in another hark. Stop it there (or \`hark stop\`) first.`);
  const { runTui } = await import("../src/tui.js");
  const result = await runTui({
    start,
    continueId: args.continue || null,
    locale: args.locale,
    source: args.mic ? "mic" : "",
    file: args.file ? resolve(args.file) : null,
    realtime: Boolean(args.realtime),
    engine: args.engine,
    title: args.title,
    theme: args.theme,
    entry: entryPath,
  });
  for (const id of result.recorded) {
    const md = join(sessionDir(id), "transcript.md");
    if (!existsSync(join(sessionDir(id), "meta.json"))) continue;
    console.log(`hark: ${id}: ${readTranscript(id).length} lines saved. ${existsSync(md) ? md : sessionDir(id)}`);
  }
  // tui/agent's socket server stops on process exit; exit once runTui finishes cleanly.
  process.exit(process.exitCode ?? 0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) return console.log(pkg.version);
  if (args.help) return printHelp();
  // Recording options without a command (`hark --locale en-US`) mean start.
  const startFlags = ["locale", "mic", "file", "title", "continue", "realtime", "engine"].some((k) => args[k] != null);
  const command = args._[0] || (startFlags ? "start" : "open");
  switch (command) {
    case "open":
      return cmdOpen(args, { start: false });
    case "start":
      return cmdOpen(args, { start: true });
    case "record":
      return cmdControl({ cmd: "record", continue: args.continue, locale: args.locale, source: args.mic ? "mic" : undefined, title: args.title, engine: args.engine }, args);
    case "continue":
      if (!args._[1]) fail("usage: hark continue <id>   (see `hark sessions`)");
      resolveSession(args._[1]);
      return cmdControl({ cmd: "record", continue: args._[1] }, args);
    case "pause":
    case "resume":
    case "stop":
      return cmdControl({ cmd: command }, args);
    case "show":
      return cmdShow(args);
    case "segments":
      return cmdSegments(args);
    case "notes": {
      const action = args._[1] || "status";
      if (!["on", "off", "status"].includes(action)) fail("usage: hark notes on | off | status [--session <id>]");
      return cmdNotes(action, args);
    }
    case "rename":
      return cmdRename(args);
    case "delete":
      return cmdDelete(args);
    case "transcript":
      return cmdTranscript(args);
    case "post":
      return cmdPost(args);
    case "status":
      return await cmdStatus(args);
    case "sessions":
      return cmdSessions(args);
    case "locales":
      return cmdLocales();
    case "doctor":
      return cmdDoctor();
    case "speech":
      if (args._[1] !== "install") fail("usage: hark speech install");
      return cmdSpeechInstall();
    case "tinyasr":
      if (args._[1] !== "install") fail("usage: hark tinyasr install <locale>");
      return cmdTinyasrInstall(args._[2]);
    case "mcp": {
      const { harkAgent } = await import("../src/tui.js");
      if (!harkAgent().serve()) fail("usage: hark mcp");
      return;
    }
    case "help":
      return printHelp();
    case "skill":
      return cmdSkill(args._[1] || "status");
    case "rex": {
      const sub = args._[1];
      if (sub === "install") {
        const res = installRex({ packageRoot });
        console.log(`Added hark to ${res.file}. In Rex, press Cmd+Shift+P and search "Hark".`);
      } else if (sub === "uninstall") {
        const res = uninstallRex();
        console.log(res.removed ? `Removed hark from ${res.file}.` : `hark wasn't in ${res.file}.`);
      } else fail("usage: hark rex install | uninstall");
      return;
    }
    default:
      fail(`unknown command "${command}". See \`hark --help\`.`);
  }
}

main().catch((err) => fail(err.message));
