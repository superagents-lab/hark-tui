#!/usr/bin/env node
// A stand-in for hark's TinyASR helper (native-src/tinyasr-worker.c): says "loading", then
// "ready", then reads the audio on fd 3 and commits a sentence every FAKE_TINYASR_EVERY bytes
// (32000 by default, one second), with a draft in between. At the end of fd 3 it commits the
// last sentence and writes "stopped".
//
// FAKE_TINYASR_FAIL makes it fail to load, FAKE_TINYASR_CHUNK_MS changes the chunk it reports,
// and FAKE_TINYASR_PLAIN writes words with no sentence end, so no line ends at one.
import { createReadStream } from "node:fs";

const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};

const [command] = process.argv.slice(2);
if (command !== "worker") {
  console.error(`fake tinyasr: no command ${command}`);
  process.exit(2);
}
const lang = arg("--lang", "zh-Hans");

send({ type: "loading" });
if (process.env.FAKE_TINYASR_FAIL) {
  send({ type: "error", code: "local_model", message: "couldn't read the TinyASR model" });
  process.exit(1);
}
setTimeout(() => send({ type: "ready", lang, chunkMs: Number(process.env.FAKE_TINYASR_CHUNK_MS || 640) }), 20);

const every = Number(process.env.FAKE_TINYASR_EVERY || 32_000); // bytes of audio per sentence
let bytes = 0;
let said = 0;

// Two words, the second joined to the first, as a language written without spaces does.
function commit(atSec, n) {
  said = n;
  const end = process.env.FAKE_TINYASR_PLAIN ? "" : "句。";
  send({
    type: "commit",
    words: [
      { text: `第${n}`, start: +atSec.toFixed(2), end: +(atSec + 0.4).toFixed(2) },
      ...(end ? [{ text: end, start: +(atSec + 0.4).toFixed(2), end: +(atSec + 0.8).toFixed(2), join: true }] : []),
    ],
  });
}

const audio = createReadStream("", { fd: 3 });
audio.on("data", (chunk) => {
  bytes += chunk.length;
  const atSec = bytes / 32_000; // 16 kHz s16: 32,000 bytes a second
  send({
    type: "partial",
    open: [{ text: `第${said + 1}`, start: +atSec.toFixed(2), end: +(atSec + 0.3).toFixed(2) }],
    tail: [],
  });
  while (bytes >= every * (said + 1)) commit(said + 1, said + 1);
});
audio.on("error", () => {
  // Nothing to read: the recording ended.
});
audio.on("end", finish);
audio.on("close", finish);
let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  commit(said + 1, said + 1);
  send({ type: "stopped" });
  process.exit(0);
}
