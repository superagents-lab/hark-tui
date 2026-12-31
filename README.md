# hark

Live meeting transcripts in your terminal, on-device, for you and your agents.

hark listens to whatever your Mac is playing (a Zoom, Meet or Teams call, a video, a podcast) and
shows the transcript as it's spoken. Transcription runs on your Mac with Apple's on-device speech
recognition: no audio leaves the machine, and there is no model to download or manage.

Beyond the transcript, hark does two things with a meeting:

- **Automatic notes**: as the meeting goes, hark cuts the transcript into segments of two to three
  minutes. When a segment ends, an agent you choose (Claude Code, Codex or Pi) writes its
  notes in your language, beside the transcript. When you stop, it writes the meeting notes. For a
  meeting in another language, that's a translation and a summary in one.
- **Your agent, on its own terms**: anything else (a question, a translation, the action items) you
  ask the agent you already work with. It reads the meeting with `hark transcript`, live or after,
  answers you there, and can post its result back beside the transcript with `hark post`.

```
┌ hark ──────────────────────────────────────┬ your agent ─────────────────────┐
│ ● REC 12:04  en-US · system audio          │ > What did Dana promise?        │
│ 10:02:11 Revenue grew 12% last quarter.    │                                 │
│ 10:02:15 Churn went up to 4%.              │ ● Reading the meeting…          │
│ 10:02:19 Dana will send pricing by Friday. │   hark transcript --since 10m   │
│    …     Next topic is the terminal app    │                                 │
│ ──────────────── Notes ──────────────────  │ Dana will send the pricing doc  │
│ Segment 3  10:00–10:02                     │ by Friday.                      │
│ • Revenue +12%, churn up to 4%             │                                 │
│ • Dana: pricing doc by Friday              │                                 │
└────────────────────────────────────────────┴─────────────────────────────────┘
```

## Requirements

- macOS 26 or later, Apple silicon
- Node.js 24 or later

## Install

```sh
npm install -g hark-tui
hark doctor
```

The package includes a small native helper, `hark-capture`, that records system audio and runs the
speech recognizer. The first time you transcribe a language, macOS downloads its speech model
(a few hundred MB, shared by all apps).

## Use

```sh
hark                          # your recordings: open, continue, rename, delete, or press n
hark start                    # start recording this Mac's audio right away
hark start --locale zh-CN     # the language spoken in the meeting (default: the last one used)
hark start --mic              # the microphone instead (a conversation in the room)
hark start --file call.m4a    # transcribe a recording
hark start --continue <id>    # record more into an earlier session
```

The first time, macOS asks whether your terminal app may record system audio. Allow it in
**System Settings → Privacy & Security → Screen & System Audio Recording**. The permission belongs to
the terminal (Rex, Ghostty, iTerm…), so each terminal asks once.

In the recordings list:

| Key | |
|---|---|
| `n` | new recording (this Mac's audio or the microphone) |
| `enter` | open the selected recording |
| `c` | continue recording into it |
| `e` | rename it |
| `d` | delete it (it moves to `~/.hark/trash`) |
| `?` | all actions, in a menu |
| `q` | quit |

In a recording:

| Key | |
|---|---|
| `space` | pause / resume (while recording) |
| `x` | stop recording (while recording) |
| `c` `e` `d` | continue, rename, delete (when stopped) |
| `[` `]` | pick a segment (both panes jump to it; `esc` goes back to live) |
| `m` | automatic notes: choose how, and start them; or turn them off |
| `?` | all actions, in a menu |
| `tab` | switch between transcript and notes |
| `↑` `↓` `j` `k` `PgUp` `PgDn` | scroll (`G` jumps back to live) |
| `esc` | back to the list (a recording keeps going) |
| `q` | quit (stops the recording first) |

You don't have to remember the keys: everything in the footer is a button, `?` (or the `more`
button) lists every action for where you are, and you can click. Click a recording to select it and
again to open it; click a line or a segment's notes to pick that segment (again to go back to live);
dialogs have buttons. The wheel
scrolls the pane under the pointer. (To select text with the mouse, hold Option, or Shift in some
terminals.)

Lines are saved as they're transcribed; when a recording stops, hark also writes it out as
Markdown. Paused time doesn't count toward a recording's length.

## Segments

Everything after transcription is about segments: notes, and what agents post. Segments are
worked out from the transcript lines, so they never shift while a recording grows; `hark segments`
lists them. Measured from a segment's first line, hark starts a new one at a line when:

- the segment is a minute long or more, and there were 1.5 s or more between the line and the one
  before;
- the segment is two minutes long or more, and the line before ended a sentence (`.` `?` `!` `。`
  `？` `！` `…`);
- the segment is three minutes long, sentence or not, so it doesn't grow without end;
- there were 30 s or more without a line, whatever the length: a long silence, a pause, or a
  continued recording.

So most segments run two to three minutes, and end between sentences. A line's times are when its
words were said: with Cohere, without the bit of audio before and after it that the model hears,
so a pause between lines is the speaker's own.

Each recording keeps the rules it was recorded with (`segmentation` in its `meta.json`), since its
notes and answers are attached to segments by number. Recordings from before these rules keep the
older ones: a new segment at the first line past two minutes, sentence or not.

## Automatic notes

The first time a recording is on screen, hark asks how to write notes, in a dialog like New
recording's; after that, `m` opens it (or `?`, then Automatic notes):

- **Written by**: Claude Code, Codex or Pi, whichever are installed. hark runs it headless and
  without tools (Codex in a read-only sandbox, as it has no switch for none).
- **Model**: as the agent lists them (Codex and Pi say which they have; for Claude Code, `haiku`,
  `sonnet` and `opus`, each the newest of its kind, `haiku` by default), or **Other…** to type one.
- **Thinking**: how hard it thinks, as the agent names it (Claude Code's `--effort`, Pi's
  `--thinking`, and Codex's reasoning effort, which depends on the model). `low` by default: notes
  don't need more, and more makes each segment's notes slower.
- **Notes in**: the language to write them in; your system's by default. For a meeting in another
  language, that makes the notes a translation too.
- **Take notes in every recording**.

**Test** asks the agent for a one-word reply, so a missing sign-in shows up there, not on every
segment. **Start notes** keeps the settings and starts notes in this recording; **Cancel** leaves
them off. With notes on, `m` turns them off.

With notes on, for each finished segment hark runs the agent once: the
segment's transcript (with the notes on the segments before it, for context) on stdin, the
instructions as its last argument. What it prints becomes the segment's notes. Each of these runs is
small, so a long meeting doesn't make them slower. When the recording stops, one more run reads the
whole transcript, with the segments' notes as an outline, and writes the meeting notes; their first
heading becomes the recording's title, unless you named it.

Notes come a little after each segment ends: they're notes, not subtitles. A run takes a few seconds
with a small model (Claude Haiku about 8, Codex about 18). The agent gets no tools: it reads what
other people said, and nothing they say should be able to run anything.

## Asking your agent

hark runs no agent besides the one writing notes, and types nothing into other panes. To ask
about a meeting, ask the agent you work with, in your words: "what did we decide about pricing?",
"list the action items". It reads the meeting with hark's commands (below), answers you there,
where you can ask more, and can post its result beside the transcript with `hark post`.

For your agent to know about hark without being told, give it hark's skill:

```sh
hark skill install     # Claude Code, Codex and Pi, whichever are installed
hark skill status
hark skill remove
```

or, in hark, `?` and then **Teach your agents to use hark**. The skill goes in each agent's own
skills folder (`~/.claude/skills/hark`, `~/.codex/skills/hark`, `~/.pi/agent/skills/hark`). It tells
them when to read a meeting and how; it lets them do nothing they couldn't before, and they still
ask you before running a command, as they always do.

## Everything in hark is a command too

Whatever you can do in hark's screen, an agent can do from the command line, without being asked
and without hark's screen in front of it:

```sh
hark status --json                  # is hark open, is it recording, which session
hark sessions --json                # every recording
hark show <id> [--json]             # a session's details, notes, answers and transcript
hark segments                       # the segments, and which have notes
hark transcript --segment 7         # one segment (of the live session, by default)
hark transcript --since 10m         # or the last ten minutes
hark transcript --follow            # keep printing new lines
hark post --segment 7 --section answer --from claude < answer.md   # shows up under segment 7
hark notes on | off | status        # automatic notes in the open hark

hark record [--locale en-US] [--mic] [--title …]   # have the open hark start recording
hark continue <id>                  # record more into an earlier session
hark pause | resume | stop
hark rename <id> "Weekly sync"
hark delete <id>                    # moves it to ~/.hark/trash
```

Reading and changing sessions works on the files, whether or not hark is open. Recording runs in
hark's screen, so `record`, `continue`, `pause`, `resume` and `stop` go to the open hark over a local
socket. If hark isn't open, an agent in Rex can open it beside itself: `rex split -- hark start`.

Post sections are `recap` (one segment's notes), `summary`, `answer`, `translation`, `action-items`
and `note`. With `--segment`, a post shows under that segment.

## Files

Everything is plain files under `~/.hark` (set `HARK_HOME` to move it):

```
~/.hark/
  config.json
  hark.sock             while hark is open: how `hark record`, `stop`… reach it
  trash/                deleted sessions
  sessions/2026-12-05-1000/
    meta.json           title, language, and each recording run's start and end
    transcript.jsonl    one finalized line per row: { n, at, startMs, endMs, text }
    posts.jsonl         notes and answers: { n, at, from, section, title, text, segment }
    draft.json          the words still being recognized
    transcript.md       written when the session ends
```

## Configuration

`~/.hark/config.json`, all optional:

```json
{
  "locale": "en-US",
  "replyLanguage": "English",
  "notes": { "agent": "claude", "model": "haiku", "auto": false }
}
```

- `locale`: the language spoken in your first meeting, before you've picked one; English (`en-US`)
  without it. After that, a new recording listens for the language of the last one: pick another in
  the New recording dialog (`n`), or with `--locale`. `hark locales` lists what this Mac supports.
- `replyLanguage`, `notes`: automatic notes, as the Notes dialog (`m`) saves them: the language,
  `agent` (`claude`, `codex` or `pi`), `model` (`""` for the agent's default), `effort` and `auto` (notes in
  every recording; `asked` once hark has shown the dialog by itself). Without an `agent`, `notes.command` runs a command line of your own instead:
  the instructions as its last argument, the transcript on stdin.

## Speech models

Everything runs on your Mac. Pick the speech model in the New recording dialog (`n`); a new
recording uses the one picked last time, continuing one keeps its own, and the header names it.

| Model | Accuracy | Needs |
|---|---|---|
| Apple (default) | good on clear English; misses names, jargon and mixed languages | nothing: it's built into macOS |
| Cohere (Transcribe 2) | best, especially on Chinese and Chinese–English | [speech.cpp](https://github.com/nyosegawa/speech.cpp) (6.5 MB), a 2.3 GB download on first use |
| Cohere Nano (Transcribe 2 Nano) | between the two | speech.cpp, a 0.5 GB download |
| TinyASR | about Apple's; weaker than Cohere on Chinese and English, and only one language at a time | nothing to install, a 31–38 MB download per language (the dialog fetches it) |

The dialog lists a model's download size until it's on this Mac. Without speech.cpp, Start in the
dialog becomes **Install speech.cpp & Start**: it downloads speech.cpp's release for Apple silicon,
checks its SHA-256 against the one hark pins, unpacks it into `~/.hark/speech/`, then starts
recording. `hark speech install` does the same from the command line. Starting a Cohere recording
any other way without it (`hark start`, `hark record`) is refused rather than recorded without a
transcript.

[TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) is a quantized Zipformer: one
language pack per language, ~100 MB of memory, about 110× faster than real time, with punctuation
and word times. Its pack is fetched into `~/.hark/tinyasr/models` by the New recording dialog — Start becomes
**Download the model & Start** — or by `hark tinyasr install <locale>`, and its SHA-256 is checked
against the one hark pins (Apache-2.0). On
hark's own 300-clip set it lands close to Apple — 6.7% against Apple's 7.3% on FLEURS Chinese,
10.0% against 9.6% on meeting Chinese, 18.2% against 20.8% on Chinese that mixes English — where
Cohere 2.0 is at 4.3 / 7.8 / 12.8. It takes one language per recording and doesn't guess: a
meeting that mixes two languages is better served by Cohere.

[Cohere Transcribe 2](https://cohere.com/blog/transcribe-2) runs through
[speech.cpp](https://github.com/nyosegawa/speech.cpp), on the GPU with Metal, with 8-bit weights:
about 2.6 GB of memory for Cohere and 0.8 GB for Nano. The first time you record with a model,
speech.cpp downloads it into `~/Library/Caches/speech.cpp/models` and checks it (the transcript
shows its progress); hark records meanwhile and transcribes what it heard once the model is ready.
After that it loads in under a second, though the first start in a while can take about 5 s for
Cohere (hark records meanwhile, as above).

The model has no streaming mode, so while someone talks, hark transcribes what they've said since
the last final word again every second, with the 20 s before it for context. The words that two of
those in a row agree on are final; the words after them are the draft. The draft line shows its
final words like the rest of the transcript, and only the words still to change dim. A pause of
half a second makes every word heard final. Final words make lines, a sentence each; a sentence that runs past
6 s ends its line at a comma, and no line runs past 15 s. On an M-series Mac each pass takes
0.05–0.4 s, about 0.4 s of work per second of audio for Cohere and 0.2 s for Nano.

A word is final 1–2 s after it is said, and its line comes once the sentence is final: on a
38 s stretch of a meeting, a word was in a line 4.6 s after it was said at the median (7.5 s
before hark 0.2, which waited for a pause), and no line ran past 6.4 s.

The transcript leaves out fillers and repetitions ("um", "uh", "the, the", and their equivalents in other languages); set
`transcriptMode` to `verbatim` to keep every word as said.

From the command line, `hark start --engine cohere` (or `cohere-nano`, `apple`); `"engine"` in the
settings, or `HARK_ENGINE`, fixes it for every new recording.

```json
{
  "cohere": {
    "language": "",
    "draftEveryMs": 1000,
    "contextMs": 20000,
    "transcriptMode": "clean",
    "speech": "",
    "model": "",
    "segmenter": { "endSilenceMs": 500 }
  }
}
```

- `language`: the language to transcribe. Empty: from the recording's language (`zh-CN` → `zh`),
  `auto` for one Cohere doesn't list.
- `draftEveryMs`: how often hark transcribes again while someone talks, for the draft and the
  words that become final; 0 for lines only, each at a pause.
- `contextMs`: how much audio before the words being transcribed each pass also hears (or
  `HARK_COHERE_CONTEXT_MS`).
- `transcriptMode`: `clean` (the default) leaves out fillers and repetitions; `verbatim` keeps
  them (or `HARK_COHERE_TRANSCRIPT_MODE`).
- `segmenter`: `endSilenceMs` is the pause that makes every word heard final.
- `speech`: a `speech` program to run instead of the one hark installs (or `HARK_SPEECH`). It must
  speak speech.cpp's worker protocol 4 (speech.cpp 0.14).
- `model`: another speech.cpp model to run, such as `cohere-transcribe-2.0:q4_k` (see
  `speech models`), or a `.gguf` file.

## Rex

```sh
hark rex install
```

adds hark to Rex's command palette: **Hark: Open Beside This Pane** opens your recordings next to
the focused pane (run it from your agent's pane), **Hark: Record This Mac's Audio Beside This Pane**
and **Hark: Record Microphone Beside This Pane** start recording right away, and **Hark: Open in
New Tab** gives hark a tab of its own. `hark rex uninstall` removes it.

## Accuracy

Apple's recognizer is fast and light, but less accurate than large Whisper models, especially on
names and jargon. Your agent usually reads through that; for meetings full of proper nouns, expect
some misheard words.

## Develop

```sh
git clone https://github.com/superagents-lab/hark-tui.git
cd hark-tui
npm install
npm run build:native    # builds swift/ into native/hark-capture
npm test
node bin/hark.js start --file some-recording.m4a --realtime
```

hark's screen is built with [tui](https://github.com/vercel-labs/tui): it handles the terminal,
keys, paste, the mouse, Unicode widths and screen diffing, and its list, input, dialog and Markdown
components. `src/view.js` draws hark from its state; `src/ui.js` holds hark's own components (the
scrolling panes, the footer's clickable keys, dialog buttons) on tui's primitive contract; and
`src/tui.js` keeps the state. The tests drive the whole screen with tui's test app, keys and clicks
included, and record with a stand-in helper (`tests/fixtures/fake-capture.mjs`), so they run on
any machine.

`hark-capture` can also be used on its own: `native/hark-capture listen --locale en-US` prints JSON
lines (`draft`, `final`, `level`, `status`, `error`). See `swift/Sources/hark-capture/HarkCapture.swift`.

To release, set the version in `package.json`, add its section to `CHANGELOG.md`, commit, and push a
tag: `git tag v0.2.0 && git push origin main v0.2.0`. The Release workflow
(`.github/workflows/release.yml`) builds and tests on macOS, publishes to npm through trusted
publishing, and creates the GitHub release from the changelog.

## License

[MIT](LICENSE)
