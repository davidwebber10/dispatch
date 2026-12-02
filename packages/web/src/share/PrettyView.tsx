import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CaretRight, CheckCircle, CircleNotch, Wrench, XCircle } from '@phosphor-icons/react';
import type { ConvItem } from '../api/types';
import { renderMarkdown } from '../lib/markdown';
import { sanitize } from '../lib/sanitizeMarkdown';
import { loadLanguage } from '../lib/highlight';
import { foldItems, type ViewItem } from './items';
import { PersonBubble } from './PersonBubble';

/**
 * Who wrote a human message: `viewerName` is set for a viewer's message, null for the owner's own.
 * Return null when the reader wrote it (the normal user bubble), else the sender's name and colour.
 */
export type SenderOf = (viewerName: string | null) => { name: string; color: string } | null;
const READER_WROTE_ALL: SenderOf = () => null;

/** One line that says what a tool call does ("npm test", "src/app.ts", "fix the build"). */
export function toolSummary(name: string | undefined, input: string | undefined): string {
  let o: Record<string, unknown> | null = null;
  try { const v = JSON.parse(input ?? ''); o = v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { o = null; }
  if (!o) return '';
  const str = (k: string) => (typeof o![k] === 'string' ? (o![k] as string) : '');
  const pick = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'notebook_path', 'skill']
    .map(str).find(Boolean) ?? Object.values(o).find((v): v is string => typeof v === 'string') ?? '';
  const line = pick.split('\n')[0].trim();
  return name === 'Grep' && str('path') ? `${line} in ${str('path')}` : line;
}

/** A `data:image/…` URL; the only image source the viewer shows (item content is untrusted). */
export const isDataImage = (src: string | undefined): src is string => typeof src === 'string' && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src);

/**
 * Sanitized Markdown (the app's chokepoint, lib/sanitizeMarkdown.ts), then every <img> whose source is
 * not a data: image is replaced by its alt text, on inert markup: a remote image is never requested.
 */
export function safeMarkdownHtml(text: string, missing?: (lang: string) => void): string {
  const html = sanitize(renderMarkdown(text, missing));
  if (!html.includes('<img')) return html;
  const box = document.createElement('template');
  box.innerHTML = html;
  for (const img of box.content.querySelectorAll('img')) {
    if (isDataImage(img.getAttribute('src') ?? undefined)) continue;
    img.replaceWith(document.createTextNode(img.getAttribute('alt') || '[image]'));
  }
  return box.innerHTML;
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  const [, setTick] = useState(0);
  const missing: string[] = [];
  const html = safeMarkdownHtml(text, (lang) => { missing.push(lang); });
  useEffect(() => {
    if (!missing.length) return;
    let live = true;
    void Promise.all(missing.map((l) => loadLanguage(l))).then(() => { if (live) setTick((n) => n + 1); });
    return () => { live = false; };
  });
  return <div className="md-view share-md" dangerouslySetInnerHTML={{ __html: html }} />;
});

function clip(text: string | undefined, max = 6000): string {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

function ToolRow({ item, result }: { item: ConvItem; result?: ConvItem }) {
  const [open, setOpen] = useState(false);
  const summary = toolSummary(item.toolName, item.toolInput);
  const state = !result ? 'running' : result.isError ? 'error' : 'ok';
  return (
    <div className="share-tool">
      <button type="button" className="share-tool__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <CaretRight size={12} weight="bold" className="share-tool__caret" />
        <Wrench size={14} className="share-tool__icon" />
        <span className="share-tool__name">{item.toolName ?? 'Tool'}</span>
        {summary && <span className="share-tool__summary">{summary}</span>}
        <span className="share-tool__state" aria-label={state === 'running' ? 'Running' : state === 'error' ? 'Failed' : 'Done'}>
          {state === 'running' ? <CircleNotch size={13} className="share-spin" /> : state === 'error' ? <XCircle size={14} weight="fill" className="share-tool__err" /> : <CheckCircle size={14} weight="fill" className="share-tool__ok" />}
        </span>
      </button>
      {open && (
        <div className="share-tool__body">
          <div className="share-tool__label">Input</div>
          <pre className="share-pre">{clip(item.toolInput)}</pre>
          {result && (<>
            <div className="share-tool__label">{result.isError ? 'Error' : 'Result'}</div>
            <pre className="share-pre">{clip(result.text) || '(no output)'}</pre>
          </>)}
        </div>
      )}
    </div>
  );
}

function Row({ it, results, senderOf }: { it: ViewItem; results: Map<string, ConvItem>; senderOf: SenderOf }): ReactNode {
  switch (it.kind) {
    case 'user': {
      const from = senderOf(it.viewerName ?? null);
      return <PersonBubble text={it.text ?? ''} from={from} own={!from} />;
    }
    case 'assistant':
      return <div className="share-assistant"><Markdown text={it.text ?? ''} /></div>;
    case 'tool':
      return <ToolRow item={it} result={it.toolId ? results.get(it.toolId) : undefined} />;
    case 'image':
      return isDataImage(it.imageUrl)
        ? <div className={it.imageFromUser ? 'share-user' : 'share-assistant'}><img className="share-image" src={it.imageUrl} alt={it.imageAlt ?? 'Image'} /></div>
        : <div className="share-assistant"><span className="chat-image-note">{it.imageNote ?? 'Image not shown'}</span></div>;
    case 'notice':
      return <div className="share-notice">{it.text}</div>;
    case 'system':
      return it.systemKind === 'model' ? <div className="share-notice">Model changed to {it.text}</div> : null;
    case 'result':
      return <div className="share-notice share-notice--error">{it.text ?? 'The turn ended with an error.'}</div>;
    default:
      return null;
  }
}

export interface PrettyViewProps {
  items: unknown[];
  busy: boolean;
  /** Called with the scrolling element (the presence container). */
  onContainer?: (el: HTMLDivElement | null) => void;
  /** Drawn inside the scrolling element, after the items (the presence layer). */
  overlay?: ReactNode;
  footer?: ReactNode;
  /** Who wrote each human message (default: the reader wrote them all). */
  senderOf?: SenderOf;
}

/** The read-only conversation. Each journal item is one `data-share-item` block (the presence anchor). */
export function PrettyView({ items, busy, onContainer, overlay, footer, senderOf = READER_WROTE_ALL }: PrettyViewProps) {
  const { groups, results } = useMemo(() => foldItems(items), [items]);
  const scroller = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  return (
    <div
      className="share-scroll"
      ref={(el) => { scroller.current = el; onContainer?.(el); }}
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      role="log"
      aria-label="Shared thread"
    >
      <div className="share-column">
        {groups.length === 0 && !busy && <div className="share-empty">No messages yet.</div>}
        {groups.map((g) => (
          <div key={g.id} className="share-item" data-share-item={g.id}>
            {g.rows.map((r, i) => <Row key={i} it={r} results={results} senderOf={senderOf} />)}
          </div>
        ))}
        {busy && <div className="share-working"><span className="share-shimmer">Working…</span></div>}
        {footer}
      </div>
      {overlay}
    </div>
  );
}
