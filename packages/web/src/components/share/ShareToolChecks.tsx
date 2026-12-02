import { Warning } from '@phosphor-icons/react';
import type { ShareApproval } from '../../api/share';
import {
  DANGER_LABEL, SHARE_TOOL_GROUPS, groupsForTools, mcpServerTool, offerableMcpServer, withGroup,
} from '../../lib/shareTools';
import { fontVar } from '../../lib/fontSize';

const row: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: fontVar(13), color: 'var(--color-text-primary)' };
const SETS_ASK = 'A tick sets Ask me every time.';
const hintStyle: React.CSSProperties = { fontSize: fontVar(11.5), lineHeight: 1.4, color: 'var(--color-text-tertiary)' };

const dangerMark = (id: string) => (
  <span data-testid={`share-danger-${id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: fontVar(11.5), fontWeight: 600, color: 'var(--color-status-red)' }}>
    <Warning size={12} weight="bold" /> {DANGER_LABEL}
  </span>
);

/**
 * The tools a viewer's turn may use (security review, 2026-12-01), as checkboxes over a `tools`
 * list. None is on by default. "Fetch web pages", "Edit project files", "Run commands" and each MCP
 * server are full control of this Mac (second review): a tick sets the "Ask me every time" policy (the
 * caller does that from `needsAsk`). One box per MCP server the thread has (`mcpServers`), never the
 * Dispatch, secrets or Inbox servers, and never every MCP tool at once.
 */
export function ShareToolChecks({ value, onChange, approval, mcpServers = [] }: {
  value: string[];
  onChange: (tools: string[]) => void;
  /** The policy now: a full-control box says what a tick does while the policy is another one. */
  approval: ShareApproval;
  mcpServers?: string[];
}) {
  const groups = new Set(groupsForTools(value));
  const setsAsk = approval !== 'ask';
  const servers = mcpServers.filter(offerableMcpServer);
  return (
    <div role="group" aria-label="Tools a viewer may use" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {SHARE_TOOL_GROUPS.map((g) => {
        return (
          <label key={g.key} style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" checked={groups.has(g.key)} onChange={(e) => onChange(withGroup(value, g.key, e.target.checked))}
              style={{ margin: '2px 0 0', accentColor: g.danger ? 'var(--color-status-red)' : 'var(--color-accent)' }} />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span>{g.label}</span>
              {g.danger && dangerMark(g.key)}
              {g.hint && <span style={hintStyle}>{g.hint}</span>}
              {g.danger && setsAsk && <span style={hintStyle}>{SETS_ASK}</span>}
            </span>
          </label>
        );
      })}
      {servers.map((s) => {
        const t = mcpServerTool(s);
        const on = value.includes(t);
        return (
          <label key={s} style={{ ...row, cursor: 'pointer' }}>
            <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))} style={{ margin: '2px 0 0', accentColor: 'var(--color-status-red)' }} />
            <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span>MCP: {s}</span>
              {dangerMark(`mcp-${s}`)}
              <span style={hintStyle}>The tools of this one server.</span>
              {setsAsk && <span style={hintStyle}>{SETS_ASK}</span>}
            </span>
          </label>
        );
      })}
      <span style={hintStyle}>With no tools, the viewer can talk and the agent answers without tools. Every other tool is blocked in a viewer's turn.</span>
    </div>
  );
}
