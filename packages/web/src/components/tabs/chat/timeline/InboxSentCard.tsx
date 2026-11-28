import { useEffect, useState } from 'react';
import {
  Tray, TerminalWindow, LinkSimple, Code, LockSimple, ListNumbers, GitDiff, Table, FileText, TextAa, Image as ImageIcon, Files,
  ArrowSquareOut, type Icon,
} from '@phosphor-icons/react';
import type { ConvItem } from '../../../../api/types';
import { Spinner } from '../../../common/Spinner';
import { fontVar } from '../../../../lib/fontSize';
import { createPluginSdk } from '../../../../plugins/facade';
import { useUI } from '../../../../stores/ui';
import { INBOX_VIEW } from '../../../../lib/profile';
import { parseObj } from './toolLook';

/**
 * The Inbox card direction (toolLook.ts `inboxCardOn`): a call of the Inbox plugin's `preview` tool,
 * drawn as the card it sent, not as a tool row. The title, the note, a short body, the kind and the
 * first picture; a tap opens the Inbox. The call's input holds all of it but the picture: the
 * picture's file id is in the Inbox's own stored card (`preview:<id>`, the id is in the result).
 */

type Kind = 'command' | 'link' | 'code' | 'secret' | 'steps' | 'diff' | 'table' | 'doc' | 'text' | 'images' | 'files';
const KIND: Record<Kind, { icon: Icon; label: string }> = {
  command: { icon: TerminalWindow, label: 'Command' }, link: { icon: LinkSimple, label: 'Link' }, code: { icon: Code, label: 'Code' },
  secret: { icon: LockSimple, label: 'Secret' }, steps: { icon: ListNumbers, label: 'Steps' }, diff: { icon: GitDiff, label: 'Diff' },
  table: { icon: Table, label: 'Table' }, doc: { icon: FileText, label: 'Document' }, text: { icon: TextAa, label: 'Text' },
  images: { icon: ImageIcon, label: 'Pictures' }, files: { icon: Files, label: 'Files' },
};
const IMG = /\.(png|jpe?g|gif|webp|svg)$/i;

export interface InboxSend {
  kind: Kind; title: string; note?: string; body?: string; mono: boolean; paths: string[]; id?: string;
}

/** What the call sent, from its input (and its result, for the id and the stored title). */
export function inboxSendOf(tool: ConvItem, result?: ConvItem): InboxSend {
  const a = parseObj(tool.toolInput) ?? {};
  const r = parseObj(result?.text) ?? {};
  const paths = Array.isArray(a.paths) ? a.paths.filter((p): p is string => typeof p === 'string') : [];
  const text = typeof a.text === 'string' ? a.text : '';
  const url = typeof a.url === 'string' ? a.url : '';
  let kind = (typeof a.kind === 'string' && a.kind in KIND ? a.kind : '') as Kind | '';
  if (!kind) kind = paths.length && paths.every((p) => IMG.test(p)) ? 'images' : paths.length ? 'files' : /^https?:\/\/\S+$/.test(text.trim()) ? 'link' : /^#|\n[-*] /.test(text) ? 'doc' : 'text';
  const base = (p: string) => p.split('/').pop() ?? p;
  let body: string | undefined;
  let mono = false;
  if (kind === 'secret') body = '••••••••••••';
  else if (kind === 'link') body = url || text;
  else if (kind === 'command') { body = (Array.isArray(a.commands) ? a.commands.join('\n') : text); mono = true; }
  else if (kind === 'steps' && Array.isArray(a.steps)) body = a.steps.slice(0, 3).map((s, i) => `${i + 1}. ${(s as { text?: string })?.text ?? ''}`).join('\n') + (a.steps.length > 3 ? `\n+${a.steps.length - 3} more` : '');
  else if (kind === 'code' || kind === 'diff') { body = text; mono = true; }
  else if (kind === 'images' || kind === 'files') body = paths.length > 1 ? `${paths.length} ${kind === 'images' ? 'pictures' : 'files'}: ${paths.map(base).slice(0, 3).join(', ')}` : paths[0] ? base(paths[0]) : undefined;
  else if (kind === 'table') { body = text.split('\n').slice(0, 3).join('\n'); mono = true; }
  else body = text.replace(/^#+\s*/gm, '');
  const title = (typeof r.title === 'string' && r.title) || (typeof a.title === 'string' && a.title.trim()) || (paths[0] ? base(paths[0]) : KIND[kind].label);
  return { kind, title, note: typeof a.note === 'string' && a.note.trim() ? a.note.trim() : undefined, body: body?.trim() || undefined, mono, paths, id: typeof r.id === 'string' ? r.id : undefined };
}

// The Inbox's stored cards, read once per id for the page's life (a card's picture never changes).
const thumbs = new Map<string, Promise<string | null>>();
let sdk: ReturnType<typeof createPluginSdk> | null = null;
function thumbOf(id: string): Promise<string | null> {
  let p = thumbs.get(id);
  if (!p) {
    sdk ??= createPluginSdk('previews');
    const s = sdk;
    p = s.docs.get<{ files?: { fileId: string; mime?: string; name?: string }[] } | null>(`preview:${id}`, null)
      .then((doc) => {
        const f = doc?.files?.find((x) => (x.mime ?? '').startsWith('image/') || IMG.test(x.name ?? ''));
        return f ? `${s.files.url(f.fileId)}?thumb=480` : null;
      })
      .catch(() => null);
    thumbs.set(id, p);
  }
  return p;
}
function useThumb(id: string | undefined, wanted: boolean): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!id || !wanted) return;
    let live = true;
    void thumbOf(id).then((s) => { if (live) setSrc(s); });
    return () => { live = false; };
  }, [id, wanted]);
  return src;
}

export function InboxSentCard({ tool, result }: { tool: ConvItem; result?: ConvItem }) {
  const s = inboxSendOf(tool, result);
  const sending = !result;
  const hasPicture = s.paths.some((p) => IMG.test(p));
  const thumb = useThumb(s.id, hasPicture);
  const K = KIND[s.kind];
  const open = () => useUI.getState().setView(INBOX_VIEW);
  return (
    <button
      type="button"
      data-testid="inbox-sent-card"
      data-kind={s.kind}
      onClick={open}
      aria-label={`Open in Inbox: ${s.title}`}
      style={{ width: '100%', maxWidth: 520, textAlign: 'left', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 0, padding: 0, overflow: 'hidden', borderRadius: 'var(--radius-xl)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', color: 'inherit' }}
    >
      <span style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 12px', borderBottom: '1px solid color-mix(in srgb, var(--color-border) 70%, transparent)', font: `500 ${fontVar(11)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>
        {sending ? <Spinner size={11} /> : <Tray size={13} weight="bold" color="var(--color-accent)" />}
        <span style={{ color: sending ? 'var(--color-text-tertiary)' : 'var(--color-accent)' }}>{sending ? 'Sending to your Inbox' : 'Sent to your Inbox'}</span>
        <span style={{ flex: 1 }} />
        <K.icon size={12} />
        <span>{K.label}</span>
      </span>
      <span style={{ display: 'flex', gap: 12, padding: '10px 12px 12px', alignItems: 'flex-start', minWidth: 0 }}>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ font: `600 ${fontVar(14)} var(--font-sans)`, color: 'var(--color-text-primary)', overflowWrap: 'anywhere' }}>{s.title}</span>
          {s.note && <span style={{ font: `400 ${fontVar(12.5)}/1.45 var(--font-sans)`, color: 'var(--color-text-secondary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{s.note}</span>}
          {s.body && (
            <span style={{ marginTop: 2, padding: s.mono ? '6px 8px' : 0, borderRadius: 'var(--radius-sm)', background: s.mono ? 'var(--color-code-bg, var(--color-pane))' : 'none', font: s.mono ? `400 ${fontVar(11.5)}/1.5 var(--font-mono)` : `400 ${fontVar(12.5)}/1.5 var(--font-sans)`, color: 'var(--color-text-tertiary)', whiteSpace: 'pre-wrap', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word' }}>{s.body}</span>
          )}
          <span style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 5, font: `500 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-accent)' }}>
            Open in Inbox <ArrowSquareOut size={12} weight="bold" />
          </span>
        </span>
        {hasPicture && (
          <span style={{ width: 84, height: 84, flexShrink: 0, borderRadius: 'var(--radius-md)', overflow: 'hidden', border: '1px solid var(--color-border)', background: 'var(--color-pane)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            {thumb ? <img src={thumb} alt="" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} /> : <ImageIcon size={22} color="var(--color-text-tertiary)" />}
          </span>
        )}
      </span>
    </button>
  );
}
