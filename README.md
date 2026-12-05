# hark

Live meeting transcripts in your terminal, on-device, for you and your agents.

hark listens to whatever your Mac is playing (a Zoom, Meet or Teams call, a video, a podcast) and
shows the transcript as it's spoken. Transcription runs on your Mac with Apple's on-device speech
recognition: no audio leaves the machine, and there is no model to download or manage.

hark doesn't summarize or translate anything itself. That's what the agent in the next pane is for:
press `s`, `t` or `a`, and hark hands the request to your own Claude Code, Codex or other terminal
agent, which reads the transcript and posts its answer back into hark.

```
┌ hark ─────────────────────────────────────┬ your agent ─────────────────────┐
│ ● REC 12:04  en-US · system audio          │ > [hark] Summarize the meeting  │
│ 10:02:11 Revenue grew 12% last quarter.    │   so far…                       │
│ 10:02:15 Churn went up to 4%.              │                                 │
│ 10:02:19 Dana will send pricing by Friday. │ ● Reading the transcript…       │
│    …     Next topic is the terminal app    │   hark transcript --session …   │
│ ─────────────────────────────────────────  │ ● Posting the summary…          │
│ Summary · claude · 10:03                   │   hark post --section summary   │
│ • Revenue +12%, churn up to 4%             │                                 │
│ • Dana: pricing doc by Friday              │                                 │
└────────────────────────────────────────────┴─────────────────────────────────┘
```

## Requirements

- macOS 26 or later, Apple silicon
- Node.js 20 or later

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
hark                    # transcribe this Mac's audio, in your system language
hark --locale en-US     # the language spoken in the meeting
hark --mic              # transcribe the microphone instead (a conversation in the room)
hark --file call.m4a    # transcribe a recording
```

The first time, macOS asks whether your terminal app may record system audio. Allow it in
**System Settings → Privacy & Security → Screen & System Audio Recording**. The permission belongs to
the terminal (Rex, Ghostty, iTerm…), so each terminal asks once.

| Key | |
|---|---|
| `space` | pause / resume |
| `s` | ask your agent for a summary |
| `t` | ask for a translation of the last few minutes |
| `a` | ask a question about the meeting |
| `i` | ask for the action items |
| `p` | choose which pane is your agent (Rex) |
| `tab` | switch between transcript and agent panel |
| `↑` `↓` `j` `k` `PgUp` `PgDn` | scroll (`G` jumps back to live) |
| `q` | stop and quit |

When you quit, the transcript is saved as Markdown next to its raw lines.

## How hark talks to your agent

hark never calls a model. When you press `s`, `t`, `a` or `i`, it hands the request over in one of
three ways:

1. **Inside [Rex](https://www.superlogical.com/rex)**: hark types a one-line request into the pane
   beside it, where your agent runs. The request tells the agent how to read the transcript and how
   to post the result back. If the tab has several panes, hark asks which one once.
2. **An agent command**: set `agent.command` (below), and hark runs it with the transcript on stdin
   and shows what it prints. Use this for headless agents like `claude -p`.
3. **Anywhere else**: hark copies the request to the clipboard for you to paste into your agent.

Any agent can also use hark directly, without being asked:

```sh
hark transcript                     # the session being recorded (or the newest one)
hark transcript --since 10m         # just the last ten minutes
hark transcript --follow            # keep printing new lines
hark transcript --json              # one JSON object per line
hark post --section summary --from claude < summary.md   # shows up in hark's Agent panel
hark status --json
```

Sections are `summary`, `answer`, `translation`, `action-items` and `note`.

## Files

Everything is plain files under `~/.hark` (set `HARK_HOME` to move it):

```
~/.hark/
  config.json
  sessions/2026-12-05-1000/
    meta.json           title, language, start and end
    transcript.jsonl    one finalized line per row: { n, at, startMs, endMs, text }
    draft.json          the words still being recognized
    posts.jsonl         what agents posted
    transcript.md       written when the session ends
```

## Configuration

`~/.hark/config.json`, all optional:

```json
{
  "locale": "en-US",
  "replyLanguage": "Simplified Chinese",
  "translateTo": "Simplified Chinese",
  "translateMinutes": 5,
  "agent": { "command": "", "block": "", "submit": true }
}
```

- `locale`: the language spoken in meetings. `hark locales` lists what this Mac supports.
- `replyLanguage`, `translateTo`: what your agent should answer and translate in. Both default to
  your system language.
- `agent.command`: a headless agent to run instead of typing into a pane, e.g. `"claude -p"`.
- `agent.submit`: press Return after typing the request into the agent's pane.

## Rex

```sh
hark rex install
```

adds **Hark: Transcribe Beside This Pane** (and microphone and new-tab variants) to Rex's command
palette. Run it from your agent's pane, and hark opens next to it. `hark rex uninstall` removes it.

## Accuracy

Apple's recognizer is fast and light, but less accurate than large Whisper models, especially on
names and jargon. Your agent usually reads through that; for meetings full of proper nouns, expect
some misheard words.

## Develop

```sh
npm run build:native    # builds swift/ into native/hark-capture
npm test
node bin/hark.js --file some-recording.m4a --realtime
```

`hark-capture` can also be used on its own: `native/hark-capture listen --locale en-US` prints JSON
lines (`draft`, `final`, `level`, `status`, `error`). See `swift/Sources/hark-capture/HarkCapture.swift`.

## License

MIT
