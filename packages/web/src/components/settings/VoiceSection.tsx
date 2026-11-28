import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../../api/client';
import type { VoiceSettings, VoiceStatus } from '../../api/voice';
import { useUI } from '../../stores/ui';
import { can } from '../../lib/profile';
import { timeAgo } from '../../lib/time';
import { fontVar } from '../../lib/fontSize';
import { Select } from '../common/Select';
import { Button } from '../ui/Button';
import { SettingsPage, SettingsGroup, SettingsRow, StatusMark, Toggle, EmptyState } from './ui';

const mono: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: fontVar(12) };

const dollars = (usd: number) => `$${(Number.isFinite(usd) ? usd : 0).toFixed(2)}`;
const minutes = (seconds: number) => (seconds >= 60 ? `${Math.round(seconds / 60)} min` : seconds > 0 ? 'under 1 min' : '0 min');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** The daemon's reason, when the API client carried one (`... failed: 400 <dash> <reason>`, api/client.ts). */
const reasonOf = (err: unknown) => (err instanceof Error ? / failed: \d+ \S+ ([\s\S]+)$/.exec(err.message)?.[1]?.trim() ?? '' : '');

/** One value for the picker: the provider and its model. A model id has no space, so a space splits them. */
const pickValue = (s: { provider: string; model: string }) => `${s.provider} ${s.model}`;

/**
 * Settings > Voice: Chat's voice mode (the Talk key in the Chat composer). The model that hears and
 * answers, whether it asks before it sends work to Chat, the state of the key, and what voice cost
 * this month. The daemon holds all of it (GET /api/voice/status, PUT /api/voice/settings), so every
 * device sees the same. The key itself stays in Doppler: this page never reads it.
 */
export function VoiceSection() {
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try { setStatus(await apiRequest<VoiceStatus>('/api/voice/status')); }
    catch { setLoadFailed(true); }
  }, []);
  useEffect(() => { void load(); }, [load]);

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
    }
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
  const secret = <span style={mono}>{status.keySecret}</span>;

  return (
    <SettingsPage intro={intro}>
      {saveError && <div role="alert" style={{ fontSize: fontVar(12.5), lineHeight: 1.5, color: 'var(--color-status-red)' }}>{saveError}</div>}
      <SettingsGroup title="Voice" footer={`A silent session ends after ${plural(idleMinutes, 'minute', 'minutes')}.`}>
        <SettingsRow label="Voice model" hint="The model that hears you and answers.">
          <Select ariaLabel="Voice model" style={{ width: '100%', maxWidth: 360 }} value={current} onChange={onModel} options={options} />
        </SettingsRow>
        <SettingsRow label="Confirm before work starts"
          hint="The voice says one sentence and waits for your yes before it sends work to Chat."
          control={<Toggle on={settings.confirm} label="Confirm before work starts" onClick={() => void save({ confirm: !settings.confirm })} />} />
      </SettingsGroup>

      <SettingsGroup title="Key">
        {status.keySet ? (
          <SettingsRow label="API key" hint={<>The Doppler secret {secret} holds it.</>}
            control={<StatusMark tone="accent">Voice key is set</StatusMark>} />
        ) : (
          <SettingsRow label="API key" ariaLabel="API key: Voice key not set. Open Secrets."
            hint={<>Add the secret {secret} in Doppler.</>}
            control={<StatusMark tone="yellow">Voice key not set</StatusMark>}
            onClick={can('settings.secrets') ? () => useUI.getState().requestSettings('secrets') : undefined} />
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
