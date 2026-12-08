import assert from "node:assert/strict";
import test from "node:test";
import { changedRanges, keepEdges, splitByLines, words } from "../src/align.js";

test("words: Latin words whole, each Chinese character alone, no punctuation", () => {
  assert.deepEqual(words("我们用 hark，OK? It's fine.").map((w) => w.key), ["我", "们", "用", "hark", "ok", "it's", "fine"]);
});

test("a second pass splits back into the lines it covered", () => {
  const lines = ["其实呢，贝明塔有一个，", "就是 male friends 一起玩。", "我一起做不行。"];
  const text = "其实呢，badminton有一个，就是male friends一起玩，我一个人做不行。";
  assert.deepEqual(splitByLines(lines, text), ["其实呢，badminton有一个，", "就是male friends一起玩，", "我一个人做不行。"]);
  // Latin: the punctuation after a word stays with its line.
  assert.deepEqual(splitByLines(["We like Ryman.", "And Apple Hospitality."], "We like Ryman, RHP. And Apple, APLE."), ["We like Ryman, RHP.", "And Apple, APLE."]);
});

test("a second pass that doesn't line up, or leaves a line without words, isn't used", () => {
  assert.equal(splitByLines(["今天天气很好。", "我们去公园。"], "嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯嗯"), null);
  assert.equal(splitByLines(["one two three four", "five"], "one two three four"), null);
  assert.equal(splitByLines(["a b"], ""), null);
});

test("changedRanges: the new or replaced words, not punctuation or case", () => {
  const after = "We also like Ryman Hospitality, RHP.";
  assert.deepEqual(changedRanges("we also like Raymond hospitality.", after).map(([a, b]) => after.slice(a, b)), ["Ryman", "RHP"]);
  const zh = "你可以帮助你认识一些异性。";
  assert.deepEqual(changedRanges("你可以帮助你认识一些艺术", zh).map(([a, b]) => zh.slice(a, b)), ["异性"]);
  assert.deepEqual(changedRanges("Hello, world", "hello world."), []);
});

test("keepEdges: a line keeps its first word's case and its last marks", () => {
  assert.equal(keepEdges("As in the first days of this, look no different.", "as in the first days of this, looked no different,"), "As in the first days of this, looked no different.");
  assert.equal(keepEdges("The immediate term", "the immediate term,"), "The immediate term");
  assert.equal(keepEdges("下降了 13%。", "下降了百分之十三，"), "下降了百分之十三。");
  assert.equal(keepEdges("Okay?", "OK."), "OK?");
});
