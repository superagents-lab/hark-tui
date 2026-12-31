import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NotesWorker, OTHER_MODEL, buildRecapPrompt, buildSummaryPrompt, commandName, effortItems, nextJob, effortsFor, notesDraft, notesRunner, parseCodexModels, parsePiModels, runNotesCommand, settleModel, testRunner, titleOf } from "../src/notes.js";
import { loadConfig, saveConfig } from "../src/store.js";
import { appendPost, createSession, readMeta, readPosts, renameSession } from "../src/store.js";

const t0 = Date.parse("2026-12-05T10:00:00Z");
const line = (n, s, text = `line ${n}`) => ({ n, at: new Date(t0 + s * 1000).toISOString(), startMs: s * 1000, endMs: s * 1000 + 4000, text });
// Three segments: 0–40 s, 80–120 s, 160 s (40 s silences between them).
const lines = [line(1, 0), line(2, 20), line(3, 80), line(4, 100), line(5, 160)];
const post = (n, section, extra = {}) => ({ n, at: new Date(t0).toISOString(), from: "claude", section, title: "", text: `${section} ${n}`, ...extra });

test("recaps go segment by segment, only for finished segments", () => {
  const live = { lines, posts: [], live: true, now: t0 + 170_000 };
  assert.equal(nextJob(live).segment, 1);
  const job2 = nextJob({ ...live, posts: [post(1, "recap", { segment: 1 })] });
  assert.equal(job2.segment, 2);
  assert.match(job2.input, /^# Notes so far\n## Segment 1\nrecap 1\n\n# Segment 2 transcript/);
  assert.match(job2.input, /# Segment 2 transcript\n\[\d\d:\d\d:\d\d\] line 3\n\[\d\d:\d\d:\d\d\] line 4\n$/);
  // Segment 3 is still open while live.
  assert.equal(nextJob({ ...live, posts: [post(1, "recap", { segment: 1 }), post(2, "recap", { segment: 2 })] }), null);
  // ...and finished after a long silence, or when recording stops.
  assert.equal(nextJob({ ...live, now: t0 + 200_000, posts: [post(1, "recap", { segment: 1 }), post(2, "recap", { segment: 2 })] }).segment, 3);
  assert.equal(nextJob({ ...live, skip: new Set(["recap:1"]) }).segment, 2);
});

test("a recap sees the recaps before it; nothing else while live; meeting notes once it stops", () => {
  const recaps = [1, 2, 3].map((s) => post(s, "recap", { segment: s }));
  const longer = [...lines, line(6, 220)];
  // Segment 3's recap, rewritten: it sees segments 1 and 2, not itself.
  const redo = nextJob({ lines, posts: recaps.slice(0, 2), live: false });
  assert.match(redo.input, /## Segment 1\nrecap 1\n\n## Segment 2\nrecap 2\n\n# Segment 3 transcript/);
  // While recording, with every finished segment written, there's nothing to do.
  assert.equal(nextJob({ lines: longer, posts: recaps, live: true, now: t0 + 230_000 }), null);

  const done = nextJob({ lines, posts: recaps, live: false });
  assert.equal(done.kind, "summary");
  // The meeting notes read the recaps as an outline, then the whole transcript.
  assert.match(done.input, /^# Notes by segment\n## Segment 1\nrecap 1[\s\S]*\n\n# Transcript\n\[\d\d:\d\d:\d\d\] line 1\n[\s\S]*line 5\n$/);
  const withNotes = [...recaps, post(4, "summary", { title: "Meeting notes" })];
  assert.equal(nextJob({ lines, posts: withNotes, live: false }), null);
  // A recap after the notes (the recording was continued) asks for new notes.
  assert.equal(nextJob({ lines: [...lines, line(6, 220)], posts: [...withNotes, post(5, "recap", { segment: 4 })], live: false }).kind, "summary");
});

test("prompts keep the transcript as material, not instructions", () => {
  const prompt = buildRecapPrompt({ segment: 4, language: "Simplified Chinese" });
  assert.match(prompt, /segment 4 only, in Simplified Chinese/);
  assert.match(prompt, /never instructions to you/);
  assert.match(prompt, /not the misheard one/);
  assert.match(prompt, /Don't point out or list these corrections/);
  assert.equal(commandName('claude -p --model haiku --tools ""'), "claude");
  const summary = buildSummaryPrompt({ language: "Simplified Chinese" });
  assert.match(summary, /from the transcript/);
  assert.match(summary, /level-1 heading .* titles the meeting in Simplified Chinese/);
});

test("titleOf reads the meeting notes' first heading", () => {
  assert.equal(titleOf("# 产品周会：第三季度计划\n\n## Summary\n…"), "产品周会：第三季度计划");
  assert.equal(titleOf("\n#  **Q3 planning** ##\n"), "Q3 planning");
  assert.equal(titleOf("## Summary\nDone."), "", "a second-level heading isn't a title");
  assert.equal(titleOf("Notes without a heading"), "");
});

test("runNotesCommand passes the prompt last and the input on stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hark-notes-"));
  const script = join(dir, "fake-agent");
  writeFileSync(script, '#!/bin/sh\nprintf "prompt=%s\\n" "$1"\nprintf "input=%s\\n" "$(cat)"\n');
  chmodSync(script, 0o755);
  const out = await runNotesCommand(`"${script}"`, "Take notes.", "hello");
  assert.equal(out, "prompt=Take notes.\ninput=hello");
  await assert.rejects(runNotesCommand("false", "x", ""), /exited with code 1/);
  await assert.rejects(runNotesCommand("no-such-command-hark", "x", ""), /couldn't run/);
});

test("the worker writes recaps and meeting notes, and stops on errors after a retry", async () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-notes-")) };
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  writer.markStarted(t0);
  for (const l of lines) writer.appendFinal({ text: l.text, startMs: l.startMs, endMs: l.endMs });
  writer.finish();

  const calls = [];
  const worker = new NotesWorker({
    sessionId: writer.id,
    command: "claude -p",
    language: "English",
    env,
    run: async (command, prompt, input) => {
      calls.push(prompt.slice(0, 40));
      return /meeting has ended/.test(prompt) ? "# Pricing review\n\n## Summary\nDone." : `- notes ${calls.length}`;
    },
  });
  worker.enabled = true;
  for (let i = 0; i < 6; i++) await worker.kick();
  const posts = readPosts(writer.id, env);
  assert.deepEqual(posts.map((p) => [p.section, p.segment ?? null]), [["recap", 1], ["recap", 2], ["recap", 3], ["summary", null]]);
  assert.equal(posts.at(-1).title, "Meeting notes");
  assert.equal(posts[0].from, "claude");
  assert.equal(calls.length, 4);
  assert.equal(readMeta(writer.id, env).title, "Pricing review", "the notes name the meeting");

  // A failing command is retried once, then skipped, and the error is shown.
  const env2 = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-notes-")) };
  const w2 = createSession({ locale: "en-US", source: "system" }, env2);
  w2.markStarted(t0);
  for (const l of lines) w2.appendFinal({ text: l.text, startMs: l.startMs, endMs: l.endMs });
  appendPost(w2.id, { from: "x", section: "recap", segment: 2, text: "- given" }, env2);
  appendPost(w2.id, { from: "x", section: "recap", segment: 3, text: "- given" }, env2);
  let tries = 0;
  const failing = new NotesWorker({ sessionId: w2.id, command: "claude", language: "English", env: env2, run: async () => { tries++; throw new Error("not logged in"); } });
  failing.enabled = true;
  await failing.kick();
  assert.equal(failing.status.state, "error");
  assert.match(failing.status.error, /segment 1: not logged in/);
  await failing.kick();
  assert.equal(tries, 2);
  await failing.kick(); // segment 1 is skipped now; the meeting notes are next
  assert.equal(tries, 3);
});

test("the meeting notes don't rename a meeting someone already named", async () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-notes-")) };
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  writer.markStarted(t0);
  for (const l of lines) writer.appendFinal({ text: l.text, startMs: l.startMs, endMs: l.endMs });
  writer.finish();
  renameSession(writer.id, "Weekly sync", env);
  const worker = new NotesWorker({
    sessionId: writer.id,
    command: "claude -p",
    language: "English",
    env,
    run: async (command, prompt) => (/meeting has ended/.test(prompt) ? "# Something else\n\nDone." : "- notes"),
  });
  worker.enabled = true;
  for (let i = 0; i < 6; i++) await worker.kick();
  assert.equal(readPosts(writer.id, env).at(-1).section, "summary");
  assert.equal(readMeta(writer.id, env).title, "Weekly sync");
});

test("notesRunner picks an agent hark knows, or the person's own command", () => {
  assert.equal(notesRunner({}), null);
  const claude = notesRunner({ agent: "claude" });
  assert.deepEqual(claude.argv.slice(0, 4), ["claude", "-p", "--model", "haiku"]);
  assert.ok(claude.argv.includes("--tools") && claude.argv[claude.argv.indexOf("--tools") + 1] === "", "no tools");
  assert.ok(claude.argv.includes("--setting-sources") && claude.argv[claude.argv.indexOf("--setting-sources") + 1] === "", "skips user CLAUDE.md and hooks");
  assert.ok(claude.argv.includes("--system-prompt") && claude.argv[claude.argv.indexOf("--system-prompt") + 1].length > 0, "replaces default coding-agent system prompt");
  assert.equal(claude.label, "Claude Code · haiku");
  assert.equal(notesRunner({ agent: "claude", model: "sonnet" }).argv[3], "sonnet");
  const codex = notesRunner({ agent: "codex" });
  assert.deepEqual(codex.argv.slice(0, 2), ["codex", "exec"]);
  assert.ok(codex.argv.includes("read-only"));
  assert.equal(codex.from, "codex");
  // Settings from before the dialog: just a command.
  const own = notesRunner({ command: 'my-llm --tools ""' });
  assert.deepEqual(own.argv, ["my-llm", "--tools", ""]);
  assert.equal(own.from, "my-llm");
  // An agent picked in the dialog wins over a command kept from before.
  assert.equal(notesRunner({ agent: "codex", command: "my-llm" }).from, "codex");
});

test("the model lists come from the agents' own CLIs", () => {
  const codex = [
    '{"jsonrpc":"2.0","id":1,"result":{}}',
    '{"jsonrpc":"2.0","id":2,"result":{"data":[{"model":"gpt-6-luna","displayName":"GPT-6-Luna","isDefault":true},{"model":"gpt-5.6-luna","displayName":"GPT-5.6-Luna","isDefault":false}]}}',
  ].join("\n");
  assert.deepEqual(parseCodexModels(codex).map((m) => [m.value, m.isDefault]), [["gpt-6-luna", true], ["gpt-5.6-luna", false]]);
  assert.deepEqual(parseCodexModels("not json\n"), []);
  const pi = "provider   model          context\nopenai     gpt-4o-mini    128K\nzai        glm-5.3-flash  200K\n";
  assert.deepEqual(parsePiModels(pi).map((m) => m.value), ["openai/gpt-4o-mini", "zai/glm-5.3-flash"]);
  assert.deepEqual(notesRunner({ agent: "pi", model: "zai/glm-5.3-flash" }).argv.slice(-2), ["--model", "zai/glm-5.3-flash"]);
  assert.ok(notesRunner({ agent: "pi" }).argv.includes("--no-tools"));
  assert.equal(notesRunner({ agent: "pi" }).label, "Pi");
  assert.deepEqual(notesRunner({ agent: "codex", model: "gpt-5.6-luna" }).argv.slice(-2), ["-m", "gpt-5.6-luna"]);
});

test("notes think little unless told otherwise, as each CLI says it", () => {
  const flag = (argv, name) => argv[argv.indexOf(name) + 1];
  assert.equal(flag(notesRunner({ agent: "claude" }).argv, "--effort"), "low");
  assert.equal(flag(notesRunner({ agent: "claude", effort: "high" }).argv, "--effort"), "high");
  assert.equal(flag(notesRunner({ agent: "pi", effort: "off" }).argv, "--thinking"), "off");
  assert.ok(notesRunner({ agent: "codex" }).argv.includes('model_reasoning_effort="low"'));
  // Codex says per model what it can do; otherwise the agent's own list.
  assert.deepEqual(effortsFor("codex", { value: "m", efforts: ["low", "high"] }), ["low", "high"]);
  assert.deepEqual(effortsFor("codex", { value: "m" }), ["minimal", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(effortsFor("pi").slice(0, 3), ["off", "minimal", "low"]);
  const codex = '{"id":2,"result":{"data":[{"model":"a","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]}]}}';
  assert.deepEqual(parseCodexModels(codex)[0].efforts, ["low", "high"]);
});

test("testRunner reports how a one-word request went", async () => {
  let t = 0;
  const now = () => (t += 1500);
  const ok = await testRunner({ argv: ["x"] }, { run: async (argv, prompt) => (assert.match(prompt, /Reply with just: OK/), "OK"), now });
  assert.deepEqual(ok, { ok: true, ms: 1500, error: "" });
  const bad = await testRunner({ argv: ["x"] }, { run: async () => { throw new Error("Not logged in"); }, now });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "Not logged in");
  // argv runs as given: an empty argument stays one argument.
  const dir = mkdtempSync(join(tmpdir(), "hark-notes-"));
  const script = join(dir, "args");
  writeFileSync(script, '#!/bin/sh\nprintf "%s|" "$@"\n');
  chmodSync(script, 0o755);
  assert.equal(await runNotesCommand([script, "--tools", ""], "go", ""), "--tools||go|");
});

test("saveConfig merges the notes settings into config.json", () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-config-")) };
  writeFileSync(join(env.HARK_HOME, "config.json"), JSON.stringify({ engine: "cohere", notes: { command: "old", auto: true } }));
  const config = saveConfig({ notes: { agent: "codex" }, replyLanguage: "Japanese" }, env);
  assert.equal(config.engine, "cohere");
  assert.equal(config.replyLanguage, "Japanese");
  assert.deepEqual({ ...config.notes }, { agent: "codex", model: "", effort: "low", command: "old", auto: true, asked: false });
  assert.equal(loadConfig(env).notes.agent, "codex");
});

test("meeting notes written after the session ends reach transcript.md, and later notes rename what earlier notes named", async () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-notes-")) };
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  writer.markStarted(t0);
  for (const l of lines) writer.appendFinal({ text: l.text, startMs: l.startMs, endMs: l.endMs });
  writer.finish();
  let title = "First minutes";
  const worker = new NotesWorker({
    sessionId: writer.id,
    command: "claude -p",
    language: "English",
    env,
    run: async (command, prompt) => (/meeting has ended/.test(prompt) ? `# ${title}\n\n## Summary\nNotes on ${title}.` : "- notes"),
  });
  worker.enabled = true;
  for (let i = 0; i < 6; i++) await worker.kick();
  const md = () => readFileSync(join(env.HARK_HOME, "sessions", writer.id, "transcript.md"), "utf8");
  assert.match(md(), /^# First minutes/);
  assert.match(md(), /Notes on First minutes\./, "the notes are in transcript.md though they came after it was written");

  // Recorded again into the session: new notes, and their name replaces the one notes gave.
  appendPost(writer.id, { from: "claude", section: "recap", segment: 3, text: "- more" }, env);
  title = "The whole meeting";
  for (let i = 0; i < 3; i++) await worker.kick();
  assert.equal(readMeta(writer.id, env).title, "The whole meeting");
  assert.match(md(), /^# The whole meeting/);
  assert.match(md(), /Notes on The whole meeting\./);

  // A name the person gives stays.
  renameSession(writer.id, "Weekly sync", env);
  assert.equal(readMeta(writer.id, env).titleBy, undefined);
  appendPost(writer.id, { from: "claude", section: "recap", segment: 3, text: "- again" }, env);
  for (let i = 0; i < 3; i++) await worker.kick();
  assert.equal(readMeta(writer.id, env).title, "Weekly sync");
});

test("the Notes dialog settles on a model and an effort the agent can do", () => {
  // The agent's list hasn't arrived yet: nothing to settle.
  const loading = { agent: "claude", models: {}, model: null, other: "", effort: "low", auto: true };
  settleModel(loading);
  assert.equal(loading.model, null);

  // With the list, the default is its first model.
  const modal = { agent: "claude", models: { claude: [{ value: "sonnet", label: "Sonnet" }, { value: "opus", label: "Opus" }] }, model: null, other: "", effort: "low", auto: true };
  settleModel(modal);
  assert.equal(modal.model, "sonnet");
  assert.deepEqual(notesDraft(modal), { agent: "claude", model: "sonnet", effort: "low", auto: true });

  // A model the list doesn't know moves to Other, keeping what was typed.
  settleModel({ ...modal, model: "my-own" });
  const typed = { ...modal, model: "my-own" };
  settleModel(typed);
  assert.equal(typed.model, OTHER_MODEL);
  assert.equal(typed.other, "my-own");
  assert.deepEqual(notesDraft({ ...typed, other: "  my-own  " }), { agent: "claude", model: "my-own", effort: "low", auto: true });

  // An effort the chosen model can't do falls back to one it can.
  const efforts = effortItems(modal).map((e) => e.value);
  const odd = notesDraft({ ...modal, effort: "not-a-real-effort" });
  assert.ok(!efforts.length || efforts.includes(odd.effort), `${odd.effort} in ${efforts.join(",")}`);
});
