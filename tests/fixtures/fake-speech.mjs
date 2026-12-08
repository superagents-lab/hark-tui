#!/usr/bin/env node
// A stand-in for speech.cpp's `speech worker <model>`: fetches the model first when
// FAKE_SPEECH_FETCH is set (progress on stderr, as speech.cpp prints it), says it's ready, then
// answers each recognition request with "第N句。" (or, with FAKE_SPEECH_ECHO, the number of
// samples and the language it got). FAKE_SPEECH_FAIL makes it fail to load, and
// FAKE_SPEECH_PROTOCOL changes the protocol it says it speaks.
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const [command, model] = process.argv.slice(2);
if (command !== "worker") {
  console.error(`fake speech: no command ${command}`);
  process.exit(2);
}
if (process.env.FAKE_SPEECH_FAIL) {
  send({ type: "fatal", error: { code: "model_file", option: null, message: `${model}: not a model file` } });
  process.exit(1);
}
if (process.env.FAKE_SPEECH_FETCH) {
  process.stderr.write(`Fetching ${model}, model.gguf (0.49 GB), from https://huggingface.co/x into /tmp/x\n`);
  process.stderr.write("  100 MB of 493 MB, 20%, 9.5 MB/s\r  493 MB of 493 MB, 100%, 9.6 MB/s\n");
  process.stderr.write(`Fetched ${model} in 1 s and checked its SHA-256\n`);
}
setTimeout(() => send({ type: "ready", protocol: Number(process.env.FAKE_SPEECH_PROTOCOL || 4), version: "0.14.0", defaults: {}, model: { name: model } }), 30);
const audio = new Map();
let n = 0;
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  let at;
  while ((at = rest.indexOf("\n")) >= 0) {
    const req = JSON.parse(rest.slice(0, at));
    rest = rest.slice(at + 1);
    if (req.type === "chunk") {
      if (req.seq === 0) audio.set(req.id, 0);
      audio.set(req.id, audio.get(req.id) + Buffer.from(req.pcm, "base64").length / 2);
    } else if (req.type === "transcribe") {
      const samples = audio.get(req.id) || 0;
      audio.delete(req.id);
      if (!samples) send({ type: "error", id: req.id, error: { code: "invalid_argument", option: "audio", message: "the audio has no samples; give at least one" } });
      else if (req.language === "sv") send({ type: "error", id: req.id, error: { code: "out_of_range", option: "language", message: `${model} recognizes ar, de, …, not "sv"` } });
      else send({ type: "end", id: req.id, text: process.env.FAKE_SPEECH_ECHO ? `${samples} ${req.language}${req.transcript_mode ? ` ${req.transcript_mode}` : ""}` : `第${++n}句。`, stop: "complete" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
