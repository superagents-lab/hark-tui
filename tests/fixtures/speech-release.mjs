// A stand-in for speech.cpp's release: a zip with fake-speech.mjs as `speech`, served on
// 127.0.0.1. `env` holds what points hark's installer at it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function fakeRelease({ status = 200, hang = false, empty = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hark-speech-release-"));
  const src = join(dir, "src");
  execFileSync("mkdir", [src]);
  if (!empty) {
    copyFileSync(join(import.meta.dirname, "fake-speech.mjs"), join(src, "speech"));
    chmodSync(join(src, "speech"), 0o755);
  }
  writeFileSync(join(src, "libspeech.4.dylib"), "");
  const zipPath = join(dir, "speech.zip");
  execFileSync("/usr/bin/ditto", ["-c", "-k", src, zipPath]);
  const zip = readFileSync(zipPath);
  const server = createServer((req, res) => {
    if (hang) return; // never answers: for cancel
    if (status !== 200) return res.writeHead(status).end("nope");
    res.writeHead(200, { "content-length": zip.length, "content-type": "application/zip" }).end(zip);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/speech.zip`;
  return {
    env: { HARK_SPEECH_URL: url, HARK_SPEECH_SHA256: createHash("sha256").update(zip).digest("hex") },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
