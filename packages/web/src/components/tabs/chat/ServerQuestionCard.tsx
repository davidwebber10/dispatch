import { useState } from 'react';
import { CaretRight, ShieldWarning } from '@phosphor-icons/react';
import type { QuestionField, ServerQuestion } from '../../../api/types';
import { Button } from '../../ui';
import { fontVar } from '../../../lib/fontSize';

/** The answer of a server's question card: allow (once or always, or a form's values) or no. */
export interface ServerQuestionAnswer { decision: 'allow' | 'deny'; always?: boolean; content?: Record<string, unknown> }

// Words that start a tool's action ("drive_trash_file" → "trash a file"). A tool without one reads "use <tool>".
const VERBS = new Set([
  'add', 'append', 'apply', 'approve', 'archive', 'assign', 'book', 'cancel', 'clear', 'close', 'comment', 'complete', 'copy',
  'create', 'delete', 'deploy', 'disable', 'download', 'draft', 'edit', 'enable', 'execute', 'forward', 'grant', 'insert',
  'invite', 'label', 'mark', 'merge', 'move', 'pay', 'post', 'publish', 'purchase', 'push', 'remove', 'rename', 'reply',
  'request', 'reset', 'resolve', 'respond', 'restart', 'restore', 'revoke', 'run', 'schedule', 'send', 'set', 'share',
  'start', 'stop', 'submit', 'transfer', 'transition', 'trash', 'uncomplete', 'undelete', 'unlabel', 'update', 'upload', 'write',
]);

function words(tool: string): string[] {
  return tool.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-.]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/** What the server wants to do, in plain words, from the tool's name (Dispatch's, not the server's text). */
export function questionAction(q: Pick<ServerQuestion, 'tool' | 'kind'>): string {
  if (!q.tool) return q.kind === 'form' ? 'needs some details' : 'asks a question';
  const w = words(q.tool);
  const at = w.findIndex((x) => VERBS.has(x));
  const lead = q.kind === 'form' ? 'needs details to' : 'wants to';
  if (at < 0) return `${lead} use ${w.join(' ') || q.tool}`;
  const rest = w.slice(at + 1);
  // One singular noun gets an article: "trash a file", "create an event"; "update values" stays as it is.
  const noun = rest.length === 1 && !rest[0].endsWith('s') ? `${/^[aeiou]/.test(rest[0]) ? 'an' : 'a'} ${rest[0]}` : rest.join(' ');
  return `${lead} ${w[at]}${noun ? ` ${noun}` : ''}`;
}

function inputText(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  if (typeof input === 'object' && Object.keys(input as object).length === 0) return '';
  try { return JSON.stringify(input, null, 2); } catch { return ''; }
}

const card: React.CSSProperties = {
  border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)',
  padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8,
};
const muted: React.CSSProperties = { color: 'var(--color-text-secondary)' };
const plain: React.CSSProperties = { color: 'var(--color-text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' };
const fieldBox: React.CSSProperties = {
  border: '1px solid var(--color-border-strong)', background: 'var(--color-pane)', borderRadius: 'var(--radius-sm)',
  padding: '6px 10px', fontSize: fontVar(13), color: 'var(--color-text-primary)', font: 'inherit', minWidth: 0,
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function Details({ q, input }: { q: ServerQuestion; input: unknown }) {
  const [open, setOpen] = useState(false);
  const call = inputText(input);
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'var(--color-text-secondary)', fontSize: fontVar(12) }}>
        <CaretRight size={10} weight="bold" style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .12s' }} /> Details
      </button>
      {open && (
        <div data-testid="server-question-details" style={{ margin: '6px 0 0', padding: '8px 10px', background: 'var(--color-pane)', borderRadius: 'var(--radius-sm)', fontSize: fontVar(12), display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflow: 'auto' }}>
          {/* The server's own words: plain text, never markdown or links. */}
          {q.message && <div><div style={muted}>The server asks</div><div style={plain}>{q.message}</div></div>}
          {call && <div><div style={muted}>Call{q.tool ? ` (${q.tool})` : ''}</div><div style={{ ...plain, font: `400 ${fontVar(11.5)} var(--font-mono)` }}>{call}</div></div>}
          <div style={muted}>
            {q.kind === 'form' ? '' : `Always allow covers ${q.tool ? 'this tool on this server' : 'questions of this server without a known tool'}. You can remove it in Settings. `}
            No answer by {clock(q.expiresAt)} means {q.kind === 'form' ? 'Decline' : "Don't allow"}.
          </div>
        </div>
      )}
    </div>
  );
}

type Values = Record<string, string | boolean>;
const initial = (fields: QuestionField[]): Values =>
  Object.fromEntries(fields.map((f) => [f.name, f.type === 'boolean' ? f.default === true : f.default === undefined ? '' : String(f.default)]));

/** The form's values as the server's types. Empty optional fields are left out; the daemon checks the rest. */
export function formValues(fields: QuestionField[], v: Values): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const x = v[f.name];
    if (f.type === 'boolean') { out[f.name] = x === true; continue; }
    const s = typeof x === 'string' ? x.trim() : '';
    if (s === '') continue;
    out[f.name] = f.type === 'number' || f.type === 'integer' ? Number(s) : s;
  }
  return out;
}

function Field({ f, value, onChange }: { f: QuestionField; value: string | boolean; onChange: (v: string | boolean) => void }) {
  const label = f.title || f.name;
  const id = `sq-${f.name}`;
  if (f.type === 'boolean') {
    return (
      <label htmlFor={id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: fontVar(13), color: 'var(--color-text-primary)' }}>
        <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} /> {label}
      </label>
    );
  }
  const kind = f.type === 'number' || f.type === 'integer' ? 'number' : f.format === 'email' ? 'email' : f.format === 'date' ? 'date' : f.format === 'uri' ? 'url' : 'text';
  return (
    <label htmlFor={id} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: fontVar(12), color: 'var(--color-text-secondary)' }}>
      <span>{label}{f.required ? '' : ' (optional)'}</span>
      {f.choices ? (
        <select id={id} style={fieldBox} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {!f.required || value === '' ? <option value="">{f.required ? 'Choose…' : 'None'}</option> : null}
          {f.choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
      ) : (
        <input id={id} style={fieldBox} type={kind} value={String(value)} onChange={(e) => onChange(e.target.value)}
          {...(f.type === 'integer' ? { step: 1 } : {})} {...(f.minimum !== undefined ? { min: f.minimum } : {})}
          {...(f.maximum !== undefined ? { max: f.maximum } : {})} {...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {})} />
      )}
      {f.description && <span style={{ fontSize: fontVar(11.5) }}>{f.description}</span>}
    </label>
  );
}

/**
 * A question an MCP server asks during a tool call (MCP elicitation), from any server. One line says who
 * wants what: the server and tool come from Dispatch, never from the server's message. The message and the
 * call are in Details, closed, as plain text. An approval or a confirm offers Allow once / Always allow /
 * Don't allow (red); a form shows its fields with Send / Decline. The same card in threads and in Chat.
 */
export function ServerQuestionCard({ question: q, input, busy, onAnswer }: {
  question: ServerQuestion; input?: unknown; busy: boolean; onAnswer: (a: ServerQuestionAnswer) => void;
}) {
  const fields = q.kind === 'form' ? q.fields ?? [] : [];
  const [values, setValues] = useState<Values>(() => initial(fields));
  const missing = fields.some((f) => f.required && f.type !== 'boolean' && String(values[f.name] ?? '').trim() === '');
  return (
    <div role="alert" data-testid="server-question" style={card}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: fontVar(13.5), color: 'var(--color-text-primary)', lineHeight: 1.4 }}>
        <ShieldWarning size={16} style={{ flexShrink: 0, marginTop: 1 }} />
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><b style={{ fontWeight: 600 }}>{q.server}</b> <span style={muted}>{questionAction(q)}</span></span>
      </div>
      {fields.map((f) => <Field key={f.name} f={f} value={values[f.name] ?? ''} onChange={(v) => setValues((o) => ({ ...o, [f.name]: v }))} />)}
      <Details q={q} input={input} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {q.kind === 'form' ? (<>
          <Button variant="primary" size="sm" disabled={busy || missing} onClick={() => onAnswer({ decision: 'allow', content: formValues(fields, values) })}>Send</Button>
          <Button variant="danger" size="sm" disabled={busy} onClick={() => onAnswer({ decision: 'deny' })}>Decline</Button>
        </>) : (<>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => onAnswer({ decision: 'allow' })}>Allow once</Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => onAnswer({ decision: 'allow', always: true })}>Always allow</Button>
          <Button variant="danger" size="sm" disabled={busy} onClick={() => onAnswer({ decision: 'deny' })}>Don't allow</Button>
        </>)}
      </div>
    </div>
  );
}
