import { useCallback, useEffect, useState } from 'react';
import { api, apiRequest } from '../../api/client';
import type { VoiceKeyState, VoiceSettings, VoiceStatus } from '../../api/voice';
import { useUI } from '../../stores/ui';
import { can } from '../../lib/profile';
import { timeAgo } from '../../lib/time';
import { fontVar } from '../../lib/fontSize';
import { Select } from '../common/Select';
import { Button } from '../ui/Button';
import { SettingsPage, SettingsGroup, SettingsRow, StatusMark, ToneDot, EmptyState, type Tone } from './ui';

const mono: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: fontVar(12) };
/** One width for the two pickers, so their edges line up down the page. */
const pick: React.CSSProperties = { width: '100%', maxWidth: 360 };

const dollars = (usd: number) => `$${(Number.isFinite(usd) ? usd : 0).toFixed(2)}`;
const minutes = (seconds: number) => (seconds >= 60 ? `${Math.round(seconds / 60)} min` : seconds > 0 ? 'under 1 min' : '0 min');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The daemon's reason, when the API client carried one (`... failed: 400 <dash> <reason>`, api/client.ts). */
const reasonOf = (err: unknown) => (err instanceof Error ? / failed: \d+ \S+ ([\s\S]+)$/.exec(err.message)?.[1]?.trim() ?? '' : '');

/** One value for the picker: the provider and its model. A model id has no space, so a space splits them. */
const pickValue = (s: { provider: string; model: string }) => `${s.provider} ${s.model}`;

/** The state of the key in one line: a dot in the tone, then a sentence that can wrap. */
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
 * Settings > Voice: Chat's voice mode (the Talk key in the Chat composer). The model that hears and
 * answers, the secret that holds the OpenAI key, and what voice cost this month. The daemon holds
 * all of it (GET /api/voice/status, PUT /api/voice/settings), so every device sees the same.
 *
 * The key: the owner picks a secret from the list that Settings > Dictation also shows
 * (`api.listSecrets()`, names only). The daemon saves the name. This page never reads, shows or
 * sends the value of a secret.
 */
export function VoiceSection() {
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** The pick that `status.keyState` is about. It differs from the shown pick while a new pick is saved and read again. */
  const [keyFor, setKeyFor] = useState('');
  const [secrets, setSecrets] = useState<string[]>([]);
  const [secretsLoaded, setSecretsLoaded] = useState(false);
  const [noDoppler, setNoDoppler] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const s = await apiRequest<VoiceStatus>('/api/voice/status');
      setStatus(s);
      setKeyFor(s.settings.secretName ?? '');
    } catch {
      // The page shows the load failure, with Try again: a state line from before a new pick would not be true.
      setStatus(null);
      setLoadFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // The names of the secrets, for the picker. A failure means that Doppler is not connected.
  useEffect(() => {
    let alive = true;
    api.listSecrets().then((list) => { if (alive) { setSecrets(list.map((x) => x.name)); setSecretsLoaded(true); } })
      .catch(() => { if (alive) setNoDoppler(true); });
    return () => { alive = false; };
  }, []);

  // The row changes at once. A refused change goes back to what the daemon holds, with the reason.
  const save = async (patch: Partial<VoiceSettings>) => {
    if (!status) return;
    const prior = status.settings;
    setSaveError(null);
    setStatus({ ...status, settings: { ...prior, ...patch } });
    try {
      const r = await apiRequest<{ settings: VoiceSettings }>('/api/voice/settings', { method: 'PUT', body: JSON.stringify(patch) });
      setStatus((cur) => (cur ? { ...cur, settings: r.settings } : cur));
    } catch (err) {
      setStatus((cur) => (cur ? { ...cur, settings: prior } : cur));
      const reason = reasonOf(err);
      setSaveError(reason ? `The change was not saved. ${reason}` : 'The change was not saved.');
      return;
    }
    // The state of the key depends on the pick: read it again, so the state line is true.
    if (patch.secretName !== undefined) await load();
  };

  const intro = 'Talk to Chat out loud with the Talk key in the Chat composer. These choices apply on every device.';
  if (!status) {
    return (
      <SettingsPage intro={intro}>
        {loadFailed && <EmptyState action={<Button variant="ghost" size="sm" onClick={() => void load()}>Try again</Button>}>Could not load the voice settings.</EmptyState>}
      </SettingsPage>
    );
  }

  const { settings, usage } = status;
  const options = status.providers.flatMap((p) => p.models.map((model) => ({ value: pickValue({ provider: p.id, model }), label: `${p.label} · ${model}` })));
  // The saved choice always shows, also when the daemon's list no longer has it.
  const current = pickValue(settings);
  if (!options.some((o) => o.value === current)) options.unshift({ value: current, label: `${settings.provider} · ${settings.model}` });
  const onModel = (value: string) => {
    const at = value.indexOf(' ');
    if (at > 0) void save({ provider: value.slice(0, at), model: value.slice(at + 1) });
  };
  const idleMinutes = Math.max(1, Math.round(status.idleEndSeconds / 60));

  const secretName = settings.secretName ?? '';
  const openSecrets = can('settings.secrets') ? () => useUI.getState().requestSettings('secrets') : undefined;
  const keyRow = noDoppler ? (
    <SettingsRow label="OpenAI key" ariaLabel="OpenAI key: connect Doppler in Secrets"
      hint={<StatusMark tone="yellow">Doppler is not connected</StatusMark>}
      value={secretName ? <span style={mono}>{secretName}</span> : undefined}
      onClick={openSecrets} />
  ) : (
    <SettingsRow label="OpenAI key"
      hint={secretsLoaded && secrets.length === 0 && !secretName ? 'No secrets in Doppler yet. Add one in Secrets.' : 'The secret that holds the OpenAI API key. Dispatch saves its name, not its value.'}>
      {/* The saved name always shows, also when Doppler no longer has it. */}
      <Select ariaLabel="OpenAI key" style={pick} value={secretName} onChange={(name) => { if (name !== secretName) void save({ secretName: name }); }} placeholder="Choose a secret"
        options={[...(secretName && !secrets.includes(secretName) ? [secretName] : []), ...secrets].map((n) => ({ value: n, label: n }))} />
    </SettingsRow>
  );
  // An answer with no `keyState` (a daemon from before the picker) still gives a true line.
  const keyState: VoiceKeyState = !secretName ? 'none' : status.keyState ?? (status.keySet ? 'ok' : 'missing');
  const stateRow = keyFor !== secretName ? (
    <SettingsRow label={<KeyStateLine state="checking" tone="muted">Checking the key.</KeyStateLine>} />
  ) : keyState === 'ok' ? (
    <SettingsRow label={<KeyStateLine state="ok" tone="accent">Voice key is set</KeyStateLine>} />
  ) : keyState === 'none' ? (
    <SettingsRow label={<KeyStateLine state="none" tone="yellow">No key picked. Pick the secret that holds your OpenAI key.</KeyStateLine>} />
  ) : (
    <SettingsRow ariaLabel={`The secret ${secretName} has no value. Open Secrets.`} onClick={openSecrets}
      label={<KeyStateLine state="missing" tone="yellow">The secret <span style={mono}>{secretName}</span> has no value. Pick another secret, or add it in Secrets.</KeyStateLine>} />
  );

  return (
    <SettingsPage intro={intro}>
      {saveError && <div role="alert" style={{ fontSize: fontVar(12.5), lineHeight: 1.5, color: 'var(--color-status-red)' }}>{saveError}</div>}
      <SettingsGroup title="Voice" footer={`A silent session ends after ${plural(idleMinutes, 'minute', 'minutes')}.`}>
        <SettingsRow label="Voice model" hint="The model that hears you and answers.">
          <Select ariaLabel="Voice model" style={pick} value={current} onChange={onModel} options={options} />
        </SettingsRow>
        {/* Not a setting: the daemon always holds a work request until the owner says yes. */}
        <SettingsRow label="Work starts after your yes"
          hint="The voice talks the plan through with you. It starts work only after you say yes." />
      </SettingsGroup>

      <SettingsGroup title="Key">
        {keyRow}
        {stateRow}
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
