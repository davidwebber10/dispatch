import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { hostCopy } from '../../lib/hostCopy';
import { useSettings } from '../../stores/settings';
import { useUsageLimitSettings } from './UsageLimitsSection';
import { PushSubscriptionsList } from './PushSubscriptionsList';
import { IphoneAppCard } from './IphoneAppCard';
import { SettingsPage, SettingsGroup, SettingsRow, Toggle } from './ui';

/** The push sent when a usage window reaches the warning level (all devices; the daemon sends it). */
function UsageAlertGroup() {
  const { cfg, err, save } = useUsageLimitSettings();
  return (
    <SettingsGroup title="Usage alerts" footer={err ? <span role="alert" style={{ color: 'var(--color-status-red)' }}>{err}</span> : undefined}>
      <SettingsRow label="Usage warning"
        hint={cfg ? `One push when a usage window reaches ${cfg.warnPercent}%. Set the level in Usage limits.` : 'Loading…'}
        control={cfg ? <Toggle on={cfg.pushOnWarn} onClick={() => save({ pushOnWarn: !cfg.pushOnWarn })} label="Push alert at the warning level" /> : null} />
    </SettingsGroup>
  );
}

/** Whether a notification shows the text of a Chat reply and of a thread's notice (all devices, 4.22.0). */
function MessageTextGroup() {
  const { cfg, save } = useUsageLimitSettings();
  return (
    <SettingsGroup title="Message text">
      <SettingsRow label="Show message text in notifications"
        hint="Off: a notification says only that Chat replied or that a thread sent a notice. On: the text passes through Apple's push servers and the browser's push servers."
        control={cfg ? <Toggle on={cfg.notificationText} onClick={() => save({ notificationText: !cfg.notificationText })} label="Show message text in notifications" /> : null} />
    </SettingsGroup>
  );
}

/** The two browser switches of the daemon's notification settings (final review D1). Absent in an older daemon's answer: on. */
type BrowserKinds = { browserChatReplies: boolean; browserInboxItems: boolean };
const browserKindsOf = (s: object): BrowserKinds => {
  const o = s as Partial<BrowserKinds>;
  return { browserChatReplies: o.browserChatReplies !== false, browserInboxItems: o.browserInboxItems !== false };
};

/**
 * Whether browsers (Web Push: a browser or the installed web app) get Chat replies and new Inbox items. All
 * browsers; the iPhone app, thread bells and notices are not affected. Its own copy of the two values: the
 * usage broadcast does not carry them. A failed save rolls the row back.
 */
function BrowserKindsGroup() {
  const [cfg, setCfg] = useState<BrowserKinds | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.getUsageLimitSettings().then((s) => { if (alive) setCfg(browserKindsOf(s)); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const save = (field: keyof BrowserKinds) => {
    if (!cfg) return;
    const prior = cfg;
    setCfg({ ...cfg, [field]: !cfg[field] });
    setErr(null);
    api.setUsageLimitSettings({ [field]: !cfg[field] } as never)
      .then((s) => setCfg(browserKindsOf(s)))
      .catch(() => { setErr(hostCopy('settings.save.failed', 'Could not save. The daemon kept the old value.')); setCfg(prior); });
  };
  const hint = 'Turn this off if the iPhone app also notifies you.';
  return (
    <SettingsGroup title="Browsers" footer={err ? <span role="alert" style={{ color: 'var(--color-status-red)' }}>{err}</span> : undefined}>
      <SettingsRow label="Chat replies in browser notifications" hint={hint}
        control={cfg ? <Toggle on={cfg.browserChatReplies} onClick={() => save('browserChatReplies')} label="Chat replies in browser notifications" /> : null} />
      <SettingsRow label="Inbox items in browser notifications" hint={hint}
        control={cfg ? <Toggle on={cfg.browserInboxItems} onClick={() => save('browserInboxItems')} label="Inbox items in browser notifications" /> : null} />
    </SettingsGroup>
  );
}

/**
 * Settings → Notifications. This device: whether this browser or phone receives push. Usage alerts:
 * the alert the daemon sends beyond the per-thread bell. Message text: the text switch. Browsers: whether
 * browsers get Chat replies and Inbox items. The iPhone app: its
 * APNs key. Then the devices that receive them.
 */
export function NotificationsSection() {
  const pushEnabled = useSettings((s) => s.pushEnabled);
  const [pushMsg, setPushMsg] = useState('');

  // Opening Settings: if the owner revoked this device, its switch is still on. Check and turn it off.
  useEffect(() => { void import('../../lib/push').then((m) => m.syncEnrollment()).catch(() => {}); }, []);

  async function togglePush() {
    setPushMsg('');
    try { await useSettings.getState().setPushEnabled(!pushEnabled); }
    catch (e: any) {
      const { pushErrorMessage } = await import('../../lib/push');
      setPushMsg(pushErrorMessage(String(e?.message)));
    }
  }

  return (
    <SettingsPage intro="Arm alerts on a thread with its bell. Here you choose where they arrive.">
      <SettingsGroup title="This device">
        <SettingsRow label="Push notifications"
          hint={pushMsg ? <span role="alert" style={{ color: 'var(--color-status-yellow)' }}>{pushMsg}</span> : 'Let this device receive thread alerts.'}
          control={<Toggle on={pushEnabled} label="Push notifications on this device" onClick={() => void togglePush()} />} />
      </SettingsGroup>
      <UsageAlertGroup />
      <MessageTextGroup />
      <BrowserKindsGroup />
      <IphoneAppCard />
      <PushSubscriptionsList />
    </SettingsPage>
  );
}
