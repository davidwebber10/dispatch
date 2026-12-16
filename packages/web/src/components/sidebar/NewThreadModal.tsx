import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { SignIn, WarningCircle } from '@phosphor-icons/react';
import { Modal } from '../common/Modal';
import { Spinner } from '../common/Spinner';
import { SearchSelect } from '../common/SearchSelect';
import { Button } from '../ui';
import { HarnessStrip } from '../common/HarnessStrip';
import { ClaudeLogin } from '../endless/ClaudeLogin';
import { CodexLogin } from '../settings/CodexLogin';
import { api } from '../../api/client';
import { useTabs } from '../../stores/tabs';
import { timeAgo } from '../../lib/time';
import { useIsMobile } from '../../hooks/useIsMobile';
import { DEFAULT_AUTO_ARCHIVE_MS, fromDuration, toDuration, type DurationUnit } from '../../lib/autoArchive';
import type { CcRecentSession, CodexRecentSession, HarnessSettingsResponse, ProviderName, ProviderStatus, Terminal } from '../../api/types';
import { HARNESSES, LOGIN_COMMAND, IN_APP_SIGN_IN, defaultModeFor, harnessModels, type Harness as Harnesses } from '../../lib/harnesses';
import type { AccountsView, AccountProvider } from '../../api/types';
import { Select } from '../common/Select';
import { useProjects } from '../../stores/projects';
import { startCliSignIn } from '../../lib/cliSignIn';
import { CliInstall } from '../setup/LazyCliSetup';
import { CliAppSignIn } from '../setup/LazyCliSetup';
import { fontVar } from '../../lib/fontSize';
import { can } from '../../lib/profile';
import { hostCopy } from '../../lib/hostCopy';
import { useNavigation } from '../../stores/navigation';
import { useUsageLimits } from '../../stores/usageLimits';
import { usageAccessOf, canAddAccount, useAccounts, accountProviderOf } from '../../stores/accounts';
import { useNow } from '../../hooks/useNow';
import { accountUsageMeta, accountUsageShort } from './accountUsageMeta';
import { recentSessions } from '../../api/recentSessions';

/** The harness (agent/shell) a new thread runs. Maps to the wire `type`. */
type Harness = Harnesses['id'];
/** CLI = raw terminal TUI (PTY). Pretty = the structured (stream-json) chat UI. */
type Mode = 'cli' | 'pretty';

const ACCENT = 'var(--color-accent)';
const GLOW = '0 0 6px 1px color-mix(in srgb, var(--color-accent) 40%, transparent)';
/** Hairlines inside the panel: the control border, and the quieter row divider. */
const BORDER = 'var(--color-border-strong)';
const DIVIDER = 'var(--color-hover)';
/** The Account row's last option: not an account, it opens the add-account panel. */
const ADD_ACCOUNT = '__add__';

const UNITS: { value: DurationUnit; label: string }[] = [
  { value: 'minutes', label: 'min' },
  { value: 'hours', label: 'hrs' },
  { value: 'days', label: 'days' },
];

/** The border-drawn chevron the design uses for the model select and the resume disclosure. */
function Chevron({ size, rotate, style }: { size: number; rotate: string; style?: React.CSSProperties }) {
  return (
    <span aria-hidden="true" style={{
      display: 'block', width: size, height: size, flex: 'none',
      borderRight: '1.5px solid var(--color-text-secondary)', borderBottom: '1.5px solid var(--color-text-secondary)',
      transform: rotate, transition: 'transform .15s', ...style,
    }} />
  );
}

/**
 * One settings row: a label on the left, the control on the right, a hairline below.
 * Desktop rows are tight (10px padding); phone rows are 52px tall so every control
 * clears a finger.
 */
function Row({ mobile, last, children }: { mobile: boolean; last?: boolean; children: ReactNode }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
      ...(mobile ? { minHeight: 52, padding: '6px 0' } : { padding: '10px 2px' }),
      borderBottom: last ? 'none' : `1px solid ${DIVIDER}`,
    }}>
      {children}
    </div>
  );
}

/**
 * The harnesses a thread can be handed to (2026-11-28): agents that run a model in a chat (Pretty),
 * never the plain shell, never a harness with no chat transport, and never the source's own.
 */
export function handoffHarnesses<H extends Pick<Harnesses, 'type' | 'provider' | 'modes'>>(list: H[], sourceType: string): H[] {
  return list.filter((h) => h.provider !== null && h.type !== 'shell' && h.modes.includes('pretty') && h.type !== sourceType);
}

export function NewThreadModal({ sessionId: initialSession, prompts, onClose, onCreated, pickProject = false, handoff }: {
  sessionId: string;
  /**
   * "Hand off to" (2026-11-28): the source thread. The dialog then offers only the harnesses that can
   * take its replayed conversation (handoffHarnesses), always Pretty, in the source's folder; Start
   * makes a new thread linked to the source, with the replay as its first message (the daemon builds it).
   */
  handoff?: Terminal;
  /**
   * A Project picker at the top (owner, 2026-11-20: the Threads list's +). `sessionId` is the project it
   * starts on; the thread is created in the project picked, which `onCreated` names.
   */
  pickProject?: boolean;
  /**
   * A plugin's "Split into N threads" (coach spec section 4.1): one thread per prompt, each sent
   * its prompt once the person presses Start. The dialog lists them first; nothing starts before.
   */
  prompts?: string[];
  onClose: () => void;
  onCreated: (id: string, sessionId: string) => void;
}) {
  const [chosen, setChosen] = useState(initialSession);
  const sessionId = pickProject ? chosen : initialSession;
  const projects = useProjects((s) => s.sessions);
  const batch = prompts && prompts.length > 0 ? prompts : null;
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(!!api.getHarnessCapabilities);
  // Profile (lib/profile.ts): without the CLI a person gets chat (Pretty) threads only, so the plain
  // shell and every harness with no Pretty mode leave the list, and the mode row and the model,
  // worktree and CLI sign-in options go too. The daemon refuses them as well (business-gate.ts).
  const cli = can('threads.cli');
  const chatOnly = <H extends Harnesses>(list: H[]): H[] => {
    const shown = cli ? list : list.filter((h) => h.id !== 'terminal' && h.modes.includes('pretty'));
    return handoff ? handoffHarnesses(shown, handoff.type) : shown;
  };
  const [harnesses, setHarnesses] = useState<(Harnesses & { capabilities?: { resume: boolean } })[]>(() => chatOnly(HARNESSES));
  useEffect(() => {
    let live = true;
    // Older daemon compatibility: presentation metadata comes from the shared catalog.
    api.getHarnessCapabilities?.().then(items => {
      if (!live) return;
      const enabled = chatOnly(items.filter(h => h.modes.length > 0));
      setHarnesses(enabled);
      setHarness(current => enabled.some(h => h.id === current) ? current : enabled[0]?.id ?? 'terminal');
    }).catch(() => {}).finally(() => { if (live) setCapabilitiesLoading(false); });
    return () => { live = false; };
  }, []);
  const isMobile = useIsMobile();
  const [harness, setHarness] = useState<Harness>(() => (handoff ? chatOnly(HARNESSES)[0]?.id ?? 'claude' : 'claude'));
  // What the person set on this harness. A field that is not here shows the harness's default (below), so
  // defaults that arrive after a click, or load again after a sign-in, never replace a choice.
  // The choices name their harness: they never move to another one when the daemon does not offer it.
  const [picks, setPicks] = useState<{ harness: Harness; mode?: Mode; model?: string | null; autoArchive?: boolean; autoArchiveMs?: number }>({ harness });
  const picked = picks.harness === harness ? picks : { harness };
  const pick = (choice: Omit<Partial<typeof picks>, 'harness'>) => setPicks((p) => ({ ...(p.harness === harness ? p : {}), ...choice, harness }));
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState<CcRecentSession[] | CodexRecentSession[] | null>(null);
  // The resume list folds away by default: starting fresh is the common case, and the
  // list is the one thing that could push the panel past a phone screen.
  const [resumeOpen, setResumeOpen] = useState(false);

  // Which agent CLIs are actually on the box. `null` = not asked yet: until the answer
  // arrives every card stays enabled, so a slow probe never makes the modal look broken.
  // The CLI this window installed, so the next card can say so.
  const [justInstalled, setJustInstalled] = useState<ProviderStatus | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[] | null>(null);
  // Per-harness defaults + the opencode key status, from the daemon. `null` until loaded;
  // the modal works without it (defaults simply don't apply, the key step stays hidden).
  const [harnessSettings, setHarnessSettings] = useState<HarnessSettingsResponse | null>(null);
  // Accounts per harness (multi-account spec 2026-11-06): the thread runs on the chosen one for its whole life.
  const [accounts, setAccounts] = useState<AccountsView | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  // An older daemon (or a bare test mock) has no accounts route: the modal then offers no account row.
  useEffect(() => { (async () => { try { setAccounts(await api.getAccounts()); } catch { setAccounts(null); } })(); }, []);
  // "Add account…" (the spec's "pick one, or add a new one"): an inline panel under the Account row.
  const [addingAccount, setAddingAccount] = useState(false);
  const [accountLabel, setAccountLabel] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  // The Codex account whose device-code sign-in shows now (a new one, or "Sign in again").
  const [codexSignIn, setCodexSignIn] = useState<string | null>(null);
  /** The added Antigravity account whose in-app sign-in shows in the add panel (plan 2026-12-08 Task 14). */
  const [agySignIn, setAgySignIn] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  // W3-G: "Run in a new worktree". The row shows only in a git repository; off by default.
  const [inRepo, setInRepo] = useState(false);
  const [worktree, setWorktree] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // An older daemon or a bare test mock has no such call: then there is no row.
    void Promise.resolve(api.getGitStatus?.(sessionId)).then((s) => { if (live) setInRepo(!!s?.branch); }).catch(() => {});
    return () => { live = false; };
  }, [sessionId]);

  const spec = harnesses.find((h) => h.id === harness)!;
  // The features table says which harness has accounts; the row shows only when the daemon sent that
  // provider's list (an older daemon sends no `grok` or `agy`).
  const typeProvider = accountProviderOf(spec.type);
  const accountProvider: AccountProvider | null = typeProvider && Array.isArray(accounts?.[typeProvider]) ? typeProvider : null;
  // A Pretty thread of a harness whose Pretty threads share one process (`features.sharedPrettyProcess`:
  // Codex) runs only on the CLI login. A thread that can only be Pretty (a handoff, or a person without
  // the CLI) offers only that login there.
  const prettyCliLoginOnly = spec.features.sharedPrettyProcess;
  const cliLoginOnly = prettyCliLoginOnly && (!!handoff || !cli);
  const allAccounts = accountProvider ? accounts?.[accountProvider] ?? [] : [];
  const accountList = allAccounts.filter((a) => !cliLoginOnly || a.isCli);
  const defaultAccountId = (accountProvider && !cliLoginOnly && accounts?.defaults[accountProvider]) || 'cli';
  const effectiveAccountId = accountProvider ? (accountId && accountList.some((a) => a.id === accountId) ? accountId : defaultAccountId) : null;
  // A shared Pretty process (Codex's app-server) cannot take a per-thread login: an added account is CLI-mode only there.
  const accountIsCliOnly = prettyCliLoginOnly && effectiveAccountId !== null && effectiveAccountId !== 'cli';
  // Usage in the Account menu (spec 2026-12-08, 5.5): the figures of each account, read fresh for the
  // picked harness at most one time a minute, and updated in place by the `usage-limits` event.
  const usageSummary = useUsageLimits((s) => s.summary);
  const usageNow = useNow(60_000);
  const hasAccountRow = !!accountProvider && !!accounts;
  useEffect(() => {
    if (!hasAccountRow) return;
    const store = useUsageLimits.getState();
    if (store.summary === null) void store.load();
    void store.refreshFor(spec.type);
  }, [spec.type, accountProvider, hasAccountRow]);

  /**
   * The accounts changed here (an add, a finished sign-in): the shared list loads again too (review A3),
   * so the thread menu's "Switch account…" and a signed-out card know the new account at once.
   */
  const accountsChanged = () => { void useAccounts.getState().reload(); };

  /** After a Claude login finished: reload the list and pick the account that was not there before. */
  async function accountAdded() {
    const before = new Set(accountList.map((a) => a.id));
    setAddingAccount(false);
    try {
      const v = await api.getAccounts();
      setAccounts(v);
      accountsChanged();
      const fresh = accountProvider ? v[accountProvider]?.find((a) => !before.has(a.id)) : undefined;
      if (fresh) setAccountId(fresh.id);
    } catch { /* the list stays as it was; the account is still in Settings → Accounts */ }
  }

  /**
   * A new Codex account: make its folder, then sign it in right here with the device code
   * (CodexLogin). Once signed in, the account is picked for this thread. A failed or left sign-in
   * keeps the account, which then offers "Sign in again".
   */
  async function addCodexAccount() {
    if (accountBusy) return;
    setAccountBusy(true);
    setAccountError(null);
    try {
      const a = await api.accountsAddCodex(accountLabel.trim());
      accountsChanged();
      setCodexSignIn(a.id);
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : 'Could not add the Codex account.');
    } finally {
      setAccountBusy(false);
    }
  }
  /**
   * A new Grok account (plan 2026-12-08 Task 10): make its folder, pick it, then open the "Sign in —
   * Grok (<name>)" thread, which runs `grok login` with that account's GROK_AUTH_PATH. The window
   * closes on the sign-in thread, as the CLI sign-in does. A left sign-in keeps the account, which
   * then offers its sign-in thread again when it is picked.
   */
  async function addGrokAccount() {
    if (accountBusy || !spec.provider) return;
    setAccountBusy(true);
    setAccountError(null);
    try {
      const a = await api.accountsAdd('grok', accountLabel.trim());
      accountsChanged();
      try { setAccounts(await api.getAccounts()); } catch { /* the list stays; Settings → Accounts has it */ }
      setAccountId(a.id);
      setAddingAccount(false);
      await signIn(spec.provider, a);
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : 'Could not add the Grok account.');
    } finally {
      setAccountBusy(false);
    }
  }
  /**
   * A new Antigravity account (plan 2026-12-08 Task 14): make its folder, then sign it in right here
   * with Google's page and the code (CliAppSignIn with the account). A left sign-in keeps the account,
   * which then offers its sign-in again when it is picked.
   */
  async function addAgyAccount() {
    if (accountBusy) return;
    setAccountBusy(true);
    setAccountError(null);
    try {
      const a = await api.accountsAdd('agy', accountLabel.trim());
      accountsChanged();
      setAgySignIn(a.id);
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : 'Could not add the Antigravity account.');
    } finally {
      setAccountBusy(false);
    }
  }
  /** An Antigravity sign-in ended: reload the list and pick that account, as `codexSignInEnded` does. */
  async function agySignInEnded(id: string) {
    setAgySignIn(null);
    setAddingAccount(false);
    try { setAccounts(await api.getAccounts()); setAccountId(id); accountsChanged(); } catch { /* the list stays; Settings → Accounts has it */ }
    void api.getHarnessSettings().then(setHarnessSettings).catch(() => {});
  }
  /** A Codex sign-in ended (done or cancelled): reload the list and keep that account picked. */
  async function codexSignInEnded(id: string) {
    setCodexSignIn(null);
    setAddingAccount(false);
    try { setAccounts(await api.getAccounts()); setAccountId(id); accountsChanged(); } catch { /* the list stays; Settings → Accounts has it */ }
  }
  const statusFor = useCallback(
    (p: ProviderName | null) => (p === null ? null : providers?.find((s) => s.name === p) ?? null),
    [providers],
  );
  /** The plain shell always works. An agent harness needs its CLI present. */
  const isAvailable = useCallback(
    (h: Harnesses) => (h.provider === null ? true : statusFor(h.provider)?.installed !== false),
    [statusFor],
  );

  /** Is the harness you have selected actually runnable on this machine? */
  const selectedAvailable = isAvailable(spec);
  const currentStatus = statusFor(spec.provider);
  const inAppSignIn = cli && spec.provider !== null && IN_APP_SIGN_IN.includes(spec.provider);
  // Installed but not signed in: still startable. The CLI prompts inside the terminal,
  // which is exactly what a CLI-mode thread is for. A harness that signs in with an API key
  // (`features.signIn === 'api-key'`: OpenCode's OpenRouter key, resolved from Doppler at spawn,
  // needsKey below) is exempt: its own auth-store state is irrelevant when the daemon injects the key.
  // The machine's own login gates a thread only when the thread will run on it. A thread on a
  // saved sign-in (picked here, or the default) starts whatever the machine login says (one source
  // for the Claude login, spec 2026-11-23): an install can have a working account and no machine login.
  // The same for an added Grok or Antigravity account (plan 2026-12-08): it has its own login, and
  // its own sign-in panel below the Account row when it is not signed in.
  const onSavedAccount = effectiveAccountId !== null && effectiveAccountId !== 'cli';
  // A daemon may give two answers (Claude's today): `signedIn` is the default account's, `machineSignedIn`
  // the machine login's. A thread on the CLI login asks the machine's, so it never borrows the
  // answer of a saved default. An older daemon, and a harness with one login, send one answer.
  const loginStatus = currentStatus?.machineSignedIn !== undefined ? currentStatus.machineSignedIn : currentStatus?.signedIn;
  const needsLogin = currentStatus?.installed === true && loginStatus === false && spec.features.signIn === 'login' && !onSavedAccount;
  // The API-key gate: installed, but the configured Doppler secret doesn't resolve. Until
  // settings load, assume the key is fine — a slow probe never blocks the modal. (`opencodeKey`
  // is the one API-key harness's setting today.)
  const needsKey = spec.features.signIn === 'api-key' && selectedAvailable && harnessSettings !== null && !harnessSettings.opencodeKey.present;
  /** A gate card (install / sign-in / API key) replaces the options, the Start button and the resume list. */
  const gated = !selectedAvailable || needsLogin || needsKey;

  // Resuming an on-disk session only makes sense for a harness that takes an externalId
  // (the daemon's capability probe, else the catalog's `features.resume`). The shell has none.
  // The list holds the CLI login's sessions. An account that has its own (an added Codex account) cannot open them.
  const canResume = !handoff && !accountIsCliOnly && (spec.capabilities?.resume ?? spec.features.resume);
  // Without the CLI the mode is always Pretty: `showMode` still sends the transport, the row is hidden.
  const showMode = harness !== 'terminal';
  /** The models a harness offers. OpenCode's list (a daemon setting) and Codex's (what the
   *  installed CLI offers) arrive with the harness settings; the others ship in HARNESSES. */
  const modelsFor = useCallback(
    (h: Harnesses, hs: HarnessSettingsResponse | null) => harnessModels(h, hs),
    [],
  );
  // A CLI-listed harness (`features.models === 'cli'`) reads its "Default" from the CLI login's config. An added
  // account has its own folder and none of that config, so there its "Default" names no model.
  const models = modelsFor(spec, spec.features.models === 'cli' && onSavedAccount && harnessSettings
    ? { ...harnessSettings, codexDefaultModel: null, cliDefaultModels: { ...harnessSettings.cliDefaultModels, [spec.type]: null } }
    : harnessSettings);
  const prettyDisabled = !spec.modes.includes('pretty') || accountIsCliOnly;
  const cliDisabled = !spec.modes.includes('cli');
  const cliOnlyNote = `${spec.label} Pretty runs on the CLI login only. This account starts in CLI mode.`;
  /** The settings-configured default model for a harness, when it's still a valid option;
   *  a curated list (`features.models`: OpenCode) falls back to its first model (it has no "let the CLI choose"). */
  const defaultModelFor = (h: Harnesses, hs: HarnessSettingsResponse | null): string | null => {
    const list = modelsFor(h, hs);
    const pref = hs?.settings?.[h.type]?.defaultModel;
    if (pref && list.some((m) => m.model === pref)) return pref;
    return h.features.models === 'curated' ? list[0]?.model ?? null : null;
  };
  // Each field: the person's choice, else the harness's saved default (Settings → Agents), else the built-in one.
  const saved = harnessSettings?.settings?.[spec.type];
  const model = picked.model !== undefined ? picked.model : defaultModelFor(spec, harnessSettings);
  const mode: Mode = picked.mode ?? (saved?.defaultMode && spec.modes.includes(saved.defaultMode) ? saved.defaultMode : defaultModeFor(spec));
  const autoArchive = picked.autoArchive ?? saved?.autoArchiveMs !== undefined;
  const autoArchiveMs = picked.autoArchiveMs ?? saved?.autoArchiveMs ?? DEFAULT_AUTO_ARCHIVE_MS;
  // A stale pick from a previously-selected harness must never survive onto one that
  // doesn't offer it (Grok is pretty-only; the shell is cli-only).
  // An account that cannot run in Pretty starts the thread in CLI mode, whatever mode was saved or picked.
  const effectiveMode: Mode = (handoff || !cli) && spec.modes.includes('pretty') ? 'pretty' : accountIsCliOnly ? 'cli' : spec.modes.includes(mode) ? mode : spec.modes[0];

  const loadProviders = useCallback(async () => {
    try { setProviders(await api.recheckProviders()); } catch { setProviders(null); }
  }, []);

  useEffect(() => { void loadProviders(); }, [loadProviders]);
  useEffect(() => { api.getHarnessSettings().then(setHarnessSettings).catch(() => {}); }, []);

  function selectHarness(h: Harnesses) {
    // Every card selects, including one whose CLI is missing — selecting it is how you
    // reach its install prompt.
    setHarness(h.id);
    setKeyError(null);
    setResumeOpen(false);
    // Each harness opens on its OWN defaults: model lists are harness-specific, and carrying
    // claude's pretty default onto codex would silently change codex's transport.
    setPicks({ harness: h.id });
  }

  /**
   * Open a thread that runs this CLI's login command. The thread is tagged `config.signIn`,
   * which is both what makes the daemon spawn the login command directly (rather than a
   * shell) and the only place Dispatch reads output for a sign-in URL.
   */
  async function signIn(name: ProviderName, account?: { id: string; label: string }) {
    if (signingIn) return;
    setSigningIn(true);
    try {
      const id = await startCliSignIn(sessionId, name, spec.label, account);
      onCreated(id, sessionId);
      onClose();
    } catch { setSigningIn(false); }
  }

  useEffect(() => {
    // Clear any stale list from the previously-selected harness right away, so a
    // switch from e.g. codex -> claude never flashes the old entries.
    setRecent(null);
    if (!canResume) return;
    let on = true;
    recentSessions(spec.type, sessionId).then((r) => { if (on) setRecent(r); }).catch(() => { if (on) setRecent([]); });
    return () => { on = false; };
  }, [sessionId, harness, spec.type, canResume]);

  // Esc closes the modal: the shared Modal does it (W3-E), and keeps Tab inside the picker.

  async function saveKey() {
    if (keySaving || !harnessSettings || !keyDraft.trim()) return;
    setKeySaving(true);
    setKeyError(null);
    try {
      // POST /api/secrets also fires the daemon's env refresh, so the very next spawn
      // picks the key up — no restart.
      await api.setSecret({ name: harnessSettings.opencodeKey.secret, value: keyDraft.trim() });
      setKeyDraft('');
      setHarnessSettings(await api.getHarnessSettings());
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Could not save the key. Connect Doppler in Settings → Secrets.');
    }
    setKeySaving(false);
  }

  async function create(externalId?: string) {
    if (busy || capabilitiesLoading) return;
    setBusy(true);
    try {
      const config: Record<string, unknown> = {};
      // Pretty → structured transport. Only for harnesses that support it.
      if (showMode && effectiveMode === 'pretty') config.transport = 'structured';
      if (harness !== 'terminal' && model && can('model-picker')) config.model = model;
      if (autoArchive) { config.autoArchive = true; config.autoArchiveMs = autoArchiveMs; }
      // Pinned at creation once there is a choice, so a later change of the default never moves a
      // resumed thread to another account. With only the CLI login there is nothing to pin.
      if (accountProvider && effectiveAccountId && allAccounts.length > 1) config.accountId = effectiveAccountId;
      // W3-G: each new thread gets its own worktree (a new branch from the current commit). A resumed session
      // stays in the project directory: the CLI keys its sessions by directory.
      setWorktreeError(null);
      const ownDir = async (): Promise<{ workingDir?: string }> => {
        if (!worktree || !inRepo || externalId || handoff) return {};
        try { return { workingDir: (await api.createWorktree(sessionId, {})).path }; } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          setWorktreeError(`Could not make the worktree. ${text.includes(' — ') ? text.slice(text.indexOf(' — ') + 3) : text}`);
          throw err;
        }
      };

      if (batch && !externalId) {
        // One thread per prompt, the same settings for each; each gets its prompt as its first message.
        const ids: string[] = [];
        for (const text of batch) {
          const t = await api.createTerminal(sessionId, { type: spec.type, ...(await ownDir()), ...(Object.keys(config).length ? { config } : {}) });
          ids.push(t.id);
          await api.sendStructuredMessage(t.id, text);
        }
        await useTabs.getState().loadTabs(sessionId);
        for (const id of ids) useTabs.getState().markLoading(id);
        onCreated(ids[0], sessionId);
        onClose();
        return;
      }
      const t = await api.createTerminal(sessionId, {
        type: spec.type,
        externalId,
        ...(handoff ? { handoffFrom: handoff.id } : {}),
        ...(await ownDir()),
        ...(Object.keys(config).length ? { config } : {}),
      });
      await useTabs.getState().loadTabs(sessionId);
      useTabs.getState().markLoading(t.id);
      onCreated(t.id, sessionId);
      onClose();
    } catch { setBusy(false); }
  }

  // ── Sizing: one set of numbers per breakpoint, so the two layouts share every rule
  //    and differ only in scale. Phone controls are 40px tall (finger-sized); desktop
  //    controls are 30–32px.
  const m = isMobile;
  const rowLabel: React.CSSProperties = { fontSize: fontVar(m ? 15 : 13), color: 'var(--color-text-secondary)' };
  const rowHint: React.CSSProperties = { fontSize: fontVar(m ? 12 : 11), color: 'var(--color-text-tertiary)' };
  const control: React.CSSProperties = {
    background: 'var(--color-elevated)', border: `1px solid ${BORDER}`, borderRadius: m ? 'var(--radius-md)' : 'var(--radius-sm)',
    color: 'var(--color-text-primary)', boxSizing: 'border-box',
  };
  const controlWidth = m ? 180 : 160;
  const duration = toDuration(autoArchiveMs || DEFAULT_AUTO_ARCHIVE_MS);
  const gateCard: React.CSSProperties = { padding: '14px 14px 13px', background: 'var(--color-elevated)', border: `1px solid ${BORDER}`, borderRadius: 'var(--radius-md)' };
  const gateButton = (disabled: boolean): React.CSSProperties => ({
    marginTop: 12, height: 38, width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
    background: ACCENT, border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)', fontWeight: 600, fontSize: fontVar(13.5),
    cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.7 : 1, boxShadow: GLOW,
  });
  const gateCommand: React.CSSProperties = { marginTop: 9, font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)', background: 'color-mix(in srgb, var(--color-canvas) 50%, transparent)', border: `1px solid ${BORDER}`, borderRadius: 'var(--radius-sm)', padding: '7px 9px', overflowX: 'auto', whiteSpace: 'nowrap' };

  /** The duration control: a number + unit pair, shown only while auto-archive is on. */
  const durationControl = (
    <>
      <input type="number" min={1} step={1} inputMode="numeric" aria-label="Duration" value={duration.value}
        onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n > 0) pick({ autoArchiveMs: fromDuration(n, duration.unit) }); }}
        style={{ ...control, height: m ? 40 : 30, width: m ? 64 : 52, padding: '0 8px', font: `500 ${fontVar(m ? 14 : 12)} var(--font-mono)`, textAlign: 'center' }} />
      <Select ariaLabel="Unit" value={duration.unit} options={UNITS}
        onChange={(v) => pick({ autoArchiveMs: fromDuration(duration.value, v as DurationUnit) })}
        style={{ ...control, height: m ? 40 : 30, width: m ? 84 : 72, color: 'var(--color-text-secondary)', font: `500 ${fontVar(m ? 14 : 12)} var(--font-mono)` }} />
    </>
  );

  const toggleArchive = () => pick({ autoArchive: !autoArchive });

  // The phone sheet is anchored to the bottom, so any change in its height moves its
  // top edge — and the picker's height changes with every selection (a shell has no
  // mode/model rows, a harness may have no history). The main region therefore only
  // ever GROWS while the sheet is open: its floor is the tallest it has been, and a
  // shorter state leaves its slack between the options and the Start button, so the
  // pills stay put at the top and the button stays under the thumb.
  const mainRef = useRef<HTMLDivElement>(null);
  const [floor, setFloor] = useState(0);
  useEffect(() => {
    const el = mainRef.current;
    if (!isMobile || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setFloor((f) => Math.max(f, el.offsetHeight)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile]);

  return (
    <Modal open onClose={onClose} sheet={isMobile} anchor="top" title={handoff ? 'Hand off to' : undefined}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: m ? 14 : 16 }}>
      <div ref={mainRef} style={{ display: 'flex', flexDirection: 'column', gap: m ? 14 : 16, minHeight: m && floor ? floor : undefined }}>
        {/* HARNESS. Desktop: one segmented strip, every harness a column. Phone: a row of
            pills that scrolls sideways, bleeding to the sheet edge. A harness whose CLI is
            missing is dimmed and tagged "Install", but stays SELECTABLE: picking it swaps
            the options below for an install prompt, so the fix sits exactly where you hit
            the problem. */}
        {handoff && (
          <p data-testid="handoff-intro" style={{ margin: 0, fontSize: fontVar(m ? 13.5 : 12.5), lineHeight: 1.45, color: 'var(--color-text-secondary)' }}>
            A new thread starts in the same folder with a record of the latest messages and tool calls of “{handoff.label}”. That thread stays as it is.
          </p>
        )}
        <HarnessStrip
          harnesses={harnesses}
          value={harness}
          onSelect={(id) => { const h = harnesses.find(x => x.id === id); if (h) selectHarness(h); }}
          isAvailable={(id) => { const h = harnesses.find(x => x.id === id); return h ? isAvailable(h) : true; }}
          mobile={m}
        />

        {/* The project, as a settings row like Mode, Account and Model (owner, 2026-11-20), below the tools
            (owner, later the same day: "maybe put project below the provider list"). */}
        {/* Not while the harness is missing: a project has no use before the install (owner,
            2026-11-27). The pick is kept, and the row comes back when the install completes. */}
        {pickProject && !handoff && selectedAvailable && (
          <Row mobile={m} last>
            <span style={rowLabel}>Project</span>
            <div style={{ width: controlWidth }}>
              <SearchSelect ariaLabel="Project" size={m ? 'lg' : 'md'} value={sessionId}
                options={projects.filter((p) => !p.archivedAt || p.id === sessionId).map((p) => ({ value: p.id, label: p.name }))}
                onChange={(v) => { if (v) setChosen(v); }} />
            </div>
          </Row>
        )}

        {/* The selected harness has no CLI: everything below the picker is replaced by the
            one action that matters. No point offering a model, a mode, or a Start button for
            something that cannot run. */}
        {selectedAvailable && needsLogin ? (
          <div style={gateCard}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <SignIn size={16} weight="bold" color="var(--color-status-yellow)" style={{ flex: 'none' }} />
              <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)' }}>
                {spec.label} isn't signed in
              </span>
            </div>
            <div style={{ marginTop: 6, fontSize: fontVar(12), lineHeight: 1.5, color: 'var(--color-text-secondary)' }}>
              {justInstalled?.name === spec.provider && <>{spec.label} is installed{justInstalled.version ? ` (version ${justInstalled.version})` : ''}. </>}
              {!cli ? <>Connect your {spec.label} account first. Then start the chat.</>
                : inAppSignIn ? <>Dispatch can run the sign-in for you and hand you the link.</>
                  : <>Dispatch can run the sign-in for you and hand you the link. A thread that starts
              without this just stops at a login screen you can't finish from a phone.</>}
            </div>
            {cli && !inAppSignIn && <div style={gateCommand}>{LOGIN_COMMAND[spec.provider!]}</div>}
            {/* A CLI that Dispatch can drive over pipes signs in here, in this card: no sign-in thread. */}
            {inAppSignIn ? (
              <div style={{ marginTop: 12 }}>
                <CliAppSignIn key={spec.provider} provider={spec.provider!} label={spec.label}
                  onDone={() => {
                    void api.recheckProviders(true).then(setProviders).catch(() => {});
                    void api.getHarnessSettings().then(setHarnessSettings).catch(() => {});
                  }} />
              </div>
            ) : (
            /* No CLI sign-in shell without the CLI: Settings > Accounts signs in without a terminal. */
            <button type="button" disabled={signingIn}
              onClick={() => { if (cli) void signIn(spec.provider!); else { onClose(); useNavigation.getState().navigate({ view: 'settings', section: 'accounts' }); } }}
              style={gateButton(signingIn)}>
              {signingIn ? (<><Spinner size={13} /> Opening…</>) : cli ? (<><SignIn size={15} weight="bold" /> Sign in to {spec.label}</>) : (<><SignIn size={15} weight="bold" /> Sign in under Settings › Accounts</>)}
            </button>
            )}
          </div>
        ) : selectedAvailable && needsKey ? (
          <div style={gateCard}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <SignIn size={16} weight="bold" color="var(--color-status-yellow)" style={{ flex: 'none' }} />
              <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)' }}>
                OpenCode needs an OpenRouter API key
              </span>
            </div>
            <div style={{ marginTop: 6, fontSize: fontVar(12), lineHeight: 1.5, color: 'var(--color-text-secondary)' }}>
              OpenCode runs open models through OpenRouter. Paste a key from openrouter.ai — it's
              saved to Doppler as <code style={{ font: `400 ${fontVar(11)} var(--font-mono)` }}>{harnessSettings!.opencodeKey.secret}</code> and
              injected at spawn, never stored in a file. Change the secret later in Settings → Agents.
            </div>
            <input
              type="password"
              placeholder="sk-or-v1-…"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              style={{ marginTop: 10, height: 36, width: '100%', padding: '0 12px', background: 'color-mix(in srgb, var(--color-canvas) 50%, transparent)', border: `1px solid ${BORDER}`, borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', boxSizing: 'border-box', font: `400 ${fontVar(12)} var(--font-mono)` }}
            />
            {keyError && (
              <div style={{ marginTop: 9, fontSize: fontVar(11.5), lineHeight: 1.5, color: 'var(--color-status-red)' }}>{keyError}</div>
            )}
            <button type="button" disabled={keySaving || !keyDraft.trim()} onClick={() => void saveKey()} style={gateButton(keySaving || !keyDraft.trim())}>
              {keySaving ? (<><Spinner size={13} /> Saving…</>) : 'Save key'}
            </button>
          </div>
        ) : !selectedAvailable ? (
          <div style={gateCard}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <WarningCircle size={16} weight="fill" color="var(--color-status-yellow)" style={{ flex: 'none' }} />
              <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)' }}>
                {spec.label} isn't installed
              </span>
            </div>
            <div style={{ marginTop: 6, marginBottom: 9, fontSize: fontVar(12), lineHeight: 1.5, color: 'var(--color-text-secondary)' }}>
              Dispatch can install it here, on the machine running the daemon. It takes a few
              minutes, and you can leave this open.
            </div>
            <CliInstall key={spec.provider} provider={spec.provider!} label={spec.label}
              onStatus={(status) => {
                if (status.installed) setJustInstalled(status);
                setProviders((prev) => (prev ?? []).filter((p) => p.name !== status.name).concat(status));
              }} />
          </div>
        ) : (
        <>
        {/* OPTIONS — a short settings list. Mode and Model only for an agent harness; the
            plain shell says so in their place. Auto-archive is always the last row. */}
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {showMode && cli && !handoff && (
            <Row mobile={m}>
              <span style={rowLabel}>Mode</span>
              <div style={{ display: 'flex', background: 'var(--color-elevated)', border: `1px solid ${BORDER}`, borderRadius: m ? 'var(--radius-md)' : 'var(--radius-sm)', padding: m ? 3 : 2, gap: m ? 3 : 2, width: controlWidth, boxSizing: 'border-box' }}>
                {([['cli', 'CLI'], ['pretty', 'Pretty']] as const).map(([id, title]) => {
                  const disabled = id === 'pretty' ? prettyDisabled : cliDisabled;
                  const on = effectiveMode === id && !disabled;
                  return (
                    <button key={id} type="button" aria-pressed={on} disabled={disabled}
                      aria-label={`${title} mode`}
                      title={disabled ? (id === 'pretty' ? accountIsCliOnly ? cliOnlyNote : `${spec.label} has no structured transport yet` : `${spec.label} runs structured-only`) : undefined}
                      onClick={() => { if (!disabled) pick({ mode: id }); }}
                      style={{
                        flex: 1, font: `600 ${fontVar(m ? 13 : 12)} var(--font-sans)`, borderRadius: m ? 'var(--radius-sm)' : 'var(--radius-sm)', border: 'none',
                        ...(m ? { height: 34 } : { padding: '5px 4px' }),
                        background: on ? 'color-mix(in srgb, var(--color-accent) 14%, var(--color-elevated))' : 'transparent',
                        boxShadow: on ? 'inset 0 0 0 1px color-mix(in srgb, var(--color-accent) 55%, transparent)' : 'none',
                        color: on ? ACCENT : 'var(--color-text-tertiary)',
                        cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1,
                        transition: 'background .15s, color .15s',
                      }}>
                      {title}
                    </button>
                  );
                })}
              </div>
            </Row>
          )}
          {/* ACCOUNT — every signed-in account of the harness, then "Add account…". Shown as soon
              as the daemon has the accounts route, even with only the CLI login, so a second
              login is one pick away. */}
          {accountProvider && accounts && (
            <Row mobile={m}>
              <span style={rowLabel}>Account</span>
              <div style={{ width: controlWidth }}>
                <SearchSelect ariaLabel="Account" size={m ? 'lg' : 'md'} value={addingAccount ? ADD_ACCOUNT : effectiveAccountId ?? ''}
                  onChange={(v) => {
                    setCodexSignIn(null);
                    if (v === ADD_ACCOUNT) { setAddingAccount(true); setAccountLabel(''); setAccountError(null); return; }
                    setAddingAccount(false);
                    setAccountId(v || null);
                  }}
                  options={[
                    ...accountList.map((a) => {
                      const signedOut = a.signedIn === false || usageAccessOf(a)?.state === 'sign-in-needed' || (a.isCli && loginStatus === false);
                      const usageIn = { summary: usageSummary, type: spec.type, accountId: a.id, signedOut, model, now: usageNow };
                      const u = accountUsageMeta(usageIn);
                      // The closed control shows the short form; the list keeps the full text (final review W1).
                      const short = u ? accountUsageShort(usageIn) : null;
                      return { value: a.id, label: a.label, hint: a.email ?? (a.isCli ? hostCopy('accounts.cli.hint', 'this computer') : undefined), ...(u ? { meta: u.text, metaTone: u.tone, ...(short ? { triggerMeta: short.text } : {}) } : {}) };
                    }),
                    // A new account is CLI-mode only on a shared Pretty process, and a handoff runs Pretty.
                    // A provider the daemon does not take new accounts for (the provider table) has no add.
                    ...(cliLoginOnly || !canAddAccount(accounts, accountProvider) ? [] : [{ value: ADD_ACCOUNT, label: 'Add account…', hint: `another ${spec.label} login` }]),
                  ]} />
              </div>
            </Row>
          )}
          {accountIsCliOnly && mode === 'pretty' && !addingAccount && (
            <div role="note" style={{ ...rowHint, padding: m ? '8px 0' : '8px 2px' }}>{cliOnlyNote}</div>
          )}
          {accountProvider === 'codex' && accounts && !addingAccount && (() => {
            const picked = accountList.find((a) => a.id === effectiveAccountId);
            if (!picked || picked.isCli || picked.signedIn !== false) return null;
            return (
              <div data-testid="account-signin" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: m ? '8px 0 12px' : '10px 2px', borderBottom: `1px solid ${DIVIDER}` }}>
                {codexSignIn === picked.id ? (
                  <CodexLogin accountId={picked.id} onDone={() => void codexSignInEnded(picked.id)} onCancel={() => void codexSignInEnded(picked.id)} />
                ) : (
                  <>
                    <span style={rowHint}>"{picked.label}" is not signed in.</span>
                    <button type="button" aria-label={`Sign in again to ${picked.label}`} onClick={() => setCodexSignIn(picked.id)}
                      style={{ ...control, alignSelf: 'flex-start', height: m ? 36 : 30, padding: '0 12px', display: 'inline-flex', alignItems: 'center', gap: 6, font: `500 ${fontVar(m ? 14 : 12.5)} var(--font-sans)`, cursor: 'pointer' }}>
                      <SignIn size={14} />Sign in again
                    </button>
                  </>
                )}
              </div>
            );
          })()}
          {accountProvider === 'grok' && accounts && !addingAccount && (() => {
            // A Grok account with no login (plan 2026-12-08 Task 10): its own "Sign in — Grok" thread.
            const picked = accountList.find((a) => a.id === effectiveAccountId);
            if (!picked || picked.isCli || picked.signedIn !== false || !spec.provider) return null;
            return (
              <div data-testid="account-signin" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: m ? '8px 0 12px' : '10px 2px', borderBottom: `1px solid ${DIVIDER}` }}>
                <span style={rowHint}>"{picked.label}" is not signed in. Dispatch opens a “Sign in — {spec.label}” thread for it.</span>
                <Button variant="secondary" size={m ? 'md' : 'sm'} icon={<SignIn size={14} />} loading={signingIn}
                  style={{ alignSelf: 'flex-start' }} onClick={() => void signIn(spec.provider!, { id: picked.id, label: picked.label })}>
                  Sign in to {picked.label}
                </Button>
              </div>
            );
          })()}
          {accountProvider === 'agy' && accounts && !addingAccount && (() => {
            // An Antigravity account with no login (plan 2026-12-08 Task 14): its sign-in, right here.
            const picked = accountList.find((a) => a.id === effectiveAccountId);
            if (!picked || picked.isCli || picked.signedIn !== false) return null;
            return (
              <div data-testid="account-signin" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: m ? '8px 0 12px' : '10px 2px', borderBottom: `1px solid ${DIVIDER}` }}>
                <span style={rowHint}>"{picked.label}" is not signed in.</span>
                <CliAppSignIn key={picked.id} provider="agy" accountId={picked.id} label={picked.label} onDone={() => void agySignInEnded(picked.id)} />
              </div>
            );
          })()}
          {accountProvider && accounts && addingAccount && (
            <div data-testid="add-account" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: m ? '8px 0 12px' : '10px 2px', borderBottom: `1px solid ${DIVIDER}` }}>
              <input aria-label="Account name" value={accountLabel} onChange={(e) => setAccountLabel(e.target.value)}
                placeholder={accountProvider === 'claude' ? 'Name, like Work or Personal (optional)' : 'Name, like Work or Personal'}
                style={{ ...control, height: m ? 40 : 32, padding: '0 10px', font: `400 ${fontVar(m ? 15 : 13)} var(--font-sans)`, width: '100%' }} />
              {accountProvider === 'claude' ? (
                <ClaudeLogin buttonLabel="Log in to the new Claude account" start={() => api.accountsClaudeLogin(accountLabel.trim())} onDone={() => void accountAdded()} />
              ) : codexSignIn ? (
                <CodexLogin accountId={codexSignIn} onDone={() => void codexSignInEnded(codexSignIn)} onCancel={() => void codexSignInEnded(codexSignIn)} />
              ) : agySignIn ? (
                <CliAppSignIn key={agySignIn} provider="agy" accountId={agySignIn} label="Antigravity" autoStart onDone={() => void agySignInEnded(agySignIn)} />
              ) : (
                <>
                  <span style={rowHint}>{accountProvider === 'grok'
                    ? `Dispatch opens a “Sign in — ${spec.label}” thread for the new account. Finish the sign-in there.`
                    : accountProvider === 'agy'
                      ? 'Dispatch shows a link to Google’s sign-in page. Sign in there, then paste the code here.'
                      : 'Dispatch shows a link and a code. Open the link on any device, sign in to ChatGPT, and enter the code.'}</span>
                  <button type="button" disabled={accountBusy} onClick={() => void (accountProvider === 'grok' ? addGrokAccount() : accountProvider === 'agy' ? addAgyAccount() : addCodexAccount())}
                    style={{ ...control, alignSelf: 'flex-start', height: m ? 36 : 30, padding: '0 12px', font: `500 ${fontVar(m ? 14 : 12.5)} var(--font-sans)`, cursor: accountBusy ? 'default' : 'pointer', opacity: accountBusy ? 0.7 : 1 }}>
                    {accountBusy ? 'Adding…' : 'Add and sign in'}
                  </button>
                </>
              )}
              {accountError && <span style={{ fontSize: fontVar(12), color: 'var(--color-status-red)' }}>{accountError}</span>}
              <button type="button" onClick={() => { if (codexSignIn) void api.accountsCodexLoginCancel(codexSignIn).catch(() => {}); if (agySignIn) void api.accountsAgyLoginCancel(agySignIn).catch(() => {}); setCodexSignIn(null); setAgySignIn(null); setAddingAccount(false); setAccountError(null); }}
                style={{ alignSelf: 'flex-start', background: 'none', border: 'none', padding: 0, font: `500 ${fontVar(m ? 14 : 12.5)} var(--font-sans)`, color: 'var(--color-text-tertiary)', cursor: 'pointer' }}>Cancel</button>
            </div>
          )}
          {(models.length > 0 || spec.features.models === 'curated') && can('model-picker') && (
            <Row mobile={m}>
              <span style={rowLabel}>Model</span>
              {/* A searchable select: it holds any number of models on one line, and the
                  OpenCode list is whatever the user curated in Settings. Until that list
                  arrives the row still renders (disabled), so the panel never jumps. */}
              <div style={{ width: controlWidth }}>
                <SearchSelect ariaLabel="Model" size={m ? 'lg' : 'md'} value={model ?? ''} disabled={models.length === 0}
                  onChange={(v) => pick({ model: v || null })}
                  options={models.map((o) => ({
                    value: o.model ?? '',
                    label: o.label,
                    hint: o.model?.startsWith('openrouter/') ? o.model.slice('openrouter/'.length) : undefined,
                  }))} />
              </div>
            </Row>
          )}
          {harness === 'terminal' && (
            <Row mobile={m}>
              <span style={{ fontSize: fontVar(m ? 14 : 12.5), color: 'var(--color-text-tertiary)' }}>Plain shell. No mode or model to choose.</span>
            </Row>
          )}
          {/* WORKTREE (W3-G) — one option row, only in a git repository. */}
          {inRepo && can('threads.git') && !handoff && (
            <Row mobile={m}>
              <span onClick={() => setWorktree((v) => !v)} style={{ display: 'flex', flexDirection: 'column', gap: 2, cursor: 'pointer', flex: 1 }}>
                <span style={rowLabel}>Run in a new worktree</span>
                <span style={worktreeError ? { ...rowHint, color: 'var(--color-status-red)' } : rowHint}>
                  {worktreeError ?? (worktree ? 'A new branch from the current commit. The project files stay as they are.' : 'Off: the thread works in the project directory')}
                </span>
              </span>
              <RowSwitch on={worktree} label="Run in a new worktree" onToggle={() => setWorktree((v) => !v)} mobile={m} />
            </Row>
          )}
          {/* AUTO-ARCHIVE — the whole row toggles (title or switch). While on, the duration
              sits beside the switch on desktop; on a phone it drops to its own line so the
              inputs stay finger-sized. */}
          <div style={{ display: 'flex', flexDirection: 'column', padding: m ? '6px 0' : 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, ...(m ? { minHeight: 40 } : { padding: '10px 2px' }) }}>
              <span onClick={toggleArchive} style={{ display: 'flex', flexDirection: 'column', gap: 2, cursor: 'pointer', flex: 1 }}>
                <span style={rowLabel}>Auto-archive when idle</span>
                <span style={rowHint}>{autoArchive ? 'Not while working, queued, or waiting on you' : 'Off'}</span>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }}>
                {!m && autoArchive && durationControl}
                <RowSwitch on={autoArchive} label="Auto-archive when idle" onToggle={toggleArchive} mobile={m} />
              </div>
            </div>
            {m && autoArchive && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                <span style={{ fontSize: fontVar(13), color: 'var(--color-text-tertiary)', flex: 1 }}>Archive after</span>
                {durationControl}
              </div>
            )}
          </div>
        </div>

        {/* Takes the grow-only slack on the phone sheet (see `floor`); zero-height otherwise. */}
        <div aria-hidden="true" style={{ flex: 1 }} />

        {batch && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: m ? 6 : 5 }}>
            <span style={rowLabel}>Starts {batch.length} thread{batch.length === 1 ? '' : 's'}, one for each prompt</span>
            <ol aria-label="Threads to start" style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: m ? 6 : 5, maxHeight: 220, overflowY: 'auto' }}>
              {batch.map((text, i) => (
                <li key={i} style={{ background: 'var(--color-elevated)', border: `1px solid ${BORDER}`, borderRadius: 'var(--radius-md)', padding: m ? '10px 12px' : '8px 10px', fontSize: fontVar(m ? 14 : 12.5), color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</li>
              ))}
            </ol>
          </div>
        )}

        <button type="button" disabled={busy || capabilitiesLoading} onClick={() => void create()}
          style={{ height: m ? 48 : 40, width: '100%', flex: 'none', background: ACCENT, border: 'none', borderRadius: m ? 'var(--radius-lg)' : 'var(--radius-md)', color: 'var(--color-on-accent)', fontWeight: 600, fontSize: fontVar(m ? 15 : 14), cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1, boxShadow: GLOW }}>
          {batch ? `Start ${batch.length} thread${batch.length === 1 ? '' : 's'}` : handoff ? `Hand off to ${spec.label}` : 'Start new thread'}
        </button>

        {/* RESUME — folded behind one line that names the harness and counts what's there.
            Nothing to resume ⇒ nothing shown; still loading ⇒ a quiet one-liner. The header
            lives inside the grow-only region (so a harness with no history does not shrink
            the sheet); the opened list renders below it, outside, so opening it never pads
            the region above. */}
        {canResume && !batch && (recent === null ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--color-text-tertiary)', fontSize: fontVar(m ? 13 : 12.5), borderTop: `1px solid ${DIVIDER}`, paddingTop: m ? 10 : 12, minHeight: m ? 44 : undefined, boxSizing: 'border-box' }}>
            <Spinner size={12} /> Loading recent sessions…
          </div>
        ) : recent.length > 0 ? (
          <div style={{ borderTop: `1px solid ${DIVIDER}`, paddingTop: m ? 6 : 12 }}>
            <button type="button" onClick={() => setResumeOpen((v) => !v)} aria-expanded={resumeOpen}
              style={{ display: 'flex', alignItems: 'center', gap: m ? 10 : 8, background: 'none', border: 'none', padding: m ? 0 : 2, minHeight: m ? 44 : undefined, cursor: 'pointer', font: `500 ${fontVar(m ? 14 : 12.5)} var(--font-sans)`, color: 'var(--color-text-secondary)', textAlign: 'left', width: '100%' }}>
              <Chevron size={m ? 7 : 6} rotate={resumeOpen ? 'rotate(45deg)' : 'rotate(-45deg)'} style={{ marginLeft: m ? 3 : 2 }} />
              <span style={{ flex: 1 }}>Or resume a recent {spec.label} session</span>
              <span style={{ font: `500 ${fontVar(m ? 12 : 11)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{recent.length}</span>
            </button>
          </div>
        ) : null)}
        </>
        )}
      </div>

        {!gated && canResume && !batch && recent !== null && recent.length > 0 && resumeOpen && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: m ? 6 : 5, maxHeight: 240, overflowY: 'auto', marginTop: m ? -6 : -8 }}>
            {recent.map((s) => (
              <button key={s.id} type="button" disabled={busy || capabilitiesLoading} onClick={() => void create(s.id)}
                style={{ display: 'flex', flexDirection: 'column', gap: m ? 4 : 3, width: '100%', textAlign: 'left', background: 'var(--color-elevated)', border: `1px solid ${BORDER}`, borderRadius: m ? 'var(--radius-md)' : 'var(--radius-md)', padding: m ? '11px 12px' : '9px 11px', minHeight: m ? 52 : undefined, cursor: busy ? 'default' : 'pointer', flex: 'none' }}>
                <span style={{ fontSize: fontVar(m ? 14 : 12.5), color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>{s.preview}</span>
                <span style={{ font: `400 ${fontVar(m ? 11 : 10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>
                  {timeAgo(new Date(s.mtime).toISOString())} · {s.messageCount}{s.truncated ? '+' : ''} msg{s.messageCount === 1 ? '' : 's'}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** The on/off switch of a row in this window: one shape for both rows, larger on a phone. */
function RowSwitch({ on, label, onToggle, mobile }: { on: boolean; label: string; onToggle: () => void; mobile: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onToggle}
      style={{ flex: 'none', width: mobile ? 44 : 34, height: mobile ? 26 : 20, borderRadius: 'var(--radius-lg)', border: 'none', padding: mobile ? 3 : 2, cursor: 'pointer', background: on ? ACCENT : BORDER, transition: 'background .15s', display: 'block' }}>
      <span style={{ display: 'block', width: mobile ? 20 : 16, height: mobile ? 20 : 16, borderRadius: 'var(--radius-md)', background: 'var(--color-text-primary)', transform: on ? `translateX(${mobile ? 18 : 14}px)` : 'translateX(0)', transition: 'transform .15s' }} />
    </button>
  );
}
