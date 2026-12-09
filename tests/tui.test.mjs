// hark's whole screen, driven like a person would: keys and clicks on tui's test app, with
// sessions in a temporary HARK_HOME. Recording needs macOS, so these cover everything else.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createTestApp } from "tui";
import { createAgent } from "tui/agent";
import { fakeRelease } from "./fixtures/speech-release.mjs";
import { appendPost, createSession, readMeta } from "../src/store.js";
import { runTui } from "../src/tui.js";
import { sendControl } from "../src/control.js";

function seed(env, title, lines = 30) {
  const w = createSession({ title, locale: "en-US", source: "system" }, env);
  w.markStarted(Date.parse("2026-12-05T10:00:00Z"));
  for (let i = 0; i < lines; i++) w.appendFinal({ text: `line ${i + 1}`, startMs: i * 10_000, endMs: i * 10_000 + 8000 });
  w.finish();
  return w.id;
}

async function open(env, { columns = 120, rows = 30, ...options } = {}) {
  let app;
  const exited = runTui({ ...options, env, theme: "dark", control: false, runApp: (options) => (app = createTestApp({ ...options, columns, rows })) });
  await new Promise((resolve) => setImmediate(resolve));
  app.settle();
  const text = () => app.screen().join("\n");
  const quit = async () => {
    for (let i = 0; i < 3 && !/Recordings/.test(text()); i++) app.press("escape");
    app.press("q");
    return exited;
  };
  return { app, text, quit };
}

/** Runs a test on an open hark, and quits it even when an assertion fails. */
async function withHark(env, size, body) {
  const hark = await open(env, size);
  try {
    await body(hark);
  } finally {
    await hark.quit();
  }
}

/** A data folder where hark has already asked about notes, so no dialog opens by itself. */
const freshEnv = ({ asked = true } = {}) => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-tui-")) };
  if (asked) writeFileSync(join(env.HARK_HOME, "config.json"), JSON.stringify({ notes: { asked: true } }));
  return env;
};

test("the first recording on screen asks about notes once; m asks again", async () => {
  const env = freshEnv({ asked: false });
  // No agent on the PATH: the dialog says what to install, and lists no models.
  env.PATH = "/usr/bin:/bin";
  seed(env, "Weekly sync");
  await withHark(env, {}, async ({ app, text }) => {
    app.press("enter");
    assert.match(text(), /Automatic notes/);
    assert.match(text(), /Install Claude Code, Codex or Pi/);
    app.press("escape");
    assert.doesNotMatch(text(), /Install Claude Code/);
    assert.equal(JSON.parse(readFileSync(join(env.HARK_HOME, "config.json"), "utf8")).notes.asked, true);
    app.press("escape");
    app.press("enter");
    assert.doesNotMatch(text(), /Install Claude Code/, "asked once, not every time");
    app.press("m");
    assert.match(text(), /Install Claude Code/, "m opens it again");
  });
});

test("opens a recording from the list, picks segments, and goes back", async () => {
  const env = freshEnv();
  const id = seed(env, "Weekly sync");
  appendPost(id, { from: "claude", section: "recap", segment: 1, text: "- Opening" }, env);
  await withHark(env, {}, async ({ app, text }) => {
    assert.match(text(), /Recordings\s+1/);
    assert.match(text(), /Weekly sync/);
    app.press("enter");
    assert.match(text(), /■ /);
    assert.match(text(), /line 30/, "a session opens at its newest line");
    app.press("]");
    assert.match(text(), /▶─ 1 ·/);
    assert.match(text(), /line 1\b/, "both panes jump to the picked segment");
    assert.match(text(), /segment 1 · esc back to live/);
    app.press("escape");
    assert.match(text(), /line 30/);
    assert.doesNotMatch(text(), /▶─/);
    app.press("escape");
    assert.match(text(), /Recordings/);
  });
});

test("a click selects a recording and a second click opens it", async () => {
  const env = freshEnv();
  seed(env, "Older");
  await new Promise((resolve) => setTimeout(resolve, 1100)); // session ids are per minute and second
  seed(env, "Newer");
  await withHark(env, {}, async ({ app, text }) => {
    const older = app.find("Older");
    assert.ok(older);
    app.click(older.x, older.y);
    assert.match(text(), /Recordings/, "the first click only selects");
    app.click(older.x, older.y);
    assert.match(text(), /■ /);
    assert.match(text(), /Older/);
  });
});

test("rename and delete go through their dialogs", async () => {
  const env = freshEnv();
  const id = seed(env, "Weekly sync");
  await withHark(env, {}, async ({ app, text }) => {
    app.press("e");
    assert.match(text(), /Rename recording/);
    app.press("ctrl+u");
    app.type("产品周会");
    app.press("enter");
    assert.equal(readMeta(id, env).title, "产品周会");
    assert.match(text(), /Renamed to "产品周会"/);
    app.press("d");
    assert.match(text(), /Delete "产品周会"\?/);
    app.press("n");
    assert.ok(existsSync(join(env.HARK_HOME, "sessions", id, "meta.json")), "n keeps it");
    app.press("d");
    const yes = app.find("[ Yes ]");
    app.click(yes.x + 2, yes.y);
    assert.ok(!existsSync(join(env.HARK_HOME, "sessions", id, "meta.json")), "yes moves it to the trash");
    assert.match(text(), /No recordings yet/);
  });
});

test("the actions menu runs what it lists, and q quits", async () => {
  const env = freshEnv();
  seed(env, "Weekly sync");
  await withHark(env, { columns: 90, rows: 26 }, async ({ app, text }) => {
    app.press("enter");
    app.press("?");
    assert.match(text(), /Actions/);
    assert.match(text(), /Rename {2}e/);
    const rename = app.find("Rename  e");
    app.click(rename.x, rename.y);
    assert.match(text(), /Rename recording/);
    app.press("escape");
    assert.doesNotMatch(text(), /Rename recording/);
    // T switches between the light and dark colors.
    const before = app.cell(1, 0).fg;
    app.press("T");
    assert.notEqual(app.cell(1, 0).fg, before);
  });
});

test("q quits, and says which sessions it recorded into", async () => {
  const env = freshEnv();
  const { quit } = await open(env);
  assert.deepEqual(await quit(), { recorded: [] });
});

test("records with the helper: lines arrive, space pauses, x stops", async () => {
  // The helper runs with hark's environment: PATH finds node for the stand-in.
  const env = { PATH: process.env.PATH, ...freshEnv(), HARK_CAPTURE: join(import.meta.dirname, "fixtures", "fake-capture.mjs") };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check) => {
    for (let i = 0; i < 100 && !check(); i++) await wait(20);
  };
  const { app, text, quit } = await open(env);
  try {
    app.press("n");
    assert.match(text(), /New recording/);
    app.press("enter");
    await until(() => /Last|大家好/.test(text()));
    assert.match(text(), /● REC/);
    assert.match(text(), /Revenue grew 12% last quarter\./);
    assert.match(text(), /大家好，今天我们讨论定价。/);
    app.press("space");
    await until(() => /PAUSED/.test(text()));
    assert.match(text(), /❚❚ PAUSED/);
    app.press("space");
    await until(() => /● REC/.test(text()));
    app.press("x");
    assert.match(text(), /Stop recording\?/);
    app.press("y");
    await until(() => /■ /.test(text()));
    assert.match(text(), /Last words\./);
    assert.match(text(), /c continue recording/);
  } finally {
    const { recorded } = await quit();
    assert.equal(recorded.length, 1);
  }
});

test("hark start --continue <id> --file reads the file into that session", async () => {
  const env = { PATH: process.env.PATH, ...freshEnv(), HARK_CAPTURE: join(import.meta.dirname, "fixtures", "fake-capture.mjs") };
  const session = createSession({ title: "Earlier", locale: "en-US", source: "system" }, env);
  const file = join(env.HARK_HOME, "more.wav");
  writeFileSync(file, "");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const { app, text, quit } = await open(env, { continueId: session.id, file, realtime: true });
  try {
    for (let i = 0; i < 100 && !/Read from/.test(text()); i++) await wait(20);
    assert.match(text(), /Read from more\.wav\./);
    assert.match(text(), /Earlier/);
    app.press("x");
    app.press("y");
    for (let i = 0; i < 100 && !/■ /.test(text()); i++) await wait(20);
  } finally {
    const { recorded } = await quit();
    assert.deepEqual(recorded, [session.id]);
  }
});

test("a new recording listens for English, or the language picked last time", async () => {
  const env = { PATH: process.env.PATH, ...freshEnv(), HARK_CAPTURE: join(import.meta.dirname, "fixtures", "fake-capture.mjs") };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check) => {
    for (let i = 0; i < 100 && !check(); i++) await wait(20);
  };
  const { app, text, quit } = await open(env);
  try {
    await wait(200); // the helper's list of languages
    app.press("n");
    assert.match(text(), /Audio: System audio/);
    assert.match(text(), /Speech model: Apple/);
    assert.match(text(), /Language: English \(United States\)/);
    // Start has the focus. Tab past the audio and the speech model to the language, open its
    // list, and pick Chinese: the audio choice stays as it was.
    app.press("tab");
    app.press("tab");
    app.press("tab");
    app.press("enter");
    assert.match(text(), /Chinese \(China\)/);
    // Esc closes the list, not the dialog.
    app.press("escape");
    assert.match(text(), /New recording/);
    app.press("enter");
    app.press("down");
    app.press("enter");
    assert.match(text(), /Language: Chinese \(China\)/);
    assert.match(text(), /Audio: System audio/);
    app.press("tab");
    app.press("enter"); // Start
    await until(() => /● REC/.test(text()));
    assert.match(text(), /● REC [\d:]+ +zh-CN · system audio/);
    app.press("x");
    app.press("y");
    await until(() => /■ /.test(text()));
    app.press("escape");
    // The next one starts in the language picked last time.
    app.press("n");
    assert.match(text(), /Language: Chinese \(China\)/);
    app.press("escape");
  } finally {
    const { recorded } = await quit();
    assert.equal(readMeta(recorded[0], env).locale, "zh-CN");
  }
});

test("footer keys are buttons: a click on enter opens the selected recording", async () => {
  const env = freshEnv();
  seed(env, "Weekly sync");
  await withHark(env, {}, async ({ app, text }) => {
    const open = app.find("enter open");
    app.click(open.x + 1, open.y);
    assert.match(text(), /■ /);
    const back = app.find("esc back");
    app.click(back.x, back.y);
    assert.match(text(), /Recordings/);
  });
});

test("tui/agent snapshot and act drive library, session panes, footer and dialogs", async () => {
  const env = freshEnv();
  const id = seed(env, "Weekly sync", 40);
  appendPost(id, { from: "claude", section: "recap", segment: 1, text: "- Opening" }, env);
  await withHark(env, { columns: 120, rows: 24 }, async ({ app }) => {
    const agent = createAgent(app);
    const initial = agent.snapshot();
    const list = initial.components.find((c) => c.ref === "recordings");
    assert.ok(list);
    assert.equal(list.items.length, 1);
    assert.match(list.items[0].label, /Weekly sync/);

    // Select recording via agent action -> opens session view
    let res = agent.act({ steps: [{ ref: "recordings", action: "select", args: [id] }] });
    assert.equal(res.ok, true, res.error);
    const transcript = res.snapshot.components.find((c) => c.ref === "transcript");
    assert.ok(transcript);
    assert.ok(transcript.state.total > transcript.state.rows);

    // Scroll transcript to top and back to end via Pane agent actions
    res = agent.act({ steps: [{ ref: "transcript", action: "scrollTo", args: ["0"] }] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.snapshot.components.find((c) => c.ref === "transcript").state.offset, 0);
    assert.match(res.snapshot.screen.join("\n"), /line 1\b/);
    res = agent.act({ steps: [{ ref: "transcript", action: "scrollToEnd", args: [] }] });
    assert.equal(res.ok, true, res.error);
    assert.match(res.snapshot.screen.join("\n"), /line 40\b/);

    // Open Rename dialog via footer button, edit dialog-input (distinct from modal-input), and save via dialog-buttons
    res = agent.act({ steps: [{ ref: "footer", action: "click", args: ["e"] }] });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.snapshot.components.find((c) => c.ref === "modal-input"));
    assert.ok(res.snapshot.components.find((c) => c.ref === "dialog-input"));
    res = agent.act({
      steps: [
        { ref: "dialog-input", action: "press", args: ["ctrl+u"] },
        { ref: "dialog-input", action: "type", args: ["Agent Renamed"] },
        { ref: "dialog-buttons", action: "click", args: ["ok"] },
      ],
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(readMeta(id, env).title, "Agent Renamed");
    assert.match(res.snapshot.screen.join("\n"), /Agent Renamed/);

    // Open Actions menu via global key step, pick an action or close via dialog-buttons Cancel
    res = agent.act({ steps: [{ ref: "", action: "press", args: ["?"] }] });
    assert.equal(res.ok, true, res.error);
    assert.ok(res.snapshot.components.find((c) => c.ref === "dialog-options"));
    res = agent.act({ steps: [{ ref: "dialog-buttons", action: "click", args: ["cancel"] }] });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.snapshot.components.find((c) => c.ref === "modal-pick"), undefined);
  });
});

test("the speech model is picked in the New recording dialog, and remembered", async () => {
  // The helper hands raw audio to a stand-in for the local Cohere worker.
  const env = {
    PATH: process.env.PATH,
    ...freshEnv(),
    HARK_CAPTURE: join(import.meta.dirname, "fixtures", "fake-raw-capture.mjs"),
    HARK_SPEECH: join(import.meta.dirname, "fixtures", "fake-speech.mjs"),
    HARK_COHERE_DRAFT_MS: "0",
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check) => {
    for (let i = 0; i < 150 && !check(); i++) await wait(20);
  };
  const { app, text, quit } = await open(env);
  try {
    app.press("n");
    assert.match(text(), /Speech model: Apple/);
    // Open the speech model list (Start has the focus, then the audio) and pick Nano.
    app.press("tab");
    app.press("tab");
    app.press("enter");
    assert.match(text(), /Cohere Nano/);
    app.press("down");
    app.press("down");
    app.press("enter");
    assert.match(text(), /Speech model: Cohere Nano/);
    app.press("tab");
    app.press("tab");
    app.press("enter"); // Start
    // The fake helper's audio is a file: it ends by itself once both lines are in.
    await until(() => /第1句/.test(text()) && /■ /.test(text()));
    assert.match(text(), /· Cohere Nano/);
    for (let i = 0; i < 3 && !/Recordings/.test(text()); i++) app.press("escape");
    // The next recording starts with the model picked last time.
    app.press("n");
    assert.match(text(), /Speech model: Cohere Nano/);
    app.press("escape");
  } finally {
    const { recorded } = await quit();
    assert.equal(readMeta(recorded[0], env).engine, "cohere-nano");
  }
});

/** An environment without speech.cpp: node's folder and the system's on PATH, an empty home. */
function noSpeechEnv(extra = {}) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: mkdtempSync(join(tmpdir(), "hark-home-")),
    ...freshEnv(),
    SPEECH_MODEL_DIR: mkdtempSync(join(tmpdir(), "hark-models-")),
    HARK_CAPTURE: join(import.meta.dirname, "fixtures", "fake-raw-capture.mjs"),
    HARK_COHERE_DRAFT_MS: "0",
    HARK_ENGINE: "cohere-nano",
    ...extra,
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check) => {
  for (let i = 0; i < 150 && !check(); i++) await wait(20);
};

test("without speech.cpp, the dialog installs it, then records with Cohere", async () => {
  const release = await fakeRelease();
  const env = noSpeechEnv(release.env);
  const { app, text, quit } = await open(env);
  try {
    app.press("n");
    assert.match(text(), /Speech model: Cohere Nano · needs speech\./);
    assert.match(text(), /Installs speech\.cpp 0\.14\.0 \(6\.5 MB\) to /);
    assert.match(text(), /\[ Install speech\.cpp & Start \]/);
    app.press("enter");
    await until(() => /第1句/.test(text()) && /■ /.test(text()));
    assert.ok(existsSync(join(env.HARK_HOME, "speech", "0.14.0", "speech")));
    assert.match(text(), /· Cohere Nano/);
    for (let i = 0; i < 3 && !/Recordings/.test(text()); i++) app.press("escape");
    // speech.cpp is there now: the next dialog just starts.
    app.press("n");
    assert.match(text(), /\[ Start \]/);
    assert.doesNotMatch(text(), /needs speech/);
    app.press("escape");
  } finally {
    const { recorded } = await quit();
    release.close();
    assert.equal(recorded.length, 1);
  }
});

test("if speech.cpp doesn't install, the dialog says why and nothing is recorded", async () => {
  const release = await fakeRelease();
  const env = noSpeechEnv({ ...release.env, HARK_SPEECH_SHA256: "0".repeat(64) });
  const { app, text, quit } = await open(env);
  try {
    app.press("n");
    app.press("enter");
    await until(() => /didn.t install/.test(text()));
    assert.match(text().replace(/[│\s]+/g, " "), /speech\.cpp didn.t install: the download.s SHA-256 doesn.t match/);
    assert.match(text(), /New recording/);
    app.press("escape");
  } finally {
    const { recorded } = await quit();
    release.close();
    assert.deepEqual(recorded, []);
  }
});

test("starting Cohere without speech.cpp from outside the dialog records nothing", async () => {
  const env = noSpeechEnv();
  let app;
  const exited = runTui({ env, theme: "dark", control: false, start: true, runApp: (options) => (app = createTestApp({ ...options, columns: 120, rows: 30 })) });
  await new Promise((resolve) => setImmediate(resolve));
  app.settle();
  assert.match(app.screen().join("\n"), /Cohere needs speech\.cpp/);
  app.press("q");
  assert.deepEqual((await exited).recorded, []);
});

test("turning notes on again for the same session keeps one worker, so each recap is written once", async () => {
  const env = freshEnv();
  const id = seed(env, "Weekly sync");
  // A notes command that counts its runs and answers at once.
  const calls = join(env.HARK_HOME, "calls");
  const script = join(env.HARK_HOME, "notes.sh");
  writeFileSync(script, `#!/bin/sh\ncat >/dev/null\necho x >> "${calls}"\necho "- notes"\n`, { mode: 0o755 });
  writeFileSync(join(env.HARK_HOME, "config.json"), JSON.stringify({ notes: { asked: true, command: script } }));
  let app;
  const exited = runTui({ env, theme: "dark", runApp: (options) => (app = createTestApp({ ...options, columns: 120, rows: 30 })) });
  try {
    let status = null;
    for (let i = 0; i < 50 && !status?.ok; i++) {
      status = await sendControl({ cmd: "status" }, env).catch(() => null);
      if (!status?.ok) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(status?.ok, "hark answers on its control socket");
    // Twice, as starting a recording into a session whose notes are already on does.
    await sendControl({ cmd: "notes", action: "on", session: id }, env);
    await sendControl({ cmd: "notes", action: "on", session: id }, env);
    const file = join(env.HARK_HOME, "sessions", id, "posts.jsonl");
    const posts = () => (existsSync(file) ? readFileSync(file, "utf8") : "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    for (let i = 0; i < 200 && !posts().some((p) => p.section === "summary"); i++) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 300)); // time for a second worker to post too
    const recaps = posts().filter((p) => p.section === "recap").map((p) => p.segment);
    assert.ok(recaps.length > 0);
    assert.deepEqual(recaps, [...new Set(recaps)], "no segment gets two recaps");
    assert.equal(posts().filter((p) => p.section === "summary").length, 1);
  } finally {
    app.press("q");
    await exited;
  }
});
