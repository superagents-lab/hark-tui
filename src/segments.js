// Segments: the unit everything after transcription works on. Notes, questions and
// translations are about "segment 7", not "the last five minutes".
//
// Segments are computed from the transcript lines, not stored. Whether a line starts a
// new segment depends only on the lines before it, so while a recording grows, earlier
// segments never change, and old sessions get segments too.
//
// A new segment starts at a line when, measured from the segment's first line:
//   - the speaker paused (pauseMs) and the segment is at least minMs long, or
//   - the segment is already softMaxMs long and the line before ended a sentence, or
//   - the segment is already hardMaxMs long, sentence or not, or
//   - there was a long silence or a break in recording (breakMs), whatever the length.
//
// Sessions keep the rules they were recorded with (meta.segmentation), since notes and answers
// are attached to segments by number: see rulesFor.

export const SEGMENT_RULES = { minMs: 60_000, pauseMs: 1_500, softMaxMs: 120_000, hardMaxMs: 180_000, sentences: true, breakMs: 30_000 };

/** The rules of sessions recorded before meta.segmentation: past softMaxMs, cut at the next line. */
export const LEGACY_SEGMENT_RULES = { minMs: 60_000, pauseMs: 1_500, softMaxMs: 120_000, hardMaxMs: 120_000, sentences: false, breakMs: 30_000 };

/** The version of SEGMENT_RULES, written into each new session's meta. */
export const SEGMENTATION = 2;

/** The rules a session's segments follow: those of its version, the legacy ones without one. */
export function rulesFor(meta) {
  return (meta?.segmentation ?? 1) >= 2 ? SEGMENT_RULES : LEGACY_SEGMENT_RULES;
}

// A line that ends a sentence: a full stop, question or exclamation mark (or an ellipsis), maybe
// followed by a closing quote or bracket.
const SENTENCE_END = /[.?!。？！…][\s"'”’)）\]」』]*$/;

/** True if the line's text ends a sentence. */
export function endsSentence(line) {
  return SENTENCE_END.test(String(line?.text || "").trim());
}

function lineTimes(line) {
  const start = Date.parse(line.at);
  const spoken = Math.max(0, (line.endMs ?? line.startMs ?? 0) - (line.startMs ?? 0));
  return [start, start + spoken];
}

/** [{ id, startN, endN, startAt, endAt, lines }] in order; ids start at 1. */
export function segmentLines(lines, rules = SEGMENT_RULES) {
  const segments = [];
  let current = null;
  let prevEnd = null;
  let prev = null;
  for (const line of lines) {
    const [start, end] = lineTimes(line);
    if (current) {
      const length = start - current.startAt;
      const gap = start - prevEnd;
      const atSentence = !rules.sentences || endsSentence(prev);
      if (gap >= rules.breakMs || length >= rules.hardMaxMs || (length >= rules.softMaxMs && atSentence) || (length >= rules.minMs && gap >= rules.pauseMs)) {
        segments.push(current);
        current = null;
      }
    }
    if (!current) current = { id: segments.length + 1, startN: line.n, endN: line.n, startAt: start, endAt: end, lines: [] };
    current.lines.push(line);
    current.endN = line.n;
    current.endAt = Math.max(current.endAt, end);
    prevEnd = end;
    prev = line;
  }
  if (current) segments.push(current);
  return segments;
}

/**
 * A segment is finished when another one has started after it, when nothing is
 * recording into the session, or after a silence long enough that the next words
 * would start a new segment anyway.
 */
export function isClosed(segment, segments, { live = false, now = Date.now(), rules = SEGMENT_RULES } = {}) {
  if (segment !== segments.at(-1)) return true;
  if (!live) return true;
  return now - segment.endAt >= rules.breakMs;
}

export function findSegment(segments, id) {
  return segments.find((s) => s.id === Number(id)) || null;
}

/** What the CLI prints with --json: no line bodies. */
export function segmentInfo(segment, segments, options) {
  return {
    id: segment.id,
    from: segment.startN,
    to: segment.endN,
    lines: segment.lines.length,
    startAt: new Date(segment.startAt).toISOString(),
    endAt: new Date(segment.endAt).toISOString(),
    closed: isClosed(segment, segments, options),
  };
}
