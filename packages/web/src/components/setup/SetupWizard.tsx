import { useEffect, useState, useCallback } from 'react';
import type { SetupState, ProviderStatus, ProviderName, TailscaleStatus } from '../../api/types';
import { api } from '../../api/client';
import { useHost } from '../../stores/host';
import { useSetup } from '../../stores/setup';
import { HARNESSES, INSTALL_COMMAND, LOGIN_COMMAND } from '../../lib/harnesses';
import { SecretsSection } from '../settings/SecretsSection';
import { fontVar } from '../../lib/fontSize';
import { can } from '../../lib/profile';
import { realHostContext } from '../../lib/hostContext';
import { useNavigation } from '../../stores/navigation';

type Step = 'agents' | 'mobile' | 'secrets' | 'done';
const ORDER: Step[] = ['agents', 'mobile', 'secrets', 'done'];

/**
 * Derived from the one harness list, so the wizard cannot describe a CLI differently from
 * the New Thread modal — or miss one entirely. `login` was previously `claude` here, the
 * bare TUI that never prints its sign-in link.
 */
const INSTALL: Record<ProviderName, { label: string; install: string; login: string }> = Object.fromEntries(
  HARNESSES.filter((h) => h.provider !== null).map((h) => [
    h.provider as ProviderName,
    { label: h.label, install: INSTALL_COMMAND[h.provider as ProviderName], login: LOGIN_COMMAND[h.provider as ProviderName] },
  ]),
) as Record<ProviderName, { label: string; install: string; login: string }>;

/**
 * Which steps this workspace gets (lib/profile.ts 'setup'). Local: all of them. A hosted workspace has
 * nothing to install, no Tailscale and no Doppler, so a developer there gets only the accounts step;
 * a business person gets no wizard at all (ConnectAccountPrompt is their one entry point).
 */
function wizardSteps(): Step[] | null {
  if (can('setup')) return ORDER;
  if (!can('threads.cli')) return null;
  return realHostContext().hosted ? ['agents', 'done'] : ORDER;
}

export function SetupWizard() {
  const steps = wizardSteps();
  if (!steps) return null;
  return <SetupWizardSteps order={steps} />;
}

function SetupWizardSteps({ order: ORDER }: { order: Step[] }) {
  const forceOpen = useSetup((s) => s.forceOpen);
  const closeForce = useSetup((s) => s.close);
  const [state, setState] = useState<SetupState | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [step, setStep] = useState<Step>('agents');

  useEffect(() => { void api.getSetupState().then(setState).catch(() => setState(null)); }, []);

  const finish = useCallback(async () => { try { await api.completeSetup(); } catch { /* best-effort */ } setDismissed(true); closeForce(); }, [closeForce]);

  const visible = !!state && !dismissed && (state.firstRun || forceOpen);
  if (!visible || !state) return null;

  const idx = ORDER.indexOf(step);
  const next = () => setStep(ORDER[Math.min(idx + 1, ORDER.length - 1)]);
  const back = () => setStep(ORDER[Math.max(idx - 1, 0)]);

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-overlay)' }}>
      <div style={{ width: 'min(560px, 94vw)', maxHeight: '88vh', overflowY: 'auto', background: 'var(--color-pane)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-xl)', padding: 22, boxShadow: '0 24px 60px -12px var(--color-shadow)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <strong style={{ fontSize: fontVar(16) }}>Set up Dispatch</strong>
          <button onClick={finish} style={{ background: 'none', border: 'none', color: 'var(--color-text-tertiary)', cursor: 'pointer', fontSize: fontVar(13) }}>Skip all</button>
        </div>
        {step === 'agents' && <AgentsStep providers={state.providers} accountsOnly={!can('setup')} onAccounts={finish} />}
        {step === 'mobile' && <MobileStep tailscale={state.tailscale} />}
        {step === 'secrets' && (
          <div>
            <p style={{ color: 'var(--color-text-secondary)', fontSize: fontVar(13), marginTop: 0 }}>Optional — connect Doppler so your agents can read your secrets. You can skip this.</p>
            <SecretsSection />
          </div>
        )}
        {step === 'done' && <div>You're all set. Reopen this anytime from Settings → Getting started.</div>}
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 20 }}>
          <button onClick={back} disabled={idx === 0} style={btn(false)}>Back</button>
          {step === 'done'
            ? <button onClick={finish} style={btn(true)}>Finish</button>
            : <button onClick={next} style={btn(true)}>Continue</button>}
        </div>
      </div>
    </div>
  );
}

export function btn(primary: boolean): React.CSSProperties {
  return { height: 34, padding: '0 16px', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', cursor: 'pointer', fontWeight: 600, fontSize: fontVar(13), background: primary ? 'var(--color-accent)' : 'transparent', color: primary ? 'var(--color-on-accent)' : 'var(--color-text-secondary)' };
}

function AgentsStep({ providers: initial, accountsOnly = false, onAccounts }: { providers: ProviderStatus[]; accountsOnly?: boolean; onAccounts?: () => void }) {
  const [providers, setProviders] = useState(initial);
  const [checking, setChecking] = useState(false);
  const [installErrors, setInstallErrors] = useState<Partial<Record<ProviderName, string>>>({});
  const [installing, setInstalling] = useState<ProviderName | null>(null);
  const recheck = async () => { setChecking(true); try { setProviders(await api.recheckProviders(true)); } catch { /* keep prior */ } setChecking(false); };
  // Same action the New Thread modal offers: run that CLI's own install one-liner here,
  // rather than making the user copy it into a terminal.
  const install = async (name: ProviderName) => {
    if (installing) return;
    setInstalling(name);
    setInstallErrors(prev => ({ ...prev, [name]: undefined }));
    try {
      const result = await api.installProvider(name);
      setProviders((prev) => prev.map((p) => (p.name === name ? result.status : p)));
      if (!result.ok) setInstallErrors(prev => ({ ...prev, [name]: result.output || 'Installation failed. Try the command above in a terminal.' }));
    } catch (error) { setInstallErrors(prev => ({ ...prev, [name]: error instanceof Error ? error.message : 'Could not reach the installer.' })); }
    setInstalling(null);
  };
  return (
    <div>
      <p style={{ color: 'var(--color-text-secondary)', fontSize: fontVar(13), marginTop: 0 }}>{accountsOnly ? 'Sign in to the agent accounts you want to use.' : 'Dispatch drives your local Claude Code, Codex, Grok, OpenCode and Antigravity CLIs. Install and sign in to the ones you want.'}</p>
      {providers.map((p) => {
        const meta = INSTALL[p.name];
        const ok = p.installed && p.signedIn === true;
        return (
          <div key={p.name} style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', padding: 12, marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ color: ok ? 'var(--color-accent)' : 'var(--color-status-red)' }}>{ok ? '✓' : '✗'}</span>
              <strong style={{ fontSize: fontVar(13.5) }}>{meta.label}</strong>
              <span style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>
                {p.installed ? (p.signedIn === true ? 'signed in' : p.signedIn === 'unknown' ? 'installed · sign-in unknown' : 'installed · signed out') : 'not found'}
              </span>
            </div>
            {/* A hosted workspace has the CLIs already: no commands, one way to sign in. */}
            {!ok && accountsOnly && p.installed && (
              <button onClick={() => { onAccounts?.(); useNavigation.getState().navigate({ view: 'settings', section: 'accounts' }); }}
                style={{ ...btn(false), marginTop: 8, height: 28, fontSize: fontVar(12), borderColor: 'var(--color-accent)', color: 'var(--color-accent)' }}>
                Sign in under Settings › Accounts
              </button>
            )}
            {!ok && !accountsOnly && (
              <pre style={{ margin: '8px 0 0', font: `400 ${fontVar(11.5)} var(--font-mono)`, background: 'var(--color-elevated)', borderRadius: 'var(--radius-md)', padding: '8px 10px', whiteSpace: 'pre-wrap' }}>{meta.install}{'\n'}{meta.login}</pre>
            )}
            {installErrors[p.name] && <pre role="alert" style={{ color: 'var(--color-status-red)', fontSize: fontVar(11), whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 160, overflowY: 'auto' }}>{installErrors[p.name]}</pre>}
            {!p.installed && !accountsOnly && (
              <button onClick={() => void install(p.name)} disabled={installing !== null}
                style={{ ...btn(false), marginTop: 8, height: 28, fontSize: fontVar(12), borderColor: 'var(--color-accent)', color: 'var(--color-accent)' }}>
                {installing === p.name ? 'Installing…' : `Install ${meta.label}`}
              </button>
            )}
          </div>
        );
      })}
      <button onClick={recheck} disabled={checking} style={btn(false)}>{checking ? 'Checking…' : 'Re-check'}</button>
    </div>
  );
}

function MobileStep({ tailscale: initial }: { tailscale: TailscaleStatus }) {
  const flavor = useHost(s => s.flavor);
  const [ts, setTs] = useState(initial);
  const [qr, setQr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const recheck = async () => { setChecking(true); try { setTs(await api.recheckTailscale()); } catch { /* keep */ } setChecking(false); };
  useEffect(() => {
    if (ts.url) import('qrcode').then(({ default: QRCode }) => QRCode.toDataURL(ts.url!, { width: 180, margin: 1 })).then(setQr).catch(() => setQr(null));
    else setQr(null);
  }, [ts.url]);
  return (
    <div>
      <p style={{ color: 'var(--color-text-secondary)', fontSize: fontVar(13), marginTop: 0 }}>Reach Dispatch from your phone privately over Tailscale — no public exposure.</p>
      {ts.running && ts.url ? (
        <div style={{ textAlign: 'center' }}>
          {/* literal color: a QR code needs a white quiet zone to scan, in every theme */}
          {qr && <img src={qr} alt="Open on phone" style={{ borderRadius: 'var(--radius-md)', background: '#fff', padding: 8 }} />}
          <div style={{ font: `500 ${fontVar(13)} var(--font-mono)`, marginTop: 10, wordBreak: 'break-all' }}>{ts.url}</div>
          <p style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>Install the Tailscale app on your phone, sign into the same account, then open this URL.</p>
        </div>
      ) : (
        <div>
          <p style={{ fontSize: fontVar(13) }}>{ts.installed ? 'Tailscale is installed but not running. Start it, then re-check.' : flavor === 'macos' ? 'Install Tailscale on this Mac:' : flavor === 'wsl' ? 'Install Tailscale inside the WSL distribution running Dispatch:' : 'Install Tailscale on the computer running Dispatch:'}</p>
          {!ts.installed && (flavor ? <pre style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, background: 'var(--color-elevated)', borderRadius: 'var(--radius-md)', padding: '8px 10px', whiteSpace: 'pre-wrap' }}>{flavor === 'macos' ? 'brew install --cask tailscale\ntailscale up' : 'curl -fsSL https://tailscale.com/install.sh | sh\nsudo tailscale up'}</pre> : <a href="https://tailscale.com/download" target="_blank" rel="noreferrer">Tailscale installation instructions</a>)}
          <button onClick={recheck} disabled={checking} style={btn(false)}>{checking ? 'Checking…' : 'Re-check'}</button>
        </div>
      )}
    </div>
  );
}
