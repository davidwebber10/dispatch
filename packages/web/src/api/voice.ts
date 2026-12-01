/**
 * Chat voice mode: the shapes of the daemon's `/api/voice` routes and of its `voice:state` event.
 *
 * Types only, on purpose. The voice session (components/voice/, in the "voice" chunk) and
 * Settings > Voice (in the Settings chunk) both read these. A module with code that two lazy views
 * share goes to the "views" chunk, which the desktop loads before its first screen. Each of the two
 * calls `apiRequest` (api/client.ts) itself, so no voice code is in a first-paint path.
 *
 * The browser sends every voice request to the daemon. It holds no API key and no token, and it
 * calls no provider over HTTP: only the WebRTC media and data connection goes to the provider.
 */

/** What the session does now. `ended` is the last state of a session. */
export type VoiceState = 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'confirming' | 'ended';

/** Why a session ended. */
export type VoiceEndReason = 'user' | 'idle' | 'lost' | 'error' | 'replaced' | 'max';

/** The keys that voice can use (4.18 voice providers). The browser has only the NAMES of their secrets. */
export type VoiceKeyId = 'openai' | 'cartesia' | 'elevenlabs' | 'deepgram';
/** The speech-to-text of a pipeline provider. */
export type VoiceStt = 'openai' | 'deepgram';

export interface VoiceSettings {
  provider: string;
  model: string;
  /** The name of the secret that holds the OpenAI key. Empty: no secret is picked. Only the name is here, never the value. */
  secretName: string;
  /** 4.18: the secret NAME of each key ('' = none). A daemon before 4.18 sends none. */
  keys?: Partial<Record<VoiceKeyId, string>>;
  /** 4.18: the picked voice id of each provider. */
  voices?: Record<string, string>;
  /** 4.18: the speech-to-text of the pipeline providers. */
  stt?: VoiceStt;
}

/** PUT /api/voice/settings: any of these. */
export interface VoiceSettingsPatch {
  provider?: string;
  model?: string;
  secretName?: string;
  keys?: Partial<Record<VoiceKeyId, string>>;
  voice?: { provider: string; id: string };
  stt?: VoiceStt;
}

/** `none`: no secret is picked. `missing`: the picked secret has no value, or Doppler is not connected. `ok`: voice can start. */
export type VoiceKeyState = 'ok' | 'none' | 'missing';

/**
 * One provider. `webrtc`: the audio goes between the browser and the provider (OpenAI Realtime,
 * GPT-Live). `pipeline`: the audio goes through the daemon over a WebSocket (Cartesia, ElevenLabs,
 * Deepgram). `keyState` is `ok` only when every key that the provider needs resolves (a pipeline
 * provider also needs the speech-to-text key). The 4.18 fields are missing from an older daemon.
 */
export interface VoiceProviderInfo {
  id: string;
  label: string;
  models: string[];
  kind?: 'webrtc' | 'pipeline';
  keyState?: VoiceKeyState;
  needsKey?: VoiceKeyId;
  defaultVoice?: string;
}

/** GET /api/voice/voices?provider=<id> */
export interface VoiceInfo { id: string; name: string; description?: string; gender?: string; language?: string }
export interface VoiceList { voices: VoiceInfo[]; source: 'api' | 'curated' }

export interface VoiceUsage {
  monthUsd: number;
  monthSeconds: number;
  monthSessions: number;
  last: null | { usd: number; seconds: number; model: string; endedAt: number };
}

/** GET /api/voice/status */
export interface VoiceStatus {
  keyState: VoiceKeyState;
  /** The same as `keyState === 'ok'`. */
  keySet: boolean;
  settings: VoiceSettings;
  providers: VoiceProviderInfo[];
  /** The daemon ends a silent session after this many seconds. */
  idleEndSeconds: number;
  session: null | { id: string; state: VoiceState; provider: string; model: string; startedAt: number; target?: VoiceTargetInfo | null };
  /** 4.18: the state of each key by itself (a pipeline provider's `keyState` folds in the speech-to-text key). */
  keyStates?: Partial<Record<VoiceKeyId, VoiceKeyState>>;
  usage: VoiceUsage;
}

/**
 * What a session talks to (4.18): Chat, or one thread. The browser sends this in
 * POST /api/voice/session and POST /api/voice/session/:id/target.
 */
export type VoiceTargetRef = { kind: 'chat'; project: string | null } | { kind: 'thread'; id: string };

/** The target as the daemon names it: `id` is 'chat' or the thread's terminal id, `label` is the name to show. */
export interface VoiceTargetInfo { kind: 'chat' | 'thread'; id: string; label: string }

/** POST /api/voice/session: `sdp` is the SDP answer. A daemon before 4.18 sends no `target`. */
export interface VoiceSessionAnswer { id: string; sdp: string; provider: string; model: string; target?: VoiceTargetInfo }

/** POST /api/voice/session { target, transport: 'ws' } for a pipeline provider: the audio goes over /api/voice/session/<id>/audio. */
export interface VoicePipelineAnswer {
  id: string;
  transport: 'ws';
  audio?: { sampleRate: number; format: 'pcm16' };
  provider: string;
  model: string;
  target?: VoiceTargetInfo;
}

/** POST /api/voice/session/:id/target. 404 `no_session`, 400 `bad_target`. */
export interface VoiceRetargetAnswer { ok: true; target: VoiceTargetInfo }

/** The `voice:target` event: after a start and after each change of target. */
export interface VoiceTargetEvent { type: 'voice:target'; id: string; target: VoiceTargetInfo }

/** The `voice:state` event of the events socket. */
export interface VoiceStateEvent { type: 'voice:state'; id: string; state: VoiceState; reason?: VoiceEndReason; error?: string }
