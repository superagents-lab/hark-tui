// Cohere Transcribe as a hark engine, run on this Mac (see local.js). The model has no
// streaming mode: it takes a whole clip and returns its text. So hark-capture streams raw audio,
// the Segmenter cuts it at pauses, and each utterance is transcribed once when it ends (a line
// that never changes). While someone is still talking, the utterance so far is transcribed
// again every `draftEveryMs` for the draft, as Apple's recognizer shows words as they come.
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
    // Re-transcribe the utterance in progress this often for the draft (0: no drafts).
    draftEveryMs: Number(env.HARK_COHERE_DRAFT_MS ?? c.draftEveryMs ?? 1000),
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

/** Tidy model output: full-width punctuation after CJK text ("深圳啊,或者" → "深圳啊，或者"). */
export function tidyText(text) {
  return String(text || "")
    .replace(new RegExp(`([${CJK}])([,.?!:;])(?:\\s+|$|(?=[${CJK}A-Za-z0-9]))`, "g"), (_, ch, p) => ch + FULLWIDTH[p])
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Turns raw audio into hark events. `backend.transcribe(pcm, language, options)` resolves to { text }
 * (one clip at a time); `backend.ready` resolves once the model is loaded, and utterances wait
 * until then. Call push(Buffer) with s16le 16 kHz mono audio and end() when it stops; "event"
 * gets draft/final/error events, and end() resolves once every utterance has its line.
 */
export function createCohereTranscriber({ locale, settings, backend, now = () => Date.now() } = {}) {
  const emitter = new EventEmitter();
  const s = settings;
  const language = cohereLanguage(locale, s.language);
  const segmenter = new Segmenter(s.segmenter);
  const queue = []; // utterances waiting for their line, oldest first
  let busy = false;
  let fatal = null;
  let ended = false;
  let ready = false;
  let drained = null;
  let draftShown = "";
  let words = ""; // the last draft of the utterance in progress, shown until its line comes
  let status = ""; // shown as the draft while the model loads
  let lastDraftAt = -Infinity;
  let carry = Buffer.alloc(0);
  const stats = { requests: 0, segments: 0, audioMs: 0, latencyMs: [], computeMs: [] };

  const emit = (event) => emitter.emit("event", event);
  const setDraft = (text) => {
    if (text === draftShown) return;
    draftShown = text;
    emit({ type: "draft", text });
  };
  // The draft line: the model's status while it loads, else the words heard so far, else "…"
  // while something is still on its way.
  const idleDraft = () => setDraft(status || words || (segmenter.speaking || queue.length || busy ? "…" : ""));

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

  async function run(pcm) {
    stats.requests++;
    const started = now();
    const { text } = await backend.transcribe(pcm, language, { transcript_mode: s.transcriptMode });
    stats.computeMs.push(now() - started);
    return tidyText(text);
  }

  async function pump() {
    if (busy || !ready) return;
    busy = true;
    while (queue.length && !fatal) {
      // Behind (a slow Mac, a long draft)? Transcribe what's waiting as one clip, up to 30 s.
      const batch = [queue.shift()];
      while (queue.length && queue[0].endMs - batch[0].startMs <= 30_000) batch.push(queue.shift());
      const first = batch[0];
      const last = batch.at(-1);
      const pcm = batch.length === 1 ? first.pcm : concat(batch.map((b) => b.pcm));
      try {
        const text = await run(pcm);
        stats.latencyMs.push(now() - last.closedAt);
        words = "";
        // The line's times are when it was said, without the audio around it the model heard.
        if (text) emit({ type: "final", text, startMs: first.speechStartMs ?? first.startMs, endMs: last.speechEndMs ?? last.endMs });
      } catch (err) {
        if (fatal) break;
        words = "";
        emit({ type: "final", text: `[couldn't transcribe this part: ${err.message}]`, startMs: first.speechStartMs ?? first.startMs, endMs: last.speechEndMs ?? last.endMs, failed: true });
      }
    }
    busy = false;
    settle();
  }

  function settle() {
    idleDraft();
    if ((!queue.length || fatal) && !busy && ended && drained) drained();
  }

  async function interim() {
    if (!s.draftEveryMs || !ready || busy || queue.length || fatal) return;
    if (now() - lastDraftAt < s.draftEveryMs) return;
    const part = segmenter.partial();
    if (!part || part.endMs - part.startMs < 600) return;
    lastDraftAt = now();
    busy = true;
    try {
      const text = await run(part.pcm);
      // Only while that utterance is still open: once it ends, its line replaces the draft.
      if (segmenter.speaking && !queue.length && text) {
        words = text;
        setDraft(text);
      }
    } catch {
      // drafts are optional
    }
    busy = false;
    if (queue.length) pump();
    else settle();
  }

  function enqueue(segments) {
    for (const seg of segments) {
      seg.closedAt = now();
      stats.segments++;
      stats.audioMs += seg.endMs - seg.startMs;
      queue.push(seg);
    }
    if (segments.length) pump();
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
      enqueue(segmenter.push(samples));
      idleDraft();
      interim();
    },
    end() {
      if (!ended) {
        ended = true;
        enqueue(segmenter.flush());
      }
      if ((!queue.length || fatal) && !busy) {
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
