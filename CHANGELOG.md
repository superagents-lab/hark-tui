# Changelog

## Unreleased

- TinyASR joins Apple, Cohere and Cohere Nano as a speech model: `--engine tinyasr`, or pick
  TinyASR in the New recording dialog. It's a quantized Zipformer with one language pack per
  language (31–38 MB, fetched by the dialog or `hark tinyasr install`, pinned by SHA-256), about 100 MB of memory and
  ~110× real time. It streams on its own — the model commits words as it settles them and drafts
  the rest, so the draft line and the transcript come from it, with each word's time — rather than
  re-transcribing a clip the way Cohere does. On hark's 300-clip set it is close to Apple
  (6.7% / 10.0% / 18.2% against 7.3% / 9.6% / 20.8%; Cohere 2.0: 4.3 / 7.8 / 12.8), and it takes
  one language per recording.
- The helper it needs is built by `npm run build:tinyasr` (a Rust toolchain, one static library,
  no dependencies) and shipped as `native/hark-tinyasr`. `hark doctor` reports it and its model.
- What a speech model needs, the languages it offers, how long it drains after a recording stops,
  and what the header calls it are now the model's own answers (`FAMILIES` in `src/capture.js`)
  instead of `if (engine === "cohere")` in eight places, so the next model is a row, not a hunt.

## 0.2.1 (2026-12-12)

- hark runs on tui 0.5.0. The switch in the Notes dialog draws a track and knob (`━━●`).
- Summaries, notes and answers wrap Chinese and Japanese text between characters, so each line
  fills; Korean wraps at spaces, and Japanese keeps closing punctuation off a line's start.
- On SIGTERM, SIGHUP, SIGINT or SIGQUIT, hark gives the capture helper 1.5 s to finish its last
  words, then closes the recording with what it has, and exits with the signal's code (143 for
  SIGTERM). Quitting with `q` or `x` still waits for the helper as before.

## 0.2.0 (2026-12-10)

- Cohere and Cohere Nano make words final while someone is still talking: the words two passes
  in a row agree on are final, the rest are the draft. A line is a sentence (or, past 6 s, up to a
  comma), so a speaker who doesn't pause no longer gets a 20 s line, and a line comes 4–5 s after
  it is said instead of 7–8 s.
- The draft line shows its final words like the rest of the transcript, and only the words
  still to change dim, so you see a sentence settle as it is said.
- Each pass hears the 20 s before its words, so the model has the words around them to go on.
- The second pass is gone: a line is final when it appears and doesn't change later.
  `reviseWindowMs` and `HARK_COHERE_REVISE_MS` no longer do anything; `contextMs` (or
  `HARK_COHERE_CONTEXT_MS`) sets how much audio each pass hears before its words.

## 0.1.1 (2026-12-09)

- `--realtime` plays a file at the speed it was recorded, a tenth of a second at a time, as a
  microphone does. It used to fall a second or more behind over a few minutes.
- `hark start --continue <id> --file <path>` reads the file into that session. It used to record
  this Mac's audio instead.

## 0.1.0 (2026-12-09)

The first release.

### Transcripts

- Live transcripts of whatever your Mac plays (system audio, no virtual audio device), the
  microphone, or an audio file, shown as they're spoken.
- Three speech models, all on your Mac: Apple's on-device speech recognition (the default, nothing
  to install), and Cohere Transcribe 2 or Cohere Nano through speech.cpp, which hark installs from
  the New recording dialog or `hark speech install`.
- With Cohere, a second pass transcribes each group of lines again as one piece and corrects them
  in place, with the changed words lit up for a few seconds. Segments don't move when a line is
  revised.
- Fillers and repetitions are left out unless `transcriptMode` is `verbatim`.

### Recordings

- A list of your recordings: open, continue recording into one, rename, delete (to a trash folder).
- Each recording is split into segments of two to three minutes that end between sentences.
  `[` and `]` pick one; both panes jump to it.
- Files are plain JSONL and Markdown in `~/.hark`.

### Notes

- Automatic notes on each segment, and meeting notes when you stop, written in your language by an
  agent you pick in the Notes dialog: Claude Code, Codex or Pi, with its model and how hard it
  thinks (low by default). The agent runs headless, without tools. The meeting notes name the
  recording.
- The dialog opens the first time a recording is on screen, and with `m` after that.

### Your agents

- Everything in hark's screen is a command too: `hark transcript`, `show`, `segments`, `post`,
  `record`, `pause`, `stop`, and more, so the agent you already use can read a meeting and post
  its answer beside the transcript.
- `hark skill install` (or `?` in hark) gives Claude Code, Codex and Pi a skill, so they read your
  meetings with hark when you ask about one.
- `hark mcp` serves hark's screen over MCP.
- Rex integration: `hark rex install` adds hark to Rex's command palette.
