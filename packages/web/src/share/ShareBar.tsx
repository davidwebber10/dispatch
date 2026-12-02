import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import type { ShareMode, Who } from './protocol';
import './shareBar.css';

/** One person's live draft. `at`: when it last changed (ms). */
export interface ShareBarDraft { who: Who; text: string; at: number }

export interface ShareBarProps {
  /** Everyone on the share: the owner and every viewer, in their pointer colours. */
  people: Who[];
  /** Live drafts; a draft shows inside its person's entry. */
  drafts: ShareBarDraft[];
  hostOnline: boolean;
  mode: ShareMode;
  /** The person looking at the page (marked "You"). */
  selfId?: string;
  /** Extra controls at the right end (the owner UI puts its own buttons here). */
  trailing?: ReactNode;
  /** A draft with no change for this long is hidden (default 5 s). */
  draftTtlMs?: number;
}

export const DRAFT_TTL_MS = 5000;

/** "Ana Lima" → "AL", "ana" → "AN", "" → "?". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join('').toUpperCase();
  return (Array.from(words[0])[0] + Array.from(words[words.length - 1])[0]).toUpperCase();
}

/** One line of a draft: the newest words stay visible; the start fades only when the line is cut. */
function DraftLine({ text }: { text: string }) {
  const clip = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = clip.current;
    if (el) setCut(el.scrollWidth > el.clientWidth + 1);
  }, [text]);
  return (
    <span ref={clip} className={`share-bar__draft-clip${cut ? '' : ' share-bar__draft-clip--short'}`}>
      <span className="share-bar__draft-text">{text}</span>
    </span>
  );
}

/**
 * The share bar: who is here (initial circles in each person's pointer colour, with the name; the
 * viewer's own entry says "You"), the Live / Offline dot and the mode tag. A person who is typing
 * shows their draft on their entry: one muted line with a blinking caret, faded at the end; it goes
 * after 5 s with no change or on an empty text. Props only: the owner's Dispatch UI uses it too.
 */
export function ShareBar({ people, drafts, hostOnline, mode, selfId, trailing, draftTtlMs = DRAFT_TTL_MS }: ShareBarProps) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const anyDraft = drafts.length > 0;
  useEffect(() => {
    if (!anyDraft) return;
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [anyDraft]);

  const now = Date.now();
  const draftOf = new Map<string, string>();
  for (const d of drafts) if (d.text.trim() && now - d.at <= draftTtlMs) draftOf.set(d.who.id, d.text);

  return (
    <section className="share-bar" aria-label="People on this share">
      <ul className="share-bar__people">
        {people.map((p) => {
          const draft = draftOf.get(p.id);
          const self = p.id === selfId;
          return (
            <li key={p.id} className={`share-bar__person${draft ? ' share-bar__person--typing' : ''}`} data-person={p.id}>
              <span className="share-bar__avatar" style={{ background: p.color }} aria-hidden="true">{initials(p.name)}</span>
              <span className="share-bar__name">{p.name}{self && <span className="share-bar__you">You</span>}</span>
              {draft && (
                <span className="share-bar__draft" aria-label={`${p.name} is typing: ${draft}`}>
                  <DraftLine text={draft.replace(/\s+/g, ' ').slice(-240)} />
                  <span className="share-bar__caret" aria-hidden="true" />
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <div className="share-bar__end">
        <span className={`share-bar__status${hostOnline ? ' share-bar__status--live' : ''}`}>
          <span className="share-bar__dot" aria-hidden="true" />
          {hostOnline ? 'Live' : 'Offline'}
        </span>
        <span className="share-bar__mode">{mode === 'interact' ? 'Interact' : 'View only'}</span>
        {trailing}
      </div>
    </section>
  );
}
