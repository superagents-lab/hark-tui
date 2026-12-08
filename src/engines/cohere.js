// Cohere Transcribe as a hark engine, run on this Mac (see local.js). The model has no
// streaming mode: it takes a whole clip and returns its text. So hark-capture streams raw audio,
// the Segmenter cuts it at pauses, and each utterance is transcribed when it ends, as a line of
// its own. While someone is still talking, the utterance so far is transcribed again every
// `draftEveryMs` for the draft, as Apple's recognizer shows words as they come.
//
// Lines are short (half last under 3.5 s), and the model hears only the line. So once lines add
// up to `reviseWindowMs` of speech, their audio is transcribed again as one clip, and each line
// gets its part of that text: with the words around it to go on, the model mishears less
// (on hark's test recordings, 13.1% of words wrong → 11.2%). A group of one line is left as is.
import { EventEmitter } from "node:events";
import { changedRanges, keepEdges, splitByLines } from "../align.js";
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
    // Transcribe lines again in groups of this much audio, for the words around them (0: don't).
    reviseWindowMs: Number(env.HARK_COHERE_REVISE_MS ?? c.reviseWindowMs ?? 30_000),
    // A group also ends after this much quiet, so the last lines don't wait for more speech.
    reviseQuietMs: Number(c.reviseQuietMs ?? 2_000),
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

// A second pass whose text repeats a few characters this often has looped, as models do on
// noise: its lines keep their first text.
const LOOP = /(.{1,4})\1{7,}/u;

// How much audio to keep for second passes: a group can start this far back from the newest
// audio (a long line, waiting for the model behind others).
const KEEP_MS = 90_000;

/**
 * Turns raw audio into hark events. `backend.transcribe(pcm, language, options)` resolves to
 * { text, stop } (one clip at a time); `backend.ready` resolves once the model is loaded, and
 * utterances wait until then. Call push(Buffer) with s16le 16 kHz mono audio and end() when it
 * stops; end() resolves once every utterance has its line and every line its second pass.
 *
 * Events: "draft" { text }; "final" { id, text, startMs, endMs, revising } for each line, where
 * `revising` says a second pass may still change it; "revise" { lines: [{ id, text }], settled }
 * when a second pass is done: the new text of the lines it changed, and the ids of every line it
 * covered, which won't change again; "error".
 */
export function createCohereTranscriber({ locale, settings, backend, now = () => Date.now() } = {}) {
  const emitter = new EventEmitter();
  const s = settings;
  const language = cohereLanguage(locale, s.language);
  const segmenter = new Segmenter(s.segmenter);
  const queue = []; // utterances waiting for their line, oldest first
  const revisions = []; // groups of lines waiting for their second pass, oldest first
  let group = null; // the lines of the group still filling up: { startMs, endMs, lines }
  let nextId = 1;
  let heardMs = 0; // audio received so far
  // The audio of the last minute or so, as it came: a group is transcribed from it, pauses and
  // all, rather than from its lines' clips put end to end. { startMs, pcm } pieces, oldest first.
  const recent = [];
  let busy = false;
  let transcribing = false; // a line is being transcribed: the open group may still grow
  let fatal = null;
  let ended = false;
  let ready = false;
  let drained = null;
  let draftShown = "";
  let words = ""; // the last draft of the utterance in progress, shown until its line comes
  let status = ""; // shown as the draft while the model loads
  let lastDraftAt = -Infinity;
  let carry = Buffer.alloc(0);
  const stats = { requests: 0, segments: 0, audioMs: 0, latencyMs: [], computeMs: [], revised: 0, kept: 0 };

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

  async function run(pcm, { full = false } = {}) {
    stats.requests++;
    const started = now();
    const out = await backend.transcribe(pcm, language, { transcript_mode: s.transcriptMode });
    stats.computeMs.push(now() - started);
    return full ? { text: tidyText(out.text), raw: String(out.text || ""), stop: out.stop } : tidyText(out.text);
  }

  // ---- Second pass ----

  /** A line is out: add it to the open group, closing that first if the line won't fit in it. */
  function addLine(line) {
    if (!s.reviseWindowMs) return;
    if (group && line.endMs - group.startMs > s.reviseWindowMs) closeGroup();
    group ??= { startMs: line.startMs, endMs: line.endMs, lines: [] };
    group.lines.push(line);
    group.endMs = line.endMs;
  }

  function closeGroup() {
    if (!group) return;
    revisions.push(group);
    group = null;
  }

  /** Quiet for a while, with nothing on its way to join the open group: close it. */
  function closeIfQuiet() {
    if (!group || segmenter.speaking || queue.length || transcribing) return;
    if (ended || heardMs - group.endMs >= s.reviseQuietMs) {
      closeGroup();
      pump();
    }
  }

  async function revise(g) {
    const ids = g.lines.map((l) => l.id);
    const changed = [];
    if (g.lines.length > 1) {
      try {
        const out = await run(audioBetween(g.startMs, g.endMs), { full: true });
        const looped = LOOP.test(out.raw.replace(/[\s,，。.]/g, ""));
        const parts = out.stop && out.stop !== "complete" ? null : looped ? null : splitByLines(g.lines.map((l) => l.text), out.text);
        if (parts) {
          // Only changed words count: a line keeps its own first and last marks, and a pass that
          // only moved punctuation or case leaves it as it was.
          parts.forEach((part, i) => {
            const text = keepEdges(g.lines[i].text, part);
            if (changedRanges(g.lines[i].text, text).length) changed.push({ id: ids[i], text });
          });
          stats.revised++;
        } else stats.kept++;
      } catch {
        stats.kept++; // the lines keep their first text
      }
    }
    emit({ type: "revise", lines: changed, settled: ids });
  }

  /** Keep audio heard since `KEEP_MS` ago, or since the oldest group still to transcribe again. */
  function keepAudio(samples) {
    if (!s.reviseWindowMs) return;
    recent.push({ startMs: heardMs, pcm: samples });
    const from = Math.min(heardMs - KEEP_MS, revisions[0]?.startMs ?? Infinity, group?.startMs ?? Infinity);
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

  async function pump() {
    if (busy || !ready) return;
    busy = true;
    while ((queue.length || revisions.length) && !fatal) {
      // Lines first: they're what's on screen. Second passes when there are none to do.
      if (!queue.length) {
        await revise(revisions.shift());
        continue;
      }
      // Behind (a slow Mac, a long draft)? Transcribe what's waiting as one clip, up to 30 s.
      const batch = [queue.shift()];
      while (queue.length && queue[0].endMs - batch[0].startMs <= 30_000) batch.push(queue.shift());
      const first = batch[0];
      const last = batch.at(-1);
      const pcm = batch.length === 1 ? first.pcm : concat(batch.map((b) => b.pcm));
      // The line's times are when it was said, without the audio around it the model heard.
      const times = { startMs: first.speechStartMs ?? first.startMs, endMs: last.speechEndMs ?? last.endMs };
      transcribing = true;
      try {
        const text = await run(pcm);
        stats.latencyMs.push(now() - last.closedAt);
        words = "";
        if (text) {
          const id = nextId++;
          addLine({ id, text, startMs: first.startMs, endMs: last.endMs });
          emit({ type: "final", id, text, ...times, revising: Boolean(s.reviseWindowMs) });
        }
      } catch (err) {
        if (fatal) break;
        words = "";
        // A line that failed isn't transcribed again, and a group doesn't reach over it.
        closeGroup();
        emit({ type: "final", id: nextId++, text: `[couldn't transcribe this part: ${err.message}]`, ...times, failed: true, revising: false });
      }
      transcribing = false;
      if (!queue.length) closeIfQuietNow();
    }
    busy = false;
    settle();
  }

  // Inside pump: close the group if that's due, to do its second pass in this same run.
  function closeIfQuietNow() {
    if (!group || segmenter.speaking) return;
    if (ended || heardMs - group.endMs >= s.reviseQuietMs) closeGroup();
  }

  function settle() {
    idleDraft();
    const idle = (!queue.length && !revisions.length && !group) || fatal;
    if (idle && !busy && ended && drained) drained();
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
    if (queue.length || revisions.length) pump();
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
      keepAudio(samples);
      heardMs += (samples.length * 1000) / SAMPLE_RATE;
      enqueue(segmenter.push(samples));
      closeIfQuiet();
      idleDraft();
      interim();
    },
    end() {
      if (!ended) {
        ended = true;
        enqueue(segmenter.flush());
        closeIfQuiet();
      }
      if (((!queue.length && !revisions.length && !group) || fatal) && !busy) {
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
