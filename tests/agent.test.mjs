import assert from "node:assert/strict";
import test from "node:test";
import { buildPanePrompt, harkCommand, languages } from "../src/agent.js";

const lang = { replyLanguage: "Simplified Chinese", translateTo: "Simplified Chinese" };

test("pane prompts are one line and point at transcript and post", () => {
  const prompt = buildPanePrompt("summary", { sessionId: "2026-12-05-1000", cmd: "hark", ...lang });
  assert.ok(!prompt.includes("\n"));
  assert.match(prompt, /^\[hark\] Summarize the meeting so far/);
  assert.match(prompt, /`hark transcript --session 2026-12-05-1000`/);
  assert.match(prompt, /`hark post --session 2026-12-05-1000 --section summary --from <your name>`/);
  assert.match(prompt, /Reply in Simplified Chinese/);
});

test("segment requests read and post that segment; whole-meeting asks don't", () => {
  const tr = buildPanePrompt("translate", { sessionId: "s", cmd: "hark", segment: 7, ...lang });
  assert.match(tr, /Translate segment 7 of the meeting into Simplified Chinese/);
  assert.match(tr, /`hark transcript --session s --segment 7`/);
  assert.match(tr, /`hark post --session s --segment 7 --section translation --from <your name>`/);
  const ask = buildPanePrompt("ask", { sessionId: "s", cmd: "hark", question: "谁负责定价文档？", ...lang });
  assert.match(ask, /Answer this question about the meeting: 谁负责定价文档？/);
  assert.doesNotMatch(ask, /--segment/);
  assert.match(ask, /--section answer/);
});

test("harkCommand carries a custom HARK_HOME", () => {
  assert.equal(harkCommand({ env: { HARK_HOME: "/tmp/my hark" } }), "HARK_HOME='/tmp/my hark' hark");
  assert.equal(harkCommand({ env: {} }), "hark");
});

test("languages default from config, else the system locale", () => {
  assert.equal(languages({ replyLanguage: "English", translateTo: "Japanese" }, "en-US").translateTo, "Japanese");
  const fallback = languages({}, "en-US");
  assert.ok(fallback.replyLanguage.length > 0);
});
