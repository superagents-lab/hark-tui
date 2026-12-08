// Lining up two versions of the same speech: hark's lines as first transcribed, and the text of a
// second pass over their audio together. Pure functions, no I/O.
//
// Text is compared word by word: a run of letters or digits is one word, and each Chinese or
// Japanese character is a word of its own. Case, width and punctuation don't count.

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const LETTER = `(?:(?![${CJK}])[\\p{L}\\p{N}])`;
const WORD = new RegExp(`[${CJK}]|${LETTER}+(?:['’]${LETTER}+)*`, "gu");

/** The words of a text: { key, start, end }, where key is what's compared. */
export function words(text) {
  const out = [];
  for (const m of String(text || "").matchAll(WORD)) {
    out.push({ key: m[0].normalize("NFKC").toLowerCase().replace(/’/g, "'"), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * The cheapest way to turn word list a into b (insert, delete, substitute; Levenshtein).
 * Returns { distance, pairs }: pairs[j] is the index in a that b[j] matches or replaces,
 * -1 when b[j] was inserted; same[j] says whether it matched exactly.
 */
export function alignWords(a, b) {
  const n = a.length;
  const m = b.length;
  const d = Array.from({ length: n + 1 }, (_, i) => {
    const row = new Uint32Array(m + 1);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sub = d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      d[i][j] = Math.min(sub, d[i - 1][j] + 1, d[i][j - 1] + 1);
    }
  }
  const pairs = new Array(m).fill(-1);
  const same = new Array(m).fill(false);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      pairs[j - 1] = i - 1;
      same[j - 1] = a[i - 1] === b[j - 1];
      i--;
      j--;
    } else if (d[i][j] === d[i - 1][j] + 1) i--;
    else j--;
  }
  return { distance: d[n][m], pairs, same };
}

/**
 * Split `text`, a second pass over several lines' audio, back into those lines: each word goes to
 * the line of the word it lines up with, and a word the second pass added goes with the word
 * before it. Returns one text per line, or null when the two don't line up well enough to say
 * where each line ends (more than `maxChange` of the words differ, or a line would be left
 * without words).
 */
export function splitByLines(lines, text, { maxChange = 0.5 } = {}) {
  const old = [];
  lines.forEach((line, i) => {
    for (const w of words(line)) old.push({ ...w, line: i });
  });
  const fresh = words(text);
  if (!old.length || !fresh.length) return null;
  const { distance, pairs } = alignWords(old.map((w) => w.key), fresh.map((w) => w.key));
  if (distance > maxChange * old.length) return null;
  // The line of each new word: the line of the word it lines up with, else of the one before it.
  const lineOf = [];
  for (let j = 0; j < fresh.length; j++) lineOf[j] = pairs[j] >= 0 ? old[pairs[j]].line : j ? lineOf[j - 1] : -1;
  const firstPaired = lineOf.find((l) => l >= 0) ?? 0;
  for (let j = 0; j < fresh.length && lineOf[j] < 0; j++) lineOf[j] = firstPaired;
  const out = [];
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const next = lineOf.findIndex((l) => l > i);
    const to = i === lines.length - 1 || next < 0 ? text.length : fresh[next].start;
    const part = text.slice(from, to).trim();
    if (!words(part).length && words(lines[i]).length) return null;
    out.push(part);
    from = to;
  }
  return out;
}

/**
 * Where `after` differs from `before`, as [start, end) ranges of `after`: the words that are new
 * or replaced, run together when only spaces or punctuation are between them. Punctuation and
 * case changes alone aren't differences.
 */
export function changedRanges(before, after) {
  const a = words(before);
  const b = words(after);
  const { same } = alignWords(a.map((w) => w.key), b.map((w) => w.key));
  const ranges = [];
  for (let j = 0; j < b.length; j++) {
    if (same[j]) continue;
    const last = ranges.at(-1);
    if (last && last.word === j - 1) {
      last.end = b[j].end;
      last.word = j;
    } else ranges.push({ start: b[j].start, end: b[j].end, word: j });
  }
  return ranges.map(({ start, end }) => [start, end]);
}

// Punctuation, closing quotes and spaces at the end of a line.
const TAIL = /[\s.,;:!?。，；：！？…、"'”’)）\]」』]*$/u;

/**
 * `after` with the edges of `before`: its last punctuation and its first word's case. A second
 * pass reads lines as one text, so it joins them ("term." → "term,", "As in" → "as in"); the
 * line keeps where it starts and ends a sentence, which segments are cut by.
 */
export function keepEdges(before, after) {
  let out = after.slice(0, after.length - after.match(TAIL)[0].length) + before.match(TAIL)[0];
  const a = words(before)[0];
  const b = words(out)[0];
  if (a && b && a.key === b.key) out = out.slice(0, b.start) + before.slice(a.start, a.end) + out.slice(b.end);
  return out.trim();
}
