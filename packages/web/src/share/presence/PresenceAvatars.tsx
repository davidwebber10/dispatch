import type { Who } from '../protocol';

/** "Ana Lima" → "AL", "ana" → "AN", "" → "?". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join('').toUpperCase();
  return (Array.from(words[0])[0] + Array.from(words[words.length - 1])[0]).toUpperCase();
}

export interface PresenceAvatarsProps {
  people: Who[];
  /** The id of the person looking at the page (marked "you"). */
  selfId?: string;
  /** Circles drawn before "+N" (default 5). */
  max?: number;
}

/** The people on a share as a row of overlapping initial circles in their colours, with the count. */
export function PresenceAvatars({ people, selfId, max = 5 }: PresenceAvatarsProps) {
  const shown = people.slice(0, max);
  const more = people.length - shown.length;
  const label = people.map((p) => (p.id === selfId ? `${p.name} (you)` : p.name)).join(', ');
  return (
    <div className="presence-avatars" role="group" aria-label={`${people.length} ${people.length === 1 ? 'person' : 'people'} here: ${label}`}>
      <div className="presence-avatars__stack">
        {shown.map((p) => (
          <span key={p.id} className="presence-avatar" style={{ background: p.color }} title={p.id === selfId ? `${p.name} (you)` : p.name}>
            {initials(p.name)}
          </span>
        ))}
        {more > 0 && <span className="presence-avatar presence-avatar--more">+{more}</span>}
      </div>
      <span className="presence-avatars__count" aria-hidden="true">{people.length}</span>
    </div>
  );
}
