import { Warning } from '@phosphor-icons/react';
import type { ShareApproval } from '../../api/share';
import {
  DANGER_LABEL, DANGER_NEEDS_ASK, SHARE_TOOL_GROUPS, groupsForTools, mcpServerTool, offerableMcpServer, withGroup,
} from '../../lib/shareTools';
import { fontVar } from '../../lib/fontSize';

const row: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: fontVar(13), color: 'var(--color-text-primary)' };
const hintStyle: React.CSSProperties = { fontSize: fontVar(11.5), lineHeight: 1.4, color: 'var(--color-text-tertiary)' };

/**
 * The tools a viewer's turn may use (security review, 2026-12-01), as checkboxes over a `tools`
 * list. None is on by default. "Edit project files" and "Run commands" are full control of this Mac:
 * they can be ticked only with the "Ask me every time" policy. One box per MCP server the thread
 * has (`mcpServers`), never the Dispatch, secrets or Inbox servers, and never every MCP tool at once.
 */
export function ShareToolChecks({ value, onChange, approval, mcpServers = [] }: {
  value: string[];
  onChange: (tools: string[]) => void;
  approval: ShareApproval;
  mcpServers?: string[];
}) {
  const groups = new Set(groupsForTools(value));
  const askOnly = approval === 'ask';
  const servers = mcpServers.filter(offerableMcpServer);
  return (
    <div role="group" aria-label="Tools a viewer may use" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {SHARE_TOOL_GROUPS.map((g) => {
        const disabled = !!g.danger && !askOnly;
        return (
          <label key={g.key} style={{ ...row, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1 }}>
            <input type="checkbox" checked={groups.has(g.key)} disabled={disabled} onChange={(e) => onChange(withGroup(value, g.key, e.target.checked))}
              style={{ margin: '2px 0 0', accentColor: g.danger ? 'var(--color-status-red)' : 'var(--color-accent)' }} />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span>{g.label}</span>
              {g.danger && (
                <span data-testid={`share-danger-${g.key}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(11.5), fontWeight: 600, color: 'var(--color-status-red)' }}>
                  <Warning size={12} weight="bold" /> {DANGER_LABEL}
                </span>
              )}
              {disabled ? <span style={hintStyle}>{DANGER_NEEDS_ASK}</span> : g.hint && <span style={hintStyle}>{g.hint}</span>}
            </span>
          </label>
        );
      })}
      {servers.map((s) => {
        const t = mcpServerTool(s);
        const on = value.includes(t);
        return (
          <label key={s} style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))} style={{ margin: '2px 0 0', accentColor: 'var(--color-accent)' }} />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span>MCP: {s}</span>
              <span style={hintStyle}>The tools of this one server.</span>
            </span>
          </label>
        );
      })}
      <span style={hintStyle}>With no tools, the viewer can talk and the agent answers without tools. Every other tool is blocked in a viewer's turn.</span>
    </div>
  );
}
