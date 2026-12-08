// Cohere Transcribe as a hark engine. Cohere's API (and the open-weight model behind it)
// transcribes whole clips only, so this is "pseudo-live": hark-capture streams raw audio,
// the Segmenter cuts it at pauses, and each utterance is sent as one request. Lines appear
// a pause plus one round trip after they're spoken, instead of word by word.
//
// Works with any server that speaks the same multipart API (Cohere's, or an
// OpenAI-compatible /v1/audio/transcriptions such as vLLM serving the open weights).
import { EventEmitter } from "node:events";
import { Segmenter, SAMPLE_RATE, wavFile } from "./segmenter.js";

export const COHERE_URL = "https://api.cohere.com/v2/audio/transcriptions";
export const COHERE_MODEL = "cohere-transcribe-2.0";
/** The languages Cohere Transcribe 2 knows, as the locales hark offers for them. */
export const COHERE_LOCALES = ["ar-SA", "de-DE", "el-GR", "en-US", "es-ES", "fr-FR", "it-IT", "ja-JP", "ko-KR", "nl-NL", "pl-PL", "pt-BR", "vi-VN", "zh-CN"];
const LANGS = new Set(COHERE_LOCALES.map((tag) => tag.split("-")[0]));

/**
 * The settings for the engine, from config.cohere and the environment. `model` is the one the
 * recording picked (2.0 or Nano); HARK_COHERE_MODEL and cohere.model override it, for servers
 * that name the models differently.
 */
export function cohereSettings(config = {}, env = process.env, { model = "" } = {}) {
  const c = config.cohere || {};
  return {
    url: env.HARK_COHERE_URL || c.url || COHERE_URL,
    model: env.HARK_COHERE_MODEL || c.model || model || COHERE_MODEL,
    apiKey: env.COHERE_API_KEY || env.CO_API_KEY || c.apiKey || "",
    language: env.HARK_COHERE_LANGUAGE || c.language || "",
    // Trial keys allow 20 requests a minute (and 1,000 a month).
    requestsPerMinute: Number(env.HARK_COHERE_RPM || c.requestsPerMinute || 20),
    // Re-send the open utterance this often for interim text (0: off; costs requests).
    draftEveryMs: Number(env.HARK_COHERE_DRAFT_MS || c.draftEveryMs || 0),
    segmenter: c.segmenter || {},
  };
}

/** The language field for a locale: "zh-CN" → "zh"; one Cohere doesn't know → "auto". */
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

export class HttpError extends Error {
  constructor(status, body, retryAfterMs) {
    let detail = body;
    try {
      const json = JSON.parse(body);
      detail = json.message || json.error?.message || json.detail || body;
    } catch {
      // not JSON
    }
    super(`HTTP ${status}${detail ? `: ${String(detail).slice(0, 200)}` : ""}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** One request: a WAV in, text out. */
export async function transcribeClip(wav, { url, apiKey, model, language, fetchImpl = fetch, signal } = {}) {
  const form = new FormData();
  form.append("model", model);
  form.append("language", language);
  form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const res = await fetchImpl(url, { method: "POST", headers, body: form, signal });
  if (!res.ok) {
    const retry = Number(res.headers?.get?.("retry-after"));
    throw new HttpError(res.status, await res.text().catch(() => ""), Number.isFinite(retry) && retry > 0 ? retry * 1000 : null);
  }
  const json = await res.json();
  return tidyText(json.text);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Turns raw audio into hark events. Call push(Buffer) with s16le 16 kHz mono audio,
 * end() when it stops; "event" gets draft/final/error events, and end() resolves once
 * every utterance has its text.
 */
export function createCohereTranscriber({ locale, settings, fetchImpl = fetch, now = () => Date.now(), sleepImpl = sleep } = {}) {
  const emitter = new EventEmitter();
  const s = settings;
  const language = cohereLanguage(locale, s.language);
  const segmenter = new Segmenter(s.segmenter);
  const queue = []; // utterances waiting for a request, oldest first
  const minGapMs = s.requestsPerMinute > 0 ? 60_000 / s.requestsPerMinute : 0;
  let lastRequestAt = -Infinity;
  let busy = false;
  let fatal = null;
  let ended = false;
  let drained = null;
  let draftShown = "";
  let lastDraftAt = 0;
  let carry = Buffer.alloc(0);
  const stats = { requests: 0, segments: 0, audioMs: 0, latencyMs: [] };
  const controller = new AbortController();

  const emit = (event) => emitter.emit("event", event);
  const setDraft = (text) => {
    if (text === draftShown) return;
    draftShown = text;
    emit({ type: "draft", text });
  };
  const idleDraft = () => setDraft(segmenter.speaking || queue.length || busy ? "…" : "");

  async function request(wav) {
    for (let attempt = 0; ; attempt++) {
      const wait = lastRequestAt + minGapMs - now();
      if (wait > 0) await sleepImpl(wait);
      lastRequestAt = now();
      stats.requests++;
      try {
        return await transcribeClip(wav, { url: s.url, apiKey: s.apiKey, model: s.model, language, fetchImpl, signal: controller.signal });
      } catch (err) {
        const status = err.status || 0;
        if (status === 401 || status === 403) throw Object.assign(err, { fatal: true });
        const retriable = status === 0 || status === 429 || status >= 500;
        if (!retriable || attempt >= 3 || controller.signal.aborted) throw err;
        await sleepImpl(err.retryAfterMs ?? 1000 * 2 ** attempt);
      }
    }
  }

  async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length && !fatal) {
      // Behind (rate limit, slow network)? Send what's waiting as one clip, up to 30 s.
      let batch = [queue.shift()];
      while (queue.length && queue[0].endMs - batch[0].startMs <= 30_000) batch.push(queue.shift());
      const first = batch[0];
      const last = batch.at(-1);
      const pcm = batch.length === 1 ? first.pcm : concat(batch.map((b) => b.pcm));
      try {
        const text = await request(wavFile(pcm));
        stats.latencyMs.push(now() - last.closedAt);
        if (text) emit({ type: "final", text, startMs: first.startMs, endMs: last.endMs });
      } catch (err) {
        if (err.fatal) {
          fatal = err;
          emit({ type: "error", code: "cohere_auth", message: `Cohere rejected the API key (${err.message}). Set COHERE_API_KEY.` });
          break;
        }
        if (controller.signal.aborted) break;
        emit({ type: "final", text: `[couldn't transcribe this part: ${err.message}]`, startMs: first.startMs, endMs: last.endMs, failed: true });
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
    if (!s.draftEveryMs || busy || queue.length || fatal) return;
    if (now() - lastDraftAt < s.draftEveryMs) return;
    const part = segmenter.partial();
    if (!part || part.endMs - part.startMs < 1000) return;
    lastDraftAt = now();
    busy = true;
    try {
      const text = await request(wavFile(part.pcm));
      if (segmenter.speaking && text) setDraft(text);
    } catch {
      // interim text is optional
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
    abort() {
      queue.length = 0;
      controller.abort();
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
