import { useState } from 'react';
import { CaretDown, CaretRight, Warning } from '@phosphor-icons/react';
import type { ShareApproval } from '../../api/share';
import {
  DANGER_LABEL, SHARE_TOOL_GROUPS, groupsForTools, mcpServerTool, offerableMcpServer, withGroup,
} from '../../lib/shareTools';
import { fontVar } from '../../lib/fontSize';

/** Text for screen readers only (the main app has no sr-only class). */
const srOnly: React.CSSProperties = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 };
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, fontSize: fontVar(13), color: 'var(--color-text-primary)', cursor: 'pointer', minWidth: 0 };
const hintStyle: React.CSSProperties = { fontSize: fontVar(11.5), lineHeight: 1.4, color: 'var(--color-text-tertiary)' };
const groupTitle: React.CSSProperties = { fontSize: fontVar(12), fontWeight: 600, color: 'var(--color-text-secondary)' };
const grid: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '7px 14px', width: '100%' };
const box = (danger: boolean): React.CSSProperties => ({ margin: 0, flexShrink: 0, accentColor: danger ? 'var(--color-status-red)' : 'var(--color-accent)' });

/** A "Select all" box for one group: ticked when all are on, mixed when some are. */
function SelectAll({ label, on, total, onToggle }: { label: string; on: number; total: number; onToggle: (all: boolean) => void }) {
  return (
    <label style={{ ...row, gap: 6, fontSize: fontVar(12), color: 'var(--color-text-secondary)' }}>
      <input type="checkbox" aria-label={label} checked={total > 0 && on === total}
        ref={(el) => { if (el) el.indeterminate = on > 0 && on < total; }}
        onChange={(e) => onToggle(e.target.checked)} style={box(false)} />
      Select all
    </label>
  );
}

/** The small red mark after a full-control tool's name; the words are for screen readers (the note says them once). */
const dangerMark = (id: string) => (
  <span data-testid={`share-danger-${id}`} title={DANGER_LABEL} style={{ display: 'inline-flex', color: 'var(--color-status-red)', flexShrink: 0 }}>
    <Warning size={12} weight="bold" aria-hidden />
    <span style={srOnly}>{DANGER_LABEL}</span>
  </span>
);

/**
 * The tools a viewer's turn may use (security review, 2026-12-01), as checkboxes over a `tools`
 * list. None is on by default. "Fetch web pages", "Edit project files", "Run commands" and each MCP
 * server are full control of this Mac (second review): a tick sets the "Ask me every time" policy (the
 * caller does that from `needsAsk`). One box per MCP server the thread has (`mcpServers`), never the
 * Dispatch, secrets or Inbox servers, and never every MCP tool at once.
 *
 * Two groups (owner, 2026-12-01: "MCPs to interact with, and then things native to Dispatch"): the
 * Dispatch tools one line each in a grid, their rules in one note; the MCP servers folded into one row
 * with a count, opening to a scrolling grid. The full-control warning shows once.
 */
export function ShareToolChecks({ value, onChange, approval, mcpServers = [] }: {
  value: string[];
  onChange: (tools: string[]) => void;
  /** The policy now: the note says what a tick does while the policy is another one. */
  approval: ShareApproval;
  mcpServers?: string[];
}) {
  const groups = new Set(groupsForTools(value));
  const servers = mcpServers.filter(offerableMcpServer);
  const onCount = servers.filter((s) => value.includes(mcpServerTool(s))).length;
  const [open, setOpen] = useState(false);
  return (
    <div role="group" aria-label="Tools for messages that do not wait for you" style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%' }}>
      {/* Fable H2: a message the owner approves goes in like the owner's own, with every tool of the thread. */}
      <span data-testid="share-tools-scope" style={hintStyle}>For messages that do not wait for you. A message you approve runs with all the tools of this thread.</span>
      <span data-testid="share-full-control-note" style={{ ...hintStyle, display: 'flex', alignItems: 'center', gap: 5 }}>
        <Warning size={12} weight="bold" style={{ color: 'var(--color-status-red)', flexShrink: 0 }} aria-hidden />
        <span>{DANGER_LABEL}.{approval !== 'ask' ? ' A tick sets Ask me every time.' : ''}</span>
      </span>

      <div role="group" aria-label="Dispatch tools" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={groupTitle}>Dispatch tools</span>
          <SelectAll label="Select all Dispatch tools" on={groups.size} total={SHARE_TOOL_GROUPS.length}
            onToggle={(all) => onChange(SHARE_TOOL_GROUPS.reduce((v, g) => withGroup(v, g.key, all), value))} />
        </div>
        <div style={{ ...grid, gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '10px 16px' }}>
          {SHARE_TOOL_GROUPS.map((g) => (
            <label key={g.key} style={{ ...row, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={groups.has(g.key)} onChange={(e) => onChange(withGroup(value, g.key, e.target.checked))} style={{ ...box(!!g.danger), marginTop: 2 }} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>{g.label}{g.danger && dangerMark(g.key)}</span>
                {g.hint && <span data-testid={`share-tool-explain-${g.key}`} style={hintStyle}>{g.hint}</span>}
              </span>
            </label>
          ))}
        </div>
        <span style={hintStyle}>With no tools, the viewer can talk, and the agent answers without tools.</span>
      </div>

      {servers.length > 0 && (
        <div role="group" aria-label="MCP servers" style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--color-border)', paddingTop: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
              style={{ ...row, background: 'none', border: 'none', padding: 0, font: 'inherit', textAlign: 'left' }}>
              {open ? <CaretDown size={12} aria-hidden /> : <CaretRight size={12} aria-hidden />}
              <span style={{ ...groupTitle, display: 'inline-flex', alignItems: 'center', gap: 6 }}>MCP servers {dangerMark('mcp')}</span>
              <span style={hintStyle}>{onCount} of {servers.length}</span>
            </button>
            <SelectAll label="Select all MCP servers" on={onCount} total={servers.length}
              onToggle={(all) => {
                const rest = value.filter((t) => !servers.some((s) => mcpServerTool(s) === t));
                onChange(all ? [...rest, ...servers.map(mcpServerTool)] : rest);
              }} />
          </div>
          {open && (
            <div data-testid="share-mcp-list" style={{
              ...grid, maxHeight: 168, overflowY: 'auto', padding: '8px 10px', boxSizing: 'border-box',
              border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)',
            }}>
              {servers.map((s) => {
                const t = mcpServerTool(s);
                return (
                  <label key={s} style={row} title={s}>
                    <input type="checkbox" aria-label={`MCP: ${s}`} checked={value.includes(t)}
                      onChange={(e) => onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))} style={box(true)} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s}</span>
                    <span data-testid={`share-danger-mcp-${s}`} style={srOnly}>{DANGER_LABEL}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
