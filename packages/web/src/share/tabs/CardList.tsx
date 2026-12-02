import { useState } from 'react';
import { Check, Copy } from '@phosphor-icons/react';
import { cleanCard, type Card } from '../protocol';
import { Markdown } from '../../components/Markdown';
import { DataImagesOnly } from '../../lib/imagePolicy';
import { FileViewer, type ViewerFile } from '../../components/viewer/FileViewer';

// A plugin tab's cards, drawn by the page's own renderers (no plugin code runs on the viewer page). Every card is
// checked again (protocol.ts cleanCard): a link is http(s) with no user info, an image is png, jpeg, gif or webp
// inline data. Text is text: nothing a card carries becomes HTML, except Markdown through the transcript's own
// sanitized renderer with data: images only.

function when(at: string): string {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  return same ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="share-icon-btn share-tab-card__copy" aria-label="Copy" title="Copy"
      onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }).catch(() => {}); }}>
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function Mono({ text, copy }: { text: string; copy?: boolean }) {
  return (
    <div className="share-tab-card__mono">
      <pre>{text}</pre>
      {copy && <CopyButton text={text} />}
    </div>
  );
}

/** The inline address of an image card (already checked: png, jpeg, gif or webp data). */
export const imageSrc = (c: Extract<Card, { kind: 'image' }>): string => `data:${c.body.mediaType};base64,${c.body.data}`;

/** The image cards as the lightbox's files (the owner's own FileViewer: zoom, pinch, swipe, copy, download). */
export function viewerFiles(cards: Card[]): ViewerFile[] {
  return cards.flatMap((c) => (c.kind === 'image' ? [{ src: imageSrc(c), name: c.title, mime: c.body.mediaType }] : []));
}

/** The lightbox over a set of images, open at one of them. */
export function Lightbox({ files, index, onClose }: { files: ViewerFile[]; index: number | null; onClose: () => void }) {
  return index === null || !files.length ? null : <FileViewer files={files} index={index} onClose={onClose} />;
}

/** A card's content. An image is a button that opens it large: `image` is its place among its item's images. */
export function Body({ c, image }: { c: Card; image?: { n: number; of: number; open: () => void } }) {
  switch (c.kind) {
    case 'text': return <div className="share-tab-card__text">{c.body}</div>;
    case 'markdown': return <DataImagesOnly.Provider value><div className="share-tab-card__md"><Markdown source={c.body} /></div></DataImagesOnly.Provider>;
    case 'command': return <div className="share-tab-card__stack">{c.body.map((cmd, i) => <Mono key={i} text={cmd} copy />)}</div>;
    case 'code': return <div className="share-tab-card__stack">{c.lang && <span className="share-tab-card__lang">{c.lang}</span>}<Mono text={c.body} copy /></div>;
    case 'link': return <a className="share-tab-card__link" href={c.body} target="_blank" rel="noopener noreferrer">{c.body}</a>;
    case 'steps':
      return (
        <ol className="share-tab-card__steps">
          {c.body.map((s, i) => <li key={i}><span>{s.text}</span>{s.command && <Mono text={s.command} copy />}</li>)}
        </ol>
      );
    case 'table': {
      const [head, ...rows] = c.body;
      return (
        <div className="share-tab-card__table">
          <table>
            {head && <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>}
            <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
    case 'diff':
      return (
        <pre className="share-tab-card__diff">
          {c.body.split('\n').map((line, i) => (
            <span key={i} className={line.startsWith('+') ? 'is-add' : line.startsWith('-') ? 'is-del' : line.startsWith('@@') ? 'is-hunk' : undefined}>{line}{'\n'}</span>
          ))}
        </pre>
      );
    case 'image': {
      const pic = <img className="share-tab-card__img" src={imageSrc(c)} alt={c.title} />;
      return image
        ? <button type="button" className="share-tab-card__imgbtn" aria-label={`Open image ${image.n} of ${image.of}`} title="Open large" onClick={image.open}>{pic}</button>
        : pic;
    }
  }
}

/** The cards, newest first. */
export function CardList({ cards, empty }: { cards: Card[]; empty: string }) {
  const [open, setOpen] = useState<Card | null>(null);
  const clean = cards.map(cleanCard).filter((c): c is Card => c !== null).reverse();
  if (!clean.length) return <div className="share-tab-empty">{empty}</div>;
  return (
    <div className="share-tab-cards">
      <Lightbox files={open ? viewerFiles([open]) : []} index={open ? 0 : null} onClose={() => setOpen(null)} />
      {clean.map((c) => (
        <article key={c.id} className="share-tab-card" data-testid="share-tab-card" data-card={c.id} data-kind={c.kind}>
          <header className="share-tab-card__head">
            <h3 className="share-tab-card__title">{c.title}</h3>
            <time className="share-tab-card__time" dateTime={c.at}>{when(c.at)}</time>
          </header>
          {c.note && <p className="share-tab-card__note">{c.note}</p>}
          <Body c={c} image={{ n: 1, of: 1, open: () => setOpen(c) }} />
        </article>
      ))}
    </div>
  );
}
