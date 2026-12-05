import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentName, buildCommandPrompt, buildPanePrompt, harkCommand, languages, runAgentCommand } from "../src/agent.js";

const lang = { replyLanguage: "Simplified Chinese", translateTo: "Simplified Chinese", translateMinutes: 5 };

test("pane prompts are one line and point at transcript and post", () => {
  const prompt = buildPanePrompt("summary", { sessionId: "2026-12-05-1000", cmd: "hark", ...lang });
  assert.ok(!prompt.includes("\n"));
  assert.match(prompt, /^\[hark\] Summarize the meeting so far/);
  assert.match(prompt, /`hark transcript --session 2026-12-05-1000`/);
  assert.match(prompt, /`hark post --session 2026-12-05-1000 --section summary --from <your name>`/);
  assert.match(prompt, /Reply in Simplified Chinese/);
});

test("translate asks for the recent window; ask carries the question", () => {
  const tr = buildPanePrompt("translate", { sessionId: "s", cmd: "hark", ...lang });
  assert.match(tr, /last 5 minutes/);
  assert.match(tr, /transcript --session s --since 5m/);
  assert.match(tr, /--section translation/);
  const ask = buildPanePrompt("ask", { sessionId: "s", cmd: "hark", question: "谁负责定价文档？", ...lang });
  assert.match(ask, /Answer this question about the meeting: 谁负责定价文档？/);
  assert.match(ask, /--section answer/);
});

test("command prompts say the transcript is on stdin", () => {
  const prompt = buildCommandPrompt("actions", lang);
  assert.match(prompt, /action items/);
  assert.match(prompt, /on stdin/);
  assert.match(prompt, /Print only the result/);
});

test("harkCommand carries a custom HARK_HOME", () => {
  assert.equal(harkCommand({ env: { HARK_HOME: "/tmp/my hark" } }), "HARK_HOME='/tmp/my hark' hark");
  assert.equal(harkCommand({ env: {} }), "hark");
});

test("languages default from config, else the system locale", () => {
  assert.equal(languages({ replyLanguage: "English", translateTo: "Japanese", translateMinutes: 3 }, "en-US").translateTo, "Japanese");
  const fallback = languages({}, "en-US");
  assert.ok(fallback.replyLanguage.length > 0);
  assert.equal(fallback.translateMinutes, 5);
});

test("runAgentCommand passes the prompt as last argument and the transcript on stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hark-agent-"));
  const script = join(dir, "fake-agent");
  writeFileSync(script, '#!/bin/sh\nprintf "prompt=%s\\n" "$1"\nprintf "lines=%s\\n" "$(wc -l | tr -d " ")"\n');
  chmodSync(script, 0o755);
  const lines = [
    { n: 1, at: "2026-12-05T10:00:00Z", text: "one" },
    { n: 2, at: "2026-12-05T10:00:05Z", text: "two" },
  ];
  const out = await runAgentCommand(`"${script}"`, "Summarize.", lines);
  assert.match(out, /prompt=Summarize\./);
  assert.match(out, /lines=2/);
  assert.equal(agentName(`"${script}" --flag`), "fake-agent");
  await assert.rejects(runAgentCommand("false", "x", lines), /exited with code 1/);
});
