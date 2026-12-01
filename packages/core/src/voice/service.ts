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
import { voiceCostUsd } from '../analytics/pricing.js';
import { recordSurfaceTurn } from '../analytics/surfaces.js';
import { VoiceSession, IDLE_END_MS } from './session.js';
import { VoiceProviderError, type VoiceEndReason, type VoiceProvider, type VoiceProviderId, type VoiceState, type VoiceUsage } from './types.js';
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
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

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
  /** The tool catalog, from the newest runner that captured it. */
  private catalog: { at: number; tools: CatalogTool[] } | null = null;

  constructor(private readonly o: VoiceServiceOptions) {
    this.now = o.now ?? Date.now;
    const list = o.providers ?? [
      createRealtimeProvider(),
      createLiveProvider(),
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

  setSettings(change: { provider?: unknown; model?: unknown; secretName?: unknown }): VoiceSettings {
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

  // --- status ------------------------------------------------------------
  async status(): Promise<Record<string, unknown>> {
    const s = this.session && !this.session.isEnded ? this.session : null;
    const keyState = await this.keyState();
    return {
      keyState,
      keySet: keyState === 'ok',
      settings: this.settings(),
      providers: [...this.providers.values()].map((p) => ({ id: p.id, label: p.label, models: p.models })),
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

  async start(input: { sdp: unknown; project?: unknown; target?: unknown }): Promise<{ id: string; sdp: string; provider: VoiceProviderId; model: string; target: TargetView }> {
    const sdp = typeof input.sdp === 'string' ? input.sdp : '';
    if (!sdp.trim() || !/^v=0/m.test(sdp)) throw new VoiceError('An SDP offer is required.', 400, 'bad_offer');
    if (sdp.length > MAX_SDP) throw new VoiceError('The SDP offer is too large.', 400, 'bad_offer');
    const { target, project } = this.resolve(input.target, input.project);
    const key = await this.key();
    if (!key) throw new VoiceError(NO_KEY_MESSAGE, 409, 'no_key');
    const settings = this.settings();
    const provider = this.providers.get(settings.provider)!;
    // One session at a time: a session left open on another device ends when a new one starts.
    if (this.session && !this.session.isEnded) await this.session.end('replaced');

    // What the target knows now, scrubbed: the voice starts the talk with it.
    const card = cardFor(target);
    let context = '';
    try { context = target.context(); } catch (err) { console.warn('[voice] the context could not be built; the session starts without it:', err instanceof Error ? err.message : err); }
    let call: Awaited<ReturnType<VoiceProvider['createCall']>>;
    try {
      call = await provider.createCall({ key, model: settings.model, offerSdp: sdp, instructions: provider.instructions({ context, card }), tools: sessionTools(card, target.caps), backend: card.backend() });
    } catch (err) {
      if (err instanceof VoiceProviderError) {
        console.warn(`[voice] the provider refused the call (${err.status}): ${err.message}`);
        // A 401 has its own code: the browser then sends the owner to Settings > Voice.
        if (err.status === 401) throw new VoiceError('The voice key was refused by the provider.', 502, 'key_refused');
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
    return { id, sdp: call.answerSdp, provider: provider.id, model: settings.model, target: this.target };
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
    const cost = voiceCostUsd({ model, usage: { ...usage, seconds }, transcribeModel: provider === 'realtime' ? REALTIME_TRANSCRIBE_MODEL : undefined, backendModel: provider === 'live' ? LIVE_BACKEND_MODEL : undefined });
    this.o.db.prepare('UPDATE voice_sessions SET ended_at = ?, seconds = ?, reason = ?, usage = ?, cost_usd = ? WHERE id = ?')
      .run(endedAt, seconds, reason, JSON.stringify(usage), cost, id);
    // Analytics tracking (2026-11-28): the session as one closed turn in the usage ledger (surface
    // `voice`). It never throws, and the session id is its key: a session is written one time. The
    // tokens are the text and audio tokens of the voice model; the tokens of the speech-to-text pass
    // and of the backend model are other models' tokens, so they are in the dollars only.
    recordSurfaceTurn(this.o.db, {
      surface: 'voice', key: id, terminalId: 'voice', projectId: project ?? '', provider: 'openai', model,
      endedAt: new Date(endedAt).toISOString(), durationMs: seconds * 1000, outcome: reason === 'error' ? 'error' : 'idle',
      tokens: { input: usage.textIn + usage.audioIn, output: usage.textOut + usage.audioOut, cacheRead: usage.cachedTextIn + usage.cachedAudioIn, cacheCreate: 0 },
      reportedCostUsd: cost,
    });
  }
}
