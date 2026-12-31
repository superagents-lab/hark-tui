// TinyASR as a hark engine, run on this Mac (see tinyasr-local.js). The model streams: it
// commits words as it settles them, drafts the rest, and says when the end-of-turn head thinks a
// sentence ended. So the draft line is the model's own, and a line is written from what it
// committed — no re-transcribing a clip, as Cohere needs (cohere.js).
//
// What the model doesn't do is decide what a "line" is: it gives words with their times. hark's
// lines end with a sentence once they're old enough, or at 15 s whatever they are, which is what
// closeLine does below.
import { EventEmitter } from "node:events";
import { TINYASR_LOCALES, tinyasrPack } from "./tinyasr-local.js";

/** A line ends with its sentence, once it's this old; without one, it ends at this. */
const CLAUSE_LINE_MS = 6_000;
const LINE_MS = 15_000;
const SENTENCE_END = /[.?!。？！…]["'”’)）」』]*$/u;

/** Joins words as text: a word marked `join` continues the one before it without a space. */
function joinWords(words) {
  let out = "";
  let first = true;
  for (const word of words) {
    out += first || word.join ? word.text : " " + word.text;
    first = false;
  }
  return out;
}

/**
 * The settings for the engine, from config.tinyasr and the environment. `threads` is how many
 * the helper decodes with (0: its own default, 4); HARK_TINYASR names a helper to run instead of
 * the one hark ships, and HARK_TINYASR_PACK_DIR moves the models.
 */
export function tinyasrSettings(config = {}, env = process.env) {
  const t = config.tinyasr || {};
  return {
    worker: env.HARK_TINYASR || t.worker || "",
    dir: env.HARK_TINYASR_PACK_DIR || t.dir || "",
    threads: Number(env.HARK_TINYASR_THREADS ?? t.threads ?? 0),
    // "stream" drafts as they're spoken; "lines" waits for each pause, for less work on battery.
    draft: String(env.HARK_TINYASR_DRAFT || t.draft || "stream") === "lines" ? "lines" : "stream",
  };
}

/**
 * Turns the helper's audio and events into hark's. `backend` is a started helper
 * (startWorker in tinyasr-local.js): it takes s16le 16 kHz mono on push() and emits "event" with
 * the model's own events. end() resolves once every word heard is in a line.
 *
 * Events: "draft" { text, final } (`final`: the characters at its start that are committed
 * words, which can no longer change); "final" { id, text, startMs, endMs } per line; "error".
 */
export function createTinyasrTranscriber({ locale, settings = {}, backend, now = () => Date.now() } = {}) {
  const emitter = new EventEmitter();
  const emit = (event) => emitter.emit("event", event);
  const pack = tinyasrPack(locale);
  const language = pack?.lang ?? "";

  const stats = { lines: 0, audioMs: 0, drafts: 0 };
  let bytes = 0;
  let lineWords = []; // committed words of the open line
  let draftWords = []; // the model's open tail, not committed
  let lineStartMs = null;
  let nextId = 0;
  let status = "";
  let draftShown = null;
  let fatal = null;
  let ready = false;
  let ended = false;
  let finished = null; // resolves end() once the helper has stopped
  let resolveEnd = null;

  // The draft line: the model's status while it loads, else the open line's words (committed
  // ones first, which a reader can trust) followed by the words still in flux.
  function idleDraft() {
    const all = [...lineWords, ...draftWords];
    const text = joinWords(all);
    if (!text) return setDraft(status || (ready ? "" : "…"));
    const committed = joinWords(lineWords);
    setDraft(text, text.startsWith(committed) ? committed.length : 0);
  }

  function setDraft(text, final = 0) {
    if (text === draftShown?.text && final === draftShown?.final) return;
    draftShown = { text, final };
    emit({ type: "draft", text, final });
  }

  function lineBounds() {
    let start = null;
    let end = null;
    for (const word of lineWords) {
      if (start === null) start = word.start;
      end = word.end;
    }
    return [start ?? 0, end ?? 0];
  }

  function closeLine() {
    if (!lineWords.length) return;
    const text = joinWords(lineWords);
    const [from, to] = lineBounds();
    lineWords = [];
    lineStartMs = null;
    if (!text.trim()) return;
    stats.lines++;
    emit({ type: "final", id: nextId++, text, startMs: Math.round(from * 1000), endMs: Math.round(to * 1000) });
  }

  function handle(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "commit") {
      for (const word of event.words || []) {
        // A word that would carry the line past LINE_MS starts a new one, so no line runs past
        // it: the model's words are short, and a line begins with its first word.
        if (lineWords.length && word.end * 1000 - lineStartMs > LINE_MS) closeLine();
        if (lineStartMs === null) lineStartMs = word.start * 1000;
        lineWords.push(word);
        const spoken = word.end * 1000 - lineStartMs;
        if (SENTENCE_END.test(word.text) && spoken >= CLAUSE_LINE_MS) closeLine();
      }
      draftWords = [];
      idleDraft();
      return;
    }
    if (event.type === "partial") {
      if (settings.draft === "lines") return; // lines only: nothing shown until a pause
      draftWords = [...(event.open || []), ...(event.tail || [])];
      stats.drafts++;
      idleDraft();
      return;
    }
    if (event.type === "eou") {
      // The end-of-turn head at a pause: a sentence that ends, ends the line.
      if (typeof event.p === "number" && event.p > 0.5) closeLine();
      return;
    }
  }

  backend.emitter.on("event", handle);
  backend.emitter.on("loading", () => {
    status = "Loading the TinyASR model…";
    idleDraft();
  });
  backend.emitter.on("error", (event) => {
    fatal = event;
    emit({ type: "error", code: event.code || "engine_failed", message: event.message || "TinyASR failed" });
  });
  backend.emitter.on("stopped", () => {
    if (resolveEnd) resolveEnd();
  });
  backend.emitter.on("close", () => {
    if (resolveEnd) resolveEnd();
  });
  backend.ready.then(
    () => {
      ready = true;
      status = "";
      idleDraft();
    },
    (err) => {
      fatal = { code: "local_model", message: err.message };
      status = "";
      emit({ type: "error", code: "local_model", message: err.message });
      idleDraft();
    },
  );

  return {
    emitter,
    language,
    stats,
    /** Model status for the draft line: "loading" text while it reads the pack, "" when ready. */
    setStatus(text) {
      if (ready || fatal) return;
      status = text;
      idleDraft();
    },
    push(chunk) {
      if (fatal || ended) return;
      bytes += chunk.length;
      stats.audioMs = Math.round((bytes / 2 / 16_000) * 1000);
      backend.push(chunk);
    },
    end() {
      if (!ended) {
        ended = true;
        const done = new Promise((resolve) => (resolveEnd = resolve));
        backend.stop();
        finished = done.then(() => {
          closeLine();
          idleDraft();
          return stats;
        });
      }
      return finished ?? Promise.resolve(stats);
    },
  };
}

export { TINYASR_LOCALES };
