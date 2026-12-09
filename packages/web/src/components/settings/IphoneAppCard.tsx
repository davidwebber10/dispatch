import { useEffect, useState } from 'react';
import { PaperPlaneTilt } from '@phosphor-icons/react';
import { api, ApiError } from '../../api/client';
import type { ApnsKeyInfo, ApnsTestResult } from '../../api/types';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar } from '../../lib/fontSize';
import { ConfirmModal } from '../common/ConfirmModal';
import { Button } from '../ui';
import { SettingsGroup, SettingsRow, StatusMark, fieldFor } from './ui';

const FOOTER = 'The key is from your Apple developer account (Keys, Apple Push Notifications service). Dispatch keeps it on this computer only.';

/** The result line of "Send a test" (plan 4.22.0, task 10: the exact copy). */
export function testResultText(r: ApnsTestResult): string {
  if (r.sent === 0 && r.failed.length === 0) return 'No iPhone is registered yet. Open the app one time.';
  let text = `Sent to ${r.sent} ${r.sent === 1 ? 'device' : 'devices'}.`;
  if (r.failed.length > 0) text += ` ${r.failed.length} failed: ${r.failed.map((f) => f.reason).join(', ')}.`;
  return text;
}

/**
 * Settings > Notifications > iPhone app (4.22.0, design 6.1): the APNs key that lets this computer send
 * notifications to the Dispatch iPhone app, and a test notification. The daemon never returns a saved key,
 * so the key field is always empty after a load or a save. Renders nothing when the daemon has no such route.
 */
export function IphoneAppCard() {
  const isMobile = useIsMobile();
  const [info, setInfo] = useState<ApnsKeyInfo | null>(null);
  const [keyId, setKeyId] = useState('');
  const [teamId, setTeamId] = useState('');
  const [bundleId, setBundleId] = useState('');
  const [keyText, setKeyText] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    let alive = true;
    api.getApnsKey().then((k) => { if (alive) setInfo(k); }).catch(() => { /* an older daemon, or not the owner: no card */ });
    return () => { alive = false; };
  }, []);

  if (!info) return null;

  const ready = [keyId, teamId, bundleId, keyText].every((v) => v.trim() !== '');

  async function save() {
    setSaving(true); setSaveErr(null);
    try {
      const next = await api.setApnsKey({ keyId: keyId.trim(), teamId: teamId.trim(), bundleId: bundleId.trim(), key: keyText });
      setInfo(next);
      setKeyText(''); // the key never stays on the page
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) setSaveErr(e.serverMessage ?? 'Dispatch did not accept this key.');
      else setSaveErr('Could not save the key. Try again.');
    } finally { setSaving(false); }
  }

  async function remove() {
    setConfirmRemove(false); setSaveErr(null);
    try {
      await api.deleteApnsKey();
      setInfo({ configured: false });
      setTestMsg(null);
    } catch {
      setSaveErr('Could not remove the key. Try again.');
    }
  }

  async function sendTest() {
    setTesting(true); setTestMsg(null);
    try {
      setTestMsg({ text: testResultText(await api.testApns()), error: false });
    } catch (e) {
      setTestMsg(e instanceof ApiError && e.status === 409
        ? { text: 'Save a key first.', error: true }
        : { text: 'Could not send the test. Try again.', error: true });
    } finally { setTesting(false); }
  }

  const field = { ...fieldFor(isMobile), width: '100%' };
  const btnStyle = { height: isMobile ? 36 : 30 };
  const status = info.configured
    ? <StatusMark tone="accent">Saved</StatusMark>
    : <StatusMark tone="muted">Not set</StatusMark>;

  return (
    <>
    <SettingsGroup title="iPhone app" footer={FOOTER}>
      <SettingsRow label="APNs key"
        hint={info.configured ? `Key ${info.keyId ?? ''} · Team ${info.teamId ?? ''} · ${info.bundleId ?? ''}` : undefined}
        control={status}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input aria-label="Key ID" placeholder="Key ID" value={keyId} onChange={(e) => setKeyId(e.target.value)} autoComplete="off" spellCheck={false} style={field} />
          <input aria-label="Team ID" placeholder="Team ID" value={teamId} onChange={(e) => setTeamId(e.target.value)} autoComplete="off" spellCheck={false} style={field} />
          <input aria-label="Bundle ID" placeholder="Bundle ID" value={bundleId} onChange={(e) => setBundleId(e.target.value)} autoComplete="off" spellCheck={false} style={field} />
          <textarea aria-label="Key file text" placeholder="-----BEGIN PRIVATE KEY-----" value={keyText} onChange={(e) => setKeyText(e.target.value)}
            autoComplete="off" spellCheck={false} rows={4}
            style={{ ...field, height: 'auto', minHeight: 84, padding: '8px 10px', resize: 'vertical', fontFamily: 'var(--font-mono)', ...(isMobile ? {} : { fontSize: fontVar(11.5) }) }} />
          {saveErr && <div role="alert" style={{ fontSize: fontVar(12), color: 'var(--color-status-red)' }}>{saveErr}</div>}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            {info.configured && <Button variant="danger" size="sm" style={btnStyle} onClick={() => setConfirmRemove(true)}>Remove key</Button>}
            <Button variant="primary" size="sm" style={btnStyle} disabled={!ready} loading={saving} onClick={() => void save()}>Save key</Button>
          </div>
        </div>
      </SettingsRow>
      <SettingsRow label="Test notification"
        hint={testMsg ? <span role={testMsg.error ? 'alert' : 'status'} style={testMsg.error ? { color: 'var(--color-status-yellow)' } : undefined}>{testMsg.text}</span> : 'One notification to each registered iPhone.'}
        control={<Button variant="ghost" size="sm" icon={<PaperPlaneTilt size={12} weight="bold" />} loading={testing} onClick={() => void sendTest()}>Send a test</Button>} />
    </SettingsGroup>
    <ConfirmModal open={confirmRemove} danger title="Remove the APNs key?" confirmLabel="Remove key"
        message="Dispatch stops sending notifications to the iPhone app. The registered iPhones stay; save a key again to reach them."
        onConfirm={() => void remove()} onCancel={() => setConfirmRemove(false)} />
    </>
  );
}
