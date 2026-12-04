import { useState } from 'react';
import { ArrowSquareOut, Code, FileText, GitDiff, Image, Link, ListNumbers, Paperclip, Table, Terminal, TextT, type Icon } from '@phosphor-icons/react';
import { cleanCard, type Card } from '../protocol';
import { Body, CopyButton, Lightbox, imageSrc, viewerFiles } from './CardList';

// The viewer's Inbox (owner, 2026-12-02: "inbox should look like inbox in Dispatch same layout please compacted").
// The same layout as Dispatch's own Inbox list (packages/plugins/previews/web.js ItemList, Rows view): items by
// day, in one framed list; each row a kind tile, a one-line title, a second line and the time, with the row's
// quick action on the right; a tap opens the row to its content, a second tap closes it. That list is the
// plugin's own runtime bundle (it reads the daemon), so this file draws the same layout from the share's cards.
// Compacted for a side column: 26 px tiles, 44 px rows, the note on the second line.

/** The kinds as Dispatch's Inbox names and colours them (previews/web.js KIND). */
type InboxKind = 'command' | 'link' | 'code' | 'steps' | 'diff' | 'table' | 'doc' | 'text' | 'images' | 'files';
const KIND: Record<InboxKind, { label: string; icon: Icon; color: string }> = {
  command: { label: 'Command', icon: Terminal, color: 'var(--color-green)' },
  link: { label: 'Link', icon: Link, color: 'var(--color-blue)' },
  code: { label: 'Code', icon: Code, color: 'var(--color-purple)' },
  steps: { label: 'Steps', icon: ListNumbers, color: 'var(--color-cyan)' },
  diff: { label: 'Diff', icon: GitDiff, color: 'var(--color-pink)' },
  table: { label: 'Table', icon: Table, color: 'var(--color-yellow)' },
  doc: { label: 'Doc', icon: FileText, color: 'var(--color-text-emphasis)' },
  text: { label: 'Text', icon: TextT, color: 'var(--color-text-secondary)' },
  images: { label: 'Images', icon: Image, color: 'var(--color-status-coral)' },
  files: { label: 'Files', icon: Paperclip, color: 'var(--color-text-tertiary)' },
};

/** One Inbox item: the daemon sends an item with several pictures as one card per picture (`<id>:0`, `<id>:1`, `<id>:files`). */
export interface InboxItem { id: string; title: string; at: string; note?: string; cards: Card[] }

const baseId = (id: string): string => id.replace(/:(?:\d+|files)$/, '');

/** The cards as items, newest first. */
export function inboxItems(cards: Card[]): InboxItem[] {
  const items: InboxItem[] = [];
  for (const c of cards.map(cleanCard).filter((x): x is Card => x !== null)) {
    const id = baseId(c.id);
    const last = items[items.length - 1];
    if (last && last.id === id && last.title === c.title) { last.cards.push(c); if (!last.note && c.note) last.note = c.note; continue; }
    items.push({ id, title: c.title, at: c.at, ...(c.note ? { note: c.note } : {}), cards: [c] });
  }
  return items.reverse();
}

function kindOf(item: InboxItem): InboxKind {
  if (item.cards.some((c) => c.kind === 'image')) return 'images';
  const c = item.cards[0];
  switch (c.kind) {
    case 'markdown': return 'doc';
    case 'text': return /^(A file|\d+ files) on the owner's Mac/.test(c.body) ? 'files' : 'text';
    case 'image': return 'images';
    default: return c.kind;
  }
}

const valid = (t: number) => Number.isFinite(t);
const dayOf = (iso: string) => { const t = Date.parse(iso); return valid(t) ? new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : ''; };
const clockOf = (iso: string) => { const t = Date.parse(iso); return valid(t) ? new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''; };

function KindTile({ kind }: { kind: InboxKind }) {
  const k = KIND[kind];
  const I = k.icon;
  return (
    <span className="share-inbox__tile" data-inbox-kind={kind} title={k.label} style={{ color: k.color, background: `color-mix(in srgb, ${k.color} 15%, transparent)` }}>
      <I size={14} weight="bold" aria-label={k.label} />
    </span>
  );
}

/** The row's one-tap action, as in Dispatch's Rows view: the first picture, the link, or Copy. */
function QuickAction({ item, kind, onImage }: { item: InboxItem; kind: InboxKind; onImage: (i: number) => void }) {
  const images = item.cards.filter((c): c is Extract<Card, { kind: 'image' }> => c.kind === 'image');
  if (images.length) {
    return (
      <button type="button" className="share-inbox__thumb" onClick={() => onImage(0)}
        aria-label={images.length > 1 ? `Open ${images.length} images` : `Open ${item.title}`}>
        <img src={imageSrc(images[0])} alt="" />
        {images.length > 1 && <span className="share-inbox__thumb-count" aria-hidden>{images.length}</span>}
      </button>
    );
  }
  const c = item.cards[0];
  if (kind === 'link' && c.kind === 'link') {
    return <a className="share-icon-btn share-inbox__act" href={c.body} target="_blank" rel="noopener noreferrer" aria-label="Open link" title="Open link"><ArrowSquareOut size={15} /></a>;
  }
  const copy = c.kind === 'command' ? c.body.join('\n') : c.kind === 'code' ? c.body : null;
  return copy ? <span className="share-inbox__act"><CopyButton text={copy} /></span> : null;
}

function Row({ item, open, onToggle, first }: { item: InboxItem; open: boolean; onToggle: () => void; first: boolean }) {
  const kind = kindOf(item);
  const [viewing, setViewing] = useState<number | null>(null);
  const files = viewerFiles(item.cards);
  let n = 0;
  return (
    <div className={`share-inbox__row${open ? ' share-inbox__row--open' : ''}${first ? ' share-inbox__row--first' : ''}`}
      data-testid="inbox-row" data-item={item.id} data-kind={kind} data-open={open ? 'true' : undefined}>
      <div className="share-inbox__line">
        <button type="button" className="share-inbox__head" aria-expanded={open} onClick={onToggle}>
          <KindTile kind={kind} />
          <span className="share-inbox__text">
            <span className="share-inbox__title">{item.title}</span>
            <span className="share-inbox__sub">{item.note ?? KIND[kind].label}</span>
          </span>
          <time className="share-inbox__time" dateTime={item.at}>{clockOf(item.at)}</time>
        </button>
        {!open && <QuickAction item={item} kind={kind} onImage={setViewing} />}
      </div>
      {open && (
        <div className="share-inbox__body">
          {item.note && <p className="share-tab-card__note">{item.note}</p>}
          {item.cards.map((c) => {
            if (c.kind !== 'image') return <Body key={c.id} c={c} />;
            const at = n++;
            return <Body key={c.id} c={c} image={{ n: at + 1, of: files.length, open: () => setViewing(at) }} />;
          })}
        </div>
      )}
      <Lightbox files={files} index={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

/** The Inbox tab's items, the same rows as Dispatch's Inbox, compacted. */
export function InboxRows({ cards, empty }: { cards: Card[]; empty: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const items = inboxItems(cards);
  if (!items.length) return <div className="share-tab-empty">{empty}</div>;
  const groups: { day: string; items: InboxItem[] }[] = [];
  for (const it of items) { const day = dayOf(it.at); const g = groups[groups.length - 1]; if (g && g.day === day) g.items.push(it); else groups.push({ day, items: [it] }); }
  return (
    <div className="share-inbox" data-testid="inbox-list">
      {groups.map((g) => (
        <section key={g.day} className="share-inbox__day">
          <h2 className="share-inbox__day-title">{g.day}</h2>
          <div className="share-inbox__frame">
            {g.items.map((it, i) => (
              <Row key={it.id} item={it} first={i === 0} open={openId === it.id} onToggle={() => setOpenId((cur) => (cur === it.id ? null : it.id))} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
