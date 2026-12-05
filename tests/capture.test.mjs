import assert from "node:assert/strict";
import test from "node:test";
import { platformProblem, splitEvents, startCapture } from "../src/capture.js";
import { removeBlock, renderBlock, upsertBlock } from "../src/install.js";
import { parseKeys } from "../src/tui.js";

test("splitEvents keeps partial lines for the next chunk", () => {
  const [events, rest] = splitEvents('{"type":"draft","text":"hel"}\n{"type":"fin');
  assert.deepEqual(events, [{ type: "draft", text: "hel" }]);
  assert.equal(rest, '{"type":"fin');
  const [more, none] = splitEvents(rest + 'al","text":"hello"}\nnot json\n');
  assert.deepEqual(more, [{ type: "final", text: "hello" }, { type: "log", text: "not json" }]);
  assert.equal(none, "");
});

test("platformProblem explains unsupported machines", () => {
  assert.match(platformProblem("linux", "x64"), /macOS only/);
  assert.match(platformProblem("darwin", "x64"), /Apple silicon/);
  assert.match(platformProblem("darwin", "arm64", "24.6.0"), /macOS 26/);
  assert.equal(platformProblem("darwin", "arm64", "25.0.0"), null);
});

test("a missing helper reports an error instead of throwing", async () => {
  const cap = startCapture({ binary: null });
  const events = [];
  cap.emitter.on("event", (e) => events.push(e));
  const code = await new Promise((resolve) => cap.emitter.on("exit", resolve));
  assert.equal(code, 1);
  assert.equal(events[0].code, "missing_helper");
});

test("parseKeys reads keys, wheel and CJK text", () => {
  assert.deepEqual(parseKeys("s\x1b[A\x1b[<65;3;4M定").map((k) => k.name + (k.text || "")), ["texts", "up", "wheel-down", "text定"]);
  assert.deepEqual(parseKeys("\x03").map((k) => k.name), ["interrupt"]);
  assert.deepEqual(parseKeys("\x1b[<0;10;5M\x1b[<0;10;5m"), [{ name: "click", x: 9, y: 4 }]);
});

test("the Rex block is added once, replaced in place, and removed cleanly", () => {
  const block = renderBlock({ luaPath: "/x/lua/hark.lua", bin: ["/usr/bin/node", "/x/bin/hark.js"] });
  const once = upsertBlock("-- mine\n", block);
  assert.equal(upsertBlock(once, block), once);
  assert.match(once, /^-- mine\n\n-- >>> hark-tui >>>/);
  const removed = removeBlock(once);
  assert.equal(removed.removed, true);
  assert.equal(removed.content, "-- mine\n");
});
