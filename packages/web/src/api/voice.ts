/**
 * Chat voice mode: the shapes of the daemon's `/api/voice` routes and of its `voice:state` event.
 *
 * Types only, on purpose. The session hook (hooks/useVoiceSession.ts, in the Chat chunk) and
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

export interface VoiceSettings {
  provider: string;
  model: string;
  /** The name of the secret that holds the OpenAI key. Empty: no secret is picked. Only the name is here, never the value. */
  secretName: string;
}

/** `none`: no secret is picked. `missing`: the picked secret has no value, or Doppler is not connected. `ok`: voice can start. */
export type VoiceKeyState = 'ok' | 'none' | 'missing';

export interface VoiceProviderInfo { id: string; label: string; models: string[] }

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
  session: null | { id: string; state: VoiceState; provider: string; model: string; startedAt: number };
  usage: VoiceUsage;
}

/** POST /api/voice/session: `sdp` is the SDP answer. */
export interface VoiceSessionAnswer { id: string; sdp: string; provider: string; model: string }

/** The `voice:state` event of the events socket. */
export interface VoiceStateEvent { type: 'voice:state'; id: string; state: VoiceState; reason?: VoiceEndReason; error?: string }
