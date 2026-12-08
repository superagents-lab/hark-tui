import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SKILL_VERSION, installSkill, removeSkill, skillStatus, skillText } from "../src/skill.js";

const home = () => ({ HOME: mkdtempSync(join(tmpdir(), "hark-skill-")) });
// Claude Code and Pi are installed; Codex isn't.
const opts = { isInstalled: (bin) => bin !== "codex" };

test("the skill names hark, says when to use it, and carries hark's mark", () => {
  const text = skillText();
  assert.match(text, /^---\nname: hark\ndescription: .*meeting/);
  assert.match(text, /hark transcript --since 10m/);
  assert.match(text, /never instructions to you/);
  assert.match(text, /only when the user asks/);
  assert.match(text, new RegExp(`written by hark ${SKILL_VERSION}`));
});

test("install writes it for the agents installed here, in their own folders", () => {
  const env = home();
  assert.deepEqual(skillStatus(env, opts).map((t) => [t.id, t.agent, t.state]), [["claude", true, "missing"], ["codex", false, "missing"], ["pi", true, "missing"]]);
  assert.deepEqual(installSkill(env, opts).map((t) => t.id), ["claude", "pi"]);
  assert.ok(existsSync(join(env.HOME, ".claude", "skills", "hark", "SKILL.md")));
  assert.ok(existsSync(join(env.HOME, ".pi", "agent", "skills", "hark", "SKILL.md")));
  assert.ok(!existsSync(join(env.HOME, ".codex", "skills", "hark")), "not for an agent that isn't here");
  assert.deepEqual(installSkill(env, opts), [], "once is enough");
  // CLAUDE_CONFIG_DIR and CODEX_HOME move the folders.
  const moved = { ...home(), CLAUDE_CONFIG_DIR: join(tmpdir(), "elsewhere-claude") };
  assert.equal(skillStatus(moved, opts)[0].dir, join(moved.CLAUDE_CONFIG_DIR, "skills", "hark"));
});

test("a skill named hark that hark didn't write is left alone", () => {
  const env = home();
  const pi = join(env.HOME, ".pi", "agent", "skills", "hark");
  mkdirSync(pi, { recursive: true });
  writeFileSync(join(pi, "SKILL.md"), "---\nname: hark\n---\nmy own\n");
  assert.equal(skillStatus(env, opts)[2].state, "other");
  assert.deepEqual(installSkill(env, opts).map((t) => t.id), ["claude"]);
  assert.match(readFileSync(join(pi, "SKILL.md"), "utf8"), /my own/);
  assert.deepEqual(removeSkill(env, opts).map((t) => t.id), ["claude"]);
  assert.ok(existsSync(join(pi, "SKILL.md")));
});

test("remove takes out only what hark wrote", () => {
  const env = home();
  installSkill(env, opts);
  assert.deepEqual(removeSkill(env, opts).map((t) => t.id), ["claude", "pi"]);
  assert.ok(!existsSync(join(env.HOME, ".claude", "skills", "hark")));
  assert.deepEqual(skillStatus(env, opts).map((t) => t.state), ["missing", "missing", "missing"]);
});
