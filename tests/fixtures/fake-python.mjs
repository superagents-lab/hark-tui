#!/usr/bin/env node
// A stand-in for `python cohere_worker.py <model>`: says it's loading, then ready, then answers
// each clip with "第N句。" and its model and sample count, as the real worker does.
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const model = process.argv.at(-1);
if (process.env.FAKE_WORKER_FAIL) {
  send({ type: "fatal", error: "ModuleNotFoundError: No module named 'mlx_audio'" });
  process.exit(1);
}
send({ type: "loading" });
setTimeout(() => send({ type: "ready", loadMs: 5 }), 30);
let n = 0;
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  let at;
  while ((at = rest.indexOf("\n")) >= 0) {
    const req = JSON.parse(rest.slice(0, at));
    rest = rest.slice(at + 1);
    const samples = Buffer.from(req.pcm, "base64").length / 2;
    send({ id: req.id, text: `第${++n}句。`, ms: 1, model, language: req.language, samples });
  }
});
