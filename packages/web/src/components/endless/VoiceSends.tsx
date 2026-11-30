import { useEffect, useState, type CSSProperties } from 'react';
import { Image as ImageIcon, LinkSimple, Table, Note, X, type Icon } from '@phosphor-icons/react';
import { WaveformIcon } from '../common/WaveformIcon';
import { fontVar } from '../../lib/fontSize';
import { useUI } from '../../stores/ui';
import { INBOX_VIEW } from '../../lib/profile';
import { dispatchServerEvent, events } from '../../plugins/sdk';

/**
 * What the voice sends (send_to_user, 4.17.0), option C (owner pick 2026-11-30): the item goes to the
 * Inbox only, as an ordinary Inbox item with the Voice tag. During Talk a short pop-up above the voice
 * bar says "Voice sent to your Inbox", with the title and Open. Open goes to the item in the Inbox.
 * The voice says one short line ("I sent it to your Inbox") and never reads a link aloud.
 *
 * The daemon sends a `voice:send` event with the item (voice/hub.ts); the Inbox gets its own
 * `plugin:data` event for the same item.
 */
export type VoiceSendKind = 'url' | 'image' | 'markdown' | 'card';
export interface VoiceSendItem {
  /** The id of the Inbox item. */
  id: string;
  kind: VoiceSendKind;
  title: string;
  url?: string;
  body?: string;
  fields?: { label: string; value: string }[];
  at: number;
}

/** The voice's own color: the same as the Voice tag in the Inbox. */
export const VOICE_TINT = 'var(--color-purple)';
const tint = (pct: number) => `color-mix(in srgb, ${VOICE_TINT} ${pct}%, transparent)`;

const KIND: Record<VoiceSendKind, { icon: Icon; label: string }> = {
  url: { icon: LinkSimple, label: 'Link' },
  image: { icon: ImageIcon, label: 'Image' },
  markdown: { icon: Table, label: 'Table' },
  card: { icon: Note, label: 'Card' },
};
const isKind = (k: unknown): k is VoiceSendKind => typeof k === 'string' && k in KIND;

/** Open the Inbox at one item. The Inbox plugin opens it when it gets `inbox:open` (even before its list has it). */
export function openInboxItem(id: string): void {
  useUI.getState().setView(INBOX_VIEW);
  dispatchServerEvent({ type: 'inbox:open', id } as never);
}

/** The newest send of the voice while Talk is live, and how many came. A send when Talk is not live is not shown. */
export function useVoiceSends(live: boolean): { item: VoiceSendItem | null; count: number; dismiss: () => void } {
  const [item, setItem] = useState<VoiceSendItem | null>(null);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!live) { setItem(null); setCount(0); return; }
    return events.on('voice:send', (e) => {
      const v = (e as { item?: Partial<VoiceSendItem> }).item;
      if (!v || typeof v.id !== 'string' || !v.id || !isKind(v.kind) || typeof v.title !== 'string') return;
      setItem({ ...v, at: typeof v.at === 'number' ? v.at : Date.now() } as VoiceSendItem);
      setCount((n) => n + 1);
    });
  }, [live]);
  return { item, count, dismiss: () => setItem(null) };
}

const roundKey: CSSProperties = { flex: 'none', width: 28, height: 28, padding: 0, border: 'none', borderRadius: '50%', background: 'transparent', color: 'var(--color-text-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' };

/**
 * The pop-up: the kind in the voice's color, "Voice sent to your Inbox", the title, Open and Dismiss.
 * It goes after `holdMs`. It never shows the address or the table: those are in the Inbox.
 */
export function VoiceSendToast({ item, onOpen, onDismiss, holdMs = 7000, mobile = false }: {
  item: VoiceSendItem | null;
  onOpen: (item: VoiceSendItem) => void;
  onDismiss: () => void;
  holdMs?: number;
  mobile?: boolean;
}) {
  useEffect(() => {
    if (!item || !holdMs) return;
    const t = setTimeout(onDismiss, holdMs);
    return () => clearTimeout(t);
    // A new item starts the time again; onDismiss is a new function each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, holdMs]);
  if (!item) return null;
  const K = KIND[item.kind];
  return (
    <div role="status" data-testid="voice-toast" data-kind={item.kind}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, alignSelf: mobile ? 'stretch' : 'center', width: mobile ? 'auto' : 'min(100%, 520px)', boxSizing: 'border-box',
        padding: '7px 6px 7px 8px', borderRadius: 'var(--radius-pill)', border: `1px solid ${tint(40)}`,
        background: `linear-gradient(${tint(10)}, ${tint(10)}), var(--color-elevated)`, boxShadow: '0 6px 20px color-mix(in srgb, var(--color-canvas) 45%, transparent)',
        animation: 'voice-toast-in 200ms ease-out',
      }}>
      <style>{'@keyframes voice-toast-in { from { transform: translateY(8px); opacity: 0 } to { transform: none; opacity: 1 } }'}</style>
      <span data-testid="voice-toast-mark" aria-hidden="true" style={{ position: 'relative', flex: 'none', width: 30, height: 30, borderRadius: '50%', background: tint(18), color: VOICE_TINT, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <K.icon size={15} weight="bold" />
        <span style={{ position: 'absolute', right: -3, bottom: -3, width: 15, height: 15, borderRadius: '50%', background: VOICE_TINT, color: 'var(--color-base)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <WaveformIcon size={9} />
        </span>
      </span>
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <span style={{ font: `600 ${fontVar(11)} var(--font-sans)`, color: VOICE_TINT, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          Voice sent to your Inbox<span style={{ color: 'var(--color-text-tertiary)', fontWeight: 500 }}> · {K.label}</span>
        </span>
        <span style={{ font: `500 ${fontVar(13)} var(--font-sans)`, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>
      </span>
      <button type="button" aria-label={`Open ${item.title} in the Inbox`} onClick={() => onOpen(item)}
        style={{ flex: 'none', height: mobile ? 36 : 30, padding: '0 14px', borderRadius: 'var(--radius-pill)', border: 'none', background: VOICE_TINT, color: 'var(--color-base)', font: `600 ${fontVar(12.5)} var(--font-sans)`, cursor: 'pointer' }}>
        Open
      </button>
      <button type="button" aria-label="Dismiss" title="Dismiss" onClick={onDismiss} style={{ ...roundKey, ...(mobile ? { width: 36, height: 36 } : {}) }}><X size={14} weight="bold" /></button>
    </div>
  );
}

/** The pop-up wired to the live session: the newest send, Open goes to the Inbox item. */
export function VoiceSendNotice({ live, mobile }: { live: boolean; mobile?: boolean }) {
  const { item, dismiss } = useVoiceSends(live);
  return <VoiceSendToast item={item} mobile={mobile} onDismiss={dismiss} onOpen={(it) => { dismiss(); openInboxItem(it.id); }} />;
}
