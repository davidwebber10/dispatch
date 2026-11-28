/**
 * Voice mode: the daemon's voice service (2026-11-28). One per daemon.
 *
 * It owns: the settings (which voice API and model, the confirmation switch), the key lookup, the
 * one open session, and the record of what each session used and cost.
 *
 * THE KEY (owner decision V-5). The daemon reads the secret `OPENAI_VOICE_API_KEY` from Doppler at
 * each session start, the way Dictation reads its key (transcription/service.ts). It is a key of
 * its own, in its own OpenAI project with a monthly limit, so a forgotten session cannot cost more
 * than that limit. The browser never gets it, and no short-lived token is made for the browser
 * either: the daemon does the SDP exchange. Without Doppler, an environment variable of the same
 * name is read. No key: voice shows "voice key not set" and starts nothing.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import type { EventBroadcaster } from '../ws/events.js';
import type { EndlessService } from '../endless/service.js';
import { voiceCostUsd } from '../analytics/pricing.js';
import { VoiceSession, IDLE_END_MS, type ChatPort } from './session.js';
import { VoiceProviderError, type VoiceEndReason, type VoiceProvider, type VoiceProviderId, type VoiceState, type VoiceUsage } from './types.js';
import { VOICE_TOOLS, backendInstructions, voiceInstructions } from './prompt.js';
import { createRealtimeProvider, REALTIME_TRANSCRIBE_MODEL } from './realtime.js';
import { createLiveProvider, LIVE_BACKEND_MODEL } from './live.js';

export const VOICE_KEY_SECRET = 'OPENAI_VOICE_API_KEY';
export const VOICE_STATE_KEY = 'voice_settings';
/** An SDP offer of one audio track and one data channel is a few KB. */
const MAX_SDP = 64 * 1024;
const KEY_CHECK_MS = 30_000;

export interface VoiceSettings { provider: VoiceProviderId; model: string; confirm: boolean }
/**
 * The default voice: the Realtime mini model. Measured on 2026-11-28 (see the release notes of this
 * branch): it gives the first sound soonest and costs least per talk hour of the three.
 */
export const DEFAULT_VOICE: VoiceSettings = { provider: 'realtime', model: 'gpt-realtime-2.1-mini', confirm: true };

export class VoiceError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

interface SecretsLike { getSecret(name: string): Promise<string | null> }

export interface VoiceServiceOptions {
  db: Database.Database;
  secrets: SecretsLike;
  broadcaster: EventBroadcaster;
  /** Chat. Absent or not started: voice cannot start. */
  chat: () => EndlessService | undefined;
  providers?: VoiceProvider[];
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Chat as a voice session sees it. The voice mark is set here: only this path makes a voice row. */
export function chatPort(svc: EndlessService): ChatPort {
  return {
    send: (text, project) => svc.send({ text, project, images: [], voice: true }),
    stop: () => svc.stopTurn(),
    status: () => svc.voiceStatus(),
    onFeed: (listener) => svc.onVoiceFeed(listener),
  };
}

export function initVoiceSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      seconds REAL NOT NULL DEFAULT 0,
      reason TEXT,
      usage TEXT,
      cost_usd REAL
    );
    CREATE INDEX IF NOT EXISTS voice_sessions_started ON voice_sessions(started_at);
  `);
}

export class VoiceService {
  private readonly providers: Map<VoiceProviderId, VoiceProvider>;
  private readonly now: () => number;
  private session: VoiceSession | null = null;
  private sessionMeta: { provider: VoiceProviderId; model: string } | null = null;
  private keyKnown: { at: number; set: boolean } | null = null;

  constructor(private readonly o: VoiceServiceOptions) {
    this.now = o.now ?? Date.now;
    const list = o.providers ?? [
      createRealtimeProvider(),
      createLiveProvider({ backendInstructions: () => backendInstructions({ confirm: this.settings().confirm }) }),
    ];
    this.providers = new Map(list.map((p) => [p.id, p]));
    initVoiceSchema(o.db);
    // A session that was open when the daemon stopped has no end: close its record (its call ended with the daemon's socket).
    o.db.prepare("UPDATE voice_sessions SET ended_at = started_at, reason = 'lost' WHERE ended_at IS NULL").run();
  }

  // --- settings ----------------------------------------------------------
  settings(): VoiceSettings {
    let raw: Partial<VoiceSettings> = {};
    try { raw = JSON.parse(appState.get(this.o.db, VOICE_STATE_KEY) ?? '{}') ?? {}; } catch { /* a broken value reads as the defaults */ }
    const provider = raw.provider && this.providers.has(raw.provider) ? raw.provider : DEFAULT_VOICE.provider;
    const models = this.providers.get(provider)?.models ?? [];
    const model = raw.model && models.includes(raw.model) ? raw.model : (provider === DEFAULT_VOICE.provider && models.includes(DEFAULT_VOICE.model) ? DEFAULT_VOICE.model : models[0] ?? DEFAULT_VOICE.model);
    return { provider, model, confirm: raw.confirm !== false };
  }

  setSettings(change: { provider?: unknown; model?: unknown; confirm?: unknown }): VoiceSettings {
    const cur = this.settings();
    const next: VoiceSettings = { ...cur };
    if (change.provider !== undefined) {
      if (typeof change.provider !== 'string' || !this.providers.has(change.provider as VoiceProviderId)) throw new VoiceError('That voice API is not known.', 400, 'bad_setting');
      next.provider = change.provider as VoiceProviderId;
    }
    const models = this.providers.get(next.provider)!.models;
    if (change.model !== undefined) {
      if (typeof change.model !== 'string' || !models.includes(change.model)) throw new VoiceError('That voice model is not known for this voice API.', 400, 'bad_setting');
      next.model = change.model;
    } else if (!models.includes(next.model)) next.model = models[0];
    if (change.confirm !== undefined) {
      if (typeof change.confirm !== 'boolean') throw new VoiceError('confirm must be true or false.', 400, 'bad_setting');
      next.confirm = change.confirm;
    }
    appState.set(this.o.db, VOICE_STATE_KEY, JSON.stringify(next));
    return next;
  }

  // --- the key -----------------------------------------------------------
  private async key(): Promise<string | null> {
    let key: string | null = null;
    try { key = await this.o.secrets.getSecret(VOICE_KEY_SECRET); } catch { /* Doppler is not connected, or the secret is not there */ }
    key = (key || (this.o.env ?? process.env)[VOICE_KEY_SECRET] || '').trim() || null;
    this.keyKnown = { at: this.now(), set: !!key };
    return key;
  }

  private async keySet(): Promise<boolean> {
    if (this.keyKnown && this.now() - this.keyKnown.at < KEY_CHECK_MS) return this.keyKnown.set;
    return !!(await this.key());
  }

  // --- status ------------------------------------------------------------
  async status(): Promise<Record<string, unknown>> {
    const s = this.session && !this.session.isEnded ? this.session : null;
    return {
      keySet: await this.keySet(),
      keySecret: VOICE_KEY_SECRET,
      settings: this.settings(),
      providers: [...this.providers.values()].map((p) => ({ id: p.id, label: p.label, models: p.models })),
      idleEndSeconds: Math.round(IDLE_END_MS / 1000),
      session: s && this.sessionMeta ? { id: s.id, state: s.state, provider: this.sessionMeta.provider, model: this.sessionMeta.model, startedAt: s.startedAt } : null,
      usage: this.usageSummary(),
    };
  }

  usageSummary(): { monthUsd: number; monthSeconds: number; monthSessions: number; last: { usd: number; seconds: number; model: string; endedAt: number } | null } {
    const d = new Date(this.now());
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const m = this.o.db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd, COALESCE(SUM(seconds), 0) AS seconds, COUNT(*) AS n FROM voice_sessions WHERE started_at >= ?').get(monthStart) as { usd: number; seconds: number; n: number };
    const last = this.o.db.prepare('SELECT cost_usd, seconds, model, ended_at FROM voice_sessions WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1').get() as { cost_usd: number | null; seconds: number; model: string; ended_at: number } | undefined;
    return {
      monthUsd: m.usd, monthSeconds: m.seconds, monthSessions: m.n,
      last: last ? { usd: last.cost_usd ?? 0, seconds: last.seconds, model: last.model, endedAt: last.ended_at } : null,
    };
  }

  // --- sessions ----------------------------------------------------------
  async start(input: { sdp: unknown; project: unknown }): Promise<{ id: string; sdp: string; provider: VoiceProviderId; model: string }> {
    const sdp = typeof input.sdp === 'string' ? input.sdp : '';
    if (!sdp.trim() || !/^v=0/m.test(sdp)) throw new VoiceError('An SDP offer is required.', 400, 'bad_offer');
    if (sdp.length > MAX_SDP) throw new VoiceError('The SDP offer is too large.', 400, 'bad_offer');
    const chat = this.o.chat();
    if (!chat || !chat.available) throw new VoiceError('Chat is unavailable.', 503, 'no_chat');
    let project: string | null = null;
    if (typeof input.project === 'string' && input.project) {
      if (!chat.projectName(input.project)) throw new VoiceError('That project is not known.', 400, 'bad_project');
      project = input.project;
    }
    const key = await this.key();
    if (!key) throw new VoiceError('The voice key is not set.', 409, 'no_key');
    const settings = this.settings();
    const provider = this.providers.get(settings.provider)!;
    // One session at a time: a session left open on another device ends when a new one starts.
    if (this.session && !this.session.isEnded) await this.session.end('replaced');

    let call: Awaited<ReturnType<VoiceProvider['createCall']>>;
    try {
      call = await provider.createCall({ key, model: settings.model, offerSdp: sdp, instructions: voiceInstructions({ confirm: settings.confirm }), tools: VOICE_TOOLS });
    } catch (err) {
      if (err instanceof VoiceProviderError) {
        console.warn(`[voice] the provider refused the call (${err.status}): ${err.message}`);
        throw new VoiceError(err.status === 401 ? 'The voice key was refused by the provider.' : `The voice provider refused the call: ${err.message}`, 502, 'provider');
      }
      console.warn('[voice] the call could not be made:', err instanceof Error ? err.message : err);
      throw new VoiceError('The voice provider could not be reached.', 502, 'provider');
    }

    const id = randomUUID();
    const startedAt = this.now();
    this.o.db.prepare('INSERT INTO voice_sessions (id, provider, model, started_at) VALUES (?, ?, ?, ?)').run(id, provider.id, settings.model, startedAt);
    const session = new VoiceSession({
      id, control: call.control, chat: chatPort(chat), project,
      confirm: () => this.settings().confirm,
      now: this.now,
      onState: (state, extra) => this.broadcast(id, state, extra),
      onEnd: ({ reason, usage }) => this.record(id, provider.id, settings.model, startedAt, reason, usage),
    });
    this.session = session;
    this.sessionMeta = { provider: provider.id, model: settings.model };
    this.broadcast(id, 'connecting');
    return { id, sdp: call.answerSdp, provider: provider.id, model: settings.model };
  }

  private live(id: string): VoiceSession {
    const s = this.session;
    if (!s || s.id !== id || s.isEnded) throw new VoiceError('That voice session is not open.', 404, 'no_session');
    return s;
  }

  ping(id: string): { ok: true; state: VoiceState } { const s = this.live(id); s.ping(); return { ok: true, state: s.state }; }
  interrupt(id: string): { ok: true } { this.live(id).interrupt(); return { ok: true }; }
  /** Ending a session that is already over is fine: the browser's last beacon can come late. */
  async end(id: string, reason: VoiceEndReason = 'user'): Promise<{ ok: true }> {
    const s = this.session;
    if (s && s.id === id && !s.isEnded) await s.end(reason);
    return { ok: true };
  }

  /** Daemon shutdown: the call must not stay open at the provider. */
  async shutdown(): Promise<void> {
    const s = this.session;
    if (s && !s.isEnded) await s.end('lost');
  }

  private broadcast(id: string, state: VoiceState, extra?: { reason?: VoiceEndReason; error?: string }): void {
    try { this.o.broadcaster.broadcast({ type: 'voice:state', id, state, ...(extra?.reason ? { reason: extra.reason } : {}), ...(extra?.error ? { error: extra.error } : {}) }); }
    catch { /* a missed state is corrected by the next one */ }
  }

  private record(id: string, provider: VoiceProviderId, model: string, startedAt: number, reason: VoiceEndReason, usage: VoiceUsage): void {
    const endedAt = this.now();
    // The Realtime API bills tokens, so its "seconds" are the length of the session; GPT-Live reports the seconds it billed.
    const seconds = provider === 'live' && usage.seconds > 0 ? usage.seconds : Math.max(0, (endedAt - startedAt) / 1000);
    const cost = voiceCostUsd({ model, usage: { ...usage, seconds }, transcribeModel: provider === 'realtime' ? REALTIME_TRANSCRIBE_MODEL : undefined, backendModel: provider === 'live' ? LIVE_BACKEND_MODEL : undefined });
    this.o.db.prepare('UPDATE voice_sessions SET ended_at = ?, seconds = ?, reason = ?, usage = ?, cost_usd = ? WHERE id = ?')
      .run(endedAt, seconds, reason, JSON.stringify(usage), cost, id);
  }
}
