// Shared open state (owner 2026-12-01: "if someone opens a tool call it should open it for everyone right?").
// A tool call, a same-tool group or a step fold that one person opens or closes opens or closes on every
// page of a live share: the owner's chat and each viewer page. The keys are the wire keys of the protocol:
//
//   tool:<tool id>         a tool call's shelf          (ToolCall)
//   group:<first tool id>  a run of the same tool       (ToolGroup)
//   fold:<first tool id>   a step fold                  (ActivityFold)
//
// The tool ids are the same on both pages (the pointer anchors use them too), so the keys are.
// A scope is one shared thread on this page: the thread id on the owner's page, '' on the viewer page.
// With no live sync for a scope (no share), a toggle stays local and a remote frame changes nothing:
// the owner's chat behaves exactly as before. Used by both bundles: no daemon client here.
import { useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { isOpenKey, setOpen, type OpenFrame, type OpensFrame } from './protocol';
import { useToolCallsView } from '../lib/toolCallsMode';

/** The attribute on the element a key opens and closes (for scroll anchoring). */
export const OPEN_KEY_ATTR = 'data-open-key';

/** The wire key of a toolId-based toggle, or undefined when there is no valid one. */
export function openKey(kind: 'tool' | 'group' | 'fold', toolId: string | undefined): string | undefined {
  if (!toolId) return undefined;
  const key = `${kind}:${toolId}`;
  return isOpenKey(key) ? key : undefined;
}

/** The attribute that marks the element of a key (nothing for no key). */
export function openKeyAttr(key: string | undefined): Record<string, string> {
  return key ? { [OPEN_KEY_ATTR]: key } : {};
}

type Send = (frame: OpenFrame | OpensFrame) => void;
type Apply = (open: boolean) => void;
/** Writes a key into the persisted stores, for a row that is not drawn now (its parent asks with peek). */
type StoreWrite = (key: string, open: boolean, epoch: number) => void;

interface Scope { send: Send; known: Record<string, boolean>; epoch: () => number }
const live = new Map<string, Scope>();
const appliers = new Map<string, Map<string, Set<Apply>>>();
/** What the reader opened or closed by hand in each owner thread (the seed for a share that starts later). */
const seeds = new Map<string, Record<string, boolean>>();
let storeWrite: StoreWrite | null = null;

/** The persisted stores register their writer here (hooks/useToolUIState.ts), so this module needs no import of them. */
export function setOpenStoreWriter(w: StoreWrite | null): void { storeWrite = w; }

/**
 * A live share for `scope`: toggles go out through `send`, remote frames apply. Returns the stop: after it
 * the scope is local again and forgets the shared state.
 */
export function startOpenSync(scope: string, send: Send, epoch: () => number = () => 0): () => void {
  const s: Scope = { send, known: {}, epoch };
  live.set(scope, s);
  return () => { if (live.get(scope) === s) live.delete(scope); };
}

/** The reader opened (true) or closed (false) a toggle by hand. It applies locally already; this shares it. */
export function userToggled(scope: string, key: string | undefined, open: boolean): void {
  if (!key || !isOpenKey(key)) return;
  if (scope) seeds.set(scope, setOpen(seeds.get(scope) ?? {}, key, open));
  const s = live.get(scope);
  if (!s) return;
  s.known = setOpen(s.known, key, open);
  s.send({ t: 'open', key, open });
}

/** The seed of an owner thread: what its reader opened or closed by hand. */
export function seedFor(scope: string): Record<string, boolean> {
  return { ...(seeds.get(scope) ?? {}) };
}

function applyOne(scope: string, s: Scope, key: string, open: boolean): void {
  s.known = setOpen(s.known, key, open);
  try { storeWrite?.(key, open, s.epoch()); } catch { /* a store error is not the frame's */ }
  const fns = appliers.get(scope)?.get(key);
  if (fns?.size) keepScroll(key, () => flushSync(() => { for (const fn of [...fns]) fn(open); }));
}

/** Someone else opened or closed a toggle. Ignored with no live sync for the scope, or for a bad key. */
export function receiveOpen(scope: string, key: unknown, open: unknown): void {
  const s = live.get(scope);
  if (!s || !isOpenKey(key) || typeof open !== 'boolean') return;
  applyOne(scope, s, key, open);
}

/** The whole set (a late join, a reconnect, a merge). Keys it does not name keep their state. */
export function receiveOpens(scope: string, state: unknown): void {
  const s = live.get(scope);
  if (!s || !state || typeof state !== 'object' || Array.isArray(state)) return;
  for (const [k, v] of Object.entries(state as Record<string, unknown>)) {
    if (isOpenKey(k) && typeof v === 'boolean' && s.known[k] !== v) applyOne(scope, s, k, v);
  }
}

/**
 * A row's part in the shared state. `current`: what the row shows now; `apply`: the row's own setter
 * (it runs for a remote toggle, and at mount when the shared state differs). Returns the function to
 * call with the new value when the reader toggles the row.
 */
export function useSharedOpen(key: string | undefined, current: boolean, apply: Apply): (open: boolean) => void {
  const scope = useToolCallsView().threadId ?? '';
  const ref = useRef({ current, apply });
  ref.current = { current, apply };
  useEffect(() => {
    if (!key) return;
    let byKey = appliers.get(scope);
    if (!byKey) appliers.set(scope, byKey = new Map());
    let set = byKey.get(key);
    if (!set) byKey.set(key, set = new Set());
    const fn: Apply = (open) => ref.current.apply(open);
    set.add(fn);
    const known = live.get(scope)?.known[key];
    if (known !== undefined && known !== ref.current.current) ref.current.apply(known);
    return () => {
      set!.delete(fn);
      if (!set!.size) byKey!.delete(key);
      if (!byKey!.size) appliers.delete(scope);
    };
  }, [scope, key]);
  return useCallback((open: boolean) => userToggled(scope, key, open), [scope, key]);
}

function scrollParent(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = p.style.overflowY || (typeof getComputedStyle === 'function' ? getComputedStyle(p).overflowY : '');
    if (oy === 'auto' || oy === 'scroll') return p;
  }
  return null;
}

/**
 * Run a remote toggle. When the element it changes is wholly ABOVE the reader's viewport, the reader's
 * visible content stays still: the first item in view keeps its place (scrollTop moves by the height
 * change). A toggle inside or below the viewport just happens.
 */
export function keepScroll(key: string, run: () => void): void {
  const el = typeof document !== 'undefined' ? document.querySelector(`[${OPEN_KEY_ATTR}="${key.replace(/["\\]/g, '')}"]`) : null;
  const box = el && scrollParent(el);
  if (!el || !box) { run(); return; }
  const top = box.getBoundingClientRect().top;
  if (el.getBoundingClientRect().bottom > top + 0.5) { run(); return; }
  const anchor = Array.from(box.querySelectorAll('[data-share-item]')).find((n) => !el.contains(n) && !n.contains(el) && n.getBoundingClientRect().bottom > top);
  const before = anchor?.getBoundingClientRect().top;
  run();
  if (anchor && before !== undefined) {
    const delta = anchor.getBoundingClientRect().top - before;
    if (delta) box.scrollTop += delta;
  }
}
