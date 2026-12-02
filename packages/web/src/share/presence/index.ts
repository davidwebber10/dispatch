// Presence for a shared thread: live pointers and text highlights (desktop only).
// Used by the share viewer page (src/share) and by the owner's Dispatch UI. Self-contained: it needs
// the protocol types, React and presence.css, nothing from the app's stores or api client.
import './presence.css';

export { PresenceLayer, STALE_MS, IDLE_MS, stackLabels, type PresenceLayerProps, type PresencePeer } from './PresenceLayer';
export { PresenceAvatars, initials, type PresenceAvatarsProps } from './PresenceAvatars';
export { usePresenceSender, finePointer, type PresenceUpdate, type PresenceSenderOptions } from './usePresenceSender';
export {
  anchorFromPoint, pointFromAnchor, rangeFromSelection, rectsFromRange, itemElement, itemOfNode, toLocal, ITEM_ATTR,
  type PrettyAnchor, type PrettyRange, type Point, type PresenceRect,
} from './anchors';
export { cellFromPoint, cellRangeFromSelection, pointFromCell, rectsFromCells, type Cell, type CellRange, type CellGrid } from './cli';
export { resolverFor, xtermScreen, type PresenceResolver, type PresenceKind } from './resolve';
