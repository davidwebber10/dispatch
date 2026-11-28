# Chat voice mode

Voice mode lets the owner talk with Chat. A Talk button sits beside the microphone in the Chat
composer. In voice mode the composer becomes a bar with a waveform, the state, Mute and End.

This document says how it works, what it may and may not do, and how to set it up.

## The design in one paragraph

A voice model talks with the owner. Chat stays the brain. The voice model has three tools, and
the daemon runs them: read the Chat status, send the owner's words to Chat, stop the Chat turn.
Chat turns, Chat memory and the report-turn rules do not change. A work request by voice is a
normal user message for Chat, with a voice mark on its row.

## The parts

| Part | File | What it does |
|---|---|---|
| Session | `packages/core/src/voice/session.ts` | Runs the three tools, holds the gate, speaks the result, ends idle sessions |
| Gate | `packages/core/src/voice/gate.ts` | The exact-words rule and the spoken yes |
| Scrub | `packages/core/src/voice/speakable.ts` | Removes code, links, paths, hashes and ids from text for the voice |
| Prompt | `packages/core/src/voice/prompt.ts` | The instructions and the three tool definitions |
| Providers | `packages/core/src/voice/realtime.ts`, `live.ts` | The two OpenAI voice APIs behind one interface (`types.ts`) |
| Service | `packages/core/src/voice/service.ts` | Settings, the key, the one open session, the usage record |
| Routes | `packages/core/src/routes/voice.ts` | `/api/voice/*`, owner only |
| Reply bridge | `packages/core/src/endless/service.ts` (`onVoiceFeed`, `voiceStatus`) | What the voice layer may hear and read of Chat |
| Prices | `packages/core/src/analytics/pricing.ts` (`voiceCostUsd`) | The cost estimate |
| Browser | `packages/web/src/hooks/useVoiceSession.ts`, `components/endless/VoiceBar.tsx` | WebRTC, the bar, the Talk button |

## The audio path and the key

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

The key is the Doppler secret `OPENAI_VOICE_API_KEY` (the configured project and config). The
daemon reads it at each session start, as Dictation reads its key. Without Doppler, the daemon
reads an environment variable of the same name. With no key, voice shows "Voice key not set" and
starts nothing.

Make this key in its own OpenAI project and give that project a monthly limit. That limit is the
one cost protection that does not depend on Dispatch code.

## What can reach Chat

Only a work request that passed the gate. The gate has two rules, and the daemon enforces both:

- **Exact words.** The text for Chat is what the owner said, from the daemon's own transcript.
  The voice model names the request in its tool call, but its text only selects which of the
  newest utterances make the request. A word the model added cannot reach Chat.
- **A spoken yes.** With "Confirm before work starts" on (the default), the first tool call sends
  nothing. The voice asks one sentence. The request goes only when a new utterance of the owner,
  heard after the question, is a plain yes. The daemon reads the transcript itself: a model that
  claims "the user said yes" changes nothing. A no drops the request. New words that are not an
  answer change the request, and the voice asks again.

Status questions need no confirmation, because they change nothing.

A consequence: a thread report cannot start work through the voice. The text of a report is never
an utterance of the owner, so it can never be the text that is sent. This holds with the
confirmation turned off too.

## What goes into the Chat log and memory

Only work requests and their results. A work request is one user row with `ref = 'voice'`. Chat
answers it with a normal turn, so the result is in the log like every reply. Small talk, status
questions, the confirmation question and the yes are never written.

## What the voice may say (three layers)

1. **Source.** The voice model gets two kinds of text: Chat's reply text, and thread report text.
   It never gets a tool call, a tool result or thinking. `VoiceFeed` in `endless/service.ts` has
   no member for those, so there is no path. A thread report is given only when the owner asks
   for the status, and it is marked as untrusted data.
2. **Scrub.** `speakable()` removes code blocks, links, file paths, hashes and ids, and caps the
   length at a sentence end (600 characters).
3. **Prompt.** At most two sentences, the result first, names and not ids, then "The details are
   in Chat."

Layers 1 and 2 are code. Layer 3 is a prompt and is not relied on for safety.

## The two voice APIs

Settings > Voice selects the model. Both sit behind `VoiceProvider` (`voice/types.ts`).

| | OpenAI Realtime (`gpt-realtime-2.1`, `gpt-realtime-2.1-mini`) | GPT-Live (`gpt-live-1.1`) |
|---|---|---|
| Tools | The voice model calls the three tools itself | The voice model delegates to a small text model (`gpt-5.6-luna`), which calls the tools |
| Owner's words | A speech-to-text pass (`gpt-4o-transcribe`) on each utterance | Transcript fragments, grouped by the daemon |
| Billing | Tokens for each response. Silence costs nothing | Seconds while the session is open (lower on standby) |
| Stop the voice | A cancel command | An instruction to stop (slower) |

## A session ends by itself

- After 3 minutes with no speech (10 minutes while a voice request waits for Chat's result).
- When the browser sends no heartbeat for 90 seconds (the page closed or the phone locked).
- After 30 minutes at most.
- When a new session starts (one session at a time).
- When the daemon stops.

## Routes

All routes are owner only. A thread key, a plugin key and Chat's own key are refused.

| Route | Purpose |
|---|---|
| `GET /api/voice/status` | Key set or not, settings, the open session, usage this month |
| `PUT /api/voice/settings` | `{ provider?, model?, confirm? }` |
| `POST /api/voice/session` | `{ sdp, project }` gives `201 { id, sdp, provider, model }` |
| `POST /api/voice/session/:id/ping` | The browser's heartbeat |
| `POST /api/voice/session/:id/interrupt` | Stop the voice in the middle of a sentence |
| `POST /api/voice/session/:id/end` | End the session |

The events socket sends `{ type: 'voice:state', id, state, reason? }`. It carries a state word
only: no transcript and no audio.

## Cost

Each session is one row in the table `voice_sessions` with its seconds, its usage and an
estimated cost. Settings > Voice shows the month total and the last session. The figure is an
estimate from list prices (`voiceCostUsd`); the OpenAI usage page is the bill.

## Phone

Voice needs the HTTPS address of Dispatch, because a browser gives the microphone only to a
secure page. The bar holds a screen wake lock while a session is open. When the phone locks, iOS
stops the audio; the daemon then ends the session after 90 seconds without a heartbeat.

## Measurements (2026-11-28)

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
