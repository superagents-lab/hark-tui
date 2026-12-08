#!/usr/bin/env node
// A stand-in for uv's installer: prints progress, then puts a `uv` in ~/.local/bin that runs the
// fake worker (uv's last argument is the model, as the fake worker expects). FAKE_UV_FAIL makes
// it fail instead.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

console.log("downloading uv 0.9.0 aarch64-apple-darwin");
if (process.env.FAKE_UV_FAIL) {
  console.error("ERROR: failed to download https://github.com/astral-sh/uv/releases");
  process.exit(1);
}
const bin = join(process.env.HOME, ".local", "bin");
mkdirSync(bin, { recursive: true });
const worker = join(import.meta.dirname, "fake-python.mjs");
writeFileSync(join(bin, "uv"), `#!/bin/sh\nexec "${process.execPath}" "${worker}" "$@"\n`);
chmodSync(join(bin, "uv"), 0o755);
console.log(`installing to ${bin}`);
console.log("everything's installed!");
