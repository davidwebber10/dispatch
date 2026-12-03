import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { Modal } from '../common/Modal';
import { useSettings, type DocEditor } from '../../stores/settings';
import type { EndlessView } from '../../api/types';
import { Select } from '../common/Select';
import { fontVar, fontVarInput } from '../../lib/fontSize';

/**
 * "Chat context": the view exactly as the model sees it (rendered by the server, spec section 7), and the
 * Chat instructions. Named "Chat context", not "Memory", since the Memory tab (spec 2026-11-17-memory-design.md, 4.8).
 */
export function MemoryInspector({ open, onClose, sheet = false }: { open: boolean; onClose: () => void; sheet?: boolean }) {
  const [view, setView] = useState<EndlessView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [saved, setSaved] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const editor = useSettings((s) => s.editor);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSaved(false);
    setSaveFailed(false);
    setUnavailable(false);
    setView(null);
    setLoaded(false);
    setLoadFailed(false);
    api.endlessView().then((v) => { if (!cancelled) setView(v); }).catch(() => { if (!cancelled) { setView(null); setUnavailable(true); } });
    api.endlessInstructions()
      .then((r) => { if (!cancelled) { setInstructions(r.text); setLoaded(true); } })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, [open]);

  const save = async () => {
    setSaveFailed(false);
    try { await api.setEndlessInstructions(instructions); setSaved(true); }
    catch { setSaveFailed(true); }
  };

  return (
    <Modal open={open} onClose={onClose} title="Chat context" sheet={sheet}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0, width: sheet ? '100%' : 'min(760px, 86vw)' }}>
        <div style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>
          {unavailable ? 'Chat context is unavailable.'
            : view ? `${view.lines.length} lines · ${(view.bytes / 1000).toFixed(1)} KB — the view exactly as the model sees it`
            : 'Loading…'}
        </div>
        <button type="button" onClick={() => { const el = document.getElementById('endless-instructions'); el?.scrollIntoView?.({ block: 'center' }); el?.focus({ preventScroll: true }); }}
          style={{ alignSelf: 'flex-start', padding: '6px 12px', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', color: 'var(--color-text-primary)', cursor: 'pointer', font: 'inherit', fontSize: fontVar(13) }}>
          Edit Chat instructions
        </button>
        {view && (
          <pre data-testid="chat-context-view"
            style={{ margin: 0, maxHeight: '45vh', overflow: 'auto', padding: 10, borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {view.rendered}
          </pre>
        )}
        <label htmlFor="endless-instructions" style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>
          Chat instructions — placed after the system prompt on every turn and compaction. A change starts a new prompt cache.
        </label>
        {/* Not `font: 'inherit'`: that shorthand also resets the size, so the 16px floor of a phone text box never applied. */}
        <textarea id="endless-instructions" aria-label="Chat instructions" rows={4} disabled={!loaded} value={instructions}
          onChange={(e) => { setInstructions(e.target.value); setSaved(false); }}
          style={{ resize: 'vertical', padding: 10, borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', color: 'var(--color-text-primary)', fontFamily: 'inherit', lineHeight: 'inherit', fontSize: fontVarInput(16) }} />
        <div>
          <button type="button" onClick={save} disabled={!loaded}
            style={{ opacity: loaded ? 1 : 0.5, padding: '6px 14px', borderRadius: 'var(--radius-md)', border: 'none', background: 'var(--color-accent)', color: 'var(--color-on-accent)', cursor: 'pointer', fontWeight: 600 }}>
            {saved ? 'Saved' : 'Save instructions'}
          </button>
          {loadFailed && <span role="alert" style={{ marginLeft: 10, fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>Instructions could not be loaded.</span>}
          {saveFailed && <span role="alert" style={{ marginLeft: 10, fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>Could not save</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <label htmlFor="endless-doc-editor" style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>Open docs in</label>
          <Select id="endless-doc-editor" ariaLabel="Open docs in" value={editor} onChange={(v) => useSettings.getState().setEditor(v as DocEditor)} style={{ width: 140 }}
            options={[{ value: '', label: 'None' }, { value: 'vscode', label: 'VS Code' }, { value: 'cursor', label: 'Cursor' }, { value: 'zed', label: 'Zed' }]} />
          <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>The doc viewer's "Open in editor" uses it, on this computer only.</span>
        </div>
      </div>
    </Modal>
  );
}
