// Hands work to the agent the person is already talking to. hark never calls a model
// and never starts an agent of its own: the request goes where the person works.
//
//   rex        inside Rex: type the request into the agent's pane next to hark; the
//              agent reads the transcript and posts back with `hark post`.
//   clipboard  anywhere else: copy the request, for pasting into any agent.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { languageName } from "./store.js";

const shellQuote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${String(value).replace(/'/g, `'\\''`)}'`);

/** How an agent should invoke hark: `hark` if that's on PATH and is us, else node + this script. */
export function harkCommand({ entry, env = process.env } = {}) {
  // A custom data folder has to travel with the command, or the agent reads ~/.hark.
  const prefix = env.HARK_HOME ? `HARK_HOME=${shellQuote(env.HARK_HOME)} ` : "";
  return prefix + harkBinary({ entry, env });
}

function harkBinary({ entry, env }) {
  if (!entry) return "hark";
  const found = spawnSync("/bin/sh", ["-c", "command -v hark"], { encoding: "utf8", env });
  const onPath = found.status === 0 ? found.stdout.trim() : "";
  try {
    if (onPath && realpathSync(onPath) === realpathSync(entry)) return "hark";
  } catch {
    // fall through
  }
  return `${shellQuote(process.execPath)} ${shellQuote(entry)}`;
}

export const TASKS = {
  summary: { section: "summary", title: "Summary" },
  translate: { section: "translation", title: "Translation" },
  ask: { section: "answer", title: "Answer" },
  actions: { section: "action-items", title: "Action items" },
};

function taskSentence(task, { question, translateTo, translateMinutes }) {
  switch (task) {
    case "summary":
      return "Summarize the meeting so far: key points, decisions, and open questions.";
    case "translate":
      return `Translate the last ${translateMinutes} minutes of the meeting into ${translateTo}.`;
    case "actions":
      return "List the action items from the meeting so far, with owners and due dates when they were said.";
    case "ask":
      return `Answer this question about the meeting: ${question}`;
    default:
      throw new Error(`Unknown task ${task}`);
  }
}

/**
 * The one-line prompt typed into an agent's pane. It tells the agent where the
 * transcript is and how to post the result back, instead of pasting the transcript.
 */
export function buildPanePrompt(task, { sessionId, cmd = "hark", question = "", sinceArg = null, replyLanguage, translateTo, translateMinutes = 5 }) {
  const { section } = TASKS[task];
  // A finished recording's last minutes are pinned to a time; a live one's are relative.
  const since = task === "translate" ? ` --since ${sinceArg || `${translateMinutes}m`}` : "";
  return [
    `[hark] ${taskSentence(task, { question, translateTo, translateMinutes })}`,
    `Read the transcript with \`${cmd} transcript --session ${sessionId}${since}\` (on-device speech recognition, so expect some misheard words).`,
    `Reply in ${replyLanguage}, in Markdown, and post the result back to hark by piping it to \`${cmd} post --session ${sessionId} --section ${section} --from <your name>\`.`,
  ].join(" ");
}

export function languages(config, locale) {
  const sys = Intl.DateTimeFormat().resolvedOptions().locale;
  return {
    replyLanguage: config.replyLanguage || languageName(sys),
    translateTo: config.translateTo || languageName(sys === locale ? "en" : sys),
    translateMinutes: Number(config.translateMinutes) || 5,
  };
}

// ---------------------------------------------------------------------------
// Rex

export function inRex(env = process.env) {
  return Boolean(env.REX_BLOCK);
}

function rex(args, options = {}) {
  return spawnSync("rex", args, { encoding: "utf8", timeout: 10_000, ...options });
}

/** Other terminal panes in hark's Rex window: the candidates for "the agent". */
export function rexPanes(env = process.env) {
  const self = env.REX_BLOCK;
  const listed = rex(["block", "ls", "--json", "--short=false", "-s", self]);
  if (listed.status !== 0) return [];
  let blocks;
  try {
    blocks = JSON.parse(listed.stdout).blocks || [];
  } catch {
    return [];
  }
  const mine = blocks.find((b) => b.block_id === self);
  return blocks
    .filter((b) => b.block_id !== self && b.placement === "placed" && (!mine || b.window_id === mine.window_id))
    .filter((b) => String(b.flavor || "").includes("terminal"))
    .map((b) => ({ id: b.block_id, label: b.label || "pane", hint: paneHint(b.block_id) }));
}

/** The last non-empty line on a pane's screen, to tell panes apart in the picker. */
function paneHint(id) {
  const shot = rex(["capture", "-b", id]);
  if (shot.status !== 0) return "";
  const lines = shot.stdout.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  return lines.at(-1) || "";
}

export function sendToPane(id, text, { submit = true } = {}) {
  const sent = rex(["send", "-b", id, text]);
  if (sent.status !== 0) throw new Error((sent.stderr || sent.stdout || "rex send failed").trim());
  if (submit) {
    const key = rex(["send-key", "-b", id, "enter"]);
    if (key.status !== 0) throw new Error((key.stderr || "rex send-key failed").trim());
  }
}

// ---------------------------------------------------------------------------
// Clipboard

export function copyToClipboard(text) {
  const result = spawnSync("pbcopy", [], { input: text, timeout: 5000 });
  return result.status === 0;
}
