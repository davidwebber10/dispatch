import { colorFor, PRESENCE_COLORS } from './protocol';

/**
 * A viewer's colour: ONE source for every place that draws a viewer (owner review 2026-12-01) - the
 * pointer and highlight, the share bar circle and name, the sender label on their message (owner
 * side), and the viewer page.
 *
 * The room gives each viewer colorFor(vid) (services/lookwith/src/room.ts), so that is the colour. A
 * colour a frame or a row carries is kept only when it is one of the room palette (a room that picks
 * another palette colour for this vid); anything else - black, the owner's blue, a theme token, junk -
 * is ignored and the vid's own colour is used. A frame can never paint a viewer another colour.
 */
export function viewerColorOf(vid: string, roomColor?: unknown): string {
  if (typeof roomColor === 'string') {
    const c = roomColor.toLowerCase();
    if (PRESENCE_COLORS.includes(c)) return c;
  }
  return colorFor(vid);
}
