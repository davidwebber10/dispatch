import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { Integration, IntegrationAuth, IntegrationStatus } from '../../api/types';
import { fieldFor, SettingsGroup, SettingsRow, Toggle } from './ui';
import { Button } from '../ui';
import { fontVar } from '../../lib/fontSize';

const mono: React.CSSProperties = { fontFamily: 'var(--font-mono)', fontSize: fontVar(11.5) };
const hintStyle: React.CSSProperties = { fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' };

/** The sign-in settings as the form edits them (all text). */
export interface AuthDraft { oauth: boolean; clientId: string; clientSecret: string; scopes: string; callbackPort: string; hiddenTools: string }

export const emptyAuthDraft: AuthDraft = { oauth: false, clientId: '', clientSecret: '', scopes: '', callbackPort: '', hiddenTools: '' };

export function draftFrom(auth: IntegrationAuth | null | undefined): AuthDraft {
  return {
    oauth: !!auth?.oauth, clientId: auth?.clientId ?? '', clientSecret: auth?.clientSecret ?? '', scopes: auth?.scopes ?? '',
    callbackPort: auth?.callbackPort ? String(auth.callbackPort) : '', hiddenTools: (auth?.hiddenTools ?? []).join('\n'),
  };
}

/** The settings to send; null when nothing is set. A port that is not a number is sent as text, and the daemon refuses it. */
export function authFrom(d: AuthDraft): IntegrationAuth | null {
  const out: IntegrationAuth = {};
  if (d.oauth) out.oauth = true;
  if (d.clientId.trim()) out.clientId = d.clientId.trim();
  if (d.clientSecret.trim()) out.clientSecret = d.clientSecret.trim();
  if (d.scopes.trim()) out.scopes = d.scopes.trim();
  if (d.callbackPort.trim()) out.callbackPort = /^\d+$/.test(d.callbackPort.trim()) ? Number(d.callbackPort.trim()) : (d.callbackPort.trim() as unknown as number);
  const hidden = d.hiddenTools.split(/[\n,]/).map((t) => t.trim()).filter(Boolean);
  if (hidden.length) out.hiddenTools = hidden;
  return Object.keys(out).length ? out : null;
}

/** A client secret typed in, not a ${NAME} reference: the form says so before the daemon refuses it. */
export const secretNotRef = (d: AuthDraft): boolean => !!d.clientSecret.trim() && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(d.clientSecret.trim());

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => React.ReactNode }) {
  const id = `integration-auth-${label.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
      <label htmlFor={id} style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>{label}</label>
      {children(id)}
      {hint && <span style={hintStyle}>{hint}</span>}
    </div>
  );
}

/** The sign-in fields of a remote integration (the add sheet and the integration's page). */
export function AuthFields({ draft, onChange, isMobile }: { draft: AuthDraft; onChange: (d: AuthDraft) => void; isMobile: boolean }) {
  const set = (k: keyof AuthDraft) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange({ ...draft, [k]: e.target.value });
  const input = { ...fieldFor(isMobile), ...mono, width: '100%' };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>
        <span>Signs in with OAuth in a browser<span style={{ ...hintStyle, display: 'block' }}>Threads never open a browser. Click Sign in once on this page.</span></span>
        <Toggle on={draft.oauth} label="Signs in with OAuth" onClick={() => onChange({ ...draft, oauth: !draft.oauth })} />
      </label>
      <Field label="Client ID" hint="Optional. Your own OAuth client, for a server that does not register clients by itself.">
        {(id) => <input id={id} value={draft.clientId} onChange={set('clientId')} placeholder="my-client-id" autoComplete="off" style={input} />}
      </Field>
      <Field label="Client secret" hint="Optional. Only a ${NAME} reference to a secret in Doppler. Never the value.">
        {(id) => <input id={id} value={draft.clientSecret} onChange={set('clientSecret')} placeholder="${MY_CLIENT_SECRET}" autoComplete="off" style={input} />}
      </Field>
      {secretNotRef(draft) && <span style={{ fontSize: fontVar(12), color: 'var(--color-status-red)' }}>Write a ${'{'}NAME{'}'} reference here, not the secret.</span>}
      <Field label="Scopes" hint="Optional. Separated by spaces. A change asks for a new sign-in.">
        {(id) => <input id={id} value={draft.scopes} onChange={set('scopes')} placeholder="read:items offline_access" autoComplete="off" style={input} />}
      </Field>
      <Field label="Callback port" hint="Optional. A fixed port for the redirect URI registered on your client (http://localhost:PORT/oauth/callback).">
        {(id) => <input id={id} value={draft.callbackPort} onChange={set('callbackPort')} placeholder="41234" inputMode="numeric" autoComplete="off" style={input} />}
      </Field>
      <Field label="Hidden tools" hint="Optional. Tool names threads never get, one per line. * matches any text. Nothing is hidden unless you list it.">
        {(id) => <textarea id={id} value={draft.hiddenTools} onChange={set('hiddenTools')} rows={2} placeholder="delete*"
          style={{ ...input, height: 'auto', minHeight: 56, padding: '7px 9px', resize: 'vertical' }} />}
      </Field>
    </div>
  );
}

const when = (iso?: string): string => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};

/** One short line for a status, and its colour. */
export function statusLine(s: IntegrationStatus | undefined): { text: string; color: string } | null {
  if (!s) return null;
  switch (s.state) {
    case 'connected': return { text: `Connected${typeof s.tools === 'number' ? ` · ${s.tools} tool${s.tools === 1 ? '' : 's'}` : ''}`, color: 'var(--color-status-green)' };
    case 'needs_sign_in': return { text: 'Needs sign-in', color: 'var(--color-status-red)' };
    case 'signing_in': return { text: 'Signing in…', color: 'var(--color-status-yellow)' };
    case 'starting': return { text: 'Connecting…', color: 'var(--color-text-tertiary)' };
    case 'error': return { text: "Can't connect", color: 'var(--color-status-red)' };
    default: return null;
  }
}

/** The Sign-in group of a remote integration's page: status, Sign in, and the settings. */
export function SignInGroup({ integration, isMobile, onChanged }: { integration: Integration; isMobile: boolean; onChanged: () => Promise<void> }) {
  const [draft, setDraft] = useState<AuthDraft>(() => draftFrom(integration.auth));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const status = integration.status;
  const line = statusLine(status);
  const dirty = JSON.stringify(authFrom(draft)) !== JSON.stringify(integration.auth ?? null);

  // Follow the saved settings only when they really change (or another row opens), and never over an
  // unsaved edit: the status refresh while a sign-in runs brings a new object every two seconds.
  const savedKey = JSON.stringify(integration.auth ?? null);
  const shown = useRef({ id: integration.id, key: savedKey });
  useEffect(() => {
    const prev = shown.current;
    if (prev.id === integration.id && prev.key === savedKey) return;
    const unsaved = prev.id === integration.id && JSON.stringify(authFrom(draft)) !== prev.key;
    shown.current = { id: integration.id, key: savedKey };
    if (!unsaved) setDraft(draftFrom(integration.auth));
  }, [integration.id, savedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // While a sign-in runs, follow it.
  useEffect(() => {
    if (status?.state !== 'signing_in' && status?.state !== 'starting') return;
    const t = setInterval(() => { void onChanged(); }, 2000);
    return () => clearInterval(t);
  }, [status?.state, onChanged]);

  async function signIn() {
    setBusy(true); setErr('');
    try { await api.signInIntegration(integration.id); await onChanged(); }
    catch (e) { setErr(e instanceof Error && e.message.includes(' — ') ? e.message.split(' — ').slice(1).join(' — ') : 'Could not start the sign-in.'); }
    setBusy(false);
  }
  async function checkNow() {
    setBusy(true); setErr('');
    try { await api.checkIntegration(integration.id, true); await onChanged(); }
    catch { setErr('Could not reach Dispatch.'); }
    setBusy(false);
  }
  async function save() {
    setBusy(true); setErr(''); setSaved(false);
    try {
      await api.setIntegrationAuth(integration.id, authFrom(draft)); setSaved(true); await onChanged();
      // New settings: check again at once, so the card says what the server says now.
      await api.checkIntegration(integration.id, true).catch(() => null); await onChanged();
    }
    catch (e) { setErr(e instanceof Error && e.message.includes(' — ') ? e.message.split(' — ').slice(1).join(' — ') : 'Could not save the sign-in settings.'); }
    setBusy(false);
  }

  const facts = [
    status?.signedInAt ? `Signed in or refreshed ${when(status.signedInAt)}` : '',
    status?.lastStart ? `Last start ${when(status.lastStart.at)}: ${status.lastStart.ok ? 'connected' : 'failed'}` : '',
  ].filter(Boolean).join(' · ');
  const canSignIn = integration.enabled && status?.state !== 'signing_in';

  return (
    <>
      <SettingsGroup title="Sign-in">
        <SettingsRow label={<span data-testid="integration-status" style={{ color: line?.color }}>{line?.text ?? 'Not started yet'}</span>}
          hint={<>
            {status?.message && <span style={{ display: 'block' }}>{status.message}</span>}
            {status?.warning && <span style={{ display: 'block', color: 'var(--color-status-yellow)' }}>{status.warning}</span>}
            {facts && <span style={{ display: 'block' }}>{facts}</span>}
            {!line && <span style={{ display: 'block' }}>Not checked yet. Dispatch runs one shared copy for every thread.</span>}
          </>}
          control={(integration.auth?.oauth || status?.state === 'needs_sign_in' || status?.state === 'signing_in' || (status?.state === 'error' && !!status.signedInAt)) && (
            <Button size="sm" variant={status?.state === 'needs_sign_in' ? 'primary' : 'ghost'} disabled={busy || !canSignIn} onClick={() => void signIn()}>
              {status?.state === 'signing_in' ? 'Signing in…' : status?.state === 'needs_sign_in' ? 'Sign in' : 'Sign in again'}
            </Button>
          )} />
        {integration.enabled && status?.state !== 'signing_in' && (
          <SettingsRow label={status?.state === 'error' ? 'Retry' : 'Check now'} ariaLabel={status?.state === 'error' ? `Retry ${integration.name}` : `Check ${integration.name} now`}
            hint="Dispatch asks the server itself. No thread is involved." onClick={busy ? undefined : () => void checkNow()} />
        )}
      </SettingsGroup>
      <SettingsGroup title="Sign-in settings" footer="A change restarts the shared copy. Running threads keep their tools list until they restart.">
        <div style={{ padding: '11px 12px' }}>
          <AuthFields draft={draft} onChange={(d) => { setDraft(d); setSaved(false); }} isMobile={isMobile} />
          {err && <div style={{ marginTop: 8, fontSize: fontVar(12), color: 'var(--color-status-red)' }}>{err}</div>}
          <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}>
            <Button size="sm" variant="primary" aria-label="Save sign-in settings" disabled={busy || !dirty || secretNotRef(draft)} onClick={() => void save()}>Save</Button>
            {saved && !dirty && <span style={hintStyle}>Saved.</span>}
          </div>
        </div>
      </SettingsGroup>
    </>
  );
}

/** The status group of a local command row's page: the last check, and Check now. */
export function LocalCheckGroup({ integration, onChanged }: { integration: Integration; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const status = integration.status;
  const line = statusLine(status);
  async function checkNow() {
    setBusy(true); setErr('');
    try { await api.checkIntegration(integration.id, true); await onChanged(); }
    catch { setErr('Could not reach Dispatch.'); }
    setBusy(false);
  }
  return (
    <SettingsGroup title="Status" footer="Each thread starts this command for itself. The check starts it once, asks for its tools, and stops it.">
      <SettingsRow label={<span data-testid="integration-status" style={{ color: line?.color }}>{busy ? 'Checking…' : line?.text ?? 'Not checked yet'}</span>}
        hint={<>
          {status?.message && <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{status.message}</span>}
          {err && <span style={{ display: 'block', color: 'var(--color-status-red)' }}>{err}</span>}
        </>}
        control={<Button size="sm" variant="ghost" disabled={busy} onClick={() => void checkNow()}>{status?.state === 'error' ? 'Retry' : 'Check now'}</Button>} />
    </SettingsGroup>
  );
}
