import { useEffect, useMemo } from 'react';
import { SearchSelect, type SearchSelectOption } from '../common/SearchSelect';
import { SettingsGroup, SettingsRow } from '../settings/ui';
import { useMemory } from '../../stores/memory';
import { useAccounts, usageAccessOf } from '../../stores/accounts';
import { useUsageLimits } from '../../stores/usageLimits';
import { useNow } from '../../hooks/useNow';
import { useIsMobile } from '../../hooks/useIsMobile';
import { hostCopy } from '../../lib/hostCopy';
import { modelOptionsFor } from '../../lib/modelName';
import { accountUsageMeta, accountUsageShort } from '../sidebar/accountUsageMeta';

/** The thread type whose accounts and models Ask uses: Ask runs `claude -p` (core memory ask). */
const TYPE = 'claude-code';
/** The value of the Default option of both menus (saved as null). */
const DEFAULT = '';

/**
 * Settings › Memory › Ask (2026-12-10, board "Settings"): the Claude account the Memory tab's Ask
 * runs on, and its model. The Account menu is the New Thread window's (usage of each account, short
 * form on the closed control); Default follows Settings › Accounts. Shown only when the daemon has
 * these settings (an older one sends neither field and could not save them).
 */
export function MemoryAskSettings() {
  const settings = useMemory((s) => s.settings);
  const view = useAccounts((s) => s.view);
  const summary = useUsageLimits((s) => s.summary);
  const now = useNow(60_000);
  const m = useIsMobile();
  const supported = !!settings && ('askAccountId' in settings || 'askModel' in settings);
  useEffect(() => {
    if (!supported) return;
    void useAccounts.getState().load();
    const store = useUsageLimits.getState();
    if (store.summary === null) void store.load();
    void store.refreshFor(TYPE);
  }, [supported]);
  const model = settings?.askModel ?? null;
  const accounts = view?.claude ?? [];
  const accountOptions = useMemo<SearchSelectOption[]>(() => {
    const usage = (id: string, signedOut: boolean) => {
      const input = { summary, type: TYPE, accountId: id, signedOut, model, now };
      const u = accountUsageMeta(input);
      const short = u ? accountUsageShort(input) : null;
      return u ? { meta: u.text, metaTone: u.tone, ...(short ? { triggerMeta: short.text } : {}) } : {};
    };
    const def = view?.defaults.claude ?? 'cli';
    const defAccount = accounts.find((a) => a.id === def);
    return [
      { value: DEFAULT, label: 'Default', hint: 'follows Settings › Accounts', ...usage(def, defAccount?.signedIn === false) },
      ...accounts.map((a) => {
        const signedOut = a.signedIn === false || usageAccessOf(a)?.state === 'sign-in-needed';
        return { value: a.id, label: a.label, hint: a.email ?? (a.isCli ? hostCopy('accounts.cli.hint', 'this computer') : undefined), ...usage(a.id, signedOut) };
      }),
    ];
  }, [accounts, view, summary, model, now]);
  const modelOptions = useMemo<SearchSelectOption[]>(() => [
    { value: DEFAULT, label: 'Default', hint: 'Sonnet' },
    ...modelOptionsFor(TYPE, [], model ?? undefined),
  ], [model]);
  if (!supported || !settings) return null;
  // A saved account that is gone (removed in Settings › Accounts) reads as Default, as the daemon then does.
  const accountValue = settings.askAccountId && accounts.some((a) => a.id === settings.askAccountId) ? settings.askAccountId : DEFAULT;
  const width = m ? 200 : 300;
  const save = (patch: { askAccountId?: string | null; askModel?: string | null }) => void useMemory.getState().updateSettings(patch);
  return (
    <SettingsGroup title="Ask">
      <SettingsRow label="Account" hint="Ask in the Memory tab uses this account, and its usage counts there."
        control={<div style={{ width }}><SearchSelect ariaLabel="Ask account" size={m ? 'lg' : 'md'} value={accountValue} options={accountOptions} onChange={(v) => save({ askAccountId: v || null })} /></div>} />
      <SettingsRow label="Model" hint="A smaller model answers faster."
        control={<div style={{ width }}><SearchSelect ariaLabel="Ask model" size={m ? 'lg' : 'md'} searchable={false} value={model ?? DEFAULT} options={modelOptions} onChange={(v) => save({ askModel: v || null })} /></div>} />
    </SettingsGroup>
  );
}
