import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowSquareOut, CaretDown, CaretUp, Image as ImageIcon, LinkSimple, Table, Tray, X, Note, type Icon } from '@phosphor-icons/react';
import { WaveformIcon } from '../common/WaveformIcon';
import { Markdown } from '../Markdown';
import { fontVar } from '../../lib/fontSize';

/**
 * What the voice sent to the owner's screen (send_to_user, 4.17.0). The voice never reads a URL or a
 * table aloud: it says "I sent it to your screen", and the item shows here. Each item is also an
 * Inbox item (source "voice"), so it is still there after the call.
 *
 * Three looks are on trial (design options, 2026-11-30). One is picked; the others go.
 *   A  VoiceSendTray   a tray over the Talk bar. It stays until the owner closes it.
 *   B  VoiceSendStack  a stack of cards at the Talk bar, the newest on top. A tap opens the stack.
 *   C  VoiceSendToast  a short toast during Talk. The item is in the Inbox only.
 */
export type VoiceSendKind = 'url' | 'image' | 'markdown' | 'card';
export interface VoiceSendItem {
  id: string;
  kind: VoiceSendKind;
  title: string;
  /** url: the link. image: the picture. card: where a tap goes (optional). */
  url?: string;
  /** markdown: the text. card: a short body. url: a short description. */
  body?: string;
  /** card: label and value pairs (status, owner, due). */
  fields?: { label: string; value: string }[];
  /** When the voice sent it (ms). */
  at: number;
}

/** The voice's own color: the mark on every item that the voice sent. */
export const VOICE_TINT = 'var(--color-purple)';
const tintBg = (pct: number) => `color-mix(in srgb, ${VOICE_TINT} ${pct}%, transparent)`;

const KIND: Record<VoiceSendKind, { icon: Icon; label: string }> = {
  url: { icon: LinkSimple, label: 'Link' },
  image: { icon: ImageIcon, label: 'Image' },
  markdown: { icon: Table, label: 'Notes' },
  card: { icon: Note, label: 'Card' },
};

/** An http(s) address, or null. Anything else (javascript:, data:, file:) is never opened. */
export function httpUrl(s: string | undefined): URL | null {
  if (!s) return null;
  try { const u = new URL(s.trim()); return u.protocol === 'http:' || u.protocol === 'https:' ? u : null; } catch { return null; }
}

/** The host of a link without "www.", for the small line under the title. */
export function siteOf(s: string | undefined): string {
  const u = httpUrl(s);
  return u ? u.hostname.replace(/^www\./, '') : '';
}

export function openSend(item: VoiceSendItem, onImage?: (item: VoiceSendItem) => void): void {
  if (item.kind === 'image' && onImage) { onImage(item); return; }
  const u = httpUrl(item.url);
  if (u) window.open(u.href, '_blank', 'noopener,noreferrer');
}

export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** The voice mark: the waveform in the voice's color, and "From voice". */
export function VoiceMark({ small = false, label = 'From voice' }: { small?: boolean; label?: string }) {
  return (
    <span data-testid="voice-mark" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: small ? '1px 6px' : '2px 8px', borderRadius: 'var(--radius-pill)', background: tintBg(14), color: VOICE_TINT, font: `600 ${fontVar(small ? 10.5 : 11)} var(--font-sans)`, whiteSpace: 'nowrap', flex: 'none' }}>
      <WaveformIcon size={small ? 11 : 12} />
      {label}
    </span>
  );
}

const clamp = (lines: number): CSSProperties => ({ display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden' });

/** The body of one item, in its kind's look. */
function SendBody({ item, compact }: { item: VoiceSendItem; compact: boolean }) {
  if (item.kind === 'image' && httpUrl(item.url)) {
    return <img src={item.url} alt={item.title} decoding="async" style={{ display: 'block', width: '100%', height: compact ? 96 : 150, objectFit: 'cover', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)', background: 'var(--color-pane)' }} />;
  }
  if (item.kind === 'markdown' && item.body) {
    return (
      <div className="voice-send-md" style={{ maxHeight: compact ? 120 : 220, overflow: 'hidden', fontSize: fontVar(12.5), maskImage: 'linear-gradient(to bottom, black 80%, transparent)' }}>
        <Markdown source={item.body} />
      </div>
    );
  }
  if (item.kind === 'card') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {item.body && <span style={{ font: `400 ${fontVar(12.5)}/1.45 var(--font-sans)`, color: 'var(--color-text-secondary)', ...clamp(compact ? 2 : 3) }}>{item.body}</span>}
        {!!item.fields?.length && (
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {item.fields.slice(0, compact ? 3 : 6).map((f) => (
              <span key={f.label} style={{ display: 'inline-flex', gap: 4, padding: '2px 8px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--color-border)', font: `400 ${fontVar(11.5)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>
                {f.label}<span style={{ color: 'var(--color-text-primary)', fontWeight: 500 }}>{f.value}</span>
              </span>
            ))}
          </span>
        )}
      </div>
    );
  }
  // A link: the site and a short line. The full address is in the title of the element, never spoken.
  return (
    <span style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      {item.body && <span style={{ font: `400 ${fontVar(12.5)}/1.45 var(--font-sans)`, color: 'var(--color-text-secondary)', ...clamp(2) }}>{item.body}</span>}
      <span title={item.url} style={{ font: `500 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-accent)', display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{siteOf(item.url)}</span>
        <ArrowSquareOut size={12} weight="bold" style={{ flex: 'none' }} />
      </span>
    </span>
  );
}

/** One item that the voice sent: the mark, the kind, the title, the body. A tap opens the link or the image. */
export function VoiceSendCard({ item, compact = false, onImage, now, style, extra }: {
  item: VoiceSendItem; compact?: boolean; onImage?: (item: VoiceSendItem) => void; now?: number; style?: CSSProperties; extra?: ReactNode;
}) {
  const K = KIND[item.kind];
  const opens = item.kind === 'image' || !!httpUrl(item.url);
  return (
    <div role={opens ? 'button' : undefined} tabIndex={opens ? 0 : undefined} data-testid="voice-send" data-kind={item.kind}
      aria-label={opens ? `Open: ${item.title}` : undefined}
      onClick={opens ? () => openSend(item, onImage) : undefined}
      onKeyDown={opens ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSend(item, onImage); } } : undefined}
      style={{
        display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, padding: compact ? 10 : 12, textAlign: 'left', cursor: opens ? 'pointer' : 'default',
        borderRadius: 'var(--radius-lg)', border: '1px solid var(--color-border)', borderLeft: `3px solid ${VOICE_TINT}`, background: 'var(--color-elevated)', color: 'inherit',
        ...style,
      }}>
      <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <VoiceMark small />
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, font: `500 ${fontVar(11)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>
          <K.icon size={12} />{K.label}
        </span>
        <span style={{ flex: 1 }} />
        <span style={{ font: `400 ${fontVar(11)} var(--font-sans)`, color: 'var(--color-text-tertiary)', whiteSpace: 'nowrap' }}>{ago(item.at, now)}</span>
        {extra}
      </span>
      <span style={{ font: `600 ${fontVar(compact ? 13.5 : 14)}/1.35 var(--font-sans)`, color: 'var(--color-text-primary)', overflowWrap: 'anywhere', ...clamp(2) }}>{item.title}</span>
      <SendBody item={item} compact={compact} />
    </div>
  );
}

const iconBtn: CSSProperties = { flex: 'none', width: 28, height: 28, padding: 0, border: 'none', borderRadius: '50%', background: 'transparent', color: 'var(--color-text-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' };

/**
 * A: the tray. It slides up over the Talk bar when the first item comes and stays until the owner
 * closes it. The newest item is first. On a phone it is a sheet of up to half the screen; it can fold
 * to its header line.
 */
export function VoiceSendTray({ items, mobile = false, onClose, onImage, now }: {
  items: VoiceSendItem[]; mobile?: boolean; onClose: () => void; onImage?: (item: VoiceSendItem) => void; now?: number;
}) {
  const [folded, setFolded] = useState(false);
  if (!items.length) return null;
  const list = [...items].sort((a, b) => b.at - a.at);
  return (
    <section data-testid="voice-tray" aria-label="Sent by voice"
      style={{
        display: 'flex', flexDirection: 'column', minWidth: 0, borderRadius: 'var(--radius-xl)', border: `1px solid ${tintBg(40)}`,
        background: `linear-gradient(${tintBg(6)}, ${tintBg(6)}), var(--color-base)`, boxShadow: '0 -8px 28px rgba(0,0,0,0.18)',
        animation: 'voice-tray-in 220ms ease-out',
      }}>
      <style>{'@keyframes voice-tray-in { from { transform: translateY(16px); opacity: 0 } to { transform: none; opacity: 1 } }'}</style>
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 8px 8px 12px' }}>
        <VoiceMark label="Sent by voice" />
        <span style={{ font: `500 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>{items.length} {items.length === 1 ? 'item' : 'items'} · also in Inbox</span>
        <span style={{ flex: 1 }} />
        <button type="button" aria-label={folded ? 'Open the tray' : 'Fold the tray'} onClick={() => setFolded(!folded)} style={iconBtn}>
          {folded ? <CaretUp size={15} weight="bold" /> : <CaretDown size={15} weight="bold" />}
        </button>
        <button type="button" aria-label="Close the tray" onClick={onClose} style={iconBtn}><X size={15} weight="bold" /></button>
      </header>
      {!folded && (
        <div style={{
          display: mobile ? 'flex' : 'grid', flexDirection: 'column', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 8,
          padding: '0 8px 8px', maxHeight: mobile ? '46vh' : 300, overflowY: 'auto',
        }}>
          {list.map((it) => <VoiceSendCard key={it.id} item={it} compact onImage={onImage} now={now} />)}
        </div>
      )}
    </section>
  );
}

/**
 * B: the stack. The newest card lies on top, and up to two older cards show as edges behind it. A
 * tap on the count opens the stack into a list; a tap on the card opens the item. A new item comes in
 * on top. The stack sits right above the Talk bar.
 */
export function VoiceSendStack({ items, mobile = false, onImage, onDismiss, now }: {
  items: VoiceSendItem[]; mobile?: boolean; onImage?: (item: VoiceSendItem) => void; onDismiss?: (id: string) => void; now?: number;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const list = [...items].sort((a, b) => b.at - a.at);
  const behind = Math.min(2, list.length - 1);
  const dismiss = (id: string) => (
    <button type="button" aria-label="Dismiss" onClick={(e) => { e.stopPropagation(); onDismiss?.(id); }} style={{ ...iconBtn, width: 22, height: 22 }}><X size={12} weight="bold" /></button>
  );
  return (
    <section data-testid="voice-stack" aria-label="Sent by voice" style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, alignSelf: mobile ? 'stretch' : 'flex-end', width: mobile ? 'auto' : 360 }}>
      {open ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: mobile ? '50vh' : 420, overflowY: 'auto', padding: 2 }}>
          {list.map((it) => <VoiceSendCard key={it.id} item={it} compact onImage={onImage} now={now} extra={dismiss(it.id)} style={{ boxShadow: '0 4px 14px rgba(0,0,0,0.12)' }} />)}
        </div>
      ) : (
        <div style={{ position: 'relative', paddingTop: behind * 7 }}>
          {Array.from({ length: behind }, (_, i) => (
            <div key={i} aria-hidden="true" style={{ position: 'absolute', left: 10 * (behind - i), right: 10 * (behind - i), top: i * 7, height: 40, borderRadius: 'var(--radius-lg)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', opacity: 0.55 + 0.2 * i }} />
          ))}
          <VoiceSendCard item={list[0]} compact onImage={onImage} now={now} extra={dismiss(list[0].id)}
            style={{ position: 'relative', boxShadow: '0 8px 24px rgba(0,0,0,0.18)', animation: 'voice-card-in 240ms ease-out' }} />
          <style>{'@keyframes voice-card-in { from { transform: translateY(10px) scale(0.98); opacity: 0 } to { transform: none; opacity: 1 } }'}</style>
        </div>
      )}
      {list.length > 1 && (
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
          style={{ alignSelf: 'center', display: 'inline-flex', alignItems: 'center', gap: 5, height: 26, padding: '0 10px', borderRadius: 'var(--radius-pill)', border: `1px solid ${tintBg(40)}`, background: tintBg(10), color: VOICE_TINT, font: `600 ${fontVar(11.5)} var(--font-sans)`, cursor: 'pointer' }}>
          {open ? <CaretDown size={12} weight="bold" /> : <CaretUp size={12} weight="bold" />}
          {open ? 'Stack' : `${list.length} sent · show all`}
        </button>
      )}
    </section>
  );
}

/**
 * C: the toast. During Talk, each new item shows for a few seconds as one line: the mark, the title
 * and "Open". The item itself is only in the Inbox, with the voice tag.
 */
export function VoiceSendToast({ item, onOpenInbox, onImage, holdMs = 6000, mobile = false }: {
  item: VoiceSendItem | null; onOpenInbox: () => void; onImage?: (item: VoiceSendItem) => void; holdMs?: number; mobile?: boolean;
}) {
  const [shown, setShown] = useState(item);
  useEffect(() => {
    setShown(item);
    if (!item || !holdMs) return;
    const t = setTimeout(() => setShown(null), holdMs);
    return () => clearTimeout(t);
  }, [item, holdMs]);
  if (!shown) return null;
  const K = KIND[shown.kind];
  return (
    <div role="status" data-testid="voice-toast"
      style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, alignSelf: mobile ? 'stretch' : 'center', maxWidth: 520, padding: '8px 8px 8px 12px', borderRadius: 'var(--radius-pill)', border: `1px solid ${tintBg(40)}`, background: `linear-gradient(${tintBg(10)}, ${tintBg(10)}), var(--color-elevated)`, boxShadow: '0 6px 20px rgba(0,0,0,0.18)', animation: 'voice-tray-in 200ms ease-out' }}>
      <span style={{ flex: 'none', width: 26, height: 26, borderRadius: '50%', background: tintBg(18), color: VOICE_TINT, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><K.icon size={14} weight="bold" /></span>
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <span style={{ font: `600 ${fontVar(11)} var(--font-sans)`, color: VOICE_TINT }}>Voice sent to your Inbox</span>
        <span style={{ font: `500 ${fontVar(13)} var(--font-sans)`, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{shown.title}</span>
      </span>
      {(shown.kind === 'image' || httpUrl(shown.url)) && (
        <button type="button" onClick={() => openSend(shown, onImage)} style={{ flex: 'none', height: 30, padding: '0 12px', borderRadius: 'var(--radius-pill)', border: 'none', background: VOICE_TINT, color: 'var(--color-base)', font: `600 ${fontVar(12.5)} var(--font-sans)`, cursor: 'pointer' }}>Open</button>
      )}
      <button type="button" aria-label="Open the Inbox" title="Open the Inbox" onClick={onOpenInbox} style={iconBtn}><Tray size={16} /></button>
    </div>
  );
}
