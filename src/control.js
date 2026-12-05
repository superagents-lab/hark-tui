// The open hark TUI listens on HARK_HOME/hark.sock, so the CLI (and so any agent) can
// drive the live recording: one JSON request per connection, one JSON reply.
//
//   { "cmd": "status" }
//   { "cmd": "pause" } | { "cmd": "resume" } | { "cmd": "stop" }
//   { "cmd": "record", "continue": "<id>"?, "locale": "en-US"?, "source": "system|mic"?, "title": "…"? }
//
// Replies are { "ok": true, … } or { "ok": false, "error": "…" }.
import { mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { harkHome } from "./store.js";

export function socketPath(env = process.env) {
  return join(harkHome(env), "hark.sock");
}

/** Send one request to the open hark. Rejects with code "not_running" if there is none. */
export function sendControl(request, env = process.env, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath(env));
    let reply = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("hark didn't answer in time."));
    }, timeoutMs);
    sock.on("connect", () => sock.end(JSON.stringify(request) + "\n"));
    sock.on("data", (d) => (reply += d));
    sock.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(reply));
      } catch {
        reject(new Error(`hark sent an unreadable reply: ${reply.slice(0, 200)}`));
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        const e = new Error("hark isn't open. Start it in a terminal pane with `hark`.");
        e.code = "not_running";
        reject(e);
      } else reject(err);
    });
  });
}

/**
 * Listen for control requests. `handler(request)` returns (or resolves to) the reply.
 * Resolves to null when another hark already owns the socket.
 */
export async function serveControl(handler, env = process.env) {
  const path = socketPath(env);
  try {
    await sendControl({ cmd: "status" }, env, 1000);
    return null; // someone is listening
  } catch {
    // nobody there: a stale socket file, or none
  }
  mkdirSync(harkHome(env), { recursive: true });
  rmSync(path, { force: true });
  // allowHalfOpen: the client ends its side after the request; the reply may take a
  // while (stop waits for the last words), so keep ours open until it is written.
  const server = createServer({ allowHalfOpen: true }, (sock) => {
    let buf = "";
    sock.on("data", async (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let reply;
      try {
        reply = await handler(JSON.parse(buf.slice(0, nl)));
      } catch (err) {
        reply = { ok: false, error: err.message };
      }
      sock.end(JSON.stringify(reply) + "\n");
    });
    sock.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  server.unref();
  return {
    close() {
      server.close();
      rmSync(path, { force: true });
    },
  };
}
