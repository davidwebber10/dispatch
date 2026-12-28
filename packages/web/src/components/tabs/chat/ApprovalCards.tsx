import { useCallback, useEffect, useState } from 'react';
import { CaretRight, ShieldWarning, ShieldCheck } from '@phosphor-icons/react';
import { api, type BlockedAction } from '../../../api/client';
import type { PendingPermission } from '../../../api/types';
import { Button } from '../../ui';
import { fontVar } from '../../../lib/fontSize';
import { ServerQuestionCard, type ServerQuestionAnswer } from './ServerQuestionCard';

/** A plain title for what a thread wants to do (mirrors core os/approvals.ts approvalTitle). */
export function approvalTitle(toolName: string): string {
  const n = toolName.toLowerCase();
  if (n === 'bash' || n.includes('command') || n === 'execute' || n === 'shell') return 'Wants to run a command';
  if (/send.*(mail|email|message)|(mail|message)[a-z_-]*__send|gmail_send|email/.test(n)) return 'Wants to send an email';
  if (n === 'write' || n === 'edit' || n === 'multiedit' || n.includes('patch') || n.includes('edit')) return 'Wants to change a file';
  if (n === 'webfetch' || n === 'websearch' || n.includes('network') || n.includes('fetch')) return 'Wants to reach the internet';
  if (n.startsWith('mcp__')) return `Wants to use ${toolName.replace(/^mcp__/, '').replace(/__/g, ' › ')}`;
  return `Wants to use ${toolName}`;
}

function detailOf(input: unknown, toolName: string): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input : '';
  const o = input as Record<string, unknown>;
  const main = ['command', 'file_path', 'path', 'url'].find((k) => typeof o[k] === 'string');
  try {
    if (!main) return JSON.stringify(input, null, 2);
    // The rest too: the text of a file, the body of a request. A shell call's `description` is
    // the model's own words, not the call; in another tool it can be what the call sends.
    const rest = Object.entries(o).filter(([k, v]) => k !== main && !(toolName === 'Bash' && (k === 'description' || k === 'timeout')) && v !== undefined)
      .map(([k, v]) => `${k}:${typeof v === 'string' && v.includes('\n') ? '\n' : ' '}${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`);
    return [o[main] as string, ...rest].join('\n\n');
  } catch { return ''; }
}

const card: React.CSSProperties = {
  border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)',
  padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8,
};

function Detail({ text, shown = false }: { text: string; shown?: boolean }) {
  const [open, setOpen] = useState(shown);
  if (!text) return null;
  return (
    <div>
      <button type="button" onClick={() => setOpen((o) => !o)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: fontVar(12) }}>
        <CaretRight size={10} weight="bold" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }} /> Details
      </button>
      {open && <pre style={{ margin: '6px 0 0', padding: '8px 10px', background: 'var(--color-pane)', borderRadius: 'var(--radius-sm)', font: `400 ${fontVar(11.5)} var(--font-mono)`, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 200, overflow: 'auto' }}>{text}</pre>}
    </div>
  );
}

/** One gated tool that waits for the person: what it wants, the exact call, Allow once / Deny. A thread, a run and Chat show the same card. */
export function GatedToolCard({ toolName, input, line, busy, onAnswer }: {
  toolName: string; input: unknown; line: string; busy: boolean; onAnswer: (decision: 'allow' | 'deny') => void;
}) {
  return (
    <div role="alert" data-testid="approval-pending" style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>
        <ShieldWarning size={16} /> {approvalTitle(toolName)}
      </div>
      <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>{line}</span>
      {/* Open: nobody should allow a call that they did not see. */}
      <Detail text={detailOf(input, toolName)} shown />
      <div style={{ display: 'flex', gap: 8 }}>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => onAnswer('allow')}>Allow once</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAnswer('deny')}>Deny</Button>
      </div>
    </div>
  );
}

/**
 * The in-thread approval cards, pinned above the composer so a waiting thread shows them without
 * scrolling: a gated tool the thread is waiting on (Allow once / Deny), and each action the harness
 * blocked by itself in smart approvals (Allow this / Keep blocked, with the classifier's or reviewer's
 * reason). The state is read again from the daemon on open, on reconnect and after each new event, so a
 * reload never loses a card. A question (AskUserQuestion) keeps its own card in the timeline. A question
 * of an MCP server (elicitation) shows here as its own card (ServerQuestionCard).
 */
export function ApprovalCards({ terminalId, pending, refreshKey, what = 'thread' }: { terminalId: string; pending: PendingPermission | null; refreshKey: unknown; what?: 'thread' | 'run' }) {
  const [blocked, setBlocked] = useState<BlockedAction[]>([]);
  const [fetchedPending, setFetchedPending] = useState<PendingPermission | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    try {
      api.getApprovals(terminalId).then((a) => { setBlocked(a?.blocked ?? []); setFetchedPending(a?.pending ?? null); }).catch(() => { /* an older daemon */ });
    } catch { /* no such call (an older client build in a test) */ }
  }, [terminalId]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const p = pending ?? fetchedPending;
  const asked = p?.question ? p : null;
  const gated = p && !p.questions?.length && !p.question ? p : null;

  const answer = async (decision: 'allow' | 'deny') => {
    if (!gated) return;
    setBusy(gated.requestId); setError(null);
    try { await api.answerPermission(terminalId, { requestId: gated.requestId, decision, ...(decision === 'deny' ? { message: 'The person denied this. Do not try it again; ask them what to do instead.' } : {}) }); setFetchedPending(null); load(); /* the next one of a queue */ }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); load(); }
    finally { setBusy(null); }
  };
  const reply = async (a: ServerQuestionAnswer) => {
    if (!asked) return;
    setBusy(asked.requestId); setError(null);
    try { await api.answerPermission(terminalId, { requestId: asked.requestId, ...a }); setFetchedPending(null); load(); /* the next one of a queue */ }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); load(); }
    finally { setBusy(null); }
  };
  const resolve = async (b: BlockedAction, decision: 'allow' | 'keep') => {
    setBusy(b.id); setError(null);
    try { await api.resolveBlocked(terminalId, b.id, decision); setBlocked((l) => l.filter((x) => x.id !== b.id)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); load(); }
    finally { setBusy(null); }
  };

  if (!gated && !asked && blocked.length === 0) return null;
  return (
    <div data-testid="approval-cards" style={{ flexShrink: 0, padding: '10px 14px 0', display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 768, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}>
      {asked?.question && <ServerQuestionCard key={asked.requestId} question={asked.question} input={asked.input} busy={busy !== null} onAnswer={(a) => void reply(a)} />}
      {gated && (
        <GatedToolCard toolName={gated.toolName} input={gated.input} line={`The ${what} waits for you before it does this.`}
          busy={busy !== null} onAnswer={(d) => void answer(d)} />
      )}
      {blocked.map((b) => (
        <div key={b.id} data-testid="approval-blocked" style={card}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: fontVar(13.5), color: 'var(--color-text-primary)' }}>
            <ShieldCheck size={16} /> Blocked: {b.title.replace(/^Wants to /, '')}
          </div>
          <span style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>
            {b.reason ? `Reason: ${b.reason}` : 'The safety check stopped this action.'}{b.riskLevel ? ` (risk: ${b.riskLevel})` : ''}
          </span>
          <Detail text={b.detail ?? ''} />
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void resolve(b, 'allow')}>Allow this</Button>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void resolve(b, 'keep')}>Keep blocked</Button>
          </div>
        </div>
      ))}
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</span>}
    </div>
  );
}
