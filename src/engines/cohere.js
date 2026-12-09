// Cohere Transcribe as a hark engine, run on this Mac (see local.js). The model has no
// streaming mode: it takes a whole clip and returns its text, with each word's time. So
// hark-capture streams raw audio, the Segmenter finds where someone speaks, and while they do,
// the audio since the last final word is transcribed again every `draftEveryMs`: the words two
// of those agree on are final, the rest are the draft. A pause makes every word final.
import { EventEmitter } from "node:events";
import { Segmenter, SAMPLE_RATE } from "./segmenter.js";

/** The languages Cohere Transcribe 2 knows, as the locales hark offers for them. */
export const COHERE_LOCALES = ["ar-SA", "de-DE", "el-GR", "en-US", "es-ES", "fr-FR", "it-IT", "ja-JP", "ko-KR", "nl-NL", "pl-PL", "pt-BR", "vi-VN", "zh-CN"];
const LANGS = new Set(COHERE_LOCALES.map((tag) => tag.split("-")[0]));

/**
 * The settings for the engine, from config.cohere and the environment. `model` is the one the
 * recording picked (2B or Nano); HARK_COHERE_MODEL and cohere.model override it with another
 * speech.cpp model (a NAME[:TYPE] of its catalog, or a .gguf file). HARK_SPEECH and
 * cohere.speech name a `speech` to run instead of the one hark installs.
 */
export function cohereSettings(config = {}, env = process.env, { model = "" } = {}) {
  const c = config.cohere || {};
  return {
    model: env.HARK_COHERE_MODEL || c.model || model,
    speech: env.HARK_SPEECH || c.speech || "",
    language: env.HARK_COHERE_LANGUAGE || c.language || "",
    // While someone talks, transcribe what they've said since the last final word this often:
    // for the draft, and for the words that become final before they pause (0: lines only, at
    // each pause).
    draftEveryMs: Number(env.HARK_COHERE_DRAFT_MS ?? c.draftEveryMs ?? 1000),
    // How much audio before the words being transcribed the model also hears, for context.
    contextMs: Number(env.HARK_COHERE_CONTEXT_MS ?? c.contextMs ?? 20_000),
    // "clean" leaves out fillers and repetitions ("um", "uh", "the, the"); "verbatim" keeps them.
    transcriptMode: transcriptMode(env.HARK_COHERE_TRANSCRIPT_MODE || c.transcriptMode),
    segmenter: c.segmenter || {},
  };
}

/** The transcript mode Cohere takes: "verbatim", else "clean" (also for a value it doesn't know). */
export function transcriptMode(value) {
  return String(value || "").toLowerCase() === "verbatim" ? "verbatim" : "clean";
}

/** The language for a locale: "zh-CN" → "zh"; one Cohere doesn't list → "auto". */
export function cohereLanguage(locale, override = "") {
  if (override) return override;
  const base = String(locale || "").toLowerCase().split(/[-_]/)[0];
  return LANGS.has(base) ? base : "auto";
}

const CJK = "\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af";
const FULLWIDTH = { ",": "，", ".": "。", "?": "？", "!": "！", ":": "：", ";": "；" };

/** Tidy model output: after Chinese or Japanese text, ASCII punctuation becomes full-width. */
export function tidyText(text) {
  return String(text || "")
    .replace(new RegExp(`([${CJK}])([,.?!:;])(?:\\s+|$|(?=[${CJK}A-Za-z0-9]))`, "g"), (_, ch, p) => ch + FULLWIDTH[p])
    .replace(/\s+/g, " ")
    .trim();
}

// A hypothesis whose text repeats a few characters this often has looped, as models do on noise:
// it's set aside.
const LOOP = /(.{1,4})\1{7,}/u;

// The longest clip one request takes; a longer stretch is settled a piece at a time.
const LONGEST_MS = 30_000;
// While someone talks, the window is cut back once it's longer than this, at the end of a final
// word, keeping at least `KEEP_MS` before now for the words around the ones still to come.
const WINDOW_MS = 20_000;
const KEEP_MS = 6_000;
// A line ends with its sentence. One that runs `CLAUSE_LINE_MS` without one ends at its last comma
// (a model like Nano writes a long run of clauses as one sentence, and the line would wait for all
// of it); one with no comma ends at `LINE_MS`. A line never runs past `LINE_MS`.
const CLAUSE_LINE_MS = 6_000;
const LINE_MS = 15_000;
const SENTENCE_END = /[.?!。？！…]["'”’)）」』]*$/u;
const CLAUSE_END = /[,;:，；：、]["'”’)）」』]*$/u;

// Spoken forms a model writes either way from one hypothesis to the next.
const SAME = { gonna: "goingto", wanna: "wantto", gotta: "gotto", kinda: "kindof", sorta: "sortof" };

/**
 * What two hypotheses' words are compared by: the word without case, punctuation or spaces, its
 * spoken form spelled out. So Chinese characters grouped another way still match, and "gonna"
 * matches "going" + "to"; a word boundary has to be in both, so "imagine" doesn't match "imagined".
 */
function key(text) {
  const word = text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, "");
  return SAME[word] ?? word;
}

/**
 * How many of `words` (the newest hypothesis) the hypothesis before agrees on: the longest run
 * from the start whose text both have, ending where both have a word boundary.
 */
export function agreed(before, words) {
  const keys = (ws) => ws.map((w) => key(w.text));
  const a = keys(words);
  const b = keys(before);
  const sa = a.join("");
  const sb = b.join("");
  let common = 0;
  while (common < sa.length && common < sb.length && sa[common] === sb[common]) common++;
  const bounds = new Set();
  let at = 0;
  for (const k of b) bounds.add((at += k.length));
  let n = 0;
  at = 0;
  for (let i = 0; i < a.length; i++) {
    at += a[i].length;
    if (at > common) break;
    if (a[i] && bounds.has(at)) n = i + 1;
  }
  return n;
}

/**
 * Turns raw audio into hark events. `backend.transcribe(pcm, language, options)` resolves to
 * { text, stop, tokens } (one clip at a time; tokens are the words with their times, in seconds
 * into the clip); `backend.ready` resolves once the model is loaded, and the audio waits until
 * then. Call push(Buffer) with s16le 16 kHz mono audio and end() when it stops; end() resolves
 * once every word heard is in a line.
 *
 * The model has no streaming mode, so while someone talks the audio since the last final word is
 * transcribed again every `draftEveryMs`, and the words two of those in a row agree on are final
 * (LocalAgreement, as whisper_streaming does it). The words after them are the draft. When the
 * utterance ends (a pause), all of its words are final. Final words make lines, a sentence each.
 *
 * Events: "draft" { text, final } (`final`: the characters at its start that are final words);
 * "final" { id, text, startMs, endMs } for each line; "error".
 */
export function createCohereTranscriber({ locale, settings, backend, now = () => Date.now() } = {}) {
  const emitter = new EventEmitter();
  const s = settings;
  const language = cohereLanguage(locale, s.language);
  const segmenter = new Segmenter(s.segmenter);
  // Utterances, oldest first: { startMs, endMs (null while it goes on), cut, finalEnd, done,
  // line, tentative, closedAt }. `cut` is where the audio still to transcribe starts; `done` the
  // final words since then; `line` the final words not yet in a line; `tentative` the words of
  // the last hypothesis after them.
  const utterances = [];
  let open = null; // the utterance going on now
  let nextId = 1;
  let heardMs = 0; // audio received so far
  // The audio since the oldest utterance's cut, as it came: { startMs, pcm } pieces, oldest first.
  const recent = [];
  let busy = false;
  let fatal = null;
  let ended = false;
  let ready = false;
  let drained = null;
  let draftShown = "";
  let draftFinal = 0;
  let status = ""; // shown as the draft while the model loads
  let lastStepAt = -Infinity;
  let untimed = false; // the model gave text without times
  let carry = Buffer.alloc(0);
  const stats = { requests: 0, segments: 0, audioMs: 0, latencyMs: [], computeMs: [] };

  const emit = (event) => emitter.emit("event", event);
  // `final`: how many characters at the start of the draft are final words, which won't change.
  const setDraft = (text, final = 0) => {
    if (text === draftShown && final === draftFinal) return;
    draftShown = text;
    draftFinal = final;
    emit({ type: "draft", text, final });
  };
  const joinWords = (words) => tidyText(words.map((w) => w.text).join(""));
  // The draft line: the model's status while it loads, else the words of the utterance being
  // transcribed that aren't in a line yet, else "…" while something is still on its way.
  const idleDraft = () => {
    const u = utterances[0];
    const words = u ? joinWords([...u.line, ...u.tentative]) : "";
    if (status || !words) return setDraft(status || (segmenter.speaking || utterances.length || busy ? "…" : ""));
    const final = joinWords(u.line);
    setDraft(words, words.startsWith(final) ? final.length : 0);
  };

  Promise.resolve(backend.ready).then(
    () => {
      ready = true;
      status = "";
      idleDraft();
      pump();
    },
    (err) => {
      fatal = err;
      status = "";
      setDraft("");
      emit({ type: "error", code: "local_model", message: err.message });
      settle();
    },
  );

  /**
   * The words of [fromMs, toMs] that come after the utterance's final words, with their times
   * in ms of the recording; null for a hypothesis that looped. The model also hears up to
   * `contextMs` before fromMs (earlier utterances too), for the words around the new ones; the
   * words it writes for that are left out by their times. Without times from the model, the
   * whole text of [fromMs, toMs] alone is one word.
   */
  async function hypothesis(u, fromMs, toMs) {
    const heardFrom = untimed ? fromMs : Math.min(fromMs, Math.max(0, fromMs - s.contextMs, toMs - LONGEST_MS));
    let out = await request(heardFrom, toMs);
    let raw = String(out.text || "");
    if (!Array.isArray(out.tokens) || !out.tokens.length) {
      // A model that doesn't time its words: from now on it hears no context, which it can't tell apart.
      if (raw.trim()) untimed = true;
      if (heardFrom < fromMs && raw.trim()) {
        out = await request(fromMs, toMs);
        raw = String(out.text || "");
      }
      if (LOOP.test(raw.replace(/[\s,，。.]/g, ""))) return null;
      return raw.trim() ? [{ text: raw, startMs: fromMs, endMs: toMs, untimed: true }] : [];
    }
    if (LOOP.test(raw.replace(/[\s,，。.]/g, ""))) return null;
    return out.tokens
      .map((t) => ({ text: String(t.text || ""), startMs: heardFrom + t.start * 1000, endMs: heardFrom + t.end * 1000 }))
      .filter((w) => w.text.trim() && w.endMs > Math.max(u.finalEnd, fromMs) + 50);
  }

  async function request(fromMs, toMs) {
    stats.requests++;
    const started = now();
    const out = await backend.transcribe(audioBetween(fromMs, toMs), language, { transcript_mode: s.transcriptMode, timestamps: true });
    stats.computeMs.push(now() - started);
    return out;
  }

  function makeFinal(u, words) {
    if (!words.length) return;
    u.done.push(...words);
    u.line.push(...words);
    u.finalEnd = Math.max(u.finalEnd, words.at(-1).endMs);
  }

  /** Lines from the final words: each sentence, then (with `all`) whatever is left. */
  function writeLines(u, all) {
    while (u.line.length) {
      const from = u.line[0].startMs;
      // The words that fit in the longest line.
      const fits = u.line.findLastIndex((w) => w.endMs - from <= LINE_MS);
      let end = u.line.findIndex((w) => SENTENCE_END.test(w.text.trim()));
      if (end < 0 || end > Math.max(0, fits)) {
        const span = u.line.at(-1).endMs - from;
        const clause = u.line.findLastIndex((w, i) => i <= fits && CLAUSE_END.test(w.text.trim()));
        if (span >= CLAUSE_LINE_MS && clause >= 0) end = clause;
        else if (span > LINE_MS) end = Math.max(0, fits);
        else if (all) end = u.line.length - 1;
        else return;
      }
      const words = u.line.splice(0, end + 1);
      const text = joinWords(words);
      if (!text) continue;
      // An untimed line was said over the utterance's speech.
      const startMs = words[0].untimed ? u.speechStartMs ?? words[0].startMs : words[0].startMs;
      const endMs = words.at(-1).untimed ? u.speechEndMs ?? words.at(-1).endMs : words.at(-1).endMs;
      emit({ type: "final", id: nextId++, text, startMs: Math.round(startMs), endMs: Math.round(endMs) });
    }
  }

  /**
   * A stretch too long for one request: transcribe its first part, make its words final but for
   * the last second's (which may be cut off), and carry on after them.
   */
  async function settleStart(u) {
    const to = u.cut + LONGEST_MS - 5_000;
    const words = await hypothesis(u, u.cut, to);
    const keep = (words || []).filter((w) => w.untimed || w.endMs <= to - 1000);
    makeFinal(u, keep);
    u.tentative = [];
    u.cut = Math.max(u.finalEnd, to - 1000);
    u.done = [];
    writeLines(u, false);
  }

  /** While the utterance goes on: transcribe it again, make final what two hypotheses agree on. */
  async function step(u) {
    const end = heardMs;
    if (end - u.cut > LONGEST_MS) return settleStart(u);
    const words = await hypothesis(u, u.cut, end);
    if (!words || u.endMs != null) return; // looped, or it ended meanwhile: the end does it
    const n = u.tentative.length && !words[0]?.untimed ? agreed(u.tentative, words) : 0;
    makeFinal(u, words.slice(0, n));
    u.tentative = words.slice(n);
    writeLines(u, false);
    // Cut the window back at the end of a final word, at the widest pause after one.
    if (end - u.cut > WINDOW_MS) {
      let best = null;
      u.done.forEach((w, i) => {
        if (end - w.endMs < KEEP_MS) return;
        const gap = (u.done[i + 1]?.startMs ?? u.tentative[0]?.startMs ?? end) - w.endMs;
        if (!best || gap >= best.gap) best = { at: w.endMs, gap, i };
      });
      if (best) {
        u.cut = best.at;
        u.done = u.done.slice(best.i + 1);
      }
    }
  }

  /** The utterance has ended: all of its words are final. */
  async function finish(u) {
    try {
      while (u.endMs - u.cut > LONGEST_MS) await settleStart(u);
      const words = await hypothesis(u, u.cut, u.endMs);
      makeFinal(u, words || u.tentative);
      u.tentative = [];
      writeLines(u, true);
      stats.latencyMs.push(now() - u.closedAt);
    } catch (err) {
      if (fatal) return;
      u.tentative = [];
      writeLines(u, true);
      const startMs = Math.round(Math.max(u.finalEnd, u.speechStartMs ?? u.startMs));
      const endMs = Math.round(Math.max(startMs, u.speechEndMs ?? u.endMs));
      emit({ type: "final", id: nextId++, text: `[couldn't transcribe this part: ${err.message}]`, startMs, endMs, failed: true });
    }
  }

  async function pump() {
    if (busy || !ready) return;
    busy = true;
    while (utterances.length && !fatal) {
      const u = utterances[0];
      if (u.endMs != null) {
        await finish(u);
        utterances.shift();
        idleDraft();
        continue;
      }
      // The utterance going on: once a step is due and there's enough of it to hear.
      if (!s.draftEveryMs || now() - lastStepAt < s.draftEveryMs || heardMs - u.cut < 600) break;
      lastStepAt = now();
      try {
        await step(u);
      } catch {
        // a step is a draft: the end transcribes the utterance again
      }
      idleDraft();
    }
    busy = false;
    keepAudio();
    settle();
  }

  function settle() {
    idleDraft();
    if ((!utterances.length || fatal) && !busy && ended && drained) drained();
  }

  /** Utterances the segmenter opened and closed in this piece of audio. */
  function track(closed) {
    for (const seg of closed) {
      stats.segments++;
      stats.audioMs += seg.endMs - seg.startMs;
      const u = open || newUtterance(seg.startMs);
      open = null;
      Object.assign(u, { endMs: seg.endMs, speechEndMs: seg.speechEndMs, closedAt: now() });
      u.speechStartMs ??= seg.speechStartMs;
    }
    // Over without a segment: a blip too short to keep.
    if (open && !segmenter.speaking) {
      utterances.splice(utterances.indexOf(open), 1);
      open = null;
    }
    if (segmenter.speaking && !open) open = newUtterance(segmenter.openedMs);
  }

  function newUtterance(startMs) {
    const u = { startMs, endMs: null, cut: startMs, finalEnd: startMs, done: [], line: [], tentative: [] };
    utterances.push(u);
    return u;
  }

  function addAudio(samples) {
    recent.push({ startMs: heardMs, pcm: samples });
  }

  /** Drop audio no utterance needs: before the oldest cut, keeping a few seconds for the next one's start. */
  function keepAudio() {
    const from = Math.min(heardMs - 2_000, ...utterances.map((u) => u.cut)) - s.contextMs;
    while (recent.length > 1 && recent[0].startMs + (recent[0].pcm.length * 1000) / SAMPLE_RATE < from) recent.shift();
  }

  function audioBetween(startMs, endMs) {
    const from = Math.round((startMs * SAMPLE_RATE) / 1000);
    const to = Math.round((endMs * SAMPLE_RATE) / 1000);
    const parts = [];
    for (const piece of recent) {
      const at = Math.round((piece.startMs * SAMPLE_RATE) / 1000);
      const a = Math.max(from, at);
      const b = Math.min(to, at + piece.pcm.length);
      if (b > a) parts.push(piece.pcm.subarray(a - at, b - at));
    }
    return concat(parts);
  }

  return {
    emitter,
    language,
    stats,
    /** Model status for the draft line: "downloading" with a percent, "loading", or "" when ready. */
    setStatus(text) {
      if (ready || fatal) return;
      status = text;
      idleDraft();
    },
    push(chunk) {
      if (fatal) return;
      // Keep sample alignment when a chunk splits a 16-bit sample.
      let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const even = buf.length - (buf.length % 2);
      carry = buf.subarray(even);
      buf = buf.subarray(0, even);
      const samples = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
      addAudio(samples);
      heardMs += (samples.length * 1000) / SAMPLE_RATE;
      track(segmenter.push(samples));
      idleDraft();
      pump();
    },
    end() {
      if (!ended) {
        ended = true;
        track(segmenter.flush());
        pump();
      }
      if ((!utterances.length || fatal) && !busy) {
        idleDraft();
        return Promise.resolve(stats);
      }
      return new Promise((resolve) => (drained = () => resolve(stats)));
    },
  };
}

function concat(parts) {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export { SAMPLE_RATE };
