#!/usr/bin/env node
// A stand-in for hark-capture, for tests on any machine: it says it's listening, sends a
// draft, a level and two lines, then answers pause, resume and stop on stdin as the helper does.
const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const args = process.argv.slice(2);
if (args[0] === "locales") {
  send({ type: "locales", supported: ["en-US", "ja-JP", "zh-CN"], installed: ["en-US"] });
  process.exit(0);
}
const locale = args[args.indexOf("--locale") + 1] || "en-US";
const startedAt = Date.now();
send({ type: "status", state: "starting" });
setTimeout(() => {
  send({ type: "status", state: "listening", startedAt, locale });
  send({ type: "level", db: -20 });
  send({ type: "draft", text: "Revenue gr" });
  send({ type: "final", text: "Revenue grew 12% last quarter.", startMs: 0, endMs: 2000 });
  send({ type: "final", text: "大家好，今天我们讨论定价。", startMs: 2500, endMs: 4000 });
  if (args[0] === "file") send({ type: "final", text: `Read from ${args[1].split("/").pop()}.`, startMs: 4500, endMs: 5000 });
}, 20);
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  let at;
  while ((at = rest.indexOf("\n")) >= 0) {
    const command = rest.slice(0, at).trim();
    rest = rest.slice(at + 1);
    if (command === "pause") send({ type: "status", state: "paused" });
    else if (command === "resume") send({ type: "status", state: "listening" });
    else if (command === "stop") {
      send({ type: "final", text: "Last words.", startMs: 5000, endMs: 6000 });
      process.exit(0);
    }
  }
});
