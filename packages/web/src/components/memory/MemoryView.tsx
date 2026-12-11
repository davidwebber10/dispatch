import { useEffect } from 'react';
import { useMemory } from '../../stores/memory';
import { Select } from '../common/Select';
import { SettingsGroup, SettingsRow, noteText } from '../settings/ui';
import { MemoryScopePanel, MemorySwitches, MemoryOffPanel } from './MemoryScopePanel';
import { MemoryAsk, ThreadList, EventPane, LogSizeLine } from './MemoryBrowser';
import { MemoryExplore } from './MemoryExplore';
import { MemoryAskSettings } from './MemoryAskSettings';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import { fontVar } from '../../lib/fontSize';

/**
 * The desktop Memory tab (redesign 2026-12-10): search, read and ask the stored threads
 * (MemoryExplore). Scopes, pages, notes, providers and the switches live in Settings › Memory
 * (MemorySection below). Off (the default): only the switch, as in Settings › Memory.
 */
export function MemoryView() {
  const settings = useMemory((s) => s.settings);
  useEffect(() => { void useMemory.getState().loadSettings(); }, []);
  if (settings && !settings.enabled) {
    return (
      <div data-testid="memory-view" style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '22px 22px 48px', background: 'var(--color-base)' }}>
        <div style={{ maxWidth: 860 }}><MemoryOffPanel /></div>
      </div>
    );
  }
  return <MemoryExplore />;
}

/**
 * Settings → Memory: the same memory in one column, for the phone (its bottom bar is full, spec 5.1).
 * Stacked: the switches, "Ask your memory", then the browser (a past-threads log or a scope of pages
 * and notes, picked from one list). On a desktop it is the same, in the Settings frame.
 */
export function MemorySection() {
  const scopes = useMemory((s) => s.scopes);
  const scope = useMemory((s) => s.scope);
  const error = useMemory((s) => s.error);
  const settings = useMemory((s) => s.settings);
  const projects = useMemoryBrowser((s) => s.projects);
  const selection = useMemoryBrowser((s) => s.selection);
  const thread = useMemoryBrowser((s) => s.thread);
  useEffect(() => { void useMemory.getState().load(); void useMemoryBrowser.getState().loadProjects(); }, []);
  if (settings && !settings.enabled) return <MemoryOffPanel />;
  const value = selection.kind === 'log' ? `log:${selection.project}` : `scope:${scope}`;
  const logInfo = selection.kind === 'log' ? projects?.find((p) => p.id === selection.project) : undefined;
  const pick = (v: string) => {
    if (v.startsWith('log:')) void useMemoryBrowser.getState().selectProject(v.slice(4));
    else useMemoryBrowser.getState().selectScope(v.slice(6));
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={noteText}>What threads keep between threads: every past thread word for word, and pages and notes about you and each project. Threads search it and read it; only you edit it, here.</div>
      <MemorySwitches />
      <MemoryAskSettings />
      <MemoryAsk compact />
      {scopes && (
        <SettingsGroup>
          <SettingsRow label="Show" control={<Select ariaLabel="Show" value={value} onChange={pick} style={{ width: 200 }}
            options={[
              ...(projects ?? []).map((p) => ({ value: `log:${p.id}`, label: p.chat ? `${p.name}: its conversation` : `${p.name}: past threads` })),
              ...scopes.map((s) => ({ value: `scope:${s.scope}`, label: `${s.label}: pages and notes` })),
            ]} />} />
        </SettingsGroup>
      )}
      {error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</div>}
      {selection.kind === 'log' && logInfo && <LogSizeLine project={logInfo} style={{ marginTop: -8, padding: '0 2px' }} />}
      {selection.kind === 'log' ? (
        <div data-testid="memory-log-browser" style={{ height: '70vh', minHeight: 360, display: 'flex', flexDirection: 'column', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
          {thread ? <EventPane onBack={() => void useMemoryBrowser.getState().selectThread(null)} /> : <ThreadList />}
        </div>
      ) : scopes && <MemoryScopePanel key={scope} />}
    </div>
  );
}
