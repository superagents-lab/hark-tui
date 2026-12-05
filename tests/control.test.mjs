import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sendControl, serveControl } from "../src/control.js";

test("the control socket answers requests, and a second hark doesn't take it over", async () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-ctl-")) };
  await assert.rejects(sendControl({ cmd: "status" }, env), (err) => err.code === "not_running");

  const seen = [];
  const server = await serveControl(async (req) => {
    seen.push(req.cmd);
    if (req.cmd === "boom") throw new Error("broken");
    return { ok: true, echo: req };
  }, env);
  assert.ok(server);
  assert.deepEqual(await sendControl({ cmd: "pause" }, env), { ok: true, echo: { cmd: "pause" } });
  assert.deepEqual(await sendControl({ cmd: "boom" }, env), { ok: false, error: "broken" });

  assert.equal(await serveControl(() => ({ ok: true }), env), null);
  server.close();
  await assert.rejects(sendControl({ cmd: "status" }, env), (err) => err.code === "not_running");
  assert.ok(seen.includes("pause"));
});

test("slow replies still arrive", async () => {
  const env = { HARK_HOME: mkdtempSync(join(tmpdir(), "hark-ctl-")) };
  const server = await serveControl(() => new Promise((r) => setTimeout(() => r({ ok: true, slow: true }), 300)), env);
  assert.deepEqual(await sendControl({ cmd: "stop" }, env), { ok: true, slow: true });
  server.close();
});
