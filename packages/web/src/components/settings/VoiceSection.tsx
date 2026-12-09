import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Play, Stop } from '@phosphor-icons/react';
import { api, apiRequest } from '../../api/client';
import type { VoiceInfo, VoiceKeyId, VoiceKeyState, VoiceList, VoiceProviderInfo, VoiceSettings, VoiceSettingsPatch, VoiceStatus, VoiceStt } from '../../api/voice';
import { apiPath } from '../../lib/basePath';
import { useUI } from '../../stores/ui';
import { can } from '../../lib/profile';
import { timeAgo } from '../../lib/time';
import { fontVar } from '../../lib/fontSize';
import { Select } from '../common/Select';
import { Button } from '../ui/Button';
import { SettingsPage, SettingsGroup, SettingsRow, StatusMark, ToneDot, EmptyState, miniChip, type Tone } from './ui';

const mono: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: fontVar(12) };
/** One width for the pickers, so their edges line up down the page. */
const pick: React.CSSProperties = { width: '100%', maxWidth: 360 };

const dollars = (usd: number) => `$${(Number.isFinite(usd) ? usd : 0).toFixed(2)}`;
const minutes = (seconds: number) => (seconds >= 60 ? `${Math.round(seconds / 60)} min` : seconds > 0 ? 'under 1 min' : '0 min');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The daemon's reason, when the API client carried one (`... failed: 400 <dash> <reason>`, api/client.ts). */
const reasonOf = (err: unknown) => (err instanceof Error ? / failed: \d+ \S+ ([\s\S]+)$/.exec(err.message)?.[1]?.trim() ?? '' : '');

/** The keys, in the order of the page. */
const KEYS: { id: VoiceKeyId; label: string }[] = [
  { id: 'openai', label: 'OpenAI' }, { id: 'cartesia', label: 'Cartesia' }, { id: 'elevenlabs', label: 'ElevenLabs' }, { id: 'deepgram', label: 'Deepgram' },
];
const keyLabel = (id: VoiceKeyId) => KEYS.find((k) => k.id === id)?.label ?? id;
const STT_OPTIONS = [{ value: 'openai', label: 'OpenAI' }, { value: 'deepgram', label: 'Deepgram' }];

/** The name of the secret of one key. The OpenAI key is `secretName`, as before 4.18. */
const nameOf = (s: VoiceSettings, k: VoiceKeyId) => (k === 'openai' ? s.secretName ?? '' : s.keys?.[k] ?? '');

/** The settings after a patch, as the daemon will hold them. */
function merged(s: VoiceSettings, p: VoiceSettingsPatch): VoiceSettings {
  const { voice, keys, ...flat } = p;
  return {
    ...s, ...flat,
    ...(keys ? { keys: { ...s.keys, ...keys } } : {}),
    ...(voice ? { voices: { ...s.voices, [voice.provider]: voice.id } } : {}),
  };
}

/** The state of a key in one line: a dot in the tone, then a sentence that can wrap. */
function KeyStateLine({ state, tone, children }: { state: string; tone: Tone; children: React.ReactNode }) {
  return (
    <span data-testid="voice-key-state" data-state={state} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: fontVar(13), lineHeight: 1.45, color: 'var(--color-text-secondary)' }}>
      {/* As tall as one line of the text, so the dot sits in the middle of the first line. */}
      <span style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', height: '1.45em' }}><ToneDot tone={tone} /></span>
      <span style={{ minWidth: 0 }}>{children}</span>
    </span>
  );
}

/**
 * Why a provider cannot be picked: its own key, or for a pipeline provider whose own key resolves,
 * the speech-to-text key. Null: it can be picked.
 */
function needsKeyReason(p: VoiceProviderInfo, status: VoiceStatus): string | null {
  if (!p.keyState || p.keyState === 'ok') return null;
  const own = p.needsKey ?? 'openai';
  const stt = status.settings.stt ?? 'openai';
  const ownState = status.keyStates?.[own];
  const key = p.kind === 'pipeline' && ownState === 'ok' ? stt : own;
  const forStt = key !== own;
  const state = forStt ? status.keyStates?.[key] ?? p.keyState : ownState ?? p.keyState;
  const name = nameOf(status.settings, key);
  if (state === 'missing' && name) return `The secret ${name} has no value.`;
  return `Pick the ${keyLabel(key)} key below${forStt ? ' for speech to text' : ''}.`;
}

/**
 * The providers as a list of choices. A provider with no usable key shows "Add a key" and the reason.
 * It can still be picked: the owner may pick the provider first and the key after (Talk says that it
 * needs the key until then).
 */
function ProviderPicker({ status, onPick }: { status: VoiceStatus; onPick: (p: VoiceProviderInfo) => void }) {
  const selected = status.settings.provider;
  const stt = status.settings.stt === 'deepgram' ? 'Deepgram' : 'OpenAI';
  return (
    <div role="radiogroup" aria-label="Voice provider" style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      {status.providers.map((p) => {
        const on = p.id === selected;
        const reason = needsKeyReason(p, status);
        return (
          <button key={p.id} type="button" role="radio" aria-checked={on} aria-label={p.label}
            onClick={() => { if (!on) onPick(p); }}
            style={{
              display: 'flex', alignItems: 'center', gap: 10, width: '100%', minWidth: 0, minHeight: 44, padding: '8px 10px', textAlign: 'left',
              background: on ? 'var(--color-hover)' : 'transparent', border: `1px solid ${on ? 'var(--color-accent)' : 'var(--color-border)'}`,
              borderRadius: 'var(--radius-md)', color: 'inherit', font: 'inherit', cursor: on ? 'default' : 'pointer',
            }}>
            <span style={{ flex: 1, minWidth: 0, display: 'block' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>
                {p.label}
                {reason && <span style={miniChip}>Add a key</span>}
              </span>
              {reason ? (
                <span style={{ display: 'block', marginTop: 2, fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-tertiary)', overflowWrap: 'anywhere' }}>{reason}</span>
              ) : p.kind === 'pipeline' ? (
                <span style={{ display: 'block', marginTop: 2, fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-tertiary)' }}>{`Speech to text by ${stt}`}</span>
              ) : null}
            </span>
            {on && <Check aria-hidden size={16} weight="bold" color="var(--color-accent)" style={{ flex: 'none' }} />}
          </button>
        );
      })}
    </div>
  );
}

type VoicesView =
  | { provider: string; phase: 'loading' }
  | { provider: string; phase: 'ok'; voices: VoiceInfo[] }
  | { provider: string; phase: 'no_key' }
  | { provider: string; phase: 'error'; reason: string };

/** The voices of one provider (GET /api/voice/voices). `again` loads them once more. */
function useVoices(provider: string, enabled: boolean, keyState: string | undefined) {
  const [view, setView] = useState<VoicesView | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled || !provider) { setView(null); return; }
    let alive = true;
    setView({ provider, phase: 'loading' });
    apiRequest<VoiceList>(`/api/voice/voices?provider=${encodeURIComponent(provider)}`).then((r) => {
      if (alive) setView({ provider, phase: 'ok', voices: Array.isArray(r?.voices) ? r.voices : [] });
    }, (err: unknown) => {
      if (!alive) return;
      if ((err as { status?: number; code?: string })?.code === 'no_key' || (err as { status?: number })?.status === 409) setView({ provider, phase: 'no_key' });
      else setView({ provider, phase: 'error', reason: reasonOf(err) });
    });
    return () => { alive = false; };
  }, [provider, enabled, keyState, tick]);
  return { view, again: () => setTick((t) => t + 1) };
}

/** The sample of a voice (POST /api/voice/preview): one at a time, from a blob URL. The browser holds no key. */
function usePreview() {
  const [playing, setPlaying] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cur = useRef<{ el: HTMLAudioElement; url: string } | null>(null);
  const stop = useCallback(() => {
    const c = cur.current;
    cur.current = null;
    if (c) { try { c.el.pause(); } catch { /* not playing */ } URL.revokeObjectURL(c.url); }
    setPlaying(null);
  }, []);
  useEffect(() => stop, [stop]);
  const start = async (provider: string, voice: string) => {
    stop();
    setError(null);
    const key = `${provider} ${voice}`;
    setPlaying(key);
    try {
      const res = await fetch(apiPath('/api/voice/preview'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, voice }) });
      if (!res.ok) {
        let reason = '';
        try { const b = await res.json(); if (typeof b?.error === 'string') reason = b.error; } catch { /* not JSON */ }
        throw new Error(reason);
      }
      const url = URL.createObjectURL(await res.blob());
      const el = new Audio(url);
      cur.current = { el, url };
      el.onended = () => { if (cur.current?.el === el) stop(); };
      await el.play();
    } catch (err) {
      stop();
      const reason = err instanceof Error ? err.message.trim() : '';
      setError(reason ? `The preview did not play. ${reason}` : 'The preview did not play.');
    }
  };
  return { playing, error, start, stop };
}

/**
 * Settings > Voice: the Talk key of Chat and of every thread. The provider that hears and answers
 * (4.18: OpenAI Realtime and GPT-Live over WebRTC, Cartesia, ElevenLabs and Deepgram through the
 * daemon), its model and voice, the secrets that hold the keys, and what voice cost this month. The
 * daemon holds all of it (GET /api/voice/status, PUT /api/voice/settings), so every device sees the same.
 *
 * The keys: the owner picks a secret from the list that Settings > Dictation also shows
 * (`api.listSecrets()`, names only). The daemon saves the name. This page never reads, shows or
 * sends the value of a secret. A daemon before 4.18 gives one key (OpenAI) and no voices: the page
 * then shows only that.
 */
export function VoiceSection() {
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The names that `status` has the key states of. A name differs while a new pick is saved and read again. */
  const [keyFor, setKeyFor] = useState<Partial<Record<VoiceKeyId, string>>>({});
  const [secrets, setSecrets] = useState<string[]>([]);
  const [secretsLoaded, setSecretsLoaded] = useState(false);
  const [noDoppler, setNoDoppler] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const s = await apiRequest<VoiceStatus>('/api/voice/status');
      setStatus(s);
      setKeyFor(Object.fromEntries(KEYS.map((k) => [k.id, nameOf(s.settings, k.id)])));
    } catch {
      // The page shows the load failure, with Try again: a state line from before a new pick would not be true.
      setStatus(null);
      setLoadFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // The names of the secrets, for the pickers. A failure means that Doppler is not connected.
  useEffect(() => {
    let alive = true;
    api.listSecrets().then((list) => { if (alive) { setSecrets(list.map((x) => x.name)); setSecretsLoaded(true); } })
      .catch(() => { if (alive) setNoDoppler(true); });
    return () => { alive = false; };
  }, []);

  const settings = status?.settings;
  const provider = status?.providers.find((p) => p.id === settings?.provider);
  // The voice picker: a daemon from 4.18 on (it names voices).
  const hasVoices = !!settings && (settings.voices !== undefined || provider?.defaultVoice !== undefined);
  const voices = useVoices(settings?.provider ?? '', hasVoices, provider?.keyState);
  const preview = usePreview();

  // The row changes at once. A refused change goes back to what the daemon holds, with the reason.
  const save = async (patch: VoiceSettingsPatch) => {
    if (!status) return;
    const prior = status.settings;
    setSaveError(null);
    setStatus({ ...status, settings: merged(prior, patch) });
    try {
      const r = await apiRequest<{ settings: VoiceSettings }>('/api/voice/settings', { method: 'PUT', body: JSON.stringify(patch) });
      setStatus((cur) => (cur ? { ...cur, settings: r.settings } : cur));
    } catch (err) {
      setStatus((cur) => (cur ? { ...cur, settings: prior } : cur));
      const reason = reasonOf(err);
      setSaveError(reason ? `The change was not saved. ${reason}` : 'The change was not saved.');
      return;
    }
    // The key states depend on the keys, the speech to text and the provider: read them again, so the lines are true.
    if (patch.secretName !== undefined || patch.keys || patch.stt || (patch.provider && patch.provider !== prior.provider)) await load();
  };

  const intro = 'Talk out loud to Chat or a thread with the Talk key. These choices apply on every device.';
  if (!status || !settings) {
    return (
      <SettingsPage intro={intro}>
        {loadFailed && <EmptyState action={<Button variant="ghost" size="sm" onClick={() => void load()}>Try again</Button>}>Could not load the voice settings.</EmptyState>}
      </SettingsPage>
    );
  }

  const { usage } = status;
  // The picked provider has no usable key: Talk refuses until it has one. One clear line says so.
  const providerKeyReason = provider ? needsKeyReason(provider, status) : null;
  const models = provider?.models ?? [];
  // The saved model always shows, also when the daemon's list no longer has it.
  const modelOptions = (models.includes(settings.model) ? models : [settings.model, ...models]).map((m) => ({ value: m, label: m }));
  const idleMinutes = Math.max(1, Math.round(status.idleEndSeconds / 60));
  const openSecrets = can('settings.secrets') ? () => useUI.getState().requestSettings('secrets') : undefined;
  // A daemon before 4.18 knows only the OpenAI key.
  const multi = !!status.keyStates;
  const keys = multi ? KEYS : KEYS.slice(0, 1);

  const keyStateOf = (k: VoiceKeyId, name: string): VoiceKeyState => {
    if (!name) return 'none';
    if (multi) return status.keyStates?.[k] ?? 'missing';
    // An answer with no `keyState` (a daemon from before the picker) still gives a true line.
    return status.keyState ?? (status.keySet ? 'ok' : 'missing');
  };
  const saveKey = (k: VoiceKeyId, name: string) => {
    if (name === nameOf(settings, k)) return;
    void save(k === 'openai' ? { secretName: name } : { keys: { [k]: name } });
  };

  const keyRows = keys.flatMap(({ id, label }) => {
    const name = nameOf(settings, id);
    const aria = `${label} key`;
    const row = noDoppler ? (
      <SettingsRow key={`${id}-pick`} label={aria} ariaLabel={`${aria}: connect Doppler in Secrets`}
        hint={<StatusMark tone="yellow">Doppler is not connected</StatusMark>}
        value={name ? <span style={mono}>{name}</span> : undefined}
        onClick={openSecrets} />
    ) : (
      <SettingsRow key={`${id}-pick`} label={aria}
        hint={secretsLoaded && secrets.length === 0 && !name ? 'No secrets in Doppler yet. Add one in Secrets.' : `The secret that holds the ${label} API key. Dispatch saves its name, not its value.`}>
        {/* The saved name always shows, also when Doppler no longer has it. */}
        <Select ariaLabel={aria} style={pick} value={name} onChange={(n) => saveKey(id, n)} placeholder="Choose a secret"
          options={[...(name && !secrets.includes(name) ? [name] : []), ...secrets].map((n) => ({ value: n, label: n }))} />
      </SettingsRow>
    );
    const state = keyStateOf(id, name);
    const line = (keyFor[id] ?? '') !== name ? (
      <SettingsRow key={`${id}-state`} label={<KeyStateLine state="checking" tone="muted">Checking the key.</KeyStateLine>} />
    ) : state === 'ok' ? (
      <SettingsRow key={`${id}-state`} label={<KeyStateLine state="ok" tone="accent">{`${label} key is set`}</KeyStateLine>} />
    ) : state === 'none' ? (
      <SettingsRow key={`${id}-state`} label={<KeyStateLine state="none" tone="yellow">{`No key picked. Pick the secret that holds your ${label} key.`}</KeyStateLine>} />
    ) : (
      <SettingsRow key={`${id}-state`} ariaLabel={`The secret ${name} has no value. Open Secrets.`} onClick={openSecrets}
        label={<KeyStateLine state="missing" tone="yellow">The secret <span style={mono}>{name}</span> has no value. Pick another secret, or add it in Secrets.</KeyStateLine>} />
    );
    return [row, line];
  });

  // The voice picker.
  const voiceId = settings.voices?.[settings.provider] || provider?.defaultVoice || '';
  const v = voices.view && voices.view.provider === settings.provider ? voices.view : null;
  const list = v?.phase === 'ok' ? v.voices : [];
  const shown = list.find((x) => x.id === voiceId);
  const voiceOptions = [...(voiceId && !shown ? [{ value: voiceId, label: voiceId }] : []), ...list.map((x) => ({ value: x.id, label: x.name, hint: x.description }))];
  const previewKey = `${settings.provider} ${voiceId}`;
  const voiceName = shown?.name ?? voiceId;
  const voiceRow = hasVoices && (
    <SettingsRow key="voice" label="Speaking voice" hint={shown?.description || 'The voice that answers you.'}>
      {v?.phase === 'ok' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: 360 + 8 + 110 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <Select ariaLabel="Speaking voice" style={{ width: '100%' }} value={voiceId} placeholder="Choose a voice"
              onChange={(id) => { if (id !== voiceId) { preview.stop(); void save({ voice: { provider: settings.provider, id } }); } }} options={voiceOptions} />
          </div>
          {voiceId && (preview.playing === previewKey ? (
            <Button variant="secondary" size="sm" icon={<Stop size={14} weight="fill" />} aria-label="Stop the preview" style={{ flex: 'none' }} onClick={preview.stop}>Stop</Button>
          ) : (
            <Button variant="secondary" size="sm" icon={<Play size={14} weight="fill" />} aria-label={`Preview ${voiceName}`} style={{ flex: 'none' }} onClick={() => void preview.start(settings.provider, voiceId)}>Preview</Button>
          ))}
        </div>
      )}
      {(!v || v.phase === 'loading') && <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>Loading the voices.</span>}
      {v?.phase === 'no_key' && <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>Pick the key of this provider to see its voices.</span>}
      {v?.phase === 'error' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ flex: '1 1 200px', minWidth: 0, fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-status-red)' }}>{`Could not load the voices.${v.reason ? ` ${v.reason}` : ''}`}</span>
          <Button variant="ghost" size="sm" onClick={voices.again}>Try again</Button>
        </div>
      )}
      {preview.error && <span role="status" style={{ fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-status-red)' }}>{preview.error}</span>}
    </SettingsRow>
  );

  return (
    <SettingsPage intro={intro}>
      {saveError && <div role="alert" style={{ fontSize: fontVar(12.5), lineHeight: 1.5, color: 'var(--color-status-red)' }}>{saveError}</div>}
      <SettingsGroup title="Voice" footer={`A silent session ends after ${plural(idleMinutes, 'minute', 'minutes')}.`}>
        <SettingsRow label="Provider" hint="The service that hears you and answers. Each provider needs its key.">
          <ProviderPicker status={status} onPick={(p) => { preview.stop(); void save({ provider: p.id, model: p.models[0] ?? settings.model }); }} />
        </SettingsRow>
        {providerKeyReason && provider && (
          <SettingsRow key="provider-key" ariaLabel={`${provider.label} needs a key`}
            label={<span data-testid="voice-provider-key"><KeyStateLine state="needs-key" tone="yellow">{`${provider.label} needs a key before Talk works. ${providerKeyReason}`}</KeyStateLine></span>} />
        )}
        <SettingsRow label="Voice model" hint="The model of the provider.">
          <Select ariaLabel="Voice model" style={pick} value={settings.model} options={modelOptions}
            onChange={(m) => { if (m !== settings.model) void save({ provider: settings.provider, model: m }); }} />
        </SettingsRow>
        {voiceRow}
        {/* Not a setting: the daemon always holds a work request until the owner says yes. */}
        <SettingsRow label="Work starts after your yes"
          hint="The voice talks the plan through with you. It starts work only after you say yes." />
      </SettingsGroup>

      <SettingsGroup title="Keys">
        {keyRows}
        {multi && (
          <SettingsRow key="stt" label="Speech to text" hint="Cartesia, ElevenLabs and Deepgram Aura hear you through this service. It needs its key above.">
            <Select ariaLabel="Speech to text" style={pick} value={settings.stt ?? 'openai'} options={STT_OPTIONS}
              onChange={(x) => { if (x !== (settings.stt ?? 'openai')) void save({ stt: x as VoiceStt }); }} />
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup title="Usage">
        <SettingsRow label="This month"
          hint={`${minutes(usage.monthSeconds)} in ${plural(usage.monthSessions, 'session', 'sessions')}`}
          value={dollars(usage.monthUsd)} />
        {usage.last ? (
          <SettingsRow label="Last session"
            hint={<><span style={mono}>{usage.last.model}</span>{`, ${minutes(usage.last.seconds)}, ${lastWhen(usage.last.endedAt)}`}</>}
            value={dollars(usage.last.usd)} />
        ) : (
          <SettingsRow label="Last session" value="None yet" />
        )}
      </SettingsGroup>
    </SettingsPage>
  );
}

/** "2h ago" from the time a session ended (epoch milliseconds). */
function lastWhen(endedAt: number): string {
  if (!Number.isFinite(endedAt) || endedAt <= 0) return 'time not known';
  const ago = timeAgo(new Date(endedAt).toISOString());
  return ago === 'now' || !ago ? 'just now' : `${ago} ago`;
}
