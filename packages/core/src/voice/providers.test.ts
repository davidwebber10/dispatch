import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { RealtimeControl, createRealtimeProvider, realtimeSessionConfig } from './realtime.js';
import { LiveControl, createLiveProvider, liveSessionConfig } from './live.js';
import { VOICE_TOOLS } from './prompt.js';
import { VoiceProviderError, type VoiceEvent } from './types.js';

/** A socket the test drives: `feed` is the provider talking, `sent` is what the daemon wrote. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.readyState = 3; this.emit('close'); }
  feed(ev: unknown): void { this.emit('message', JSON.stringify(ev)); }
  types(): string[] { return this.sent.map((s) => s.type); }
}
const collect = (c: { on(l: (e: VoiceEvent) => void): void }) => { const got: VoiceEvent[] = []; c.on((e) => got.push(e)); return got; };

afterEach(() => { vi.useRealTimers(); });

describe('the Realtime control connection', () => {
  const make = () => { const ws = new FakeSocket(); const hangup = vi.fn(async () => {}); const c = new RealtimeControl(ws, hangup); return { ws, c, got: collect(c), hangup }; };

  it('update (a retarget, 4.18.0) replaces the instructions and the tools on the same call', () => {
    const { ws, c } = make();
    ws.readyState = 1;
    c.update({ instructions: 'new target', tools: [{ type: 'function', name: 'thread_status', description: 'd', parameters: { type: 'object', properties: {}, required: [] } }] });
    expect(ws.sent).toEqual([{ type: 'session.update', session: { type: 'realtime', instructions: 'new target', tools: [expect.objectContaining({ name: 'thread_status' })], tool_choice: 'auto' } }]);
  });

  it('turns the provider events into the common events', () => {
    const { ws, got } = make();
    ws.emit('open');
    ws.feed({ type: 'input_audio_buffer.speech_started', item_id: 'i1' });
    ws.feed({ type: 'input_audio_buffer.speech_stopped', item_id: 'i1' });
    ws.feed({ type: 'input_audio_buffer.committed', item_id: 'i1' });
    ws.feed({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'i1', transcript: ' Fix the login test. ', usage: { type: 'tokens', input_tokens: 26, output_tokens: 9 } });
    ws.feed({ type: 'response.created' });
    ws.feed({ type: 'response.output_audio_transcript.delta', delta: 'Ok' });
    ws.feed({ type: 'response.function_call_arguments.done', call_id: 'call_1', name: 'start_work', arguments: '{"brief":"Fix the login test"}' });
    expect(got).toEqual([
      { type: 'ready' },
      { type: 'user_speech', speaking: true },
      { type: 'user_speech', speaking: false },
      { type: 'user_transcript', text: 'Fix the login test.' },
      { type: 'assistant_text', delta: 'Ok' },
      { type: 'assistant_speech', speaking: true },
      { type: 'tool_call', id: 'call_1', name: 'start_work', args: { brief: 'Fix the login test' } },
    ]);
  });

  it('gives what the voice said, for the record of the talk', () => {
    const { ws, got } = make();
    ws.feed({ type: 'response.output_audio_transcript.done', transcript: ' Is that only in the dispatch project? ' });
    ws.feed({ type: 'response.output_audio_transcript.done', transcript: '  ' });
    expect(got).toEqual([{ type: 'assistant_transcript', text: 'Is that only in the dispatch project?' }]);
  });

  it('a tool call with bad JSON has no arguments', () => {
    const { ws, got } = make();
    ws.feed({ type: 'response.function_call_arguments.done', call_id: 'c', name: 'chat_status', arguments: '{oops' });
    expect(got).toEqual([{ type: 'tool_call', id: 'c', name: 'chat_status', args: {} }]);
  });

  it('counts tokens once per response, with cached input apart', () => {
    const { ws, got } = make();
    ws.feed({ type: 'response.created' });
    ws.feed({ type: 'response.done', response: { usage: { input_tokens: 132, output_tokens: 121, input_token_details: { text_tokens: 119, audio_tokens: 13, cached_tokens: 64, cached_tokens_details: { text_tokens: 60, audio_tokens: 4 } }, output_token_details: { text_tokens: 30, audio_tokens: 91 } } } });
    const usage = got.find((e) => e.type === 'usage') as Extract<VoiceEvent, { type: 'usage' }>;
    expect(usage.usage).toMatchObject({ textIn: 59, cachedTextIn: 60, audioIn: 9, cachedAudioIn: 4, textOut: 30, audioOut: 91, responses: 1 });
  });

  it('a tool result waits until the response that made the call is done, then asks for one new response', () => {
    const { ws, c } = make();
    ws.feed({ type: 'response.created' });
    ws.feed({ type: 'response.function_call_arguments.done', call_id: 'call_1', name: 'chat_status', arguments: '{}' });
    c.toolResult('call_1', { chat: 'idle' });
    expect(ws.sent).toEqual([]);
    ws.feed({ type: 'response.done', response: {} });
    expect(ws.sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: '{"chat":"idle"}' } },
      { type: 'response.create' },
    ]);
  });

  it('something to say waits while the owner speaks and while the voice answers', () => {
    vi.useFakeTimers();
    const { ws, c } = make();
    ws.feed({ type: 'input_audio_buffer.speech_started' });
    c.say('CHAT RESULT: done');
    expect(ws.sent).toEqual([]);
    ws.feed({ type: 'input_audio_buffer.speech_stopped' });
    ws.feed({ type: 'response.created' });
    vi.advanceTimersByTime(2000);
    expect(ws.sent).toEqual([]);
    ws.feed({ type: 'response.done', response: {} });
    expect(ws.types()).toEqual(['conversation.item.create', 'response.create']);
    expect(ws.sent[0].item).toEqual({ type: 'message', role: 'system', content: [{ type: 'input_text', text: 'CHAT RESULT: done' }] });
  });

  it('with no answer of the model after the owner stops, what waits goes after a short time', () => {
    vi.useFakeTimers();
    const { ws, c } = make();
    ws.feed({ type: 'input_audio_buffer.speech_started' });
    c.say('later');
    ws.feed({ type: 'input_audio_buffer.speech_stopped' });
    vi.advanceTimersByTime(900);
    expect(ws.types()).toEqual(['conversation.item.create', 'response.create']);
  });

  it('settle waits for the transcript of a committed utterance, and not longer than its limit', async () => {
    vi.useFakeTimers();
    const { ws, c } = make();
    await c.settle(1000); // nothing waits: at once
    ws.feed({ type: 'input_audio_buffer.committed', item_id: 'i1' });
    let done = false;
    void c.settle(1000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(false);
    ws.feed({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'i1', transcript: 'yes' });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    ws.feed({ type: 'input_audio_buffer.committed', item_id: 'i2' });
    done = false;
    void c.settle(1000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1100);
    expect(done).toBe(true);
  });

  it('interrupt cancels the response and clears the audio that waits to play', () => {
    const { ws, c } = make();
    ws.feed({ type: 'response.created' });
    c.interrupt();
    expect(ws.types()).toEqual(['response.cancel', 'output_audio_buffer.clear']);
  });

  it('close hangs up the call at the provider and closes the socket, once', async () => {
    const { ws, c, hangup, got } = make();
    await c.close();
    await c.close();
    expect(hangup).toHaveBeenCalledTimes(1);
    expect(ws.readyState).toBe(3);
    expect(got.some((e) => e.type === 'closed')).toBe(false); // our own close is not "the provider closed"
  });

  it('a socket that closes by itself reports closed', () => {
    const { ws, got } = make();
    ws.close();
    expect(got).toEqual([{ type: 'closed', reason: 'the control connection closed' }]);
  });
});

describe('the Realtime provider: the SDP exchange', () => {
  const input = { key: 'sk-test-key', model: 'gpt-realtime-2.1-mini', offerSdp: 'v=0\r\no=offer', instructions: 'be short', tools: VOICE_TOOLS };

  it('posts the offer and the session with the key, and attaches to the call it names', async () => {
    const calls: { url: string; init: any }[] = [];
    const sockets: { url: string; key: string }[] = [];
    const provider = createRealtimeProvider({
      fetch: (async (url: string, init: any) => { calls.push({ url, init }); return new Response('v=0\r\no=answer', { status: 201, headers: { Location: '/v1/realtime/calls/rtc_abc123' } }); }) as any,
      socket: (url, key) => { sockets.push({ url, key }); return new FakeSocket(); },
    });
    const r = await provider.createCall(input);
    expect(r).toMatchObject({ answerSdp: 'v=0\r\no=answer', callId: 'rtc_abc123' });
    expect(calls[0].url).toBe('https://api.openai.com/v1/realtime/calls');
    expect(calls[0].init.headers.Authorization).toBe('Bearer sk-test-key');
    const form = calls[0].init.body as FormData;
    expect(form.get('sdp')).toBe('v=0\r\no=offer');
    const session = JSON.parse(String(form.get('session')));
    expect(session).toMatchObject({ type: 'realtime', model: 'gpt-realtime-2.1-mini', instructions: 'be short', tool_choice: 'auto' });
    // DV-4 (4.18.0): the server ends the owner's turn after 300 ms of silence (was 500).
    expect(session.audio.input.turn_detection).toMatchObject({ type: 'server_vad', silence_duration_ms: 300 });
    expect(session.tools.map((t: any) => t.name)).toEqual(['chat_status', 'read_thread', 'search_memory', 'look_up', 'start_work', 'stop_chat_turn', 'jira_search', 'jira_issue', 'jira_comments', 'gmail_search', 'gmail_message', 'calendar_events', 'meetings_find', 'meeting_read', 'meetings_upcoming', 'transcripts_search', 'list_files', 'read_file', 'find_tool', 'call_tool', 'send_to_user']);
    expect(session.audio.input.transcription.model).toBeTruthy(); // the daemon needs the owner's words
    expect(sockets).toEqual([{ url: 'wss://api.openai.com/v1/realtime?call_id=rtc_abc123', key: 'sk-test-key' }]);
  });

  it('a refusal becomes a provider error with the provider message and no key in it', async () => {
    const provider = createRealtimeProvider({ fetch: (async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided.' } }), { status: 401 })) as any, socket: () => new FakeSocket() });
    const err = await provider.createCall(input).catch((e) => e);
    expect(err).toBeInstanceOf(VoiceProviderError);
    expect(err.status).toBe(401);
    expect(err.message).toBe('Incorrect API key provided.');
    expect(err.message).not.toContain('sk-test-key');
  });

  it('the session has the read tools, the kickoff and the stop, and no other tool', () => {
    expect((realtimeSessionConfig(input).tools as any[]).map((t) => t.name)).toEqual(['chat_status', 'read_thread', 'search_memory', 'look_up', 'start_work', 'stop_chat_turn', 'jira_search', 'jira_issue', 'jira_comments', 'gmail_search', 'gmail_message', 'calendar_events', 'meetings_find', 'meeting_read', 'meetings_upcoming', 'transcripts_search', 'list_files', 'read_file', 'find_tool', 'call_tool', 'send_to_user']);
  });
});

describe('the GPT-Live control connection', () => {
  const make = (gap = 1000) => { const ws = new FakeSocket(); const c = new LiveControl(ws, gap); return { ws, c, got: collect(c) }; };
  const fnCall = (id: string, event_id: string) => ({ type: 'response.event', event_id, delegation_id: 'd1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: id, name: 'chat_status', arguments: '{}' } } });

  it('makes utterances and the speaking state from the transcript fragments', () => {
    vi.useFakeTimers();
    const { ws, got } = make();
    ws.feed({ type: 'session.input_transcript.delta', event_id: 'a', delta: ' Fix the' });
    ws.feed({ type: 'session.input_transcript.delta', event_id: 'b', delta: ' login test' });
    vi.advanceTimersByTime(1100);
    ws.feed({ type: 'session.output_transcript.delta', event_id: 'c', delta: ' Sure' });
    vi.advanceTimersByTime(1100);
    expect(got).toEqual([
      { type: 'user_speech', speaking: true },
      { type: 'user_speech', speaking: false },
      { type: 'user_transcript', text: 'Fix the login test' },
      { type: 'assistant_text', delta: ' Sure' },
      { type: 'assistant_speech', speaking: true },
      { type: 'assistant_transcript', text: 'Sure' },
      { type: 'assistant_speech', speaking: false },
    ]);
  });

  it('a tool call closes the utterance first, so the gate reads the full words', () => {
    const { ws, got } = make();
    ws.feed({ type: 'session.input_transcript.delta', event_id: 'a', delta: ' What is Chat doing' });
    ws.feed(fnCall('call_1', 'e1'));
    expect(got.map((e) => e.type)).toEqual(['user_speech', 'user_speech', 'user_transcript', 'tool_call']);
  });

  it('an event that the attach replays does not run a tool twice', () => {
    const { ws, got } = make();
    ws.feed(fnCall('call_1', 'e1'));
    ws.feed(fnCall('call_1', 'e1'));
    expect(got.filter((e) => e.type === 'tool_call')).toHaveLength(1);
  });

  it('returns a tool result as a function output, then asks the backend to go on', () => {
    const { ws, c } = make();
    c.toolResult('call_1', { status: 'sent' });
    expect(ws.sent.map(({ event_id: _e, ...rest }) => rest)).toEqual([
      { type: 'response.item.create', item: { type: 'function_call_output', call_id: 'call_1', output: '{"status":"sent"}' } },
      { type: 'response.create' },
    ]);
    expect(new Set(ws.sent.map((s) => s.event_id)).size).toBe(2);
  });

  it('says a result on the spoken channel', () => {
    const { ws, c } = make();
    c.say('CHAT RESULT: done');
    expect(ws.sent[0]).toMatchObject({ type: 'session.commentary.append', delegation_id: null, content: 'CHAT RESULT: done' });
  });

  it('the billed seconds are a running total, and a backend response is counted once', () => {
    const { ws, got } = make();
    ws.feed({ type: 'session.usage.updated', event_id: 'u1', usage: { seconds: 12 } });
    ws.feed({ type: 'session.usage.updated', event_id: 'u2', usage: { seconds: 15 } });
    const done = (event_id: string) => ({ type: 'response.event', event_id, event: { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 946, input_tokens_details: { cached_tokens: 100 }, output_tokens: 27 } } } });
    ws.feed(done('r1'));
    ws.feed(done('r2'));
    const last = got.filter((e) => e.type === 'usage').pop() as Extract<VoiceEvent, { type: 'usage' }>;
    expect(last.usage).toMatchObject({ seconds: 15, backendIn: 846, backendCachedIn: 100, backendOut: 27, responses: 1 });
  });

  it('close asks for the end and takes the final seconds from session.closed', async () => {
    const { ws, c, got } = make();
    const closing = c.close();
    expect(ws.sent[0]).toMatchObject({ type: 'session.close' });
    ws.feed({ type: 'session.closed', event_id: 'z', reason: 'close_requested', usage: { seconds: 42 } });
    expect((await closing).seconds).toBe(42);
    expect(got.some((e) => e.type === 'closed')).toBe(false);
  });

  it('a session the provider closed reports closed', () => {
    const { ws, got } = make();
    ws.feed({ type: 'session.closed', event_id: 'z', reason: 'expired', usage: { seconds: 9 } });
    expect(got).toEqual([{ type: 'closed', reason: 'expired' }]);
  });
});

describe('the GPT-Live provider: the SDP exchange', () => {
  const input = { key: 'sk-test-key', model: 'gpt-live-1.1', offerSdp: 'v=0\r\no=offer', instructions: 'be short', tools: VOICE_TOOLS };

  it('posts JSON with the offer and attaches to the session it names', async () => {
    const calls: { url: string; init: any }[] = [];
    const sockets: string[] = [];
    const provider = createLiveProvider({
      backendInstructions: () => 'run the tools',
      fetch: (async (url: string, init: any) => { calls.push({ url, init }); return new Response(JSON.stringify({ session: { id: 'live_u0_abc' }, transport: { type: 'webrtc', sdp: 'v=0\r\no=answer' } }), { status: 201 }); }) as any,
      socket: (url) => { sockets.push(url); return new FakeSocket(); },
    });
    const r = await provider.createCall(input);
    expect(r).toMatchObject({ answerSdp: 'v=0\r\no=answer', callId: 'live_u0_abc' });
    const body = JSON.parse(calls[0].init.body);
    expect(calls[0].url).toBe('https://api.openai.com/v1/live/sessions');
    expect(body.transport).toEqual({ type: 'webrtc', sdp: 'v=0\r\no=offer' });
    expect(body.session.model).toBe('gpt-live-1.1');
    expect(body.session.delegation.type).toBe('responses');
    expect(body.session.delegation.responses.tools.map((t: any) => t.name)).toEqual(['chat_status', 'read_thread', 'search_memory', 'look_up', 'start_work', 'stop_chat_turn', 'jira_search', 'jira_issue', 'jira_comments', 'gmail_search', 'gmail_message', 'calendar_events', 'meetings_find', 'meeting_read', 'meetings_upcoming', 'transcripts_search', 'list_files', 'read_file', 'find_tool', 'call_tool', 'send_to_user']);
    expect(body.session.delegation.responses.instructions).toBe('run the tools');
    expect(sockets).toEqual(['wss://api.openai.com/v1/live/sessions/live_u0_abc/attach']);
  });

  it('the session waits for speech and goes to standby when it is silent', () => {
    const cfg = liveSessionConfig(input, 'x') as any;
    expect(cfg.wake_policy).toEqual({ type: 'speech' });
    expect(cfg.idle_timeout_s).toBeGreaterThanOrEqual(5);
    expect(cfg.idle_timeout_s).toBeLessThanOrEqual(60);
  });
});
