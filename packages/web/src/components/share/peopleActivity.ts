import { useEffect, useRef, useState } from 'react';
import type { ShareFrame, ShareSocket } from '../../api/share-socket';
import type { ShareMode } from '../../api/share';

/**
 * Who is looking now (owner request 2026-12-01: "if you click a person it should show when they were last active
 * or if they're actively viewing right now"). The viewer page reports `{ t:'activity', visible }` (visible and
 * focused); the daemon passes it on with `ago` (ms since the report). A pointer move or a draft also counts as
 * activity. A person who left stays in the row, dimmed, until the share ends (at most MAX_LEFT).
 */

/** At most this many people who left stay in the row (the most recent ones). Our call: until the share ends. */
export const MAX_LEFT = 8;

export interface Activity {
  /** The last report: true = the page is visible and focused now. null = no report yet (an older viewer page). */
  visible: boolean | null;
  /** When they were last active (local clock, ms). */
  lastActiveAt: number;
}

/** A presence or draft frame moves lastActiveAt at most this often (it re-renders the bar). */
const TOUCH_MS = 15_000;

export function usePeopleActivity(socket: ShareSocket | null): Record<string, Activity> {
  const [map, setMap] = useState<Record<string, Activity>>({});
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!socket) { setMap({}); return; }
    const off = socket.subscribe((f: ShareFrame) => {
      const who = f.who as { id?: unknown } | undefined;
      if (!who || typeof who.id !== 'string' || who.id === 'owner') return;
      const id = who.id;
      const now = Date.now();
      if (f.t === 'activity') {
        if (typeof f.visible !== 'boolean') return;
        const ago = typeof f.ago === 'number' && Number.isFinite(f.ago) && f.ago > 0 ? f.ago : 0;
        const visible = f.visible;
        setMap((m) => ({ ...m, [id]: { visible, lastActiveAt: visible ? now : Math.max(m[id]?.lastActiveAt ?? 0, now - ago) } }));
        return;
      }
      const active = (f.t === 'draft' && typeof f.text === 'string' && f.text !== '')
        || (f.t === 'presence' && (f.cursor != null || f.sel != null));
      if (!active) return;
      const old = ref.current[id];
      if (old && now - old.lastActiveAt < TOUCH_MS) return;
      setMap((m) => ({ ...m, [id]: { visible: m[id]?.visible ?? null, lastActiveAt: now } }));
    });
    return () => { off(); setMap({}); };
  }, [socket]);
  return map;
}

export interface RosterInput { id: string; name: string; color: string; mode: ShareMode | null }
export interface RosterEntry extends RosterInput { seenAt: number; leftAt: number | null }

/**
 * Everyone seen in this share, in join order (first seen), with the people who left kept and marked (`leftAt`).
 * `resetKey` (the live link ids): a new share starts a new roster.
 */
export function useRoster(current: RosterInput[], resetKey: string, now: () => number = Date.now): RosterEntry[] {
  const store = useRef<{ key: string; map: Map<string, RosterEntry> }>({ key: resetKey, map: new Map() });
  if (store.current.key !== resetKey) store.current = { key: resetKey, map: new Map() };
  const map = store.current.map;
  const t = now();
  const here = new Set(current.map((p) => p.id));
  for (const p of current) {
    const old = map.get(p.id);
    if (!old) map.set(p.id, { ...p, seenAt: t, leftAt: null });
    else if (old.leftAt !== null || old.name !== p.name || old.color !== p.color || old.mode !== p.mode) map.set(p.id, { ...old, ...p, leftAt: null });
  }
  for (const [id, e] of map) if (!here.has(id) && e.leftAt === null) map.set(id, { ...e, leftAt: t });
  const left = [...map.values()].filter((e) => e.leftAt !== null).sort((a, b) => (b.leftAt as number) - (a.leftAt as number));
  for (const e of left.slice(MAX_LEFT)) map.delete(e.id);
  return [...map.values()].sort((a, b) => a.seenAt - b.seenAt);
}

/** "just now", "4 min ago", "2 h ago", "3 d ago". */
export function ago(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${Math.max(1, m)} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** The panel's status line: "Viewing now", "Last active 4 min ago", or "Left 10 min ago". */
export function activityLabel(p: { visible: boolean | null; lastActiveAt: number; leftAt: number | null }, now: number): string {
  if (p.leftAt !== null) return `Left ${ago(now - p.leftAt)}`;
  if (p.visible === true) return 'Viewing now';
  return `Last active ${ago(now - p.lastActiveAt)}`;
}
