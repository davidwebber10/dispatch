import type { Anchor, Range } from '../protocol';
import { pointFromAnchor, rectsFromRange, type Point, type PresenceRect } from './anchors';
import { pointFromCell, rectsFromCells, type CellGrid } from './cli';

export type PresenceKind = 'pretty' | 'cli';

/** Turns protocol anchors and ranges into container-local positions for one kind of thread. */
export interface PresenceResolver {
  point(anchor: Anchor): Point | null;
  rects(range: Range): PresenceRect[];
}

/** The xterm screen element inside a container (where the cells are drawn). */
export function xtermScreen(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.xterm-screen');
}

export function resolverFor(container: HTMLElement, kind: PresenceKind, term?: CellGrid | null): PresenceResolver {
  if (kind === 'cli') {
    return {
      point(anchor) {
        const screen = xtermScreen(container);
        if (!term || !screen || 'item' in anchor) return null;
        return pointFromCell(container, term, screen, anchor);
      },
      rects(range) {
        const screen = xtermScreen(container);
        if (!term || !screen || 'item' in range) return [];
        return rectsFromCells(container, term, screen, range);
      },
    };
  }
  return {
    point: (anchor) => ('item' in anchor ? pointFromAnchor(container, anchor) : null),
    rects: (range) => ('item' in range ? rectsFromRange(container, range) : []),
  };
}
