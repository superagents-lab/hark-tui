import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultLocale,
  localeLabel,
  recentLocales,
  appendPost,
  clearCurrent,
  createSession,
  currentSession,
  deleteSession,
  formatTranscriptText,
  languageName,
  listSessions,
  parseSince,
  openSession,
  readDraft,
  readMeta,
  readPosts,
  readTranscript,
  recordedMs,
  renameSession,
  renderMarkdown,
  resolveSession,
  runsOf,
  setCurrent,
} from "../src/store.js";

const freshEnv = () => ({ HARK_HOME: mkdtempSync(join(tmpdir(), "hark-test-")) });

test("parseSince reads durations, minutes, ISO times and all", () => {
  const now = Date.parse("2026-12-05T10:00:00Z");
  assert.equal(parseSince("all", now), null);
  assert.equal(parseSince(undefined, now), null);
  assert.equal(parseSince("90s", now), now - 90_000);
  assert.equal(parseSince("10m", now), now - 600_000);
  assert.equal(parseSince("1h30m", now), now - 5_400_000);
  assert.equal(parseSince("5", now), now - 300_000);
  assert.equal(parseSince("2026-12-05T09:00:00Z", now), Date.parse("2026-12-05T09:00:00Z"));
  assert.throws(() => parseSince("yesterday-ish", now), /Can't read --since/);
});

test("a session records finals with wall-clock times and filters by --since", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  const startedAt = Date.parse("2026-12-05T10:00:00Z");
  writer.markStarted(startedAt);
  writer.appendFinal({ text: "Good morning.", startMs: 0, endMs: 1200 });
  writer.appendFinal({ text: "  ", startMs: 1300, endMs: 1400 });
  writer.appendFinal({ text: "Revenue grew 12%.", startMs: 600_000, endMs: 602_000 });

  const all = readTranscript(writer.id, {}, env);
  assert.deepEqual(all.map((l) => [l.n, l.text]), [[1, "Good morning."], [2, "Revenue grew 12%."]]);
  assert.equal(all[1].at, "2026-12-05T10:10:00.000Z");

  const recent = readTranscript(writer.id, { since: Date.parse("2026-12-05T10:05:00Z") }, env);
  assert.deepEqual(recent.map((l) => l.text), ["Revenue grew 12%."]);
  assert.deepEqual(readTranscript(writer.id, { after: 1 }, env).map((l) => l.n), [2]);
  assert.match(formatTranscriptText(all), /^\[\d\d:\d\d:\d\d\] Good morning\.\n\[\d\d:\d\d:\d\d\] Revenue grew 12%\.$/);
});

test("a line transcribed again keeps its place and number, and its first text stays in the file", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "zh-CN", source: "system" }, env);
  writer.markStarted(Date.parse("2026-12-05T10:00:00Z"));
  writer.appendFinal({ text: "贝明塔有一个。", startMs: 0, endMs: 1200 });
  writer.appendFinal({ text: "就是这样。", startMs: 1500, endMs: 2500 });
  assert.equal(writer.reviseLine(1, "贝明塔有一个。"), null); // unchanged: nothing written
  const line = writer.reviseLine(1, "badminton有一个。");
  assert.equal(line.n, 1);
  assert.ok(line.revisedAt);
  const lines = readTranscript(writer.id, {}, env);
  assert.deepEqual(lines.map((l) => [l.n, l.text]), [[1, "badminton有一个。"], [2, "就是这样。"]]);
  assert.equal(lines[0].at, "2026-12-05T10:00:00.000Z");
  assert.equal(listSessions(env)[0].lines, 2);
  assert.match(readFileSync(join(env.HARK_HOME, "sessions", writer.id, "transcript.jsonl"), "utf8"), /贝明塔/);
  // A new writer (continuing the session) numbers on from the highest line.
  assert.equal(openSession(writer.id, env).appendFinal({ text: "三。", startMs: 0, endMs: 100 }).n, 3);
});

test("drafts are written and cleared", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  writer.writeDraft({ text: "still talk" });
  assert.equal(readDraft(writer.id, env).text, "still talk");
  writer.writeDraft(null);
  assert.equal(readDraft(writer.id, env), null);
});

test("posts append in order and reject empty text", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  appendPost(writer.id, { from: "claude", section: "summary", text: "## Summary\n- one" }, env);
  appendPost(writer.id, { from: "codex", section: "answer", title: "Q: pricing?", text: "Monthly." }, env);
  const posts = readPosts(writer.id, env);
  assert.deepEqual(posts.map((p) => [p.n, p.from, p.section]), [[1, "claude", "summary"], [2, "codex", "answer"]]);
  assert.throws(() => appendPost(writer.id, { text: "   " }, env), /Nothing to post/);
});

test("resolveSession prefers the live session, then the newest, and checks explicit ids", () => {
  const env = freshEnv();
  assert.throws(() => resolveSession(undefined, env), /No hark sessions yet/);
  const first = createSession({ locale: "en-US", source: "system" }, env);
  const second = createSession({ locale: "en-US", source: "system" }, env);
  assert.notEqual(first.id, second.id);
  assert.equal(resolveSession(undefined, env), second.id);
  setCurrent(first.id, env); // this process is alive, so it counts as recording
  assert.equal(currentSession(env), first.id);
  assert.equal(resolveSession(undefined, env), first.id);
  clearCurrent(first.id, env);
  assert.equal(currentSession(env), null);
  assert.equal(resolveSession(first.id, env), first.id);
  assert.throws(() => resolveSession("nope", env), /No hark session "nope"/);
  assert.equal(listSessions(env).length, 2);
});

test("finishing writes transcript.md with posts before the transcript", () => {
  const env = freshEnv();
  const writer = createSession({ title: "Weekly", locale: "en-US", source: "system" }, env);
  writer.markStarted(Date.now());
  writer.appendFinal({ text: "Hello.", startMs: 0, endMs: 500 });
  appendPost(writer.id, { from: "claude", section: "summary", text: "Short meeting." }, env);
  const meta = writer.finish();
  assert.ok(meta.endedAt);
  const md = renderMarkdown(meta, readTranscript(writer.id, {}, env), readPosts(writer.id, env));
  assert.ok(md.startsWith("# Weekly"));
  assert.ok(md.indexOf("Short meeting.") < md.indexOf("Hello."));
  // Meeting notes that name the meeting: the name isn't said twice, and their headings nest under Notes.
  const notes = { n: 2, at: new Date().toISOString(), from: "claude", section: "summary", text: "# Weekly\n\n## Summary\nDone.\n\n```\n# not a heading\n```" };
  const nested = renderMarkdown(meta, [], [notes]);
  assert.equal(nested.match(/^# Weekly$/gm).length, 1);
  assert.match(nested, /## Notes\n\n### Summary\nDone\./);
  assert.match(nested, /```\n# not a heading\n```/);
  // Notes titled otherwise keep their title, a level down.
  assert.match(renderMarkdown(meta, [], [{ ...notes, text: "# Q3 review\n\nDone." }]), /## Notes\n\n## Q3 review/);
});

test("a new recording's language: the last one used, else config's, else English", () => {
  const env = freshEnv();
  assert.equal(defaultLocale({}, env), "en-US");
  assert.equal(defaultLocale({ locale: "ja-JP" }, env), "ja-JP");
  createSession({ locale: "zh-CN", source: "system" }, env);
  assert.equal(defaultLocale({ locale: "ja-JP" }, env), "zh-CN", "a language picked for a recording wins");
  assert.deepEqual(recentLocales(env), ["zh-CN"]);
  assert.equal(localeLabel("en-US"), "English (United States)");
});

test("languageName maps locales to names agents understand", () => {
  assert.equal(languageName("zh-CN"), "Simplified Chinese");
  assert.equal(languageName("zh-Hant-TW"), "Traditional Chinese");
  assert.equal(languageName("en-US"), "English");
  assert.equal(languageName("ja-JP"), "Japanese");
});

test("continuing a session adds a recording run and keeps numbering lines", () => {
  const env = freshEnv();
  const first = createSession({ locale: "en-US", source: "system" }, env);
  first.markStarted(Date.parse("2026-12-05T10:00:00Z"));
  first.appendFinal({ text: "Part one.", startMs: 0, endMs: 900 });
  const meta1 = first.finish();
  assert.equal(runsOf(meta1).length, 1);

  const again = openSession(first.id, env);
  again.markStarted(Date.parse("2026-12-05T11:00:00Z"));
  assert.equal(readMeta(first.id, env).endedAt, null);
  const line = again.appendFinal({ text: "Part two.", startMs: 2000, endMs: 2500 });
  assert.equal(line.n, 2);
  assert.equal(line.at, "2026-12-05T11:00:02.000Z");
  const meta2 = again.finish();
  assert.equal(runsOf(meta2).length, 2);
  assert.ok(runsOf(meta2).every((s) => s.endedAt));
  assert.equal(meta2.startedAt, "2026-12-05T10:00:00.000Z");
  assert.throws(() => openSession("missing", env), /No hark session/);
});

test("recordedMs sums runs; old metas without segments count as one", () => {
  const meta = { segments: [
    { startedAt: "2026-12-05T10:00:00Z", endedAt: "2026-12-05T10:10:00Z" },
    { startedAt: "2026-12-05T11:00:00Z", endedAt: null },
  ] };
  assert.equal(recordedMs(meta, Date.parse("2026-12-05T11:05:00Z")), 15 * 60_000);
  assert.equal(recordedMs({ startedAt: "2026-12-05T10:00:00Z", endedAt: "2026-12-05T10:30:00Z" }), 30 * 60_000);
  assert.equal(recordedMs({}), 0);
});

test("rename, list details, and delete to the trash", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  writer.markStarted(Date.now());
  writer.appendFinal({ text: "First words.", startMs: 0, endMs: 500 });
  appendPost(writer.id, { from: "claude", text: "x" }, env);
  writer.finish();
  renameSession(writer.id, "  Weekly sync ", env);
  const [listed] = listSessions(env);
  assert.equal(listed.title, "Weekly sync");
  assert.equal(listed.preview, "First words.");
  assert.equal(listed.posts, 1);
  assert.equal(listed.recording, false);

  setCurrent(writer.id, env);
  assert.throws(() => deleteSession(writer.id, env), /is recording/);
  clearCurrent(writer.id, env);
  const dest = deleteSession(writer.id, env);
  assert.ok(existsSync(join(dest, "transcript.jsonl")));
  assert.equal(listSessions(env).length, 0);
  assert.throws(() => deleteSession(writer.id, env), /No hark session/);
  assert.throws(() => renameSession("nope", "x", env), /No hark session/);
});

test("pauses don't count as recorded time", () => {
  const env = freshEnv();
  const writer = createSession({ locale: "en-US", source: "system" }, env);
  const t = Date.parse("2026-12-05T10:00:00Z");
  writer.markStarted(t);
  writer.markPaused(t + 60_000);
  assert.equal(recordedMs(readMeta(writer.id, env), t + 90_000), 60_000); // still paused: frozen
  writer.markResumed(t + 120_000);
  assert.equal(recordedMs(readMeta(writer.id, env), t + 150_000), 90_000);
  writer.markPaused(t + 150_000); // stopped while paused
  const meta = writer.finish();
  assert.equal(runsOf(meta)[0].pausedAt, undefined);
  assert.ok(runsOf(meta)[0].pausedMs >= 60_000);
});
