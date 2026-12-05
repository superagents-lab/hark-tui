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
hark                          # your recordings: open, continue, rename, delete, or press n
hark start                    # start recording this Mac's audio right away
hark start --locale en-US     # the language spoken in the meeting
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
| `q` | quit |

In a recording:

| Key | |
|---|---|
| `space` | pause / resume (while recording) |
| `x` | stop recording (while recording) |
| `c` `e` `d` | continue, rename, delete (when stopped) |
| `s` | ask your agent for a summary |
| `t` | ask for a translation of the last few minutes |
| `a` | ask a question about the meeting |
| `i` | ask for the action items |
| `p` | choose which pane is your agent (Rex) |
| `tab` | switch between transcript and agent panel |
| `↑` `↓` `j` `k` `PgUp` `PgDn` | scroll (`G` jumps back to live) |
| `esc` | back to the list (a recording keeps going) |
| `q` | quit (stops the recording first) |

Lines are saved as they're transcribed; when a recording stops, hark also writes it out as
Markdown.

## How hark talks to your agent

hark never calls a model, and never starts an agent of its own. When you press `s`, `t`, `a` or
`i`, the request goes to the agent you're already working with:

1. **Inside [Rex](https://www.superlogical.com/rex)**: hark types a one-line request into your
   agent's pane. The request tells the agent how to read the transcript and how to post the result
   back. The first time, hark asks which pane is your agent.
2. **Anywhere else**: hark copies the request to the clipboard for you to paste into your agent.

## Everything in hark is a command too

Whatever you can do in hark's screen, an agent can do from the command line, without being asked
and without hark's screen in front of it:

```sh
hark status --json                  # is hark open, is it recording, which session
hark sessions --json                # every recording
hark show <id> [--json]             # a session's details, agent posts and transcript
hark transcript --since 10m         # the last ten minutes (of the live session, by default)
hark transcript --follow            # keep printing new lines
hark post --section summary --from claude < summary.md   # shows up in hark's Agent panel

hark record [--locale en-US] [--mic] [--title …]   # have the open hark start recording
hark continue <id>                  # record more into an earlier session
hark pause | resume | stop
hark rename <id> "Weekly sync"
hark delete <id>                    # moves it to ~/.hark/trash
```

Reading and changing sessions works on the files, whether or not hark is open. Recording runs in
hark's screen, so `record`, `continue`, `pause`, `resume` and `stop` go to the open hark over a local
socket. If hark isn't open, an agent in Rex can open it beside itself: `rex split -- hark start`.

Post sections are `summary`, `answer`, `translation`, `action-items` and `note`.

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
  "agent": { "block": "", "submit": true }
}
```

- `locale`: the language spoken in meetings. Without it, hark uses your last recording's language,
  then the system language. `hark locales` lists what this Mac supports.
- `replyLanguage`, `translateTo`: what your agent should answer and translate in. Both default to
  your system language.
- `agent.block`: the Rex pane to send requests to, instead of asking.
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
node bin/hark.js start --file some-recording.m4a --realtime
```

`hark-capture` can also be used on its own: `native/hark-capture listen --locale en-US` prints JSON
lines (`draft`, `final`, `level`, `status`, `error`). See `swift/Sources/hark-capture/HarkCapture.swift`.

## License

MIT
