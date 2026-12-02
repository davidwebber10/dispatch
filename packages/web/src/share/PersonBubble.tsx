import './personBubble.css';

/** "Ana Lima" → "AL", "ana" → "AN", "" → "?". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return Array.from(words[0]).slice(0, 2).join('').toUpperCase();
  return (Array.from(words[0])[0] + Array.from(words[words.length - 1])[0]).toUpperCase();
}

export interface PersonBubbleProps {
  /** Plain text: never Markdown, never HTML. */
  text: string;
  /** Who wrote it. Leave out (or set `own`) for the reader's own message. */
  from?: { name: string; color: string } | null;
  /** The reader's own message: the normal Dispatch user bubble, with no name. */
  own?: boolean;
}

/**
 * A human message in a shared thread. The reader's own message is the normal Dispatch user bubble
 * (accent fill). A message from another person (the owner, another viewer) is a light accent tint
 * with an accent border, under the sender's name in their pointer colour. Both sit on the right.
 * Token-based (accent + color-mix), so it works in light and dark. The owner UI reuses it.
 */
export function PersonBubble({ text, from, own }: PersonBubbleProps) {
  const mine = own || !from;
  return (
    <div className={`person-msg${mine ? ' person-msg--own' : ''}`}>
      {!mine && (
        <div className="person-msg__from" style={{ color: from.color }}>
          <span className="person-msg__dot" style={{ background: from.color }} aria-hidden="true">{initials(from.name)}</span>
          {from.name}
        </div>
      )}
      <div className={`person-bubble${mine ? ' person-bubble--own' : ''}`}>{text}</div>
    </div>
  );
}
