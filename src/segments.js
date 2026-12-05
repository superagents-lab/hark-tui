// Segments: the unit everything after transcription works on. Notes, questions and
// translations are about "segment 7", not "the last five minutes".
//
// Segments are computed from the transcript lines, not stored. Whether a line starts a
// new segment depends only on the lines before it, so while a recording grows, earlier
// segments never change, and old sessions get segments too.
//
// A new segment starts at a line when, measured from the segment's first line:
//   - the speaker paused (pauseMs) and the segment is at least minMs long, or
//   - the segment is already softMaxMs long (cut at the next sentence), or
//   - there was a long silence or a break in recording (breakMs), whatever the length.

export const SEGMENT_RULES = { minMs: 60_000, pauseMs: 1_500, softMaxMs: 120_000, breakMs: 30_000 };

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
  for (const line of lines) {
    const [start, end] = lineTimes(line);
    if (current) {
      const length = start - current.startAt;
      const gap = start - prevEnd;
      if (gap >= rules.breakMs || length >= rules.softMaxMs || (length >= rules.minMs && gap >= rules.pauseMs)) {
        segments.push(current);
        current = null;
      }
    }
    if (!current) current = { id: segments.length + 1, startN: line.n, endN: line.n, startAt: start, endAt: end, lines: [] };
    current.lines.push(line);
    current.endN = line.n;
    current.endAt = Math.max(current.endAt, end);
    prevEnd = end;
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
