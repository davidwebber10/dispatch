import { useEffect } from 'react';
import { Brain, FolderSimple, UserCircle } from '@phosphor-icons/react';
import { useMemory } from '../../stores/memory';
import { Select } from '../common/Select';
import { SettingsGroup, SettingsRow, noteText } from '../settings/ui';
import { MemoryScopePanel, MemorySwitches, MemoryOffPanel } from './MemoryScopePanel';
import { MemoryAsk, LogProjectList, ThreadList, EventPane, LogSizeLine } from './MemoryBrowser';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import { fontVar } from '../../lib/fontSize';

/**
 * The Memory view (docs/superpowers/specs/2026-11-17-memory-design.md, part 5). On top, "Ask your
 * memory": the question goes to Chat, which answers from memory with cites (5.5). Below, the browser:
 * the left column lists the projects that have a log, then the scopes of pages and notes (You, each
 * project) and the switches; the body shows a log (its threads, then a thread's events) or a scope.
 */
export function MemoryView() {
  const scopes = useMemory((s) => s.scopes);
  const scope = useMemory((s) => s.scope);
  const error = useMemory((s) => s.error);
  const selection = useMemoryBrowser((s) => s.selection);
  const projectName = useMemoryBrowser((s) => s.projectName);
  const browserError = useMemoryBrowser((s) => s.error);
  const logProjects = useMemoryBrowser((s) => s.projects);
  useEffect(() => { void useMemory.getState().load(); void useMemoryBrowser.getState().loadProjects(); }, []);
  const active = scopes?.find((s) => s.scope === scope);
  const settings = useMemory((s) => s.settings);
  // Off (the default): only the switch, as in Settings > Memory.
  if (settings && !settings.enabled) {
    return (
      <div data-testid="memory-view" style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: '22px 22px 48px', background: 'var(--color-base)' }}>
        <div style={{ maxWidth: 860 }}><MemoryOffPanel /></div>
      </div>
    );
  }
  const logProject = selection.kind === 'log' ? selection.project : null;
  const logInfo = logProject ? logProjects?.find((p) => p.id === logProject) : undefined;

  return (
    <div data-testid="memory-view" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--color-base)' }}>
      <div style={{ flexShrink: 0, padding: '12px 22px 10px', borderBottom: '1px solid var(--color-border)', background: 'var(--color-pane)' }}>
        <div style={{ maxWidth: 980 }}><MemoryAsk /></div>
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        <div role="navigation" aria-label="Memory" style={{ width: 214, flexShrink: 0, background: 'var(--color-pane)', borderRight: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ height: 44, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, padding: '0 14px', borderBottom: '1px solid var(--color-border)' }}>
            <Brain aria-hidden size={15} color="var(--color-text-tertiary)" />
            <span style={{ fontSize: fontVar(13), fontWeight: 600, color: 'var(--color-text-primary)' }}>Memory</span>
          </div>
          <div style={{ flex: 1, overflowY: 'auto', padding: '10px 8px' }}>
            <div style={sectionHead}>PAST THREADS</div>
            <LogProjectList selected={logProject} onSelect={(id) => void useMemoryBrowser.getState().selectProject(id)} />
            <div style={{ ...sectionHead, paddingTop: 14 }}>PAGES AND NOTES</div>
            {scopes?.map((s) => {
              const on = selection.kind === 'scope' && s.scope === scope;
              const Icon = s.projectId ? FolderSimple : UserCircle;
              const count = s.pages + s.newNotes;
              return (
                <button key={s.scope} type="button" onClick={() => useMemoryBrowser.getState().selectScope(s.scope)} aria-current={on ? 'page' : undefined}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 9, width: '100%', padding: '6px 8px', marginBottom: 1,
                    borderRadius: 'var(--radius-sm)', border: 'none', cursor: 'pointer', textAlign: 'left',
                    background: on ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'transparent',
                    opacity: s.remembered ? 1 : 0.6,
                  }}>
                  <Icon aria-hidden size={15} weight={on ? 'fill' : 'regular'} color={on ? 'var(--color-accent)' : 'var(--color-text-tertiary)'} style={{ flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: fontVar(12.5), fontWeight: on ? 500 : 400, color: on ? 'var(--color-text-primary)' : 'var(--color-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.label}</span>
                  {count > 0 && <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{count}</span>}
                </button>
              );
            })}
          </div>
          <div style={{ borderTop: '1px solid var(--color-border)', padding: 8, flexShrink: 0 }}>
            <MemorySwitches />
          </div>
        </div>
        {logProject ? (
          <div data-testid="memory-log-browser" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            {/* At least the 44px of its neighbours; taller only when the size line wraps (a large text size). */}
            <div style={{ minHeight: 44, flexShrink: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '2px 12px', padding: '6px 22px', boxSizing: 'border-box', borderBottom: '1px solid var(--color-border)', background: 'var(--color-pane)' }}>
              <h1 style={{ margin: 0, minWidth: 0, maxWidth: '100%', fontSize: fontVar(14), fontWeight: 600, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{projectName ?? 'Past threads'}</h1>
              {logInfo
                ? <LogSizeLine project={logInfo} style={{ flex: '1 1 260px' }} />
                : <span style={{ font: `400 ${fontVar(10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>past threads, word for word</span>}
            </div>
            {browserError && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)', padding: '8px 22px' }}>{browserError}</div>}
            <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
              <div style={{ width: 290, flexShrink: 0, borderRight: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <ThreadList />
              </div>
              <EventPane />
            </div>
          </div>
        ) : (
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <div style={{ height: 44, flexShrink: 0, display: 'flex', alignItems: 'center', padding: '0 22px', borderBottom: '1px solid var(--color-border)', background: 'var(--color-pane)' }}>
              <h1 style={{ margin: 0, fontSize: fontVar(14), fontWeight: 600, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{active?.label ?? 'Memory'}</h1>
            </div>
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '22px 22px 48px' }}>
              <div style={{ maxWidth: 860, display: 'flex', flexDirection: 'column', gap: 16 }}>
                {error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</div>}
                {scopes && <MemoryScopePanel key={scope} />}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const sectionHead: React.CSSProperties = { font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.1em', color: 'var(--color-text-tertiary)', padding: '2px 8px 6px' };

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
      <div style={noteText}>What threads keep between threads: every past thread word for word, and pages and notes about you and each project. Threads search it and save notes to it; you read and edit it here.</div>
      <MemorySwitches />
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
