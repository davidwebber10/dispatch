# Develop by voice: one voice engine for Chat, Pretty threads and CLI threads

Date: 2026-11-30. Base: `main` at `c1dfec8e` (Dispatch 4.17.0). Status: approved plan. The owner decided DV-1 to DV-8 on
2026-11-30 (section 11). This document changes no code.

Owner goal, in his words: "How do we make a really excellent develop by voice." "Get fable involved.
Really high quality smart fast voice chat and any learnings can be applied to chat voice as well. But
one single implementation in dispatch please no fragmentation. I could see a voice chat with CLI / PTY
as well."

Order of work, from the owner: thread voice first. Google Meet with Recall.ai is the last phase.

## 1. Read this first

### 1.1 Where this plan disagrees with the builder brief, or adds to it

The builder thread "Thread voice chat" (`69b10f14`, branch `feat/thread-voice`) has this brief: question
cards by voice, a Talk button on each thread, read-back and a spoken yes before an instruction goes,
spoken progress, interrupt (a stop needs a yes), lookups kept. This plan keeps all of that. It changes
or adds these points.

| # | Point | Brief or builder code today | This plan |
|---|---|---|---|
| 1 | One target interface | `ThreadTarget` is a second interface beside `ChatPort` | One `VoiceTarget`. Chat, Pretty and CLI each implement it. The session knows no other type (section 4) |
| 2 | Confirm rule | Read-back and yes for each instruction | One policy table in the engine. Decided (DV-1): "echo, then go" for the owner's own words. A read-back and a yes stay for risky words, a brief, an approval and a stop |
| 3 | What the voice says when a turn ends | Not said | The thread's own short line, not a summary by the voice model (section 3.5; decided, DV-2) |
| 4 | Spoken progress | `narrate()` on status edges, inside the thread adapter | A Narrator in the engine, with a budget in code. Each target only sends events (section 3.6) |
| 5 | The record of the talk | Not said | Each voice line and voice tool call goes into the log of the target. A sent message has a `via: 'voice'` mark |
| 6 | A change of thread | Not said | The same call moves to the new target with `session.update`. Measured: 52 ms (section 2.2) |
| 7 | The Talk UI | Not said | One lazy `voice` chunk for Chat, threads and terminals. The session lives above the views (section 6) |
| 8 | Chat as a requirement | `VoiceService.start` answers 503 when Chat is not available | The engine starts without Chat. The tool setup moves out of `EndlessService` |
| 9 | CLI threads | "A later CLI/PTY adapter" | The same thread adapter, with capability flags. Basic CLI voice ships in 4.18 (decided, DV-5) |
| 10 | The wait after speech | 500 ms | 300 ms and a tick sound. Measured gain: about 0.2 s (decided, DV-4) |
| 11 | The word "stop" | `saidStop` stops Chat's turn | "Stop" alone stops the voice. Only "stop the thread" asks to stop work, and that needs a yes |
| 12 | Approval cards | Only `AskUserQuestion` cards | Also allow or deny cards of a tool call |
| 13 | Fable | Not in the brief | Three places for Fable (section 5). A Fable mind is a slice of its own, behind the same provider interface |

### 1.2 Top findings

1. **The engine is 80% there.** `VoiceControl` (`voice/types.ts`) already hides the voice model, and
   `ChatPort` (`voice/session.ts`) already hides Chat. The fork risk is small and specific: a second
   port type, the Chat words in `prompt.ts`, and the Chat-only setup in `service.ts`.
2. **No tested setup gives a first sound under 1 s with `gpt-realtime-2.1`.** Measured medians: 1.62 s
   today, 1.42 s with a 300 ms wait, 1.13 s with a 200 ms wait. The model itself needs 0.5 to 1.2 s.
3. **Fable alone is not a faster voice.** In a first probe with simple questions, a warm Claude Code
   process gave the first text of `claude-fable-5-2` after 0.35 to 0.95 s. The end-to-end spike
   (section 5.2) then gave the first audio after 1.7 to 3.7 s: Fable thinks first on a question of
   judgment, and the speech model that was at hand is slow. The place of Fable is behind the voice.
4. **A CLI thread is reachable with code that exists.** `SessionService.sendThreadMessage` types into a
   PTY, the status hooks give progress, and the transcript file gives the text. Questions, approvals
   and interrupt do not exist for a PTY.
5. **A retarget needs no new call.** `session.update` with new instructions and a new tool list took
   52 ms on a live call, and the next reply used the new target.

One more observation, outside this plan: `packages/core/dist` in the main checkout is from 2026-11-29
and has no `voice/hub.js`. So the daemon build on this Mac is older than 4.17.0.

## 2. What "excellent" means

### 2.1 The quality bar

| Quality | Target | Today |
|---|---|---|
| First sound after the owner stops | Tick sound at 0.5 s or less. First word: median 1.2 s or less in 4.18, under 1.0 s as the goal for the Fable mind | First word 1.2 to 1.7 s (measured) |
| Barge-in | The voice is silent 0.2 s after the owner starts to speak | Done by the provider (`interrupt_response`). Not measured |
| Length of a reply | Two sentences. Three at most | In the prompt |
| A lookup | A lead-in at once, the answer within 5 s median | Lead-in after 1.1 to 1.7 s, answer transcript after 2.5 to 8.9 s (`docs/voice-mode.md`) |
| A tool that takes time | One short update after 4 s, then silence until the result | Done (`STILL_MS`) |
| Code, links, paths, ids | Never aloud. They go to the screen or the Inbox | Done for Chat (`speakable.ts`, `send_to_user`) |
| An instruction to a thread | In the thread 1.5 s after the end of the echo | New |
| A change of thread | 0.5 s or less, no new call | New. `session.update` measured at 52 ms |
| Progress | One line at most each 30 s. Never while the owner speaks | New |
| A mis-heard word | The owner hears what was heard before a risky send | New |

### 2.2 Measurements (2026-11-30, this plan)

Method: a script streamed speech clips (made with `say`) to the Realtime API in real time over a
WebSocket, then silence. Times are from the last loud sample of the clip. The session had the voice
prompt of the build on this Mac and a context of about 5,000 characters. Three runs for each question. Cost of all
probes: about $1, estimated from the token counts. A WebRTC call adds a small playback delay. The
build on this Mac has 6 voice tools, not the 21 of 4.17.0, so a lookup with its lead-in was not
measured here; `docs/voice-mode.md` has those figures.

| Setup | Provider hears the end | First audio of the reply, median (range) | Model time alone |
|---|---|---|---|
| `gpt-realtime-2.1`, `server_vad` 500 ms (today) | 0.63 to 0.69 s | 1.62 s (1.20 to 1.72) | 0.53 to 1.09 s |
| `gpt-realtime-2.1`, `server_vad` 300 ms | 0.44 to 0.50 s | 1.42 s (1.30 to 1.66) | 0.81 to 1.19 s |
| `gpt-realtime-2.1`, `server_vad` 200 ms | 0.33 to 0.42 s | 1.13 s (0.99 to 1.32) | 0.58 to 0.97 s |
| `gpt-realtime-2.1`, `semantic_vad`, eagerness high | 0.72 to 0.85 s | 1.51 s (1.41 to 1.94) | 0.56 to 1.12 s |
| `gpt-realtime-2.1-mini`, `server_vad` 500 ms | 0.63 to 0.69 s | 1.22 s (0.92 to 1.54) | 0.28 to 0.85 s |
| `gpt-realtime-2.1-mini`, `server_vad` 300 ms | 0.43 to 0.49 s | 1.10 s (0.79 to 1.33), 5 runs | 0.32 to 0.83 s |

Other measured facts:

- The owner's transcript (`gpt-4o-transcribe`) arrives 0.97 to 1.18 s after the end of speech. That is
  0.5 to 0.7 s after the provider hears the end. So a pipeline that waits for this transcript is slower
  than the realtime model.
- `semantic_vad` with eagerness high was slower than `server_vad` 300 ms in every run.
- `session.update` in the middle of a call replaced the instructions and the tools in 52 ms.

Claude through a warm `claude -p` process with stream-json (Claude Code 2.1.333, the owner's login, no
tools, one-sentence answers). Time from the message to the first text. The first turn of each process
is left out.

| Model | Effort | Context in the prompt | First text | Whole answer |
|---|---|---|---|---|
| `claude-haiku-5-5` | low | none / 5,000 characters | 0.24 to 0.38 s / 0.32 to 0.43 s | 0.49 to 0.77 s |
| `claude-sonnet-5-5` | low | none | 0.33 to 0.35 s | 0.81 to 1.16 s |
| `claude-opus-5-5` | low | none / 5,000 characters | 0.33 to 0.86 s / 0.34 to 0.61 s | 0.57 to 1.31 s |
| `claude-fable-5-2` | low | none / 5,000 characters | 0.39 to 0.95 s / 0.35 to 0.40 s | 0.49 to 1.59 s |
| `claude-fable-5-2` | medium | 5,000 characters | 0.49 to 0.72 s | 0.63 to 0.94 s |
| `claude-opus-5-5` | medium | 5,000 characters | 0.36 to 0.82 s | 0.71 to 1.05 s |

Limits of these figures: three runs each, short prompts, no tool definitions, one evening. They show
the order of size. Section 8 has an eval set that measures the real thing.

### 2.3 Turn-taking and barge-in

- **End of speech.** Use `server_vad` with 300 ms in 4.18. A shorter wait cuts the owner off in the
  middle of a thought. The builder checks this on the eval set before the default changes.
- **Tick.** The browser plays a soft tick when the state goes from `hearing` to `thinking`. It is a
  local sound: no model and no cost. The owner then knows at 0.5 s that he was heard.
- **Barge-in.** The provider stops the voice when the owner speaks. The engine drops a progress line
  that was cut off. It does not say it again. A question that waits for a yes stays.
- **A thought that takes time.** A hold key (Space on a desktop, press and hold on a phone) keeps the
  turn open while it is down. This is phase 2. It uses `turn_detection: null` and a manual commit.
- **"Stop".** "Stop", "quiet" or a tap on the bar stops the voice. It never stops a thread. "Stop the
  thread" or "stop the work" starts the stop question (section 3.4).
- **Small sounds.** An utterance of one or two filler words while the voice speaks ("okay", "uh-huh")
  does not start a new reply. The engine checks the transcript; the rule is code.

### 2.4 How the voice speaks about code

The rule: **the ear gets the result, the eye gets the text.**

| Thing | Aloud | On the screen or in the Inbox |
|---|---|---|
| Code | Never. One sentence on what it does | The code (Inbox kind `code`) |
| A diff | "Three files changed. The main change is in the session file." | The diff (Inbox kind `diff`) |
| A test run | "214 passed, 2 failed, both in the gate tests." | The failures |
| An error | The first line in plain words and the file name | The full text |
| A file path | The file name as words: "session dot ts". One folder more only when two files have that name | The path |
| A function or a class | The words of the name: "use voice session" | The name |
| A branch, a version | Words: "the thread voice branch", "four eighteen" | The exact text |
| A hash, an id, a link | Never. "The last commit", "the ticket about tax" | The link or the id |
| A list of more than three | The count and the first item | The list |

4.18 keeps today's scrub: it removes paths and code before the voice model gets a text. Phase 2 adds
spoken names: a path becomes a short spoken name, and a spoken name finds the path again
(files that the thread touched first, then the repository).

### 2.5 Hands busy, several threads, the phone

- **Hands busy.** A session must stay open while a thread works. Silence costs nothing with the
  Realtime models (no response, no tokens). So in 4.18 the silence limit does not run while the thread
  of the session works. The session maximum still applies: 55 minutes (decided, DV-7).
- **Several threads.** One session, one target at a time. The bar shows the name of the target. "Switch
  to the release thread" moves the target and the screen. Other threads that need the owner are
  announced by one short line ("The release thread has a question."), never by their content. Phase 2
  adds "what needs me?" and "next".
- **Desktop.** The screen is the second channel. "Show me the diff" opens it on the screen (phase 2:
  a `show` event). The Inbox is for things to keep.
- **Phone, screen on.** Works today with the wake lock. Phase 2 adds a dark "pocket" screen with one
  large hold key.
- **Phone, screen off.** Not possible in a web app: iOS stops the microphone of a Home Screen web app
  when it leaves the screen (WebKit bug 236509, open). The two real options are a native wrapper with
  background audio, or a phone number that connects to the voice (the Realtime API has SIP). Both are
  a later phase.

## 3. The rules of the engine

These rules are code in the engine. No prompt is relied on for them.

### 3.1 Who speaks for whom

The voice is the ears and the mouth of the target. It is not a second planner between the owner and
the agent. Three kinds of utterance:

| The owner says | What happens | Who answers |
|---|---|---|
| A question about the state ("what is it doing", "did the tests pass") | The engine reads the activity of the target | The voice, at once |
| An instruction ("add a retry to the upload") | The owner's words go to the target (section 3.2) | The agent of the target |
| A control word ("stop the thread", "option two", "switch to release") | An engine action with its rule (section 3.4) | The engine |

For Chat the middle row is today's flow: the voice writes a brief and Chat starts the work.

### 3.2 What goes to a target

- **The owner's own words.** The text is the daemon's transcript of the utterances, never text that
  the voice model wrote. The engine adds one line: "Sent by voice. A word can be mis-heard. Ask when a
  name does not fit."
- **A brief.** Text that the voice model wrote (Chat's `start_work`, or a clean-up of a long talk).
  It goes with the transcript of the talk, as `brief.ts` does today.
- **The test in code.** When 80% or more of the words of the tool argument are in the newest
  utterances, the text counts as the owner's own words, and the engine sends the transcript. If not,
  it is a brief.

### 3.3 Mis-hearing

- The read-back says the words of the transcript, so the owner hears what the daemon heard.
- An utterance of fewer than three words with no verb is never an instruction.
- The context of the target gives the voice model a word list: thread names, the branch, the files of
  the last turns. Phase 2 also gives this list to the speech-to-text model.
- "No", "wait" or "scratch that" in the confirm window drops the message.
- The agent gets the mark of section 3.2 and asks when a name fits nothing.

### 3.4 The confirm table

One table in the engine (`voice/policy.ts`) holds every rule. A target cannot skip it.

| Action | Rule in 4.18 (DV-1 decided: option B) |
|---|---|
| A lookup, `find_tool`, a read tool, `send_to_user` | No yes |
| The owner's words to a target | Echo, then go (below) |
| The owner's words with a risky word, or typed into a CLI thread that is in a turn | Read-back and a spoken yes |
| A brief to a target | Read-back and a spoken yes, always |
| An answer to a question card | `matchPick` (`question.ts`) finds the option in the owner's words. Echo, then go. A yes when the option has a risky word, or when the code found no match and the voice model named the option |
| Allow a tool call | Says the tool and its target in plain words, then a yes. "No" denies at once |
| Interrupt the turn of a thread | Only after "stop the thread" or like words, then a yes |
| Stop the voice | At once |
| Archive or delete a thread, change the approval mode | Never by voice |

The yes is today's gate: a new utterance of the owner, heard after the voice asked, that is a plain
yes. The engine reads its own transcript.

**Echo, then go.** The rule is code in the engine, in the same gate.

1. The voice says the instruction back in eight words or fewer, from the words of the transcript:
   "Adding the retry to upload." The first message after a change of target starts with the name of
   the thread.
2. The engine holds the message. The window is 1.5 s, and it starts when the voice stops (the
   `assistant_speech` edge). With no speech of the voice in 4 s, the window starts then.
3. "No", "wait", "stop" or "scratch that" in the window drops the message (`isNo`), and the voice
   says that nothing was sent.
4. Any other new utterance in the window also drops the held message. The words are then one new
   instruction with the old one, and the echo starts again.
5. Silence to the end of the window sends the message.
6. The text that goes is the daemon's transcript (section 3.2), never the echo.

Risky words make a read-back and a yes in every mode: push, force, merge, release, tag, deploy,
publish, delete, remove, drop, reset, revert, rebase, send, email, pay, production, migrate, secret.

### 3.5 The end of a turn: the agent's own line

When a message goes to a thread by voice, the engine adds: "End your reply with one line that starts
with `Spoken:`. One or two plain sentences for the ear. No path and no code." The engine then says
that line. The order when there is none:

1. the `Spoken:` line of the last reply;
2. the `summary` of `report_status` (`config.lastOutcome.summary`);
3. the last reply, scrubbed, said by the voice model in two sentences (today's `resultMessage`).

The web client hides the added lines in the thread view. This works on every harness and on a CLI
thread, because it is text.

### 3.6 Progress: the Narrator

A target sends events. The Narrator (`voice/narrator.ts`) decides what is said.

- **Always, at the next pause:** a card opened; the turn ended; an error; the thread is gone.
- **Milestones:** a test run ended (the counts), the first file change of a turn, a commit, a tool that
  runs longer than 60 s.
- **Budget:** one milestone line each 30 s at most, 12 words at most. Never while the owner speaks,
  and not in the 1.5 s after. A line that is no longer true is dropped.
- **Levels:** quiet (the first group only), normal (default), detailed.
- "What is it doing?" always gets an answer at once, from the activity.

## 4. Architecture: one engine

```
Browser shell     one lazy "voice" chunk: the session store, WebRTC, the bar, the pop-up, Talk keys
                  POST /api/voice/session { sdp, target }      events: voice:state, voice:send
Engine            VoiceService     settings, the key, the one session, usage
(core/voice)      VoiceSession     states, transcript, tool calls, timers
                  Policy + Gate    the confirm table, yes / no / stop
                  Narrator         events of the target -> at most one short line
                  Speak            the scrub, spoken questions, spoken results
                  Tools            lookups, find_tool, send_to_user, and the tools of the target
                  Prompt           base rules + the card of the target + the context
Mind              VoiceProvider / VoiceControl:  realtime, live, later claude (Fable)
Targets           VoiceTarget:  ChatTarget (EndlessService)
                                ThreadTarget (SessionService + StatusService; Pretty and CLI)
```

Only the target changes: what context it gives, where the words go, how it reports progress.

### 4.1 The target interface

```ts
export interface VoiceTarget {
  readonly kind: 'chat' | 'thread';
  readonly id: string;                         // 'chat', or the terminal id
  readonly caps: TargetCaps;
  info(): TargetInfo | null;                   // name, project, state, task, harness
  context(): TargetContext;                    // raw texts; the engine scrubs them
  activity(limit?: number): TargetItem[];      // raw items; the engine makes the lines
  pending(): TargetCard | null;                // a question card or an approval card
  subscribe(listener: (e: TargetEvent) => void): () => void;
  send(text: string, meta: { via: 'voice'; callId: string; kind: 'words' | 'brief' }): 'started' | 'joined' | 'queued';
  answer(cardId: string, a: CardAnswer): boolean;
  interrupt(): boolean;                        // ends the turn; the thread stays
  record(e: VoiceRecord): void;                // a line of the talk into the target's log; starts no turn
  ask?(question: string): Promise<string>;     // a read-only question for the target's own model
  search?(query: string): { who: string; text: string; at: number }[];
}

export interface TargetCaps {
  send: 'turn' | 'steer' | 'queue' | 'typed';
  interrupt: boolean;
  questions: 'full' | 'options' | 'none';
  approvals: boolean;
  toolEvents: boolean;
  ask: boolean;
}

export type TargetEvent =
  | { type: 'turn'; edge: 'start' | 'end'; outcome?: 'idle' | 'needs_help' | 'failed'; summary?: string; text?: string }
  | { type: 'tool'; phase: 'start' | 'end'; cls: 'run' | 'edit' | 'read' | 'test' | 'ask' | 'other'; ok?: boolean; tests?: { passed: number; failed: number } }
  | { type: 'card'; card: TargetCard | null }
  | { type: 'status'; status: string; activity: string | null }
  | { type: 'gone' };
```

The engine reads `caps` and never the transport. A tool that the target cannot do is not in the tool
list of the session, and the voice says so in plain words ("This thread shows its question on the
screen only.").

### 4.2 Today's code: what is shared and what is target-specific

| File (4.17.0) | Place | Change |
|---|---|---|
| `voice/types.ts` | Core | `VoiceControl.update({ instructions, tools })` for a retarget. `VoiceProvider.instructions` takes the finished prompt |
| `voice/realtime.ts`, `voice/live.ts` | Mind | The wait after speech comes from the settings. `update()` sends `session.update` |
| `voice/session.ts` | Core | `chat: ChatPort` becomes `target: VoiceTarget`. `ChatPort`, `ChatFeed`, `ChatStatusRaw`, `statusForVoice` and the `awaiting` counter move into `targets/chat.ts`. Tool calls go through one table |
| `voice/gate.ts` | Core | `KickoffGate` becomes the gate for every action of the confirm table. `isYes`, `isNo`, `saidStop` stay |
| `voice/brief.ts` | Core | Two shapes: the owner's words, or a brief with the transcript |
| `voice/context.ts` | Core | It renders a `TargetContext`. The Chat memory lines come from `ChatTarget` |
| `voice/speakable.ts` | Core | No change in 4.18 |
| `voice/prompt.ts` | Core + cards | `prompt/base.ts` (how you speak, data rule, lookups, show and do not read, result messages) and `prompt/cards.ts` (the Chat card with today's talk-first and `start_work` text; the thread card) |
| `voice/tools.ts`, `hub.ts`, `runner.ts`, `catalog.ts`, `tool-policy.ts`, `local-files.ts` | Core | The lookups and sends are the same for each target. `hub.send` puts the thread of the target on the Inbox item |
| `voice/service.ts` | Core | `start({ sdp, target })`, `retarget(id, target)`, a target resolver. No 503 when Chat is off and the target is a thread. `voice_sessions` gets `target_kind` and `target_id` |
| `routes/voice.ts` | Core | `POST /session` takes `target`. New: `POST /session/:id/target` |
| `endless/service.ts`: `voiceStatus`, `voiceContext`, `voiceSearch`, `voiceLookup`, `onVoiceFeed`, `voiceRecord` | Chat target | They stay. `chatPort()` moves to `voice/targets/chat.ts` and implements `VoiceTarget` |
| `endless/service.ts`: `voiceThread` (a thread by its name) | Core | It becomes the engine's thread directory: `read_thread` and "switch to" work from every target |
| `endless/service.ts`: `voiceToolsSetup` | Core | It moves to `voice/tools-setup.ts`. The runner needs no Chat |
| `feat/thread-voice`: `voice/question.ts` | Core | Good as it is. Its input becomes a neutral `TargetCard` (no import of `structured/manager`) |
| `feat/thread-voice`: `voice/thread-target.ts` | Thread target | It becomes `voice/targets/thread.ts` and implements `VoiceTarget`. `narrate`, `testOutcome` and `toolLine` move to the core |
| Web: `hooks/useVoiceSession.ts`, `components/endless/VoiceBar.tsx`, `VoiceSends.tsx` | Browser shell | They move to `components/voice/`. The session becomes a store above the views. `start(project)` becomes `start(target)` |

### 4.3 The targets

| | Chat | Pretty, Claude Code | Pretty, Codex | Pretty, Grok and OpenCode | Pretty, Antigravity | CLI, Claude Code | CLI, Codex |
|---|---|---|---|---|---|---|---|
| Send | A Chat turn | Written to the CLI at once, also in a turn | Steered into the running turn | Queued behind the turn | Queued | Typed in at once (bracketed paste). The process must be alive | The same |
| Progress | Chat feed | Manager events: tools, text, turn edges | The same | The same | Turn edges, text | Hooks: tool start and end, turn end. Text from the transcript | Turn end only |
| Turn-end text | Chat's reply | `getTurnTexts`, `lastOutcome` | The same | The same | The same | The transcript. Claude writes the last line up to 3 s after the Stop hook | The rollout file, after the first turn |
| Question cards | No | Yes, also free text | Options only. No multi-select | None | None | None in 4.18 (a menu in the terminal) | None |
| Approvals | No | Yes, when the thread asks. A plain developer thread allows every tool | Yes | Yes | None | None: the CLI starts with approvals off | None |
| Interrupt | `stopTurn` | Yes | Yes | Yes | The process ends; the next message resumes | None in 4.18 | None in 4.18 |
| `ask` | `look_up` | Phase 2 | Phase 2 | No | No | Phase 2 | No |

Facts behind this table: `sessions/thread-messages.ts`, `structured/manager.ts`,
`codex-manager.ts`, `acp-manager.ts`, `agy-manager.ts`, `status/service.ts`, `sessions/pty-message.ts`.
Only Claude Code and Codex run as CLI threads. Grok, OpenCode and Antigravity are Pretty only. Gemini
CLI is not a harness on `main`.

**Why a CLI thread uses the same adapter.** `SessionService.sendThreadMessage` already takes both
transports: it sends to the manager of a Pretty thread and types into a PTY. `StatusService.onStatus`
gives the status of both. The transcript reader (`sessions/thread-transcripts.ts`) gives the items of
both for Claude Code and Codex. So `targets/thread.ts` is one file with two capability sets.

**What a CLI thread cannot do in 4.18.**

- **Questions and approvals.** The CLI draws them in the terminal, and the daemon has no terminal
  emulator and no key that answers. The voice says: "The thread shows a question in the terminal."
- **Interrupt.** No server function sends Escape, and after Escape no Stop hook comes, so the status
  stays `working`. The voice says that the owner must press Escape.
- **Codex.** There is no start event and no tool event. Progress is "it works" and "it finished".
- **A busy terminal.** The text is typed in at once, also in the middle of a turn. The read-back says
  so: "It is in the middle of a turn. Send it now?"

Phase 2 can add CLI questions for Claude Code: the `AskUserQuestion` call is in the transcript file
with its options, and the answer is a number key and Enter. That needs a spike, because a wrong key
in a terminal is a real risk.

## 5. Fable

Anthropic has no audio API: every current model takes text and images and gives text (models
overview, read 2026-11-30). So Fable cannot hear or speak by itself. It can do three jobs.

1. **The agent that the owner talks to.** A thread on Fable already is this. Sections 3.2 and 3.5 make
   the owner's words reach it unchanged, and make its own line the thing that is said.
2. **The answer to a hard question.** `target.ask`: a read-only copy of the conversation answers. Chat
   has it (`look_up`). For a thread it is phase 2: a forked, read-only resume with no tools.
3. **The mind of the voice.** A third provider, `claude`, behind `VoiceControl`:

```
microphone -> streaming speech-to-text with turn detection -> a warm `claude -p` process (stream-json,
              the owner's login, model fable, low effort; the voice tools as one MCP server; the
              engine answers every permission request by the confirm table)
           -> a sentence splitter -> streaming text-to-speech -> the browser
```

The engine does not change: the provider sends the same `VoiceEvent`s and takes the same `toolResult`,
`say` and `interrupt`. The warm process is today's tool runner with a real model.

**Is it fast enough?** The sum of the parts, with the source of each figure:

| Part | Time | Source |
|---|---|---|
| End of turn and the transcript | about 0.26 s | Deepgram Flux, vendor claim |
| First text of Fable | 0.35 to 0.72 s; 0.95 s in one run where it thought first | Measured, section 2.2 |
| The first clause is complete | about 0.1 to 0.2 s | Estimate from 0.49 s for a whole short answer |
| First audio of the speech model | 0.09 to 0.2 s | Cartesia Sonic, Deepgram Aura-2, vendor claims |
| **Sum** | **about 0.8 to 1.4 s** (1.6 s when the model thinks first) | Not measured end to end |

Anthropic's own cookbook measured 1.48 s to the first audio for ElevenLabs speech-to-text, Haiku and
ElevenLabs speech (2025-11-24). With OpenAI's `gpt-4o-transcribe` as the ears the sum is about 1.7 to
2.3 s, because its transcript comes 1.0 to 1.2 s after the speech (measured). So the Fable mind needs
a speech-to-text service with fast turn detection, and that is one more vendor and one more key.

**What it costs to build.** New parts: the speech-to-text connection, the sentence splitter, the
speech stream to the browser (today the audio goes from OpenAI to the browser by WebRTC), and barge-in
in our own code. Size: L.

The spike of 2026-11-30 did not confirm this sum (section 5.2).

**Decided (DV-3, option A).** 4.18 ships on the Realtime mind, because the engine and the
targets are the same work for each mind. The Fable mind starts now as a separate spike with a pass
mark: median first word of 1.2 s or less on the eval set, and no worse on the task checks. When it
passes, it ships as a choice in Settings > Voice, and the phone test decides the default.

### 5.1 The minds compared

| | Realtime, `gpt-realtime-2.1` (today) | Realtime mini | GPT-Live | Claude mind (Fable) |
|---|---|---|---|---|
| First word | 1.4 to 1.6 s (median, measured) | 1.1 to 1.2 s (median, measured) | 1.3 to 2.2 s (`docs/voice-mode.md`) | 1.7 to 3.7 s measured with OpenAI speech (section 5.2). About 1.4 s by sum with a fast speech vendor, not measured |
| Thinks with | The speech model | A smaller speech model | A small text model | Fable 5.2 (or Haiku, Opus) |
| Barge-in and turns | The provider | The provider | The provider, full duplex | Our code |
| Vendors | OpenAI | OpenAI | OpenAI | Speech vendors and Anthropic |
| Cost of talk | About $4 to $6 for an hour of talk. Silence is free | About a third | $3.00 an hour open, $1.20 on standby, plus the backend | About $0.7 to $1.4 an hour plus Claude usage (estimate) |
| Who sees what | OpenAI: the audio, the context, each tool result | The same | The same | The speech vendor: the audio and the spoken text. Anthropic: the text |

Cost sources: OpenAI pricing page (`gpt-realtime-2.1`: audio in $32, audio out $64, text in $4 per
million tokens; user audio is 1 token per 100 ms, voice audio 1 token per 50 ms); `docs/voice-mode.md`
($0.14 for a talk of 2 minutes); Deepgram Flux $0.0065 a minute; ElevenLabs Flash $40 and Deepgram
Aura-2 $30 per million characters; Fable 5.2 $8 and $40 per million tokens with cache reads at $0.20.
The Claude estimate assumes 12 minutes of voice speech in an hour, and Claude on the owner's plan.

### 5.2 The spike (DV-3, 2026-11-30)

**What ran.** A script outside the repository, with keys that Doppler already had. Speech clips (made
with `say`) went in real time to AssemblyAI streaming speech-to-text (`assemblyai-stt-3-7-realtime-agent`,
mode `min_latency`). At the end of the turn, the transcript went to a warm `claude -p` process
(stream-json, the owner's login, no tools, a context of about 5,000 characters). The first complete
clause of the answer went to the OpenAI Speech API. All times are from the last loud sample of the
clip. Two questions: one of judgment ("should we ship on Friday?") and one that the context answers.
The cost was under $0.20, estimated.

**The mark:** a median first word of 1.2 s or less.

| Mind | Speech model | Runs | First audio after the end of speech |
|---|---|---|---|
| `claude-fable-5-2`, low effort | `tts-1` | 6 | 2.16 to 3.69 s |
| `claude-fable-5-2`, low effort | `gpt-4o-mini-tts` | 4 | 1.70 to 2.61 s |
| `claude-fable-5-2`, medium effort | `tts-1` | 4 | 2.08 to 4.75 s |
| `claude-opus-5-5`, low effort | `tts-1` | 4 | 2.05 to 2.89 s |
| `claude-haiku-5-5`, low effort | `tts-1` | 6 | 1.58 to 2.77 s |

**Result: the Fable mind did not pass.** The parts say why:

| Part | Measured | Note |
|---|---|---|
| End of turn, with the transcript in hand | 0.29 to 0.45 s, median 0.34 s | Faster than the Realtime `server_vad` at 300 ms (0.44 to 0.50 s), and far faster than the `gpt-4o-transcribe` transcript (1.0 to 1.2 s) |
| Fable, low effort: transcript to first text | 0.51 to 2.05 s, median 0.71 s (10 runs) | The question of judgment took up to 2.0 s, because Fable thinks first. The first probe (0.35 to 0.40 s) had only simple questions |
| Fable, medium effort | 0.71 to 2.24 s (4 runs) | |
| Opus 5.5, low effort | 0.35 to 0.93 s (4 runs) | |
| Haiku 5.5, low effort | 0.31 to 0.53 s, median 0.38 s (6 runs) | |
| First text to the first complete clause | 0.07 to 0.37 s | |
| OpenAI Speech API: request to first audio bytes | 0.42 to 2.36 s | The slowest and least steady part. OpenAI shuts these models down on 2027-01-06 |

What this means:

1. **Fable as the mind of each turn is not faster than the Realtime voice.** Without any speech model,
   its median is already 0.34 + 0.71 + 0.22 = 1.27 s. With a fast speech vendor (0.1 s by the vendors'
   claims) the median is about 1.4 s, the same as the Realtime model with the 300 ms wait, and the slow
   runs are near 2.8 s.
2. **A Haiku front is the one path under 1 s.** 0.34 + 0.38 + 0.12 = 0.84 s before speech, so about
   0.95 s with a fast speech vendor. That figure is a sum, not a measurement.
3. **The speech model decides.** The OpenAI Speech API is too slow and it ends in January 2027. A
   Claude front needs Cartesia, ElevenLabs or Deepgram for speech, and the owner has no key for them
   in Doppler.
4. **The turn detection of AssemblyAI is a gain by itself.** The engine could use it for the confirm
   gate and the records with any mind.

So Fable gets its place behind the voice: the agent that the owner talks to (sections 3.2 and 3.5),
and the answer to a hard question through `ask`, with a spoken lead-in while it thinks. What stays
open is decision DV-9.

Limits: few runs, one evening, clips from `say`, no tool definitions in the Claude process, and the
speech time is the first bytes of the HTTP answer on a warm connection.

**DV-9 (open). The Fable spike did not pass. What comes next for the mind of the voice?**
- A. Stay with the OpenAI Realtime voice as the front. Fable answers hard questions through `ask`
  (phase 2, already in the plan). No new vendor.
- B. A second spike: a Claude front on Haiku 5.5 with Fable behind it, with a fast speech vendor. It
  needs one new key (Cartesia, ElevenLabs or Deepgram) through Inbox > Send a secret. 4.18 does not
  wait for it.
- C. Stop the work on a Claude front.
- Recommendation: B. It is the one path with a sum under 1 s, the spike is one script, and the engine
  does not change.
- With no answer: A.

## 6. The browser

- **One store, above the views.** Today `useVoiceSession` lives in `EndlessColumn` and ends the
  session when the owner leaves Chat. The session moves to one store that the app holds. A view only
  shows a Talk key and, when its target is live, the bar.
- **One lazy chunk.** `components/voice/` holds the store, WebRTC, `VoiceBar`, `VoiceSends` and the
  problem modal: about 44 kB of source today. It loads on demand, and `check-bundle.mjs` gets it in
  `ON_DEMAND`. First paint gets one small Talk key (the icon is in first paint already).
- **The tap rule of iOS.** The microphone request, the `<audio>` element and the `AudioContext` must
  start in the tap. So the Talk key makes them in the tap, then loads the chunk and hands them over.
  The chunk is fetched early, when a thread opens and the browser is idle.
- **Limits.** The phone path is at 296.2 of 297 kB, the desktop near 367 kB. The Talk key must stay
  under 0.8 kB on the phone path. If it does not fit, the owner's rule applies: raise the limit to the
  measured size. The voice chunk itself loads on demand (decided, DV-6).
- **The bar shows the target.** "Talking to: Release 4.18". A change of target shows there first.
- **Follow the screen.** When the owner opens another thread, the session moves to it and the voice
  says its name. The first message after a move names the thread in the echo (decided, DV-8).

## 7. Privacy

| Data | Leaves the Mac today (Chat Talk) | New with thread voice |
|---|---|---|
| The microphone audio | To OpenAI, from the browser, by WebRTC | The same |
| The context | Chat memory summaries, scrubbed | The task and the newest activity of the thread, scrubbed: no code, path, link, hash or id |
| Tool results | Up to 6,000 characters, key shapes removed | The same |
| File text | Only by `read_file`, at most 64 KB, never a credential file | The same |
| Thread replies | Chat's reply, scrubbed | The `Spoken:` line or the scrubbed last reply |
| Retention | OpenAI keeps abuse logs for 30 days for `/v1/realtime`; it is eligible for zero data retention | The same |

Code itself does not go to the voice provider unless the owner asks the voice to read a file. With the
Claude mind, the text goes to Anthropic (which the threads already use) and the audio to the speech
vendor.

## 8. Phases

Sizes: S is about one builder session, M two to three, L more.

### Phase 1: Dispatch 4.18, "Talk on every thread, one engine"

| Slice | Scope | Size |
|---|---|---|
| 1. The seam | `VoiceTarget`, `targets/chat.ts`, the prompt split, `start({ target })`, tools setup out of Chat. Chat Talk behaves as in 4.17 | M |
| 2. The Pretty target | `targets/thread.ts`: context, activity, events, send, cards (questions and approvals), interrupt, records, the `via` mark | M |
| 3. The policy and the Narrator | The confirm table, the generalized gate, the `Spoken:` line, the Narrator, the stop-word rule | M |
| 4. The browser | The store, the lazy chunk, the Talk key in the thread composer, the target in the bar, retarget | M |
| 5. The CLI target, basic | The same adapter with the CLI capabilities: send, progress, turn end | S |
| 6. Tuning | 300 ms wait, the tick, the 55-minute maximum, target columns in `voice_sessions` and Analytics | S |
| 7. The eval set and live tests | Section 8.1. A phone test by the owner | M |

Slice 1 comes first and alone: everything else builds on it. Slices 2, 3 and 4 can then run in
parallel. Slice 5 can move to 4.18.1 without harm.

**Acceptance tests for 4.18**

1. Chat Talk passes every 4.17 voice test with no change of behaviour (the parity run).
2. `voice/session.ts` imports nothing from `endless/`, `structured/` or `sessions/`.
3. A fake target with every capability off starts a session, and the session has no send, answer or
   interrupt tool.
4. On a Pretty Claude thread: "what are you doing" gets an answer from the activity, and no message
   goes to the thread.
5. An instruction with no risky word: the voice says a short echo, and 1.5 s after the echo the
   transcript text is in the thread, with the voice mark. "No" in that window: nothing is in the
   thread. New words in that window: the held message is dropped and a new echo comes.
6. A risky word ("push it") always makes a read-back and a yes. A brief always does.
7. A question card is read aloud with its options. "The second one" picks option 2, the voice says
   the pick, and the thread gets the answer after the window. "Something blue" makes the voice ask
   again. An option with a risky word needs a yes.
8. "Stop" while the voice speaks stops the voice, and the thread still works. "Stop the thread" and a
   yes interrupts the turn.
9. When the turn ends, the voice says the `Spoken:` line. With no such line it says the summary.
10. In a turn of 3 minutes with 30 tool calls, the voice says at most 6 progress lines, and none while
    the owner speaks.
11. A change of thread on the screen moves the session with no new call, in under 0.5 s, and the voice
    says the new name.
12. A Codex thread and an Antigravity thread: send and turn end work, and the voice says in plain
    words what it cannot do there.
13. A CLI Claude thread: the instruction is typed into the terminal after the echo window, and the
    turn end is said. When the terminal is in a turn, the voice asks first and types only after a yes.
14. The first-paint check passes. The voice chunk is not in a first-paint path.
15. First word: median 1.5 s or less on the eval set with the 300 ms wait. The tick plays when the
    state goes from `hearing` to `thinking`.
17. A session ends at 55 minutes, not at 30.
16. No text with a path, a link or a code block reaches the provider from a thread (a test on the
    adapter with hostile text).

### 8.1 The eval set

Two levels, both in the repository.

- **Engine tests, no network.** A fake `VoiceControl` and a fake target drive the session: each row of
  the confirm table, the Narrator budget, the question matcher, the retarget.
- **Live calls.** About 15 clips made with `say` go through a real call to an isolated daemon (the
  method of `docs/voice-mode.md`). The checks read the daemon's records: what was sent, what was not,
  which option was picked, and the time to the first audio. One run costs about $0.50.

### Phase 2: 4.19, "Develop by voice"

| Slice | Scope | Size |
|---|---|---|
| A Claude front with Fable behind | Only after decision DV-9 and a second spike that passes the mark (section 5.2) | L |
| Spoken names | A path becomes a spoken name and back; the word list for the speech-to-text model | M |
| Spoken results and `show` | Diff and test summaries from code; "show me" opens the thing on the screen | M |
| Side questions | `target.ask` for a thread: a forked, read-only copy answers | M (a spike first: the cost of a resume) |
| Several threads | "What needs me?", "next", the attention queue | M |
| Long sessions | Standby, a roll-over before the 60-minute provider limit, the hold key | M |
| CLI questions and interrupt | The card from the transcript, keys as the answer; Escape with a status reset | M (a spike first) |
| Phone | The pocket screen | S |

### Phase 3: the phone with the screen off

A phone number (SIP to the Realtime API, a caller list and a PIN) or a native wrapper with background
audio. This needs its own plan.

### Phase 4, last: a thread in a Google Meet

Leading option: Recall.ai with Output Media. The bot shows a web page as its camera or its screen
share, and the audio of that page goes into the call ($0.50 an hour for the bot, $0.15 an hour for the
transcript). The page is a small client of this same engine with one more target: the meeting. Google
deprecated the Meet Media API on 2026-10-28, and it only listened. Rules that stay: the bot wakes on
its name, only the owner approves an action, it says that it is a bot, it joins no call outside
Polywood. Size: about one week after phase 2. Risk: a bot that is not signed in needs someone to admit
it, and a signed-in bot needs its own paid Workspace account.

## 9. Risks

| Risk | What limits it |
|---|---|
| A mis-heard instruction starts wrong work | The read-back in the transcript's words, the risky-word list, the voice mark for the agent |
| The engine forks again as targets are added | Acceptance tests 2 and 3; one confirm table; one prompt base |
| A 300 ms wait cuts the owner off | The eval set first; the setting stays; the hold key in phase 2 |
| The voice talks too much | The Narrator budget is code; the quiet level |
| A message typed into a busy terminal | The read-back says that the thread is in a turn |
| A thread report tells the voice to do something | Every target text is marked as data; no action without the owner's own words |
| The Realtime call ends at 60 minutes | 4.18 keeps a maximum below it; phase 2 rolls over |
| Voice cost in long sessions | Silence is free; the month total is in Settings > Voice; the key has its own spending limit |
| The Fable mind uses the owner's Fable limit | Low effort, short turns; Haiku or Opus as a setting |
| The first-paint limit on the phone (0.8 kB left) | The lazy chunk; the limit rule of the owner |
| Antigravity is not proven on a signed-in CLI | The voice says what it cannot do; no 4.18 test depends on it |

## 10. The refactor list for the builder thread (`69b10f14`)

The two commits on `feat/thread-voice` (`b8412c1b`, `dc3fc9bd`) are a good start: `question.ts` is
neutral and `thread-target.ts` holds no gate. These steps keep one engine.

1. **Make one interface.** Add `voice/target.ts` with `VoiceTarget`, `TargetCaps`, `TargetEvent`,
   `TargetCard` (section 4.1). Delete the `ThreadTarget` interface. Do not add a `thread?` field beside
   `chat` in `VoiceSessionOptions`: the session gets one `target`.
2. **Move Chat behind it.** Create `voice/targets/chat.ts`. Move `chatPort()` there from
   `voice/service.ts`, and `ChatPort`, `ChatFeed`, `ChatStatusRaw`, `statusForVoice` and the
   `awaiting` counter from `voice/session.ts`. The Chat target turns Chat's feed into `TargetEvent`s.
3. **Rename and finish the thread adapter.** `voice/thread-target.ts` becomes
   `voice/targets/thread.ts`. Add `caps`, `subscribe` (from `manager.on(...)` and
   `StatusService.onStatus`), `pending` for approval cards, `record` (through `manager.postEvent`, and
   the journal must keep the new subtype), and `interrupt` in place of `stop`. Remove
   `info().structured`: the engine reads `caps`.
4. **Move engine logic out of the adapter.** `narrate`, `testOutcome` and `toolLine` go to
   `voice/narrator.ts` and `voice/speak-results.ts`. `toolLine` must not name Claude tools only: use a
   table of tool classes for each harness.
5. **Make `question.ts` neutral in its types.** `questionsOf` takes a `TargetCard`, not
   `PendingPermission`. The thread adapter maps one to the other.
6. **Generalize the gate.** `KickoffGate` holds one waiting action of any kind: a send, an answer, an
   approval or an interrupt. Add `voice/policy.ts` with the confirm table. No target and no tool
   handler decides by itself whether a yes is needed.
7. **Split the prompt.** `prompt/base.ts` and `prompt/cards.ts`. The tool list of a session is the
   common tools plus the tools that `caps` allows. Keep the tool name `start_work` on the Chat card,
   so that the measured Chat behaviour does not change.
8. **Free the service from Chat.** `VoiceService.start({ sdp, target })`, a target resolver,
   `retarget()`, and `voice/tools-setup.ts` in place of `chat.voiceToolsSetup()`. Add
   `VoiceControl.update()` to both providers.
9. **Keep `'user'` as the source.** A voice message to a thread goes with the source `'user'` (Codex
   resets its auto-turn count on it) and a separate `via: 'voice'` mark for the view.
10. **One browser shell.** Move the hook and the bar to `components/voice/`, make the store, load it
    on demand, and give the hook a target in place of a project. Do not copy `VoiceBar` for threads.
11. **Tests that hold the line.** Acceptance tests 2 and 3, and the parity run of the 4.17 voice tests.

## 11. Owner decisions (decided 2026-11-30)

The owner read the plan and said: "seems good lets roll". The coordinator recorded that as approval
of the recommended option of each decision.

| ID | Decision | Decided | What it means for the build |
|---|---|---|---|
| DV-1 | Do your own spoken words need a yes before they go to a thread? | B. Echo, then go | Section 3.4. This changes the rule of 2026-11-28 ("only a spoken yes starts work") for one case: the owner's own words to the target he talks to. A brief, a risky word, an approval and a stop keep the yes |
| DV-2 | What does the voice say when the agent finishes? | A. The agent's own line | Section 3.5: the `Spoken:` line, then the `report_status` summary, then the scrubbed reply |
| DV-3 | When does Fable become the mind of the voice? | A. A spike now, beside 4.18 | The spike ran on 2026-11-30 (section 5.2). It did not pass the mark, so no Fable mind ships in 4.18. Decision DV-9 is open: what comes next |
| DV-4 | How long does the voice wait after you stop? | A. 300 ms and a tick | `silence_duration_ms: 300`; the tick is a local sound in the browser. The eval set and a phone test check it before release |
| DV-5 | Do CLI threads get Talk in 4.18? | A. Yes, the basic form | Slice 5: send, progress, turn end. No question cards and no stop by voice on a CLI thread yet |
| DV-6 | The voice code in the browser | A. Load on demand | Section 6: one lazy `voice` chunk in `ON_DEMAND`; first paint gets only the Talk key |
| DV-7 | How long may one voice session last? | B. 55 minutes | `MAX_SESSION_MS` becomes 55 minutes. The silence limit does not run while the thread of the session works |
| DV-8 | Does Talk follow the thread on the screen? | A. Yes | The session moves on the same call and says the name. The first echo after a move names the thread |

The options that were not chosen:

- DV-1: A (always a read-back and a yes), C (straight through, no echo).
- DV-2: B (the voice model's own summary).
- DV-3: B (after 4.18), C (never).
- DV-4: B (500 ms), C (200 ms).
- DV-5: B (all CLI voice in 4.19).
- DV-6: B (raise the first-paint limits).
- DV-7: A (30 minutes).
- DV-8: B (Talk stays with its thread until told).

## 12. Sources

- Code: `packages/core/src/voice/*`, `routes/voice.ts`, `endless/service.ts`,
  `sessions/thread-messages.ts`, `sessions/service.ts`, `structured/manager.ts`, `status/service.ts`,
  `sessions/pty-message.ts`, `packages/web/src/hooks/useVoiceSession.ts`,
  `packages/web/scripts/check-bundle.mjs`, `docs/voice-mode.md`, `docs/releases/v4.17.0.md`.
- Branch `feat/thread-voice` at `dc3fc9bd`.
- OpenAI: pricing, the voice latency and cost guide, the Realtime VAD and conversations guides, the
  data controls page (read 2026-11-30).
- Anthropic: models overview, fast mode, the latency cookbook and the low-latency voice cookbook
  (read 2026-11-30); the `claude-api` skill for model ids and prices.
- Deepgram, ElevenLabs, Cartesia, AssemblyAI, Recall.ai pricing and docs; WebKit bugs 236509 and
  233419; the Google Meet release notes (read 2026-11-30).
- The probe scripts and their raw output are not in the repository. They ran from a scratch folder.
