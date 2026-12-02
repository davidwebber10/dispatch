import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import type { ShareMode, Who } from './protocol';
import { initials } from './PersonBubble';
import { SharePeople, type PersonView } from '../components/share/SharePeople';
import { useRoster } from '../components/share/peopleActivity';
import { useIsMobile } from '../hooks/useIsMobile';
import './shareBar.css';

export { initials };

/** One person's live draft. `at`: when it last changed (ms). */
export interface ShareBarDraft { who: Who; text: string; at: number }

export interface ShareBarProps {
  /** Everyone on the share: the owner and every viewer, in their pointer colours. */
  people: Who[];
  /** Live drafts; a person with a fresh draft has three dots over their circle. */
  drafts: ShareBarDraft[];
  hostOnline: boolean;
  /** This page's link. Every viewer in this room is on the same link. */
  mode: ShareMode;
  /** The person looking at the page (their circle and panel say "You"). */
  selfId?: string;
  /** Extra controls at the right end. */
  trailing?: ReactNode;
  /** A draft with no change for this long has no dots (default 5 s). The panel keeps its last text. */
  draftTtlMs?: number;
}

export const DRAFT_TTL_MS = 5000;
/** The phone layout of the viewer page starts at this width (share.css, shareBar.css). */
const PHONE_MAX = 600;

/**
 * The viewer page's share bar (owner request 2026-12-02: the same people bar as the owner's page). At the left
 * the Live / Offline dot and the link tag; at the right the people as circles (the owner's SharePeople): the
 * owner first, then the other viewers in join order, the reader last as "You". Three dots over a person who is
 * typing. A click on a circle opens their panel: their live text, their activity and their link.
 *
 * Activity: the room sends viewers no activity frames (only the owner gets them), so this page says what it
 * knows. A viewer in the room's list is "Viewing now"; one who left stays, dimmed, with "Left 4 min ago" (from
 * when this page saw them go). The owner is "Online" while their Mac is connected, else "Offline".
 */
export function ShareBar({ people, drafts, hostOnline, mode, selfId, trailing, draftTtlMs = DRAFT_TTL_MS }: ShareBarProps) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const anyDraft = drafts.length > 0;
  useEffect(() => {
    if (!anyDraft) return;
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [anyDraft]);
  const phone = useIsMobile(PHONE_MAX);

  // A draft that is gone from the list was sent or cleared (a stale one stays in the list): its panel closes.
  const [clearSignal, setClearSignal] = useState<{ id: string; n: number } | undefined>(undefined);
  const prevIds = useRef<Set<string>>(new Set());
  const ids = drafts.filter((d) => d.text).map((d) => d.who.id);
  const idsKey = ids.join(',');
  useEffect(() => {
    const now = new Set(ids);
    for (const id of prevIds.current) if (!now.has(id)) setClearSignal((c) => ({ id, n: (c?.n ?? 0) + 1 }));
    prevIds.current = now;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  const now = Date.now();
  const draftOf = new Map<string, string>();
  for (const d of drafts) if (d.text.trim() && now - d.at <= draftTtlMs) draftOf.set(d.who.id, d.text);

  // Row order: the owner, the other viewers in join order, me last (as the owner's page puts You last).
  const ordered = [
    ...people.filter((p) => p.id === 'owner'),
    ...people.filter((p) => p.id !== 'owner' && p.id !== selfId),
    ...people.filter((p) => p.id !== 'owner' && p.id === selfId),
  ];
  const roster = useRoster(ordered.map((p) => ({ id: p.id, name: p.name, color: p.color, mode: p.id === 'owner' ? null : mode })), '');
  const rank = (id: string) => (id === 'owner' ? 0 : id === selfId ? 2 : 1);
  const view: PersonView[] = roster
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.id) - rank(b.r.id) || a.i - b.i)
    .map(({ r }) => {
      const here = r.leftAt === null;
      if (r.id === 'owner') {
        return {
          id: r.id, name: r.name, color: r.color, mode: null, leftAt: null, lastActiveAt: r.seenAt,
          draft: draftOf.get(r.id) ?? null, visible: hostOnline, status: hostOnline ? 'Online' : 'Offline', note: 'Owner of this thread.',
        };
      }
      return {
        id: r.id, name: r.name, color: r.color, mode: r.mode, leftAt: r.leftAt, lastActiveAt: r.seenAt,
        draft: here && r.id !== selfId ? draftOf.get(r.id) ?? null : null,
        // In the room's list = viewing now (the room sends viewers no activity frames).
        visible: here,
        self: r.id === selfId,
        note: r.mode === 'interact' ? 'Interact link: can send messages.' : 'View only link: cannot send messages.',
      };
    });

  return (
    <section className="share-bar" aria-label="People on this share">
      <span className={`share-bar__status${hostOnline ? ' share-bar__status--live' : ''}`}>
        <span className="share-bar__dot" aria-hidden="true" />
        {hostOnline ? 'Live' : 'Offline'}
      </span>
      <span className="share-bar__mode">{mode === 'interact' ? 'Interact' : 'View only'}</span>
      <SharePeople people={view} me={false} sheet={phone} clearSignal={clearSignal} />
      {trailing && <div className="share-bar__end">{trailing}</div>}
    </section>
  );
}
