// Installs and removes the hark block in Rex's init.lua.
// Only touches lines between `-- >>> hark-tui >>>` and `-- <<< hark-tui <<<`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

export const START = "-- >>> hark-tui >>>";
export const END = "-- <<< hark-tui <<<";

export function configPath(env = process.env) {
  if (env.REX_CONFIG) return env.REX_CONFIG;
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "rex", "init.lua");
}

function luaQuote(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Prefer a stable symlink (e.g. ~/.local/share/node/current/bin/node) if present. */
export function stableNodePath(execPath = process.execPath) {
  const m = /^(.+\/node)\/[^/]+(\/bin\/node)$/.exec(execPath);
  if (m) {
    const candidate = `${m[1]}/current${m[2]}`;
    if (existsSync(candidate)) return candidate;
  }
  return execPath;
}

export function renderBlock({ luaPath, bin }) {
  const binLua = `{ ${bin.map(luaQuote).join(", ")} }`;
  return [
    START,
    "-- Managed by `hark rex install`; `hark rex uninstall` removes it.",
    `dofile(${luaQuote(luaPath)}).setup({ bin = ${binLua} })`,
    END,
  ].join("\n");
}

export function upsertBlock(source, block) {
  const text = source || "";
  const startIdx = text.indexOf(START);
  const endIdx = text.indexOf(END);
  if (startIdx >= 0 && endIdx > startIdx) {
    return `${text.slice(0, startIdx)}${block}${text.slice(endIdx + END.length)}`;
  }
  const trimmed = text.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function removeBlock(source) {
  const text = source || "";
  const startIdx = text.indexOf(START);
  const endIdx = text.indexOf(END);
  if (startIdx < 0 || endIdx <= startIdx) return { content: text, removed: false };
  const before = text.slice(0, startIdx).replace(/\n+$/, "");
  const after = text.slice(endIdx + END.length).replace(/^\n+/, "");
  const merged = before && after ? `${before}\n\n${after}\n` : before ? `${before}\n` : after ? `${after}\n` : "";
  return { content: merged, removed: true };
}

function runRex(args) {
  return spawnSync("rex", args, { encoding: "utf8", timeout: 15_000 });
}

export function installRex({ packageRoot, env = process.env } = {}) {
  const luaPath = resolve(packageRoot, "lua", "hark.lua");
  const entryPath = resolve(packageRoot, "bin", "hark.js");
  const bin = [stableNodePath(), entryPath];
  const file = configPath(env);
  const previous = existsSync(file) ? readFileSync(file, "utf8") : "";

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, upsertBlock(previous, renderBlock({ luaPath, bin })), "utf8");

  const check = runRex(["config", "check"]);
  if (check.error || check.status !== 0) {
    writeFileSync(file, previous, "utf8");
    const detail = check.error ? check.error.message : (check.stderr || check.stdout || "").trim();
    throw new Error(`\`rex config check\` failed (reverted ${file}): ${detail}`);
  }
  runRex(["config", "reload"]);
  return { file, luaPath, bin };
}

export function uninstallRex({ env = process.env } = {}) {
  const file = configPath(env);
  if (!existsSync(file)) return { file, removed: false };
  const previous = readFileSync(file, "utf8");
  const { content, removed } = removeBlock(previous);
  if (!removed) return { file, removed: false };
  writeFileSync(file, content, "utf8");
  const check = runRex(["config", "check"]);
  if (check.status !== 0) {
    writeFileSync(file, previous, "utf8");
    throw new Error(`\`rex config check\` failed after uninstall (reverted ${file})`);
  }
  runRex(["config", "reload"]);
  return { file, removed: true };
}
