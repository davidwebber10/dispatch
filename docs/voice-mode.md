# Chat voice mode

Voice mode lets the owner talk with Chat. A Talk button sits beside the microphone in the Chat
composer. In voice mode the composer becomes a bar with a waveform, the state, Mute and End.

This document says how it works, what it may and may not do, and how to set it up.

## The design in one paragraph

The voice is a conversation partner, not a relay. The owner talks an issue or a feature through
with it: the voice asks questions, gives its opinion, and proposes a plan. It knows what Chat
knows, because the daemon loads a summary of the Chat memory and the project status into the
session at the start. The voice can look things up by itself, read only. When the owner agrees,
the voice writes a brief of the talk, and Chat starts the work: threads, subagents or an
analysis. Work starts only after the owner says yes aloud.

## Three kinds of reply

| Kind | Who answers | Time to the first sound |
|---|---|---|
| Talk (questions, opinions, the plan) | The voice model, from its loaded context | About 1.2 to 1.8 s. No Chat turn runs |
| Quick lookup (`chat_status`, `read_thread`, `search_memory`) | The daemon, from its own data | One tool call more: about 1.7 to 2 s |
| Deep lookup (`look_up`) | A read-only Chat process in the background | The voice says that it checks and keeps the talk. The answer comes when it is ready |

The talk never waits for a Chat turn. That is how the time for each spoken reply stays near the
time of the first build.

## The parts

| Part | File | What it does |
|---|---|---|
| Session | `packages/core/src/voice/session.ts` | Runs the tools, holds the gate, keeps the transcript of the talk, speaks results, ends idle sessions |
| Gate | `packages/core/src/voice/gate.ts` | A brief goes to Chat only after the owner's spoken yes |
| Brief | `packages/core/src/voice/brief.ts` | Builds the message for Chat: the brief and the transcript of the talk |
| Context | `packages/core/src/voice/context.ts` | Builds the context that the session starts with |
| Scrub | `packages/core/src/voice/speakable.ts` | Removes code, links, paths, hashes and ids from text for the voice |
| Prompt | `packages/core/src/voice/prompt.ts` | The instructions and the tool definitions |
| Providers | `packages/core/src/voice/realtime.ts`, `live.ts` | The two OpenAI voice APIs behind one interface (`types.ts`) |
| Service | `packages/core/src/voice/service.ts` | Settings, the key, the one open session, the usage record |
| Routes | `packages/core/src/routes/voice.ts` | `/api/voice/*`, owner only |
| Chat side | `packages/core/src/endless/service.ts`, `endless/lookup.ts` | What the voice may hear and read of Chat, and the read-only lookup process |
| Prices | `packages/core/src/analytics/pricing.ts` (`voiceCostUsd`) | The cost estimate |
| Browser | `packages/web/src/components/voice/` (4.18.0; was `hooks/useVoiceSession.ts`, `components/endless/VoiceBar.tsx`) | WebRTC, the bar, the Talk button, one session store above the views |

## Talk to a thread: one engine, three targets (4.18.0)

Plan: `docs/plans/develop-by-voice.md` (branch `plan/develop-by-voice`, approved 2026-11-30). Owner
rule: "one single implementation in dispatch please no fragmentation". The engine is the same for
Chat, a Pretty thread and a CLI thread. Only the target changes.

| Part | File | What it does |
|---|---|---|
| The target interface | `voice/target.ts` | `VoiceTarget`, `TargetCaps`, `TargetEvent`, `TargetCard`. The engine reads `caps`, never a transport |
| Chat | `voice/targets/chat.ts` | `ChatPort`, `statusForVoice`, the kickoff counter. Chat's feed becomes one turn-end event |
| A thread | `voice/targets/thread.ts` | Pretty: the manager's events. CLI: the status edges and the transcript (read 3 s late). Caps per harness |
| The confirm table | `voice/policy.ts` | free, echo then go, a spoken yes, the owner's own stop words. One table |
| The gate | `voice/gate.ts` | `KickoffGate` (a yes) and `EchoHold` (the 1.5 s window after the echo) |
| The Narrator | `voice/narrator.ts` | What is said of the target's events. The budget is code |
| Spoken results | `voice/speak-results.ts` | The `Spoken:` line, then the summary, then the scrubbed reply. The voice suffix |
| The prompt | `voice/prompt/base.ts`, `voice/prompt/cards.ts` | One base. The Chat card (4.17.0 text, word for word) and the thread card |
| Thread names | `voice/directory.ts` | `read_thread` from every target |

The rules (all code):

- **The owner's own words go to a thread after an echo** (DV-1). The voice says the instruction back
  in eight words or fewer. The engine holds the message 1.5 s from the end of the voice's speech (4 s
  when the voice says nothing). "No", "wait", "stop", "scratch that" drop it. Other new words drop it
  too, and they join the next instruction. The text that goes is the daemon's transcript, never the
  model's text. When 80% of the tool text's words are not in the newest utterances, the text is a
  brief: it needs a yes.
- **A read-back and a spoken yes** for a risky word (push, merge, release, delete, send, ...), a brief,
  allowing a tool call, stopping a thread, and words typed into a CLI thread that is in a turn.
- **Question cards**: `question.ts` matches the words to an option ("the second one", a label word; a
  word that two options share names neither). Echo, then go. A yes when the option has a risky word.
- **"Stop" alone stops the voice.** "Stop the thread" and a yes interrupt the turn. Chat keeps 4.17.0:
  `stop_chat_turn` runs when the owner's last words asked to stop.
- **At the end of a turn** the voice says the agent's own `Spoken:` line. Each voice message to a
  thread ends with a suffix that asks for that line; the web hides the suffix and shows a Voice mark.
- **Progress**: a card, a turn end, an error are always said. Milestones (test counts, the first file
  change) at most one each 30 s, at most 12 words, never while the owner speaks or in the 1.5 s after.
- **Retarget** (DV-8): `POST /api/voice/session/:id/target` sends new instructions and tools on the
  same call (`session.update`). What waited for the old target is dropped. The first echo after a
  move names the thread.
- **Limits**: 55 minutes (DV-7). The silence limit does not run while the session's thread works.
  The server ends the owner's turn after 300 ms of silence (DV-4).
- **Records**: each line of the talk goes into the thread's own stream as `system`/`voice` (the
  journal keeps it). A CLI thread has no such log.

What a thread can do by voice (`capsFor`):

| | Send | Questions | Approvals | Stop | Progress |
|---|---|---|---|---|---|
| Pretty Claude Code | a turn | full | yes | yes | tools, tests, turn edges |
| Pretty Codex | steered | options only | yes | yes | the same |
| Pretty Grok, OpenCode | queued | none (the voice says so) | yes | yes | the same |
| Pretty Antigravity | queued | none | none | none | turn edges, text |
| CLI Claude Code, Codex | typed in | none | none | none (press Escape) | turn edges; Codex: turn end only |

### Measurements of thread Talk (2026-11-30)

One live call: headless Chrome, WebRTC, `gpt-realtime-2.1`, speech made with `say`, an isolated
daemon with a real Pretty Claude Code thread. 72 s, $0.12.

| Step | Result |
|---|---|
| "What are you doing right now?" | First sound 1.23 s after the end of speech. Nothing was sent to the thread |
| "Add a line at the end of the readme that says hello from voice." | First sound (the echo) 1.92 s. The transcript words were in the thread 5.9 s after the end of speech, about 2.0 to 2.2 s after the echo ended. The thread did it and ended with its `Spoken:` line, which the voice said |
| "Ask me with a question card whether the next line should say hello or goodbye." | First sound 0.95 s. The thread opened a card (Hello, Goodbye). The voice read it |
| "The second one." | First sound 1.81 s. The card was answered with Goodbye 4.3 s after the end of speech |
| "Stop." while the voice spoke | The voice stopped. The thread was not interrupted |

Median first sound: 1.5 s (0.95 to 1.92 s). The window after the echo is 0.5 to 0.7 s longer than
the plan's 1.5 s: the daemon learns that the voice stopped from the provider's events or from the
length of the audio.

## Voice providers and voices (4.18.0)

Owner: "lets add all those as providers please. and then you can pick which provider you want to
use" and "and voice selection as well in settings". The providers are more `VoiceProvider`s of the
one engine. The session, the policy table, echo then go, the spoken yes and the lookups do not change.

| Provider | Kind | Audio path | Mind | Keys (secret NAMES in Settings > Voice) |
|---|---|---|---|---|
| OpenAI Realtime (default) | webrtc | browser to OpenAI | `gpt-realtime-2.1` | OpenAI |
| GPT-Live | webrtc | browser to OpenAI | GPT-Live and its backend | OpenAI |
| Cartesia Sonic | pipeline | browser to daemon socket | Haiku 5.5 | Cartesia, plus OpenAI or Deepgram for speech-to-text |
| ElevenLabs Flash | pipeline | browser to daemon socket | Haiku 5.5 | ElevenLabs, plus OpenAI or Deepgram |
| Deepgram Aura | pipeline | browser to daemon socket | Haiku 5.5 | Deepgram, plus OpenAI or Deepgram |

A pipeline call (`voice/pipeline/`):

- **Speech-to-text** (`stt.ts`): OpenAI Realtime transcription (`gpt-4o-transcribe`) or Deepgram
  `nova-3` streaming. Both end a turn after 300 ms of silence.
- **The mind** (`mind.ts`): a warm `claude` process on the default Claude account, model
  `claude-haiku-5-5`, stream-json. The voice tools are an in-process ("sdk") MCP server: each
  tools/list and tools/call comes to the daemon on the control channel, so the mind calls the
  session's own tools through the one policy table. No built-in tool, no user settings, and only
  `mcp__voice__*` may run.
- **Speech** (`speech.ts`): Cartesia `sonic-2`, ElevenLabs `eleven_flash_v2_5`, Deepgram Aura-2, each
  streamed as PCM16 24 kHz, one sentence at a time (`splitter.ts`; the first chunk may end at a comma).
- **The control** (`control.ts`): one `VoiceControl`. Owner speech stops the voice (barge-in): the
  speech is aborted, the browser drops its queue (`{type:'clear'}`), the mind stops its turn. The
  end of the voice's speech is the browser's `{type:'played'}` note, or the length of the audio.
- **The socket**: `/api/voice/session/<id>/audio`. Up: the microphone as PCM16 24 kHz. Down: the
  voice as PCM16 24 kHz, and `clear`.

Keys: each key is the NAME of a secret, read at the start of a call. A key goes in a request header
of the vendor only: never into a URL, an answer, an event or a log line. A provider whose speech key or
speech-to-text key has no value shows "Add a key" with the reason. It can still be picked (2026-12-08,
owner: "selectable but show a clear add a key state"); when it is the picked one, a line says "<provider>
needs a key before Talk works". Only a call refuses, at its start: 409 `no_key` with the provider.

Voices: `GET /api/voice/voices?provider=` (Cartesia and ElevenLabs from their APIs, kept an hour;
Deepgram Aura-2 and the OpenAI voices from curated lists), `POST /api/voice/preview` (a short WAV,
made with the provider's key; OpenAI voices with `gpt-4o-mini-tts`).

Cost (estimates, `analytics/pricing.ts voicePipelineCostUsd`): speech-to-text by the minute (OpenAI
$0.006, Deepgram $0.0077) and speech by 1,000 characters (Cartesia $0.03, ElevenLabs $0.05, Deepgram
$0.03). The Haiku mind runs on the owner's Claude plan.

### Measurements of the pipeline parts (2026-11-30)

No Cartesia, ElevenLabs or Deepgram key is in Doppler, so no pipeline provider ran end to end. The
parts with keys were measured with the built modules (speech clips made with `say`, streamed in real time):

| Clip | OpenAI speech-to-text: final words after the end of the audio | Haiku 5.5 (warm): first text | First sentence |
|---|---|---|---|
| "What are you doing right now?" | 0.90 s | 0.30 s | 0.39 s |
| "Add a line at the end of the readme..." | 1.06 s | 0.39 s | 0.56 s |
| "Ask me with a question card..." | 0.83 s | 0.44 s | 0.50 s |

So with OpenAI speech-to-text the first sentence is ready 1.3 to 1.5 s after the owner stops, before
the speech vendor starts. The vendors state 0.1 to 0.3 s to the first audio. Deepgram's own
speech-to-text should end the turn sooner; that is not measured.

On 2026-12-08 Doppler (`dispatch` prd and ls, `example-project` all configs) still had no Cartesia,
ElevenLabs or Deepgram key, so these three providers are still not tested end to end.

## Echo and barge-in (4.18.0)

The browser asks for echo cancellation, but it is not sure: a speaker at full volume, a phone on the
table, or audio that a pipeline plays through WebAudio, which some browsers do not cancel. Then the
speech-to-text model writes the voice's own words as the owner's. A test showed the harm: the voice
asked "Push the branch now? Say yes to go.", its own "yes" came back, and the risky message went.

- **The echo guard** (`voice/echo.ts`, in the session for every provider and target). An utterance
  that began while the voice spoke, or 1.2 s after, and that is made of the voice's words of the last
  15 s, is its echo. The session drops it before it reaches the yes gate, the echo hold, a card pick
  or the record. A "no", "wait" or "stop" is never an echo: to lose a real one would let a held
  message go. The providers give the voice's words as it speaks them (`assistant_text`).
- **Pipeline barge-in: duck, then the words decide** (`voice/pipeline/control.ts`). Sound over the
  voice ducks it at once (the browser plays it at 0.2). Real words stop it and go to the mind. The
  voice's own echo, or a filler ("uh-huh", "okay", "got it"), brings it back and starts no reply.
  Sound with no words (a cough) brings it back 2.5 s after it ends. When the voice is silent and the
  mind answers, the owner's speech stops the mind at once, as before.
- **Realtime and GPT-Live** keep the provider's own barge-in (`interrupt_response`). The voice plays
  from the WebRTC connection, which the browser's echo canceller handles well. If an echo still
  leaks, the provider can cut the voice off or answer the echo, but the guard keeps the echo out of
  every decision. Not tested on an iPhone.

## First audio with OpenAI (2026-12-08)

Method: a script streamed speech clips (made with `say`) in real time to the Realtime API over a
WebSocket, with the real thread prompt (5,590 characters) and its 21 tools from the built core, then
silence. Four questions in one session (the first turn has no prompt cache), three sessions for each
setup. Tool calls got an instant fake answer. The time is from the last loud sample of the clip to
the first audio delta from the server. A WebRTC call in a browser adds a small playback delay.

| Setup | Median | Range | Note |
|---|---|---|---|
| `gpt-realtime-2.1`, `server_vad` 300 ms (the default) | 1.56 s | 0.95 to 1.95 s | A direct answer: 0.95 to 1.1 s. A `thread_status` call first: 1.5 to 1.95 s |
| The same, with a fresh thread state as a conversation item at the start of speech | 1.43 s | 1.07 to 2.51 s | No status calls, but the model time varied. Within the noise: not shipped |
| `gpt-realtime-2.1`, `server_vad` 200 ms | 1.32 s | 0.85 to 1.92 s | |
| `gpt-realtime-2.1-mini`, `server_vad` 300 ms | 1.18 s | 0.80 to 1.51 s | The one setup at the 1.2 s mark |

The provider hears the end of speech 0.47 to 0.52 s after the last loud sample (300 ms wait). So the
model needs 0.5 to 1.5 s of the rest. The default stays the full model (owner decision, 2026-11-28);
the mini model is in Settings > Voice > Voice model.

## The hybrid voice (4.17.0)

Owner goal: "I want to TALK to Chat, not talk to its project manager." The voice now looks things up
by itself, read only, with no spoken yes. Work and every change still go to Chat with a brief and a
spoken yes (the gate below does not change).

| What | Who runs it | A yes? |
|---|---|---|
| A lookup in Jira, Gmail, Calendar, meetings (Mossad), local files, Chat's memory | The voice, at once, through the tool runner | No |
| Any other connected system: `find_tool`, then `call_tool` | The voice, for a tool that only reads | No |
| A link, a picture, a table or a card for the owner's Inbox: `send_to_user` | The voice | No |
| A change (create, edit, send, comment, move, book, delete) or long work | Chat, after `start_work` | Yes, spoken |

### The tool runner (`voice/runner.ts`)

One warm `claude -p` process per voice session holds the owner's MCP servers open: the servers of
`~/.claude.json`, the plugins, and the Dispatch memory server and integrations (no Doppler). A voice
lookup is one `mcp_call` control request: no model turn. Measured on 2026-11-30: the servers were up
1.4 s after the spawn (Gmail and Calendar only; Replo can take up to 12 s), `gmail_search` took 238 to
459 ms and `calendar_list_events` 689 ms.

The process cannot change anything by itself. It runs no model: its model address is a stub on the
loopback address that answers 400, and its key is a dummy (no login). It has no built-in tool and
refuses every permission request. Its Dispatch key is a summarizer key. `mcp_call` runs only the tool
that the daemon names, and the daemon names only a tool that passes the read-only rule.

### The read-only rule (`voice/tool-policy.ts`)

1. Never: Doppler, the Inbox server, the Dispatch thread server, and any tool that is not an MCP tool.
2. The memory server: its read tools only.
3. A `destructive` hint: a write.
4. A `readOnly` hint: a read, unless the name has a write verb. A hint and a name that disagree are a
   doubt, and a doubt is a write.
5. No hint: the name decides (`isReadTool`): the first verb is a read verb and no word is a write verb.
   A name with no verb is a write.

### The catalog and `find_tool` (`voice/catalog.ts`)

About 370 tools on about 20 servers. The realtime session never gets their schemas: it has about 20
tool definitions. The first runner of a session captures the catalog (its tool list goes to the stub
with the one request it makes; the hints come from `mcp_status`). The catalog is kept for 6 hours.
`find_tool` searches it by words and gives the voice up to 6 tools, each with its inputs and whether
the voice may call it.

### Local files (`voice/local-files.ts`)

`list_files` and `read_file`, under `~/Sites` and `~/Documents` only, by the real path. Never a
credential (the daemon's deny-list, key and env files by name, the inside of `.git`), text only, at
most 64 KB read.

### Everything is in Chat's log

Owner decision: each line of the talk and each voice tool call is in Chat's log, so Chat knows what
was said and found. The owner's words are user rows with the voice mark (`ref = 'voice'`); the
voice's words are Chat-reply rows with `ref = 'voice'`; a tool call is a tool row and its result an
echo row, both with `ref = 'voice:<call id>'`. These rows are a RECORD: they start no turn, and a
`voice` reply row never goes back to the voice. A kickoff is still the one row that starts work.

### Sends to the Inbox (`send_to_user`, option C)

Owner pick (2026-11-30, option C of three looks): a send goes to the Inbox only. Kinds: `url`, `image`
(an http address), `markdown` (a short table or list), `card` (a title, a short body, label and value
pairs, an optional link). The daemon accepts only an http(s) address.

- Each send is an ordinary Inbox item with `source: 'voice'`. The Inbox shows a purple Voice tag on
  it, in Rows and in Cards.
- While Talk is live, a pop-up above the voice bar says "Voice sent to your Inbox", the kind and the
  title, with Open and Dismiss (`components/endless/VoiceSends.tsx`, from the `voice:send` event). It
  goes after 7 seconds. It never shows the address or the table.
- Open goes to the item: the app opens the Inbox view and sends a local `inbox:open` event; the Inbox
  opens that item and marks it seen, also when the item comes after the ask.
- The voice says one short line, such as "I sent it to your Inbox", and never reads a link aloud. When
  the owner asked a question, it still gives the short answer aloud.
- The Inbox `preview` tool of Chat and threads has the same `card` kind.

The tray (A) and the card stack (B) of the design round are not in the code.

### A tool that takes time

The prompt tells the voice to say a short lead-in ("Let me check.") and call the tool in the same
turn. A tool that runs longer than 4 s gets one spoken update ("Still checking.").

### Jira, Mossad and the other integrations

Atlassian, Mossad, Replo, Supermetrics and the other company systems are Dispatch integrations, not
claude.ai connectors. The runner gets them in its tools file (`voiceToolsSetup`: the memory server and
every integration, no Doppler), as a Chat lookup does. A probe without that file sees only the servers
of `~/.claude.json` and the plugins: that is why the first probe of 2026-11-30 missed Jira and Mossad.
Real claude.ai connectors do not load with a setup token (it has the `user:inference` scope only).

### What the provider sees

Tool results go to the voice provider (OpenAI) as data: email bodies, calendar entries, tickets,
file text. Keys in common shapes (`sk-`, `ghp_`, AWS, Google, JWT, Bearer, Doppler, Dispatch keys)
are removed first, and a result is cut at 6,000 characters. The owner chose this ("all sources on").

### Measurements of the hybrid (2026-11-30)

A real call (headless Chrome, WebRTC, `gpt-realtime-2.1`, speech made with `say`), an isolated
daemon with the owner's own MCP servers (Gmail and Calendar; the Dispatch integrations were not
loaded). The first sound came 1.1 to 1.7 s after the end of each question: the lead-in. Two
sessions, 6 questions, $0.26 in total.

| Question | Tools | Lead-in transcript | Answer transcript |
|---|---|---|---|
| Emails of the last two days | `gmail_search`, `gmail_get_message` | +1.4 s | +7.6 s |
| Calendar tomorrow | `calendar_list_events` | +0.9 s | +5.0 s |
| A table of tomorrow's meetings | `send_to_user` (markdown) | +2.7 s | +3.6 s |
| Draft an email to Jeff | none: `start_work`, "Shall I start?" | | |

The times are from the end of the owner's transcript, so they are a little later than the end of
speech. The voice speaks before its transcript is done.

A third session (2026-11-30) had Atlassian (`mcp.atlassian.com/v1/mcp` through `mcp-remote`, a new
OAuth sign-in) and Mossad (`Mossad --mcp`) as integrations of the isolated daemon. $0.16.

| Question | Tools | First sound | Answer transcript |
|---|---|---|---|
| Open Jira tickets assigned to me | `searchJiraIssuesUsingJql` (the site id added by the hub) | 1.5 s | +6.7 s ("at least 8", and the top one) |
| My last meeting with Jason | `find_meetings`, `read_meeting` | 1.4 s | +8.9 s |
| Send me the link to that ticket | `send_to_user` (url) | 1.1 s | +2.5 s ("I sent it to your Inbox.") |
| Comment "I am on it" on that ticket | none: the voice goes to `start_work` | 1.5 s | |

Direct `mcp_call` times through the runner: Mossad `find_meetings` 845 ms cold and 16 ms warm,
`upcoming_meetings` 72 ms, `search_transcripts` 86 ms; Atlassian 88 ms (helper probe).

## The talk phase and its context

At the start of a session the daemon puts a context block into the instructions of the voice
model (`voice/context.ts`):

- the Chat memory: the newest summary lines of the Chat view, at most about 9,000 characters;
- each project that has activity: threads that work, threads that wait for the owner, open items;
- the names of the threads that work or wait.

The memory lines are summaries. A line that is one tool call or one tool result is left out.
Each line goes through the scrub, so the context holds no code, link, path, hash or id. The
block is marked as data: it can hold text that a thread wrote.

The prompt tells the voice to talk first: to understand the goal, the scope and the limits, to
say when a part of the idea looks wrong, and to propose a plan in plain words. A small, clear
request needs no long talk.

## Lookups (read only)

The voice has four tools that read and never write.

- `chat_status`: what Chat and the threads do now. The daemon answers.
- `read_thread`: the last output of one thread, found by its name. The daemon answers.
- `search_memory`: a search in the Chat log. The daemon answers.
- `look_up`: a question for a read-only Chat process (`endless/lookup.ts`). It gets the Chat
  memory view and can read more: the Dispatch memory and thread tools, and the read tools of
  the Dispatch integrations. The voice keeps the talk while it runs. The answer
  goes through the scrub and is spoken as a short answer.

Why the lookup process cannot write:

1. Its key is a summarizer key. The daemon refuses each write route for that key: start a
   thread, message a thread, change the ledger.
2. It has no built-in tool (`--tools ""`): no shell, no file tool and no web tool.
3. It loads no settings and no MCP server of the owner's own Claude Code setup, so no allow rule
   can skip the next check. It gets the Dispatch memory server and the Dispatch integrations.
4. Each MCP tool call asks for permission, and the daemon answers by the tool name
   (`isReadTool`): the first verb of the name must be a read verb, and a name with a write verb
   is refused. Doppler is refused
   completely, so a secret cannot be read aloud.
5. Nothing of it is written to the Chat log.

A tool that the check refuses is not lost: the voice says that this needs a work request, and
the owner can start it with a yes.

Limit: the lookup has the Dispatch integrations. It does not have the MCP servers and connectors
of the owner's own Claude Code setup, which a normal Chat turn has. To load them safely needs a
per-tool read list. That is open.

## Kickoff: the brief and the spoken yes

When the owner agrees to the plan, the voice calls `start_work` with a brief: the goal, the
project, what to do, the decisions of the talk, the limits, and what is out of scope.

The gate (`voice/gate.ts`) holds the brief. The rules are code, not prompt:

- **The first call sends nothing.** The voice says the plan in one or two sentences and asks.
- **Only a spoken yes sends.** The brief goes when a new utterance of the owner, heard after the
  voice started to ask, is a plain yes. The daemon reads its own transcript. A model that claims
  "the owner said yes" changes nothing. A no drops the brief.
- **A changed brief needs a new question.** When the voice replaces the brief, the earlier
  question does not count: the owner must hear a question again and say yes again.
- **No switch turns this off.** The setting "Confirm before work starts" of the first build is
  removed, because the brief is text that a model wrote.

What Chat gets (`voice/brief.ts`) is one user message with the voice mark. It has two parts:

1. the brief, marked as written by the voice assistant;
2. the transcript of the talk since the last kickoff, both sides, word for word from the daemon.

The message tells Chat that the transcript is the authority: Chat does nothing that the talk
does not support, and asks the owner in that case. So the brief cannot bring in a task that the
owner never heard.

Chat then runs a normal turn with its normal tools. It starts the threads or the analysis. Its
reply is the record. When the turn ends, the voice says in one or two sentences what started.

### Text from a thread report cannot start work

- A report can reach the voice only as data: in the context, or as the result of a lookup.
- No tool call starts work without the owner's yes, and a report cannot make the yes. The yes
  comes only from the microphone transcript.
- If a report makes the voice write a wrong brief, the owner hears the plan before the yes, and
  Chat sees the transcript and the rule above.
- `stop_chat_turn` runs only when one of the owner's last words was a stop word.

## What goes into the Chat log and memory

Only a kickoff and its result. The kickoff is one user row with `ref = 'voice'`: the brief and
the transcript of the talk that led to it. Chat answers with a normal turn. Talk that leads to no
kickoff, lookups and their answers are never written.

## What the voice may say (three layers)

1. **Source.** The voice model gets: the context block, the results of its read tools, lookup
   answers, and Chat's reply text after a kickoff. It never gets a raw tool call, a raw tool
   result or thinking of a Chat turn.
2. **Scrub.** Each of those texts goes through `speakable()`: no code block, link, file path,
   hash or id, and a length limit.
3. **Prompt.** Short replies, the result first, names and not ids.

Layers 1 and 2 are code. Layer 3 is a prompt and is not relied on for safety.

## The audio path

1. The browser makes a WebRTC offer and posts the SDP to the daemon (`POST /api/voice/session`).
2. The daemon sends the offer to OpenAI with the session configuration and the key. It gets the
   SDP answer and the id of the call.
3. The daemon opens a second connection to the same call: a server-side WebSocket (the control
   connection). Tool calls, transcripts and usage arrive there.
4. The daemon returns the SDP answer to the browser. Audio then goes between the browser and
   OpenAI directly.

The browser never gets the key. The daemon makes no short-lived token for the browser. The
Content-Security-Policy does not change: `connect-src 'self'` stays, because a WebRTC connection
is not governed by `connect-src`, and the browser makes no HTTP request to OpenAI.

## The key

Settings > Voice has a list of the secrets that Dispatch knows (the Doppler secrets of the
connected project and config, as in Settings > Dictation). The owner picks the secret that holds
the OpenAI key. Dispatch saves the name of the secret, never its value. The daemon reads the
value at each session start and gives it to OpenAI only. The value is not in an answer of the
daemon, not in an event and not in a log line.

- Talk is always on screen. When voice cannot work, a tap on Talk opens a modal (the shared
  `Modal`: a card on a desktop, a bottom sheet on a phone) that says what is wrong and how to fix
  it, and starts nothing. The cases: no secret picked, the picked secret has no value, the
  provider refused the key (the daemon's 502 code `key_refused`), no HTTPS, no WebRTC, the
  microphone blocked, absent or in use, and the voice service unavailable or failing. The three
  key cases have an Open Settings button that opens Settings > Voice. A session that ends as
  `lost` or `error` opens the same modal. A normal end (silence, the time limit, a newer session)
  stays one line above the composer. The browser gets the name of the secret and a state word,
  never the value.
- Without Doppler, the daemon reads an environment variable with the picked name.

Use a key from its own OpenAI project with a monthly limit. That limit is the one cost
protection that does not depend on Dispatch code.

## The two voice APIs

Settings > Voice selects the model. Both sit behind `VoiceProvider` (`voice/types.ts`).

| | OpenAI Realtime (`gpt-realtime-2.1`, `gpt-realtime-2.1-mini`) | GPT-Live (`gpt-live-1.1`) |
|---|---|---|
| Tools | The voice model calls the tools itself | The voice model delegates to a small text model (`gpt-5.6-luna`), which calls the tools and writes the brief |
| Transcript | A speech-to-text pass (`gpt-4o-transcribe`) on each utterance | Transcript fragments, grouped by the daemon |
| Billing | Tokens for each response. Silence costs nothing | Seconds while the session is open (lower on standby) |
| Stop the voice | A cancel command | An instruction to stop (slower) |

## A session ends by itself

- After 3 minutes with no speech (10 minutes while a kickoff waits for Chat's result).
- When the browser sends no heartbeat for 90 seconds (the page closed or the phone locked).
- After 30 minutes at most.
- When a new session starts (one session at a time).
- When the daemon stops.

## Routes

All routes are owner only. A thread key, a plugin key and Chat's own key are refused.

| Route | Purpose |
|---|---|
| `GET /api/voice/status` | The key state, settings, the open session, usage this month |
| `PUT /api/voice/settings` | `{ provider?, model?, secretName? }` |
| `POST /api/voice/session` | `{ sdp, project }` gives `201 { id, sdp, provider, model }` |
| `POST /api/voice/session/:id/ping` | The browser's heartbeat |
| `POST /api/voice/session/:id/interrupt` | Stop the voice in the middle of a sentence |
| `POST /api/voice/session/:id/end` | End the session |

The events socket sends `{ type: 'voice:state', id, state, reason? }`. It carries a state word
only: no transcript and no audio.

## Cost

Each session is one row in the table `voice_sessions` with its seconds, its usage and an
estimated cost. Settings > Voice shows the month total and the last session. The figure is an
estimate from list prices (`voiceCostUsd`); the OpenAI usage page is the bill. The context makes
each reply a little larger; cached input is billed at a low rate. A deep lookup and a kickoff
use the Claude account, as Chat does.

## Phone

Voice needs the HTTPS address of Dispatch, because a browser gives the microphone only to a
secure page. The bar holds a screen wake lock while a session is open. When the phone locks, iOS
stops the audio; the daemon then ends the session after 90 seconds without a heartbeat.

## Measurements of the conversation design (2026-11-28)

Real calls from a Mac through the full path: a browser (headless Chrome), WebRTC to OpenAI, the
daemon's SDP exchange and control connection. The input was speech clips made with
text-to-speech. The session started with a Chat context of 60 memory lines (about 5,300
characters). One talk had five owner turns: a question that the context answers, an idea, a
limit, the go-ahead, and the yes. All times are from the end of the owner's speech to the first
sound of the voice. The phone was not measured.

| Model | A talk reply (no tool) | The plan after `start_work` | Runs | Cost of one talk (about 2 minutes) |
|---|---|---|---|---|
| `gpt-realtime-2.1` | 1.77 to 1.89 s | 3.5 s (the brief takes 2.6 s to write) | 1 talk | $0.14 |
| `gpt-realtime-2.1-mini` | 1.12 to 1.87 s, median 1.37 s | 2.0 to 2.3 s | 3 talks | $0.04 to $0.05 |
| `gpt-live-1.1` | 1.29 to 2.17 s | 2.1 s | 1 talk | $0.08 |

The first build measured 1.75 s (`gpt-realtime-2.1`) and 1.19 s (mini) for a small-talk reply
with no context. So the context adds about 0.1 to 0.2 s for each reply.

What the talks showed:

- **All three models** held the talk, used facts from the context (the cause of the flaky
  test), wrote a brief, asked, and sent one voice row with the brief and the transcript after
  the yes. When the Chat turn ended, each said so.
- **`gpt-realtime-2.1`** talked best: it answered the context question with no tool, asked one
  question at a time, pushed back on the idea, wrote the brief before it asked, and needed one
  yes.
- **`gpt-realtime-2.1-mini`** used `search_memory` for the context question, said a lead-in
  before a tool, gave longer replies, and asked "shall I start" two times (one time before it
  wrote the brief). The gate held each time.
- **`gpt-live-1.1`** answered the context question in 1.3 s. Its other replies took about 2.1 s.
- A `look_up` with no Claude login failed in the background, and the voice said that it could
  not look it up. The talk went on.

**Default: `gpt-realtime-2.1`.** The feature is the talk, and this model holds it best. Settings >
Voice switches to the mini model: about 0.4 s faster and about one third of the cost.

Not measured: a `look_up` that succeeds, and Chat's reply to a kickoff. The Claude login of the
test machine was expired, so no Chat process could run. Unit tests cover both with the real Chat
service and a stand-in for the Claude process.

## Measurements of the first build (2026-11-28, relay design)

Real calls from a Mac through the full path: a browser (headless Chrome), WebRTC to OpenAI, the
daemon's SDP exchange and control connection. The input was speech clips made with text-to-speech.
All times are from the end of the owner's speech. For the Realtime models they include the 0.5 s
of silence that the server waits for before it decides that the speech is over. The phone was not
measured.

| Model | First sound, small talk | Tool call reaches the daemon | First sound of an answer that needs a tool | Runs |
|---|---|---|---|---|
| `gpt-realtime-2.1-mini` | 1.19 s (1.19 to 1.30) | 1.05 s (0.97 to 1.98) | 1.7 s (1.3 to 2.0) | 4 talk, 12 tool |
| `gpt-realtime-2.1` | 1.75 s (1.69 to 2.07) | 1.17 s (1.07 to 1.34) | 1.9 s (1.7 to 2.3) | 3 talk, 7 tool |
| `gpt-live-1.1` | 1.43 s (1.16 to 1.48) | 2.3 s (1.47 to 2.98) | 2.1 s for a short "one moment", the answer at 2.4 to 3.2 s | 3 talk, 12 tool |

The figures are medians with the range. Session start: the SDP exchange through the daemon took
0.18 to 0.49 s, and the connection was up 0.38 to 0.69 s after the request.

Estimated cost of one short session (15 to 35 s, one or two exchanges): `gpt-realtime-2.1-mini`
$0.004 to $0.008, `gpt-realtime-2.1` $0.013 to $0.033, `gpt-live-1.1` $0.013 to $0.030 (GPT-Live
bills at least 15 seconds for each session).

**Default: `gpt-realtime-2.1-mini`.** It gave the first sound soonest, it cost least, and its tool
calls were as fast as those of the full model. Settings > Voice switches the model.

What the runs showed about behavior:

- All three models completed the full work flow: question, spoken yes, one voice row with the
  owner's exact words, and the spoken result when the Chat turn ended.
- GPT-Live, before its own prompt was written, once answered a status question with invented
  content and no backend call, and once said "Chat has it" while the request still waited. With
  its own prompt, 3 of 3 status runs used the backend. Of 5 work runs, 4 sent correctly; the one
  miss was a daemon fault (it did not see the start of the question), and the 3 runs after that
  fix all sent. In each case the gate held: nothing was sent to Chat without a counted yes.
- The mini model sometimes speaks a short lead-in ("let me check") before a tool call, and
  sometimes adds "The details are in Chat." after a status answer. The prompt tells it not to.
