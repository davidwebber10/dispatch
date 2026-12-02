import { useEffect, useState } from 'react';
import { ArrowSquareOut, Copy } from '@phosphor-icons/react';
import { shareApi, type ShareMode, type ShareServerSettings, type ShareServerTest } from '../../api/share';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useHint } from '../../stores/hint';
import { copyText } from '../../lib/clipboard';
import { fontVar } from '../../lib/fontSize';
import {
  DEFAULT_SHARE_MINUTES, INTERACT_NEEDS_END, SHARE_DURATIONS, durationFromValue, durationValue, withoutDanger, needsAsk, APPROVAL_LOCKED, HIDE_SECRETS_HINT,
} from '../../lib/shareTools';
import { Segmented } from '../common/Segmented';
import { Select } from '../common/Select';
import { Button, IconButton } from '../ui';
import { ShareToolChecks } from '../share/ShareToolChecks';
import { ApprovalPolicy, DEFAULT_APPROVAL } from '../share/ApprovalPolicy';
import { SettingsGroup, SettingsPage, SettingsRow, StatusMark, Toggle, codeChip, fieldFor } from './ui';

export const DEPLOY_COMMAND = './bin/dispatch share-server deploy --domain <your-domain>';
export const ROTATE_COMMAND = './bin/dispatch share-server rotate';
export const SHARING_DOCS_URL = 'https://github.com/davidwebber10/dispatch/blob/main/docs/sharing.md';

/**
 * Settings > Sharing (share a thread live, spec 2026-12-01): the owner's own share server (its
 * address and owner secret), a connection test, the defaults of a new share, and the one command
 * that deploys a server. The secret is write-only: the daemon keeps it in ~/.dispatch and answers
 * only `configured`, so the field shows "Saved" and never the value.
 */
export function SharingSection() {
  const phone = useIsMobile();
  const field = fieldFor(phone);
  const [settings, setSettings] = useState<ShareServerSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ShareServerTest | null>(null);

  useEffect(() => {
    shareApi.getShareServerSettings()
      .then((s) => { setSettings(s); setUrl(s.url ?? ''); })
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, []);

  const put = async (patch: Parameters<typeof shareApi.putShareServerSettings>[0]) => {
    setSaveError(null);
    try { const s = await shareApi.putShareServerSettings(patch); setSettings(s); return s; }
    catch (e) { setSaveError(e instanceof Error ? e.message : String(e)); return null; }
  };

  const saveServer = async () => {
    setSaving(true); setTest(null);
    const s = await put({ url: url.trim(), ...(secret ? { secret } : {}) });
    if (s) { setSecret(''); setUrl(s.url ?? ''); }
    setSaving(false);
  };
  const runTest = async () => {
    setTesting(true); setTest(null);
    try { setTest(await shareApi.testShareServer()); }
    catch (e) { setTest({ ok: false, error: e instanceof Error ? e.message : String(e) }); }
    finally { setTesting(false); }
  };
  const copyCommand = async (cmd: string) => {
    try { await copyText(cmd); useHint.getState().show('Command copied'); } catch { useHint.getState().show('Could not copy'); }
  };

  if (loadError) {
    return (
      <SettingsPage>
        <span role="alert" style={{ fontSize: fontVar(13), color: 'var(--color-status-red)' }}>Could not read the sharing settings. {loadError}</span>
      </SettingsPage>
    );
  }
  if (!settings) return <SettingsPage><span style={{ fontSize: fontVar(13), color: 'var(--color-text-tertiary)' }}>Loading…</span></SettingsPage>;

  const d = settings.defaults;
  const approval = d.approval ?? DEFAULT_APPROVAL;
  const tools = d.tools ?? [];
  const serverDirty = url.trim() !== (settings.url ?? '') || secret !== '';

  return (
    <SettingsPage intro="Share one live thread with another person: they open a link, type a PIN and watch. Shares go through your own share server.">
      <SettingsGroup title="Share server">
        <SettingsRow label="Status" control={settings.configured
          ? <StatusMark tone="accent">Set up</StatusMark>
          : <StatusMark tone="muted">Not set up</StatusMark>} />
        <SettingsRow label="Server address" hint="The address of your share server, for example https://lookwith.me.">
          <input aria-label="Server address" type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://"
            value={url} onChange={(e) => setUrl(e.target.value)} style={{ ...field, width: '100%', boxSizing: 'border-box' }} />
        </SettingsRow>
        <SettingsRow label="Owner secret"
          hint={settings.configured ? 'Saved. Type a new secret only to replace it.' : 'The secret the deploy command printed. It stays on this Mac.'}
          control={settings.configured ? <span data-testid="share-secret-saved"><StatusMark tone="accent">Saved</StatusMark></span> : undefined}>
          <input aria-label="Owner secret" type="password" autoComplete="new-password" spellCheck={false}
            placeholder={settings.configured ? 'Saved' : 'Paste the owner secret'}
            value={secret} onChange={(e) => setSecret(e.target.value)} style={{ ...field, width: '100%', boxSizing: 'border-box' }} />
        </SettingsRow>
        <SettingsRow label="Connection" hint={test === null ? 'Checks that the server answers and which version it runs.' : undefined}
          control={(
            <div style={{ display: 'flex', gap: 8 }}>
              {serverDirty && <Button variant="primary" size="sm" loading={saving} onClick={() => void saveServer()}>Save</Button>}
              <Button variant="ghost" size="sm" loading={testing} disabled={!settings.configured || serverDirty} onClick={() => void runTest()}>Test connection</Button>
            </div>
          )}>
          {test && (
            <div data-testid="share-test-result">
              {test.ok
                ? <StatusMark tone="accent">{`Connected${test.version ? `, version ${test.version}` : ''}`}</StatusMark>
                : <StatusMark tone="red">{test.error || 'The server did not answer.'}</StatusMark>}
            </div>
          )}
        </SettingsRow>
        {saveError && <div role="alert" style={{ padding: '10px 12px', fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{saveError}</div>}
      </SettingsGroup>

      <SettingsGroup title="Defaults for a new share" footer="Interact needs a Claude thread. Other threads start in View only.">
        <SettingsRow label="Mode">
          <Segmented ariaLabel="Default mode" value={d.mode} onChange={(v) => void put({ defaults: { mode: v as ShareMode } })}
            options={[{ value: 'view', label: 'View only' }, { value: 'interact', label: 'Interact' }]} />
        </SettingsRow>
        <SettingsRow label="Duration" control={(
          <Select ariaLabel="Default duration" value={durationValue(d.minutes === undefined ? DEFAULT_SHARE_MINUTES : d.minutes)}
            onChange={(v) => void put({ defaults: { minutes: durationFromValue(v) } })}
            options={SHARE_DURATIONS.map((x) => ({ value: durationValue(x.minutes), label: x.label, disabled: x.minutes === null && d.mode === 'interact' }))} style={{ width: 160 }} />
        )} hint={d.mode === 'interact' ? INTERACT_NEEDS_END : 'Forever is for View only shares.'} />
        <SettingsRow label="Viewer messages" hint="In Interact: what happens to a viewer's message before it reaches the thread.">
          <ApprovalPolicy value={approval} lockedReason={needsAsk(tools) ? APPROVAL_LOCKED : null} onChange={(a) => {
            // Full-control tools need "Ask me every time": another policy takes them away.
            const kept = a === 'ask' ? tools : withoutDanger(tools);
            void put({ defaults: { approval: a, ...(kept.length !== tools.length ? { tools: kept } : {}) } });
          }} />
        </SettingsRow>
        <SettingsRow label="Tools in Interact" hint="What a viewer's prompt may use. None by default. MCP servers are picked per share.">
          <ShareToolChecks value={tools} approval={approval} onChange={(t) => void put({ defaults: { tools: t, ...(needsAsk(t) && approval !== 'ask' ? { approval: 'ask' as const } : {}) } })} />
        </SettingsRow>
        <SettingsRow label="Hide secrets" hint={HIDE_SECRETS_HINT}
          control={<Toggle on={d.maskSecrets !== false} label="Hide secrets" onClick={() => void put({ defaults: { maskSecrets: d.maskSecrets === false } })} />} />
      </SettingsGroup>

      <SettingsGroup title="Deploy your own server">
        <SettingsRow label="One command" hint="Run it in the Dispatch folder on this Mac. It deploys a Cloudflare Worker on your domain and saves the address and secret here.">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <code data-testid="share-deploy-command" style={{ ...codeChip, padding: '5px 8px', overflow: 'auto', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>{DEPLOY_COMMAND}</code>
            <IconButton size="sm" label="Copy command" icon={<Copy size={14} />} onClick={() => void copyCommand(DEPLOY_COMMAND)} />
          </div>
          <a href={SHARING_DOCS_URL} target="_blank" rel="noreferrer noopener"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(12.5), color: 'var(--color-accent)', textDecoration: 'none' }}>
            Read the sharing guide <ArrowSquareOut size={13} />
          </a>
        </SettingsRow>
        <SettingsRow label="Rotate secret" hint="Makes a new owner secret, puts it on the server and saves it here. The old secret stops working. Run it in the Dispatch folder on this Mac.">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <code data-testid="share-rotate-command" style={{ ...codeChip, padding: '5px 8px', overflow: 'auto', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>{ROTATE_COMMAND}</code>
            <IconButton size="sm" label="Copy rotate command" icon={<Copy size={14} />} onClick={() => void copyCommand(ROTATE_COMMAND)} />
          </div>
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}
