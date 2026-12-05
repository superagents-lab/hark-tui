#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, watchFile } from "node:fs";
import { release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findCaptureBinary, platformProblem } from "../src/capture.js";
import { installRex, uninstallRex } from "../src/install.js";
import {
  SECTIONS,
  appendPost,
  configPath,
  currentSession,
  formatTranscriptText,
  harkHome,
  listSessions,
  loadConfig,
  parseSince,
  readDraft,
  readMeta,
  readPosts,
  readTranscript,
  resolveSession,
  sessionDir,
  systemLocale,
} from "../src/store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(__dirname, "..");
const entryPath = resolve(packageRoot, "bin", "hark.js");
const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));

function printHelp() {
  console.log(`hark ${pkg.version}: live meeting transcripts in your terminal, for you and your agents.

Transcription runs on this Mac (Apple's on-device speech recognition). Summaries,
answers and translations come from your own terminal agent, not from hark.

Usage:
  hark [options]                     Start a session and open the TUI
  hark transcript [options]          Print a session's transcript (for agents)
  hark post [options] [text]         Post a result to the session's Agent panel (text or stdin)
  hark status [--json]               Is a session recording? Which one, where are its files
  hark sessions [--json]             List sessions
  hark locales                       Languages speech recognition supports here
  hark doctor                        Check macOS, the capture helper, and the speech model
  hark rex install | uninstall       Add or remove hark actions in Rex's command palette

Start options:
  --locale <tag>      Language spoken in the meeting, e.g. en-US, zh-CN (default: config, else system)
  --mic               Listen to the microphone instead of this Mac's audio
  --file <path>       Transcribe an audio file instead (add --realtime to play it at speed)
  --title <text>      Session title
  --theme dark|light

Transcript options:
  --session <id>      Default: the session recording now, else the newest
  --since <when>      all (default), 90s, 10m, 1h, or an ISO time
  --json              One JSON object per line
  --follow            Keep printing new lines until the session ends
  --draft             Also print the words still being recognized

Post options:
  --session <id>      Default: the session recording now, else the newest
  --section <name>    ${SECTIONS.join(", ")} (default: note)
  --from <name>       Who is posting, e.g. claude (default: agent)
  --title <text>      Heading shown above the post

TUI keys: space pause · s summary · t translate · a ask · i action items ·
p choose agent pane (Rex) · tab focus · ↑↓/j/k scroll · G latest · q stop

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
  const post = appendPost(id, { from: args.from || "agent", section, title: args.title || "", text });
  if (args.json) console.log(JSON.stringify(post));
  else console.log(`Posted ${section} #${post.n} to hark session ${id}.`);
}

function cmdStatus(args) {
  const id = currentSession();
  const latest = listSessions()[0];
  const info = {
    recording: Boolean(id),
    session: id || latest?.id || null,
    dir: id || latest ? sessionDir(id || latest.id) : null,
    lines: id ? readTranscript(id).length : latest?.lines ?? 0,
    posts: id ? readPosts(id).length : null,
  };
  if (args.json) {
    console.log(JSON.stringify(info));
    return;
  }
  if (id) console.log(`Session ${id} is open in hark: ${info.lines} lines so far.\nFiles: ${info.dir}`);
  else if (latest) console.log(`Not recording. Newest session: ${latest.id} (${latest.lines} lines).\nFiles: ${info.dir}`);
  else console.log("Not recording, and no sessions yet. Start one with `hark`.");
}

function cmdSessions(args) {
  const sessions = listSessions();
  const current = currentSession();
  if (args.json) {
    for (const s of sessions) console.log(JSON.stringify({ ...s, recording: s.id === current }));
    return;
  }
  if (!sessions.length) {
    console.log("No sessions yet.");
    return;
  }
  for (const s of sessions) {
    const mark = s.id === current ? " (recording)" : "";
    console.log(`${s.id}${mark}  ${String(s.lines).padStart(5)} lines  ${s.locale || ""}${s.title ? `  ${s.title}` : ""}`);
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
    const locale = loadConfig().locale || systemLocale();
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
  checks.push([true, "data folder", harkHome()]);
  checks.push([true, "in Rex", process.env.REX_BLOCK ? "yes: agent requests go to a pane beside hark" : "no: agent prompts are copied to the clipboard"]);
  const agent = loadConfig().agent.command;
  if (agent) checks.push([true, "agent command", agent]);
  for (const [ok, name, detail] of checks) console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `: ${detail}` : ""}`);
  process.exitCode = checks.every(([ok]) => ok) ? 0 : 1;
}

async function cmdStart(args) {
  const problem = platformProblem(process.platform, process.arch, release());
  if (problem) fail(problem);
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail("the TUI needs a terminal. For scripts, use `hark transcript` and `hark post`.");
  const running = currentSession();
  if (args.file && !existsSync(resolve(args.file))) fail(`no such file: ${args.file}`);
  if (running) fail(`session ${running} is already recording in another hark. Quit it first, or read it with \`hark transcript --follow\`.`);
  const { runTui } = await import("../src/tui.js");
  const result = await runTui({
    locale: args.locale,
    source: args.mic ? "mic" : "system",
    file: args.file ? resolve(args.file) : null,
    realtime: Boolean(args.realtime),
    title: args.title,
    theme: args.theme,
    entry: entryPath,
  });
  const md = join(result.dir, "transcript.md");
  console.log(`hark: ${result.lines} lines saved. ${existsSync(md) ? md : result.dir}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) return console.log(pkg.version);
  if (args.help) return printHelp();
  const command = args._[0] || "start";
  switch (command) {
    case "start":
      return cmdStart(args);
    case "transcript":
      return cmdTranscript(args);
    case "post":
      return cmdPost(args);
    case "status":
      return cmdStatus(args);
    case "sessions":
      return cmdSessions(args);
    case "locales":
      return cmdLocales();
    case "doctor":
      return cmdDoctor();
    case "help":
      return printHelp();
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
