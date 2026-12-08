// Cuts a live 16 kHz mono 16-bit PCM stream into utterances at pauses, for speech
// recognizers that only take whole clips (Cohere Transcribe has no streaming mode).
//
// An energy detector with an adaptive noise floor: a frame is speech when it is well above
// the quietest recent audio. A segment opens after a short run of speech (with some audio
// from before it, so the first syllable isn't clipped), and closes after `endSilenceMs` of
// quiet. One that runs past `maxSegmentMs` is cut at its quietest moment near the end, so a
// speaker who never pauses still gets a line at least every 20 s.

export const SAMPLE_RATE = 16_000;
const FRAME_MS = 20;
const FRAME = (SAMPLE_RATE * FRAME_MS) / 1000;

export const SEGMENTER_DEFAULTS = {
  endSilenceMs: 500, // quiet that ends an utterance
  minSpeechMs: 200, // shorter blips are dropped
  // Force a cut past this. Long enough that a speaker who rarely pauses is seldom cut mid-sentence
  // (on hark's eval recordings, 20 s gave 14.3% errors where 12 s gave 15.4%), short enough that
  // re-transcribing the utterance for its draft stays quick (about 0.3 s at 20 s).
  maxSegmentMs: 20_000,
  preRollMs: 300, // audio kept from before speech starts
  tailMs: 200, // quiet kept after speech ends
  marginDb: 12, // how far above the noise floor speech must be
  minSpeechDb: -55, // never call quieter frames speech
};

function frameDb(samples, offset) {
  let sum = 0;
  for (let i = offset; i < offset + FRAME; i++) {
    const v = samples[i] / 32768;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / FRAME);
  return rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
}

export class Segmenter {
  constructor(options = {}) {
    this.o = { ...SEGMENTER_DEFAULTS, ...options };
    this.pending = new Int16Array(0); // samples not yet a whole frame
    this.frames = 0; // frames seen, for timestamps
    this.floor = -60;
    this.history = []; // recent frames before a segment opens: { pcm, db }
    this.segment = null; // { startFrame, chunks: [{ pcm, db }], speechFrames, silenceRun }
    this.speechRun = 0;
  }

  /** True while an utterance is open. */
  get speaking() {
    return Boolean(this.segment);
  }

  /** The open utterance so far (for interim results), or null. */
  partial() {
    if (!this.segment) return null;
    return this.#build(this.segment.startFrame, this.segment.chunks);
  }

  /** Feed samples (Int16Array). Returns the utterances this closed. */
  push(samples) {
    const out = [];
    let data = samples;
    if (this.pending.length) {
      data = new Int16Array(this.pending.length + samples.length);
      data.set(this.pending);
      data.set(samples, this.pending.length);
    }
    let offset = 0;
    for (; offset + FRAME <= data.length; offset += FRAME) {
      const pcm = data.slice(offset, offset + FRAME);
      const seg = this.#frame(pcm, frameDb(data, offset));
      if (seg) out.push(seg);
    }
    this.pending = data.slice(offset);
    return out;
  }

  /** End of input: close whatever is open. */
  flush() {
    const seg = this.segment;
    this.segment = null;
    if (!seg || seg.speechFrames * FRAME_MS < this.o.minSpeechMs) return [];
    return [this.#build(seg.startFrame, seg.chunks, seg)];
  }

  #frame(pcm, db) {
    const o = this.o;
    // The floor follows quiet audio down at once and creeps up slowly, so speech doesn't raise it.
    this.floor = db < this.floor ? db : this.floor + 0.01;
    const isSpeech = db > Math.max(this.floor + o.marginDb, o.minSpeechDb);
    const index = this.frames++;
    const item = { pcm, db };

    if (!this.segment) {
      this.history.push(item);
      const keep = Math.ceil(o.preRollMs / FRAME_MS) + 3;
      if (this.history.length > keep) this.history.shift();
      this.speechRun = isSpeech ? this.speechRun + 1 : 0;
      if (this.speechRun >= 3) {
        const chunks = this.history.slice();
        this.history = [];
        // Speech began with the run of speech frames that opened it.
        const firstSpeech = index - this.speechRun + 1;
        this.segment = { startFrame: index - chunks.length + 1, chunks, speechFrames: this.speechRun, silenceRun: 0, firstSpeech, lastSpeech: index };
        this.speechRun = 0;
      }
      return null;
    }

    const seg = this.segment;
    seg.chunks.push(item);
    if (isSpeech) {
      seg.speechFrames++;
      seg.silenceRun = 0;
      seg.lastSpeech = index;
    } else seg.silenceRun++;

    if (seg.silenceRun * FRAME_MS >= o.endSilenceMs) {
      this.segment = null;
      if (seg.speechFrames * FRAME_MS < o.minSpeechMs) return null;
      // Keep tailMs of the quiet, hand the rest back as pre-roll for the next one.
      const drop = Math.max(0, seg.silenceRun - Math.ceil(o.tailMs / FRAME_MS));
      const kept = seg.chunks.slice(0, seg.chunks.length - drop);
      this.history = seg.chunks.slice(seg.chunks.length - drop).slice(-Math.ceil(o.preRollMs / FRAME_MS));
      return this.#build(seg.startFrame, kept, seg);
    }

    if (seg.chunks.length * FRAME_MS >= o.maxSegmentMs) {
      // Cut at the quietest frame in the last 3 s, and carry on from there.
      const window = Math.min(seg.chunks.length - 1, Math.ceil(3000 / FRAME_MS));
      let cut = seg.chunks.length - 1;
      for (let i = seg.chunks.length - window; i < seg.chunks.length; i++) {
        if (seg.chunks[i].db < seg.chunks[cut].db) cut = i;
      }
      const head = seg.chunks.slice(0, cut + 1);
      const rest = seg.chunks.slice(cut + 1);
      const restStart = seg.startFrame + cut + 1;
      // Speech runs through the cut: the head's ends at it, the rest's starts there.
      this.segment = { startFrame: restStart, chunks: rest, speechFrames: rest.filter((c) => c.db > this.floor + o.marginDb).length, silenceRun: 0, firstSpeech: restStart, lastSpeech: Math.max(seg.lastSpeech, restStart) };
      return this.#build(seg.startFrame, head, { firstSpeech: seg.firstSpeech, lastSpeech: restStart - 1 });
    }
    return null;
  }

  /**
   * An utterance: its audio (`pcm`, from `startMs` to `endMs`, with the pre-roll and the tail the
   * recognizer hears), and when its speech began and ended (`speechStartMs`, `speechEndMs`), which
   * is when the line was said.
   */
  #build(startFrame, chunks, { firstSpeech = startFrame, lastSpeech = startFrame + chunks.length - 1 } = {}) {
    const pcm = new Int16Array(chunks.length * FRAME);
    chunks.forEach((c, i) => pcm.set(c.pcm, i * FRAME));
    const endFrame = startFrame + chunks.length;
    const speechStart = Math.min(Math.max(firstSpeech, startFrame), endFrame - 1);
    const speechEnd = Math.min(Math.max(lastSpeech + 1, speechStart + 1), endFrame);
    return { startMs: startFrame * FRAME_MS, endMs: endFrame * FRAME_MS, speechStartMs: speechStart * FRAME_MS, speechEndMs: speechEnd * FRAME_MS, pcm };
  }
}

/** A 16-bit mono WAV file around the samples. */
export function wavFile(pcm, sampleRate = SAMPLE_RATE) {
  const bytes = pcm.length * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, bytes).copy(buf, 44);
  return buf;
}
