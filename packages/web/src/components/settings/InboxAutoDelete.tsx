import { useEffect, useState } from 'react';
import { api, type InboxSettings } from '../../api/client';
import { SettingsGroup, SettingsRow, Toggle } from './ui';
import { Select } from '../common/Select';

/** The bundled Inbox plugin's id: its page in Settings > Plugins carries these switches. */
export const INBOX_PLUGIN_ID = 'previews';
const pick: React.CSSProperties = { width: 140, maxWidth: '40vw' };
const FALLBACK_PERIODS = [7, 14, 30, 60, 90];

/**
 * Settings > Plugins > Inbox: delete old Inbox items on their own. A daemon setting (all devices),
 * shown only on the Inbox plugin's page while the plugin is on (PluginsSection). Off by default; the
 * period is 30 days until changed. Unread items stay unless "Also delete unread items" is on (also off
 * by default; it works only while auto-delete is on). The sweep: packages/core/src/inbox/auto-delete.ts.
 */
export function InboxAutoDelete() {
  const [s, setS] = useState<InboxSettings | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { api.getInboxSettings().then(setS).catch(() => setFailed(true)); }, []);

  const save = (patch: { enabled?: boolean; days?: number; includeUnread?: boolean }) => {
    if (!s) return;
    const before = s;
    setS({ ...s, autoDelete: { ...s.autoDelete, ...patch } });
    api.putInboxSettings(patch).then(setS).catch(() => setS(before));
  };

  if (!s) {
    // Nothing until the daemon answers; a short line when it does not.
    return failed ? <SettingsGroup title="Auto-delete"><SettingsRow label="The daemon did not answer." hint="Open this page again to retry." /></SettingsGroup> : null;
  }
  const { enabled, days } = s.autoDelete;
  const includeUnread = !!s.autoDelete.includeUnread;
  const periods = s.periods?.length ? s.periods : FALLBACK_PERIODS;
  return (
    <SettingsGroup title="Auto-delete" footer={includeUnread && enabled ? 'Unread items go too. The check runs once an hour.' : 'Unread items stay. The check runs once an hour. These choices apply on every device.'}>
      <SettingsRow label="Auto-delete Inbox items" hint="Delete old items after the period below."
        control={<Toggle on={enabled} onClick={() => save({ enabled: !enabled })} label="Auto-delete Inbox items" />} />
      <SettingsRow label="Delete after" hint={enabled ? `${includeUnread ? 'Items' : 'Read items'} older than ${days} days go.` : 'Turn on auto-delete to use this.'}
        control={
          <Select ariaLabel="Delete after" style={pick} value={String(days)} disabled={!enabled}
            onChange={(v) => save({ days: Number(v) })}
            options={periods.map((d) => ({ value: String(d), label: `${d} days` }))} />
        } />
      <SettingsRow label="Also delete unread items" hint={enabled ? 'Use the same period for items you have not opened.' : 'Turn on auto-delete to use this.'}
        control={<Toggle on={includeUnread} disabled={!enabled} onClick={() => save({ includeUnread: !includeUnread })} label="Also delete unread items" />} />
    </SettingsGroup>
  );
}
