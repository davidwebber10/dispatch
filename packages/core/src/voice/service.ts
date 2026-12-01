/**
 * Voice mode: the daemon's voice service (2026-11-28). One per daemon.
 *
 * It owns: the settings (which voice API and model, which secret holds the key), the key lookup, the
 * one open session, and the record of what each session used and cost.
 *
 * THE KEY. The owner picks, in Settings > Voice, the secret that holds the OpenAI key (the same
 * secret list as Settings > Dictation). Dispatch saves the NAME of the secret. The daemon reads the
 * value at each session start, the way Dictation reads its key (transcription/service.ts), and
 * gives it to the provider only: it is in no answer, no event and no log line. The browser never
 * gets it, and no short-lived token is made for the browser either: the daemon does the SDP
 * exchange. Without Doppler, an environment variable with the picked name is read. No secret
 * picked, or a picked secret with no value: voice shows "Pick a voice key in Settings." and starts
 * nothing. Use a key of its own OpenAI project with a monthly limit: a forgotten session then
 * cannot cost more than that limit.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import type { EventBroadcaster } from '../ws/events.js';
import type { EndlessService } from '../endless/service.js';
import { voiceCostUsd, voicePipelineCostUsd } from '../analytics/pricing.js';
import type { WebSocket as WsSocket } from 'ws';
import { recordSurfaceTurn } from '../analytics/surfaces.js';
import { VoiceSession, IDLE_END_MS } from './session.js';
import { VoiceProviderError, type VoiceEndReason, type VoiceKeyName, type VoiceProvider, type VoiceProviderId, type VoiceState, type VoiceUsage } from './types.js';
import { createPipelineProvider } from './pipeline/provider.js';
import { PipelineControl } from './pipeline/control.js';
import type { ChildLike } from './pipeline/mind.js';
import { CURATED, DEFAULT_VOICE_OF, listVoices, previewWav, SAMPLE_RATE, type VoiceInfo, type VoiceListProvider } from './pipeline/speech.js';
import { sessionTools } from './prompt.js';
import { cardFor } from './prompt/cards.js';
import { chatPort, createChatTarget } from './targets/chat.js';
import type { VoiceTarget, TargetKind } from './target.js';
import { createThreadDirectory, type ThreadDirectory } from './directory.js';
import type { VoiceToolsSetup } from './tools-setup.js';
import { spokenName } from './speak-results.js';
import { createRealtimeProvider, REALTIME_TRANSCRIBE_MODEL } from './realtime.js';
import { createLiveProvider, LIVE_BACKEND_MODEL } from './live.js';
import { VoiceToolRunner } from './runner.js';
import { createVoiceHub, type VoiceToolHub } from './hub.js';
import { joinCatalog, type CatalogTool } from './catalog.js';
import { defaultSecretRoots } from '../files/secret-paths.js';
import { platform } from '../platform/index.js';

/** The tool catalog is captured again after this long (a new server, a new tool). */
export const CATALOG_TTL_MS = 6 * 3_600_000;

export const VOICE_STATE_KEY = 'voice_settings';
/** An SDP offer of one audio track and one data channel is a few KB. */
const MAX_SDP = 64 * 1024;
const KEY_CHECK_MS = 30_000;

/** `secretName`: the name of the secret that holds the OpenAI key. '' means that none is picked. Never the value. */
export interface VoiceSettings { provider: VoiceProviderId; model: string; secretName: string }
/** `none`: no secret is picked. `missing`: a secret is picked, and it has no value (or Doppler is not connected). */
export type VoiceKeyState = 'ok' | 'none' | 'missing';
/** The name of a secret, as Doppler and a shell allow it (settings/shared-settings.ts uses the same shape). */
const SECRET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const NO_KEY_MESSAGE = 'Pick a voice key in Settings.';
/**
 * The default voice: the full Realtime model. Measured on 2026-11-28 in real conversations
 * (docs/voice-mode.md): it holds the talk best (one question at a time, short replies, answers from
 * the context with no tool, one confirmation), and its replies start about 1.8 s after the owner
 * stops. The mini model starts about 0.4 s sooner and costs about a third, and it talks less well.
 */
export const DEFAULT_VOICE: VoiceSettings = { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: '' };

export class VoiceError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly extra?: Record<string, unknown>) { super(message); }
}

/** 4.18.0: the keys of the speech vendors (the OpenAI key stays `secretName`), the voice of each provider, the speech-to-text. */
export interface ProviderSettings { keys: { cartesia: string; elevenlabs: string; deepgram: string }; voices: Partial<Record<VoiceProviderId, string>>; stt: 'openai' | 'deepgram' }
export const PROVIDER_STATE_KEY = 'voice_providers';
const VENDOR_KEYS = ['cartesia', 'elevenlabs', 'deepgram'] as const;
const KEY_NAMES: VoiceKeyName[] = ['openai', 'cartesia', 'elevenlabs', 'deepgram'];
const VOICE_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const VOICES_TTL_MS = 3_600_000;
const KEY_LABEL: Record<VoiceKeyName, string> = { openai: 'OpenAI', cartesia: 'Cartesia', elevenlabs: 'ElevenLabs', deepgram: 'Deepgram' };

interface SecretsLike { getSecret(name: string): Promise<string | null> }

export interface VoiceServiceOptions {
  db: Database.Database;
  secrets: SecretsLike;
  broadcaster: EventBroadcaster;
  /** Chat. Absent or not started: a Chat session cannot start (a thread session can). */
  chat: () => EndlessService | undefined;
  /** 4.18.0: a thread as a voice target (targets/thread.ts), or null when it is not there. */
  thread?: (id: string) => VoiceTarget | null;
  /** read_thread from any target. Default: the threads of the database. */
  directory?: ThreadDirectory;
  /** The setup of the voice tool runner. Default: Chat's (endless/service.ts voiceToolsSetup), when Chat runs. */
  toolsSetup?: () => VoiceToolsSetup | null;
  providers?: VoiceProvider[];
  env?: NodeJS.ProcessEnv;
  /**
   * Voice tools (4.17.0): the hub of one session. Default: a warm tool runner on Chat's process
   * manager (runner.ts). Tests give their own, or null for none.
   */
  hub?: ((s: { id: string; project: string | null }) => VoiceToolHub | null) | null;
  now?: () => number;
  /** A thread's final output (read_thread). */
  finalOutput?: (terminalId: string) => string;
  /** 4.18.0: start the pipeline mind (`claude` on the owner's login). Absent: pipeline providers cannot start a call. */
  mindSpawn?: (args: string[]) => ChildLike;
  /** The HTTP client of the speech vendors (tests). */
  speech?: { fetch?: typeof fetch };
}

export { chatPort } from './targets/chat.js';

/** The target of a session, as the browser names it. */
export type TargetSpec = { kind: 'chat'; project: string | null } | { kind: 'thread'; id: string };
/** The target as the browser shows it. */
export interface TargetView { kind: TargetKind; id: string; label: string }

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
  // 4.18.0: the target of the session (the last one, after a retarget).
  const cols = new Set((db.prepare('PRAGMA table_info(voice_sessions)').all() as { name: string }[]).map((c) => c.name));
  if (!cols.has('target_kind')) db.exec('ALTER TABLE voice_sessions ADD COLUMN target_kind TEXT');
  if (!cols.has('target_id')) db.exec('ALTER TABLE voice_sessions ADD COLUMN target_id TEXT');
}

export class VoiceService {
  private readonly providers: Map<VoiceProviderId, VoiceProvider>;
  private readonly now: () => number;
  private session: VoiceSession | null = null;
  private control: import('./types.js').VoiceControl | null = null;
  private target: TargetView | null = null;
  private sessionMeta: { provider: VoiceProviderId; model: string } | null = null;
  private keyKnown: { at: number; name: string; state: VoiceKeyState } | null = null;
  /** The state of each secret name, read at most each KEY_CHECK_MS. */
  private keyStates = new Map<string, { at: number; state: VoiceKeyState }>();
  private voiceLists = new Map<string, { at: number; list: { source: 'api' | 'curated'; voices: VoiceInfo[] } }>();
  /** The tool catalog, from the newest runner that captured it. */
  private catalog: { at: number; tools: CatalogTool[] } | null = null;

  constructor(private readonly o: VoiceServiceOptions) {
    this.now = o.now ?? Date.now;
    const pipelineDeps = { spawnMind: o.mindSpawn, ...(o.speech?.fetch ? { fetch: o.speech.fetch } : {}) };
    const list = o.providers ?? [
      createRealtimeProvider(),
      createLiveProvider(),
      createPipelineProvider('cartesia', pipelineDeps),
      createPipelineProvider('elevenlabs', pipelineDeps),
      createPipelineProvider('deepgram', pipelineDeps),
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
    return { provider, model, secretName: typeof raw.secretName === 'string' && SECRET_RE.test(raw.secretName) ? raw.secretName : '' };
  }

  providerSettings(): ProviderSettings {
    let raw: any = {};
    try { raw = JSON.parse(appState.get(this.o.db, PROVIDER_STATE_KEY) ?? '{}') ?? {}; } catch { /* the defaults */ }
    const keys = { cartesia: '', elevenlabs: '', deepgram: '' };
    for (const k of VENDOR_KEYS) if (typeof raw.keys?.[k] === 'string' && SECRET_RE.test(raw.keys[k])) keys[k] = raw.keys[k];
    const voices: ProviderSettings['voices'] = {};
    for (const [p, v] of Object.entries(raw.voices ?? {})) if (this.providers.has(p as VoiceProviderId) && typeof v === 'string' && VOICE_ID_RE.test(v)) voices[p as VoiceProviderId] = v;
    return { keys, voices, stt: raw.stt === 'deepgram' ? 'deepgram' : 'openai' };
  }

  /** Both records, as the browser sees them: the secret NAME of each key, never a value. */
  allSettings(): Record<string, unknown> {
    const s = this.settings();
    const p = this.providerSettings();
    return { ...s, keys: { openai: s.secretName, ...p.keys }, voices: p.voices, stt: p.stt };
  }

  /** The route's change: a provider whose key is not there cannot be picked (409). */
  async updateSettings(change: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof change.provider === 'string' && this.providers.get(change.provider as VoiceProviderId)?.kind === 'pipeline') {
      // The keys of the same change count.
      const tmp = { ...change };
      delete tmp.provider;
      if (Object.keys(tmp).length) this.setSettings(tmp as never);
      const state = await this.providerKeyState(this.providers.get(change.provider as VoiceProviderId)!);
      if (state !== 'ok') throw new VoiceError(`${this.providers.get(change.provider as VoiceProviderId)!.label} needs a key. Pick its secret first.`, 409, 'no_key', { provider: change.provider });
    }
    this.setSettings(change as never);
    return this.allSettings();
  }

  setSettings(change: { provider?: unknown; model?: unknown; secretName?: unknown; keys?: unknown; voice?: unknown; stt?: unknown }): VoiceSettings {
    if (change.keys !== undefined || change.voice !== undefined || change.stt !== undefined) {
      const p = this.providerSettings();
      if (change.keys !== undefined) {
        if (!change.keys || typeof change.keys !== 'object') throw new VoiceError('keys must be an object of secret names.', 400, 'bad_setting');
        for (const [k, v] of Object.entries(change.keys as Record<string, unknown>)) {
          if (k === 'openai') { change = { ...change, secretName: v }; continue; }
          if (!(VENDOR_KEYS as readonly string[]).includes(k)) throw new VoiceError('That key is not known.', 400, 'bad_setting');
          const name = typeof v === 'string' ? v.trim() : null;
          if (name === null || (name !== '' && !SECRET_RE.test(name))) throw new VoiceError('That is not the name of a secret.', 400, 'bad_setting');
          p.keys[k as (typeof VENDOR_KEYS)[number]] = name;
        }
        this.keyStates.clear();
      }
      if (change.voice !== undefined) {
        const v = change.voice as { provider?: unknown; id?: unknown } | null;
        if (!v || typeof v.provider !== 'string' || !this.providers.has(v.provider as VoiceProviderId) || typeof v.id !== 'string' || !VOICE_ID_RE.test(v.id)) throw new VoiceError('That voice is not valid.', 400, 'bad_setting');
        p.voices[v.provider as VoiceProviderId] = v.id;
      }
      if (change.stt !== undefined) {
        if (change.stt !== 'openai' && change.stt !== 'deepgram') throw new VoiceError('Speech-to-text must be openai or deepgram.', 400, 'bad_setting');
        p.stt = change.stt;
      }
      appState.set(this.o.db, PROVIDER_STATE_KEY, JSON.stringify(p));
    }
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
    if (change.secretName !== undefined) {
      // The NAME of a secret. '' clears the pick. A value never comes here: the route has no field for one.
      const name = typeof change.secretName === 'string' ? change.secretName.trim() : null;
      if (name === null || (name !== '' && !SECRET_RE.test(name))) throw new VoiceError('That is not the name of a secret.', 400, 'bad_setting');
      next.secretName = name;
      this.keyKnown = null;
      this.keyStates.clear();
    }
    appState.set(this.o.db, VOICE_STATE_KEY, JSON.stringify(next));
    return next;
  }

  // --- the key -----------------------------------------------------------
  /** The key, read now from the picked secret. Null: none is picked, or the secret has no value. The value goes to the provider only. */
  private async key(): Promise<string | null> {
    const name = this.settings().secretName;
    if (!name) { this.keyKnown = { at: this.now(), name, state: 'none' }; return null; }
    let key: string | null = null;
    try { key = await this.o.secrets.getSecret(name); } catch { /* Doppler is not connected, or the secret is not there */ }
    key = (key || (this.o.env ?? process.env)[name] || '').trim() || null;
    this.keyKnown = { at: this.now(), name, state: key ? 'ok' : 'missing' };
    return key;
  }

  private async keyState(): Promise<VoiceKeyState> {
    const name = this.settings().secretName;
    if (this.keyKnown && this.keyKnown.name === name && this.now() - this.keyKnown.at < KEY_CHECK_MS) return this.keyKnown.state;
    await this.key();
    return this.keyKnown!.state;
  }

  /** The secret name of a key. */
  private secretOf(k: VoiceKeyName): string { return k === 'openai' ? this.settings().secretName : this.providerSettings().keys[k]; }

  /** The value of a key, read now. Null: none picked, or no value. It goes to the provider only. */
  private async keyValue(k: VoiceKeyName): Promise<string | null> {
    const name = this.secretOf(k);
    if (!name) { this.keyStates.set(name, { at: this.now(), state: 'none' }); return null; }
    let v: string | null = null;
    try { v = await this.o.secrets.getSecret(name); } catch { /* Doppler is not connected, or the secret is not there */ }
    v = (v || (this.o.env ?? process.env)[name] || '').trim() || null;
    this.keyStates.set(name, { at: this.now(), state: v ? 'ok' : 'missing' });
    return v;
  }

  private async keyStateOf(k: VoiceKeyName): Promise<VoiceKeyState> {
    const name = this.secretOf(k);
    if (!name) return 'none';
    const known = this.keyStates.get(name);
    if (known && this.now() - known.at < KEY_CHECK_MS) return known.state;
    await this.keyValue(k);
    return this.keyStates.get(name)!.state;
  }

  /** A provider's keys: a pipeline provider needs its speech key and the speech-to-text key. */
  private async providerKeyState(p: VoiceProvider): Promise<VoiceKeyState> {
    if (p.kind !== 'pipeline') return this.keyStateOf(p.keyName ?? 'openai');
    const a = await this.keyStateOf(p.keyName ?? (p.id as VoiceKeyName));
    if (a !== 'ok') return a;
    return this.keyStateOf(this.providerSettings().stt);
  }

  // --- status ------------------------------------------------------------
  async status(): Promise<Record<string, unknown>> {
    const s = this.session && !this.session.isEnded ? this.session : null;
    const openaiState = await this.keyState();
    const picked = this.providers.get(this.settings().provider);
    // The state of the key that Talk needs now: the picked provider's (4.17.0: always the OpenAI key).
    const keyState = picked && picked.kind === 'pipeline' ? await this.providerKeyState(picked) : openaiState;
    const keyStates: Record<string, VoiceKeyState> = {};
    for (const k of KEY_NAMES) keyStates[k] = k === 'openai' ? openaiState : await this.keyStateOf(k);
    const providers = [];
    for (const p of this.providers.values()) {
      providers.push({
        id: p.id, label: p.label, models: p.models, kind: p.kind ?? 'webrtc', needsKey: p.keyName ?? 'openai',
        keyState: await this.providerKeyState(p), defaultVoice: DEFAULT_VOICE_OF[p.id as VoiceListProvider] ?? '',
      });
    }
    return {
      keyState,
      keySet: keyState === 'ok',
      settings: this.allSettings(),
      keyStates,
      providers,
      idleEndSeconds: Math.round(IDLE_END_MS / 1000),
      session: s && this.sessionMeta ? { id: s.id, state: s.state, provider: this.sessionMeta.provider, model: this.sessionMeta.model, startedAt: s.startedAt, target: this.target } : null,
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
  /** The target of a request. `project` alone (4.17.0) means Chat. Throws a VoiceError the route answers with. */
  resolve(raw: unknown, project?: unknown): { target: VoiceTarget; project: string | null } {
    const spec = (raw && typeof raw === 'object' ? raw : { kind: 'chat', project: project ?? null }) as Record<string, unknown>;
    if (spec.kind === 'thread') {
      const id = typeof spec.id === 'string' ? spec.id : '';
      const t = id && this.o.thread ? this.o.thread(id) : null;
      if (!t) throw new VoiceError('That thread is not known.', 400, 'bad_target');
      return { target: t, project: this.threadProject?.(id) ?? null };
    }
    if (spec.kind !== 'chat') throw new VoiceError('That voice target is not known.', 400, 'bad_target');
    const chat = this.o.chat();
    if (!chat || !chat.available) throw new VoiceError('Chat is unavailable.', 503, 'no_chat');
    let p: string | null = null;
    if (typeof spec.project === 'string' && spec.project) {
      if (!chat.projectName(spec.project)) throw new VoiceError('That project is not known.', 400, 'bad_project');
      p = spec.project;
    }
    return { target: createChatTarget(chatPort(chat), p), project: p };
  }

  /** The project of a thread (for the Inbox items of its session). Set by the daemon wiring. */
  threadProject?: (terminalId: string) => string | null;

  private view(t: VoiceTarget): TargetView {
    return { kind: t.kind, id: t.id, label: t.kind === 'chat' ? 'Chat' : spokenName(t.info()?.label ?? '', 'Thread') };
  }

  async start(input: { sdp?: unknown; project?: unknown; target?: unknown; transport?: unknown }): Promise<{ id: string; sdp?: string; transport?: 'ws'; audio?: { sampleRate: number; format: 'pcm16' }; provider: VoiceProviderId; model: string; target: TargetView }> {
    const settings = this.settings();
    const provider = this.providers.get(settings.provider)!;
    const pipeline = provider.kind === 'pipeline';
    const sdp = typeof input.sdp === 'string' ? input.sdp : '';
    if (!pipeline) {
      if (!sdp.trim() || !/^v=0/m.test(sdp)) throw new VoiceError('An SDP offer is required.', 400, 'bad_offer');
      if (sdp.length > MAX_SDP) throw new VoiceError('The SDP offer is too large.', 400, 'bad_offer');
    }
    const { target, project } = this.resolve(input.target, input.project);
    const prov = this.providerSettings();
    let key: string | null;
    let keys: { tts: string; stt: string } | undefined;
    if (pipeline) {
      const tts = await this.keyValue(provider.keyName ?? (provider.id as VoiceKeyName));
      const stt = await this.keyValue(prov.stt);
      if (!tts || !stt) {
        const which = !tts ? (provider.keyName ?? (provider.id as VoiceKeyName)) : prov.stt;
        throw new VoiceError(`Voice needs a ${KEY_LABEL[which]} key. Pick its secret in Settings > Voice.`, 409, 'no_key', { provider: provider.id, key: which });
      }
      key = tts;
      keys = { tts, stt };
    } else {
      key = await this.key();
      if (!key) throw new VoiceError(NO_KEY_MESSAGE, 409, 'no_key', { provider: provider.id });
    }
    const voice = prov.voices[provider.id] || DEFAULT_VOICE_OF[provider.id as VoiceListProvider] || undefined;
    // One session at a time: a session left open on another device ends when a new one starts.
    if (this.session && !this.session.isEnded) await this.session.end('replaced');

    // What the target knows now, scrubbed: the voice starts the talk with it.
    const card = cardFor(target);
    let context = '';
    try { context = target.context(); } catch (err) { console.warn('[voice] the context could not be built; the session starts without it:', err instanceof Error ? err.message : err); }
    let call: Awaited<ReturnType<VoiceProvider['createCall']>>;
    try {
      call = await provider.createCall({
        key, model: settings.model, offerSdp: pipeline ? '' : sdp, instructions: provider.instructions({ context, card }), tools: sessionTools(card, target.caps), backend: card.backend(),
        ...(voice ? { voice } : {}), ...(keys ? { keys, stt: prov.stt } : {}),
      });
    } catch (err) {
      if (err instanceof VoiceProviderError) {
        console.warn(`[voice] the provider refused the call (${err.status}): ${err.message}`);
        // A 401 has its own code: the browser then sends the owner to Settings > Voice.
        if (err.status === 401) throw new VoiceError('The voice key was refused by the provider.', 502, 'key_refused', { provider: provider.id });
        if (err.status === 503) throw new VoiceError(err.message, 503, 'unavailable', { provider: provider.id });
        throw new VoiceError(`The voice provider refused the call: ${err.message}`, 502, 'provider');
      }
      console.warn('[voice] the call could not be made:', err instanceof Error ? err.message : err);
      throw new VoiceError('The voice provider could not be reached.', 502, 'provider');
    }

    const id = randomUUID();
    const startedAt = this.now();
    let hub: VoiceToolHub | null = null;
    try { hub = this.o.hub === undefined ? this.defaultHub(id, project) : this.o.hub ? this.o.hub({ id, project }) : null; }
    catch (err) { console.warn('[voice] the voice tools could not start; the session has none:', err instanceof Error ? err.message : err); }
    this.o.db.prepare('INSERT INTO voice_sessions (id, provider, model, started_at, target_kind, target_id) VALUES (?, ?, ?, ?, ?, ?)').run(id, provider.id, settings.model, startedAt, target.kind, target.id);
    const session = new VoiceSession({
      id, control: call.control, target, card,
      directory: this.o.directory ?? createThreadDirectory({ db: this.o.db, finalOutput: this.o.finalOutput }),
      now: this.now,
      ...(hub ? { hub } : {}),
      onState: (state, extra) => this.broadcast(id, state, extra),
      onEnd: ({ reason, usage }) => { hub?.stop(); this.record(id, provider.id, settings.model, startedAt, reason, usage, project); },
    });
    this.session = session;
    this.control = call.control;
    this.sessionMeta = { provider: provider.id, model: settings.model };
    this.target = this.view(target);
    this.broadcast(id, 'connecting');
    this.broadcastTarget(id);
    if (pipeline) return { id, transport: 'ws', audio: { sampleRate: SAMPLE_RATE, format: 'pcm16' }, provider: provider.id, model: settings.model, target: this.target };
    return { id, sdp: call.answerSdp, provider: provider.id, model: settings.model, target: this.target };
  }

  /**
   * The browser's audio socket of a pipeline session: binary frames are the owner's microphone
   * (PCM16 24 kHz), a text frame {type:'played'} says that the voice's audio has played. The voice
   * goes back as binary frames, and {type:'clear'} drops what the browser still has to play.
   */
  attachAudio(id: string, ws: Pick<WsSocket, 'on' | 'send' | 'close'> & { readyState?: number }): void {
    const s = this.session;
    const control = this.control;
    if (!s || s.id !== id || s.isEnded || !(control && typeof (control as Partial<PipelineControl>).attach === 'function')) { try { ws.close(4404, 'no such voice session'); } catch { /* gone */ } return; }
    const c = control as unknown as Pick<PipelineControl, 'attach' | 'detach' | 'audioIn' | 'played'>;
    c.attach({ send: (d) => { if (ws.readyState === undefined || ws.readyState === 1) ws.send(d); } });
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (isBinary) { c.audioIn(buf); return; }
      try { if (JSON.parse(buf.toString('utf8'))?.type === 'played') c.played(); } catch { /* not JSON */ }
    });
    ws.on('close', () => c.detach());
  }

  /** The voices of a provider, for Settings > Voice. Kept an hour. */
  async voices(provider: unknown): Promise<{ source: 'api' | 'curated'; voices: VoiceInfo[] }> {
    const p = typeof provider === 'string' ? this.providers.get(provider as VoiceProviderId) : undefined;
    if (!p || !(provider as string in CURATED)) throw new VoiceError('That voice API is not known.', 400, 'bad_setting');
    const id = p.id as VoiceListProvider;
    if (CURATED[id].length && (id === 'deepgram' || id === 'realtime' || id === 'live')) return { source: 'curated', voices: CURATED[id] };
    const keyName = p.keyName ?? 'openai';
    const key = await this.keyValue(keyName);
    if (!key) throw new VoiceError(`${p.label} needs a key to list its voices.`, 409, 'no_key', { provider: p.id });
    const cached = this.voiceLists.get(`${id}:${this.secretOf(keyName)}`);
    if (cached && this.now() - cached.at < VOICES_TTL_MS) return cached.list;
    const list = await listVoices(id, key, this.o.speech ?? {});
    if (list.source === 'api') this.voiceLists.set(`${id}:${this.secretOf(keyName)}`, { at: this.now(), list });
    return list;
  }

  /** A short sample of a voice, as WAV bytes. The key stays here. */
  async preview(provider: unknown, voice: unknown): Promise<Buffer> {
    const p = typeof provider === 'string' ? this.providers.get(provider as VoiceProviderId) : undefined;
    if (!p) throw new VoiceError('That voice API is not known.', 400, 'bad_setting');
    if (typeof voice !== 'string' || !VOICE_ID_RE.test(voice)) throw new VoiceError('That voice is not valid.', 400, 'bad_setting');
    const key = await this.keyValue(p.keyName ?? 'openai');
    if (!key) throw new VoiceError(`${p.label} needs a key for a preview.`, 409, 'no_key', { provider: p.id });
    try { return await previewWav(p.id as VoiceListProvider, key, voice, this.o.speech ?? {}); }
    catch (err) { throw new VoiceError(err instanceof Error ? err.message : 'The preview failed.', 502, 'provider', { provider: p.id }); }
  }

  /**
   * DV-8: the open session moves to another target on the SAME call. New instructions and tools go
   * to the provider (session.update), then the session drops what waited for the old target.
   */
  retarget(id: string, raw: unknown): { ok: true; target: TargetView } {
    const s = this.live(id);
    const { target } = this.resolve(raw);
    const meta = this.sessionMeta;
    const provider = meta ? this.providers.get(meta.provider) : undefined;
    const card = cardFor(target);
    let context = '';
    try { context = target.context(); } catch { /* no context */ }
    if (provider && this.control) this.control.update({ instructions: provider.instructions({ context, card }), tools: sessionTools(card, target.caps), backend: card.backend() });
    s.retarget(target, card);
    this.target = this.view(target);
    this.o.db.prepare('UPDATE voice_sessions SET target_kind = ?, target_id = ? WHERE id = ?').run(target.kind, target.id, id);
    this.broadcastTarget(id);
    return { ok: true, target: this.target };
  }

  private broadcastTarget(id: string): void {
    try { this.o.broadcaster.broadcast({ type: 'voice:target', id, target: this.target } as never); } catch { /* the status read has it */ }
  }

  /** A warm tool runner on Chat's process manager, and the hub around it. The catalog is captured when it is old. */
  private defaultHub(id: string, project: string | null): VoiceToolHub | null {
    const setup = this.o.toolsSetup ? this.o.toolsSetup() : this.o.chat()?.voiceToolsSetup() ?? null;
    if (!setup) return null;
    const stale = !this.catalog || this.now() - this.catalog.at > CATALOG_TTL_MS;
    const runner = new VoiceToolRunner({
      manager: setup.manager, workDir: setup.workDir, mcpConfigPath: setup.mcpConfigPath, env: setup.env,
      capture: stale,
      onCatalog: (captured, status) => {
        const tools = joinCatalog(captured as never[], status as never[]);
        if (tools.length) this.catalog = { at: this.now(), tools };
      },
    });
    runner.start();
    const hub = createVoiceHub({
      db: this.o.db, runner, catalog: () => this.catalog?.tools ?? null,
      files: { secretRoots: defaultSecretRoots(platform.dataDir()) },
      sessionId: id, project,
      broadcast: (e) => this.o.broadcaster.broadcast(e as never), // plugin:data and voice:send (ws/server-events.ts)
      now: this.now,
    });
    return { ...hub, stop: () => { hub.stop(); setup.revoke(); } };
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

  private record(id: string, provider: VoiceProviderId, model: string, startedAt: number, reason: VoiceEndReason, usage: VoiceUsage, project: string | null = null): void {
    const endedAt = this.now();
    // The Realtime API bills tokens, so its "seconds" are the length of the session; GPT-Live reports the seconds it billed.
    const seconds = provider === 'live' && usage.seconds > 0 ? usage.seconds : Math.max(0, (endedAt - startedAt) / 1000);
    const pipeline = this.providers.get(provider)?.kind === 'pipeline';
    const cost = pipeline
      ? voicePipelineCostUsd({ provider, stt: this.providerSettings().stt, usage })
      : voiceCostUsd({ model, usage: { ...usage, seconds }, transcribeModel: provider === 'realtime' ? REALTIME_TRANSCRIBE_MODEL : undefined, backendModel: provider === 'live' ? LIVE_BACKEND_MODEL : undefined });
    this.o.db.prepare('UPDATE voice_sessions SET ended_at = ?, seconds = ?, reason = ?, usage = ?, cost_usd = ? WHERE id = ?')
      .run(endedAt, seconds, reason, JSON.stringify(usage), cost, id);
    // Analytics tracking (2026-11-28): the session as one closed turn in the usage ledger (surface
    // `voice`). It never throws, and the session id is its key: a session is written one time. The
    // tokens are the text and audio tokens of the voice model; the tokens of the speech-to-text pass
    // and of the backend model are other models' tokens, so they are in the dollars only.
    recordSurfaceTurn(this.o.db, {
      surface: 'voice', key: id, terminalId: 'voice', projectId: project ?? '', provider: 'openai', model,
      endedAt: new Date(endedAt).toISOString(), durationMs: seconds * 1000, outcome: reason === 'error' ? 'error' : 'idle',
      tokens: pipeline
        ? { input: usage.mindIn ?? 0, output: usage.mindOut ?? 0, cacheRead: usage.mindCachedIn ?? 0, cacheCreate: 0 }
        : { input: usage.textIn + usage.audioIn, output: usage.textOut + usage.audioOut, cacheRead: usage.cachedTextIn + usage.cachedAudioIn, cacheCreate: 0 },
      reportedCostUsd: cost,
    });
  }
}
