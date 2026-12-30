# Call Transcription for Sangoma Phone

A plugin for the unofficial Sangoma Phone builds that have a **Plugins** page (☰ / tray / Sangoma Phone
menu → Plugins). It adds **Transcripts** to the app's navigation bar, under Chat: a live transcript of each call with both sides
labelled, and the transcripts of earlier calls, each with the length of the call. Speech-to-text is done
by a Whisper server you run yourself; no audio goes anywhere else.

During a call the app's own call bar (hold, transfer, merge, more, hang up, mute, volume) stays above the
transcript, so the call can be handled without leaving it. For a transfer the page steps aside to show the
app's dialer and comes back afterwards. This needs an app build with plugin API 3 (builds before it show
the transcript alone). The call bar is only there while the app's Talk tab is the current one; from Chat,
the app's floating call window does that job.

Transcribing records what both people say. Tell the people you talk to where the law or your company
requires it. The plugin is off until you switch it on, and Transcripts shows a red dot
while a call is being transcribed.

## Install

Put this folder into the app's plugins folder under the name `transcription`, then switch it on under
Plugins → Manage Plugins…

```sh
# Linux
git clone https://github.com/BocajBot/sangoma-phone-transcription "$HOME/.config/Sangoma Phone/plugins/transcription"
# Mac
git clone https://github.com/BocajBot/sangoma-phone-transcription "$HOME/Library/Application Support/Sangoma Phone/plugins/transcription"
```

To update: `git pull` in that folder, then switch the plugin off and on (or restart the app).

## Settings (Plugins → Manage Plugins…)

| Setting | Meaning |
| --- | --- |
| Use the speech-to-text server | On by default. Off: nothing is sent to it (its settings are kept, hidden). With the second server off too, calls are not transcribed and no audio leaves the computer; the Transcripts page says so |
| Speech-to-text server, Endpoint | Where the Whisper server listens, e.g. `http://192.168.1.20:8790` and `/transcribe` |
| How the server takes audio | A WAV file as the request body, or OpenAI style (`/v1/audio/transcriptions`) |
| Secret header name, Secret | Sent with every request if the server wants one (default header: `x-local-secret`) |
| Use a second server | Its own address, endpoint, style and secret. Utterances go there while the first server is away, or always when the first is switched off; the first is tried again every 30 seconds. The Transcripts page says when the second one is in use |
| How you answer the phone | E.g. `Agile, it's Jacob`. Said quickly while the call connects, a greeting is misheard nearly every time. The first thing you say on a call that rang here (within 6 seconds of answering) is sent with it, and the server writes your greeting when it fits the sound (see below). Blank: off |
| Show words while they are being said | On by default. The sentence in progress is sent to the server about once a second and its words so far show in the transcript, in italics, until the finished sentence replaces them when the speaker pauses. The last word or two can change as more is heard. More work for the server (see below). Off: a sentence shows once the speaker pauses |
| Keep test transcriptions | Off by default: what a test wrote (see below) is gone when the test is closed, and is never written to a file. On: tests stay in the list like calls, and are saved if transcripts are |
| Live text updates per second | 1 to 4, 4 by default: how often the sentence in progress is sent while someone speaks. Audio arrives four times a second, so that is the most. A server that needs longer to answer is asked as often as it answers; lower the number to give the server less work |
| Switch to Transcripts when a call starts | Off by default, so the call screen stays in front |
| Save transcripts on this computer | On: one JSON file per call in the folder you choose. Off: kept in memory until the app closes |
| Memory transcripts may use | Only when not saving: a share of this computer's memory, 85% at most. When it is full, the oldest conversations are dropped (the window says how many) |

## The Whisper server

Any server that answers a posted WAV with `{"text": "..."}` works. One is included, built for short
utterances arriving in a row (model kept loaded, greedy decoding):

```sh
uv run server/asr_server.py --host 0.0.0.0 --port 8790 --secret "$(openssl rand -hex 24)"
```

`--model large-v3-turbo` on a GPU is the default; on a machine without one try
`--model small.en --device cpu --compute-type int8`. `--host 0.0.0.0` serves your whole network:
always set `--secret` then, and give coworkers the address and the secret for their plugin settings.

### Your greeting

With "How you answer the phone" filled in, your first sentence on a call that rang here goes to a WAV-style
server with the header `x-expect: <greeting, URL-encoded>`, and to an OpenAI-style one as `prompt`.
A server that supports it should answer with the greeting only when it fits the sound: one way is to have
the model score the greeting against the audio and compare that with what it heard. A server without it
ignores the header.

### The Transcripts page

The page opens on what is happening now: the call in progress with its words as they are said, or, with
no call on, a note that it is ready for the next one. It never opens on an old call. In a transcript the
caller's words are set larger than your own, since theirs are the ones you read along with.

Earlier calls are in the list on the left. It shows the latest dozen, and more with "Show more", so the
whole past is never on the page at once. A call goes by the name its number is known under among all
your calls, so one you dialled is named like the calls that number made to you; without a name, by the
number. Names the phone company sends in capitals are written as names. Each call shows
when it was (day and time) and how long it lasted.

"Find a call" searches names, numbers and what was said. The button beside it chooses, and remembers:

- which calls show: all, today, the last 7 or 30 days;
- their order: newest, oldest, longest, by name;
- their grouping. By day: Today, Yesterday, Earlier this week, Last week, then by month. By caller: calls
  belong together by their number, however it is written (2565550142, +12565550142) and whatever name
  came with it; a caller with one call is listed as that call, one with several as a group. Or none.

A group's heading closes and opens it; with "Start with groups closed" ticked the groups start closed.

**Settings** at the foot of the list opens this plugin's settings in a panel over the app, so they can be
changed without a visit to the Plugins page (app builds with plugin API 5; older ones don't show it).

### Trying it without a call

**Test with your microphone** on the Transcripts page (shown while no call is on) opens an empty transcript and transcribes your microphone into it, the
way a call is transcribed, so the server, the settings and the speed can be checked without phoning
anyone. **Stop test** closes it; so does leaving the page, a call you answer, and two minutes in which
nothing is said, so the microphone is never left open. A closed test is wiped unless "Keep test
transcriptions" is on.

### Words while they are said

With "Show words while they are being said" on, the audio of the sentence in progress is sent again as
it grows, as often as "Live text updates per second" says (4 by default: each time a quarter second
has been added). One such request at a time, the caller's side first, and none while a finished sentence
waits to be transcribed. A sentence is cut at 12 seconds, so no request is longer than that. A WAV-style
server gets these requests with the header `x-partial: 1`; it needs nothing special and may ignore it.
The server works for as long as someone speaks instead of once per sentence. One on a graphics card
answers in about a tenth of a second and the words follow the speaker closely; one on a CPU takes up to
a second or so per request and is simply asked as often as it answers. Nothing is lost either way;
switch the setting off to go back to one request per sentence.

### For other plugins

In app builds with plugin API 6 this plugin publishes what it hears, for plugins that build on the
transcript (Live Notes does): `conversation` (`{ id, callId, test, live, display, number, startedAt,
endedAt, lines: [{ at, speaker, text }] }`: when a call is answered, with each finished sentence, and
with `live: false` when the call is over) and `speaking` (`{ speaking }`: someone is in the middle of a
sentence, or one is still being transcribed). `selected` carries the same for an earlier call opened on the Transcripts page (null when it is left
again), and `notes` for one whose **Notes** button was pressed; that button shows on earlier calls while
the Live Notes plugin is on. Another plugin reads them with
`api.events.on('transcription', 'conversation', fn)`.

### Servers that load their model on demand

The plugin also tells a WAV-style server about each call, so one that loads its model only when it is
needed can have it ready before anyone speaks, and is never told to drop it mid-call:

| Request | When |
| --- | --- |
| `PUT /calls/<id>` | The call rings or is being dialled; repeated every 30 seconds while it lasts |
| `DELETE /calls/<id>?unload=1` | It ended without being answered: the model can go now, unless another call is still on |
| `DELETE /calls/<id>` | It was answered, and its last words have been transcribed |

They carry the same secret header as `/transcribe`. A server should forget a call it hasn't heard about
for a couple of minutes (the app may have quit mid-call). Servers without these endpoints answer 404,
which the plugin notes once in its log and then ignores; the included server keeps its model loaded
anyway.

## How it works

The app hands the plugin both directions of a call as 16 kHz audio. `lib/segmenter.js` cuts each
direction into utterances at pauses (or after 12 s), each utterance is posted to the server, and the
text is added to the conversation a moment after it was said. `lib/store.js` keeps conversations in
memory or in the folder.

Tests: `node --test tests/*.test.js`
