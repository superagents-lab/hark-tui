#!/usr/bin/env node
// A stand-in for `hark-capture … --engine raw`: status events on stdout, and on fd 3 two
// "utterances" (tones) separated by silence, as 16 kHz mono s16le. Ends like a file does.
import { writeSync } from "node:fs";
const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const rate = 16000;
const tone = (ms, hz = 220) => Int16Array.from({ length: (rate * ms) / 1000 }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / rate)));
const quiet = (ms) => new Int16Array((rate * ms) / 1000);
send({ type: "status", state: "starting" });
send({ type: "status", state: "listening", startedAt: Date.now(), locale: "zh-CN", engine: "raw" });
for (const part of [quiet(500), tone(1000), quiet(1000), tone(1500, 330), quiet(300)]) {
  writeSync(3, Buffer.from(part.buffer));
}
send({ type: "status", state: "stopped", audioMs: 4300 });
process.exit(0);
