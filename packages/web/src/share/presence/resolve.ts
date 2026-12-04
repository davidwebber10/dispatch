import type { Anchor, Range } from '../protocol';
import { locateAnchor, missingItemEdge, openToAnchor, rectsFromRange, type Dock, type Point, type PresenceRect } from './anchors';
import { cellEdge, pointFromCell, rectsFromCells, scrollToCell, type CellGrid } from './cli';
import type { Edge } from './offscreen';

export type PresenceKind = 'pretty' | 'cli';

/**
 * Where a person's pointer is on this page: a point in the container (maybe docked on a closed part's
 * header), or only an edge (their spot is not drawn in view here: an xterm row scrolled out, an item
 * of older history this page has not loaded), with how to bring it into view.
 */
export type Placement =
  | { kind: 'point'; point: Point; dock?: Dock }
  | { kind: 'edge'; edge: Edge; reveal: () => void };

/** Turns protocol anchors and ranges into container-local positions for one kind of thread. */
export interface PresenceResolver {
  point(anchor: Anchor): Point | null;
  rects(range: Range): PresenceRect[];
  place(anchor: Anchor): Placement | null;
  /** Open what hides the anchor on this page (a closed tool call or step fold). True when something opened. */
  open(anchor: Anchor): boolean;
}

/** The xterm screen element inside a container (where the cells are drawn). */
export function xtermScreen(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.xterm-screen');
}

function reducedMotion(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** Scroll a container to a scrollTop, smoothly unless the reader asks for less motion. */
export function scrollContainer(container: HTMLElement, top: number): void {
  if (typeof container.scrollTo === 'function') container.scrollTo({ top, behavior: reducedMotion() ? 'auto' : 'smooth' });
  else container.scrollTop = top;
}

export function resolverFor(container: HTMLElement, kind: PresenceKind, term?: CellGrid | null): PresenceResolver {
  if (kind === 'cli') {
    const point = (anchor: Anchor) => {
      const screen = xtermScreen(container);
      if (!term || !screen || 'item' in anchor) return null;
      return pointFromCell(container, term, screen, anchor);
    };
    return {
      point,
      rects(range) {
        const screen = xtermScreen(container);
        if (!term || !screen || 'item' in range) return [];
        return rectsFromCells(container, term, screen, range);
      },
      place(anchor) {
        if (!term || 'item' in anchor) return null;
        const p = point(anchor);
        if (p) return { kind: 'point', point: p };
        const edge = cellEdge(term, anchor);
        return edge ? { kind: 'edge', edge, reveal: () => scrollToCell(term, anchor) } : null;
      },
      open: () => false,
    };
  }
  return {
    point: (anchor) => ('item' in anchor ? locateAnchor(container, anchor)?.point ?? null : null),
    rects: (range) => ('item' in range ? rectsFromRange(container, range) : []),
    place(anchor) {
      if (!('item' in anchor)) return null;
      const at = locateAnchor(container, anchor);
      if (at) return { kind: 'point', point: at.point, dock: at.dock };
      const edge = missingItemEdge(container, anchor.item);
      return edge ? { kind: 'edge', edge, reveal: () => scrollContainer(container, edge === 'above' ? 0 : container.scrollHeight) } : null;
    },
    open: (anchor) => ('item' in anchor ? openToAnchor(container, anchor) : false),
  };
}
