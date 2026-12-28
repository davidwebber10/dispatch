import { HEADER_BOX } from './headerButton';
import { useEffect, useRef, useState } from 'react';
import { useNow } from '../../hooks/useNow';
import { useUsageLimits } from '../../stores/usageLimits';
import { useSettings } from '../../stores/settings';
import type { UsageSummary } from '../../api/types';
import { Modal } from '../common/Modal';
import { UsageRings } from './UsageRings';
import { chipRings, chipTone, usageTables, bannerText, pausedKey, TONE_COLOR, RING_COLOR, CLI_NOTE, type ChipRing } from './usageGauge';
import { HARNESS_MARK } from '../common/HarnessStrip';
import { fontVar } from '../../lib/fontSize';

/** Every provider's windows, resets and "As of", plus any pause. The popover, the phone sheet and Settings share it. */
export function UsageTable({ summary, now }: { summary: UsageSummary | null; now: number }) {
  const tables = usageTables(summary, now);
  if (!summary || (tables.length === 0 && summary.paused.length === 0)) return <div style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>No figures reported yet</div>;
  return (
    <div data-testid="usage-table" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* A pause can come before any figure (a paused Codex with no snapshot): its line still shows. */}
      {tables.length === 0 && <div style={{ fontSize: fontVar(12.5), color: 'var(--color-text-tertiary)' }}>No figures reported yet</div>}
      {tables.map((t) => (
        <div key={`${t.provider}|${t.accountId}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span style={{ fontWeight: 600, fontSize: fontVar(13), color: 'var(--color-text-primary)' }}>{t.name}</span>
            {t.plan && <span style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{t.plan}</span>}
          </div>
          {t.rows.length === 0 && <div style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>No limits reported</div>}
          {t.rows.map((r) => (
            <div key={r.label} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: fontVar(12), minWidth: 0 }}>
              <span style={{ color: 'var(--color-text-secondary)', flexShrink: 0 }}>{r.label}</span>
              <span style={{ color: r.tone === 'normal' ? 'var(--color-text-primary)' : TONE_COLOR[r.tone], textAlign: 'right', overflowWrap: 'anywhere' }}>{r.value}</span>
            </div>
          ))}
          <div style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: t.stale ? 'var(--color-status-yellow)' : 'var(--color-text-tertiary)' }}>{t.asOf}</div>
        </div>
      ))}
      {summary.paused.map((g) => (
        <div key={pausedKey(g)} style={{ fontSize: fontVar(12), color: 'var(--color-status-red)', overflowWrap: 'anywhere' }}>{bannerText(g, now, undefined, summary)}</div>
      ))}
      <div style={{ fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)' }}>Warning at {summary.warnPercent}%. {CLI_NOTE}</div>
    </div>
  );
}

/** The brand mark for a provider id (`claude-code` → the Claude mark). */
const MARK_KEY: Record<string, string> = { 'claude-code': 'claude', codex: 'codex', grok: 'grok', opencode: 'opencode', antigravity: 'antigravity' };

/**
 * One tool's ring (2026-11-06): a circle that fills with the window closest to its limit, the
 * tool's mark in the middle. Green, then yellow, then red, like the sheet; a paused tool is red.
 */
export function ProviderRing({ ring, size }: { ring: ChipRing; size: number }) {
  const stroke = Math.max(2, Math.round(size / 11));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const used = ring.used ?? 0;
  const Mark = HARNESS_MARK[MARK_KEY[ring.provider] ?? ''];
  const percent = useSettings((st) => st.usageRingCenter) === 'percent';
  return (
    <span data-testid="usage-ring" data-provider={ring.provider} data-account={ring.accountId} data-tone={ring.tone} role="meter" aria-label={ring.title}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={ring.used ?? undefined}
      style={{ position: 'relative', width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', opacity: ring.stale ? 0.55 : 1 }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden style={{ position: 'absolute', inset: 0, transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--color-hover)" strokeWidth={stroke} />
        {used > 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={RING_COLOR[ring.tone]} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${(Math.min(100, used) / 100) * c} ${c}`} />}
        {ring.paused && used === 0 && <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={RING_COLOR.red} strokeWidth={stroke} strokeDasharray={`${c / 8} ${c / 8}`} />}
      </svg>
      {percent ? <span style={{ font: `600 ${Math.round(size * (String(ring.used ?? '–').length > 2 ? 0.3 : 0.38))}px var(--font-mono)`, color: 'var(--color-text-primary)', letterSpacing: '-0.03em' }}>{ring.used ?? '–'}</span>
        : Mark ? <Mark size={Math.round(size * 0.46)} /> : <span style={{ font: `600 ${Math.round(size * 0.38)}px var(--font-mono)`, color: 'var(--color-text-secondary)' }}>{ring.name.slice(0, 1)}</span>}
    </span>
  );
}

/**
 * The rail's ring slots (2026-11-13): one size for every account, with room under the ring for the
 * "This thread" label that rides in the sliding highlight. So a moving highlight shifts nothing.
 */
const RAIL_SLOT = 56;
const RAIL_GAP = 4;
const RAIL_PAD = 6;
/** True when the device asks for less motion: the highlight then jumps instead of sliding. */
function reducedMotion(): boolean {
  try { return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/**
 * The header usage chip (#127, rings since 2026-11-06). Hidden until a provider reports. One ring
 * per tool with its mark in the middle: `rail` stacks them in the desktop icon rail and opens a
 * popover; `phone` lays them in a row in the mobile header and opens a bottom sheet. The whole
 * chip is one button. `only` (an open thread, 2026-11-07) keeps the ring of that thread's account
 * alone; a thread whose tool reports no limits shows no chip.
 */
export function UsageChip({ variant, only, hideAll, current }: {
  variant: 'rail' | 'phone'; only?: { provider: string; accountId: string; model?: string | null } | null; hideAll?: boolean;
  /** The open thread's account (desktop rail, 2026-11-09): every ring stays, and that one is marked "This thread". */
  current?: { provider: string; accountId: string } | null;
}) {
  const summary = useUsageLimits((s) => s.summary);
  const now = useNow();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open || variant !== 'rail') return;
    const onDown = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, variant]);
  const all = chipRings(summary, now, undefined, { model: only?.model });
  const rings = only ? all.filter((r) => r.provider === only.provider && (r.accountId ?? 'cli') === only.accountId) : all;
  // The phone's all-accounts rings can be turned off (owner, 2026-11-07); a thread's own ring stays.
  if (!summary || rings.length === 0 || (hideAll && !only)) return null;
  const tone = chipTone(rings, summary.warnPercent);
  const color = TONE_COLOR[tone];
  const isCurrent = (r: ChipRing) => !!current && r.provider === current.provider && (r.accountId ?? 'cli') === current.accountId;
  // One fixed order, the same as the flyout (owner, 2026-11-13): switching threads moves only the highlight.
  const mine = rings.find(isCurrent);
  const currentIdx = rings.findIndex(isCurrent);
  const title = `Usage. ${mine ? `This thread uses ${mine.name}. ` : ''}${rings.map((r) => r.title).join('. ')}`;

  if (variant === 'phone') {
    return (
      <>
        <button type="button" data-testid="usage-chip" data-tone={tone} aria-label={title} title={title} onClick={() => setOpen(true)}
          style={{ ...HEADER_BOX, minWidth: 44, padding: '0 7px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5, cursor: 'pointer' }}>
          {rings.map((r) => <ProviderRing key={`${r.provider}|${r.accountId}`} ring={r} size={24} />)}
        </button>
        <Modal open={open} sheet title="Usage" onClose={() => setOpen(false)}>
          <UsageRings summary={summary} now={now} current={only} />
        </Modal>
      </>
    );
  }

  return (
    <div ref={wrap} style={{ position: 'relative' }}>
      <button type="button" data-testid="usage-chip" data-tone={tone} aria-label={title} title={title} aria-expanded={open} onClick={() => setOpen((o) => !o)}
        style={{ position: 'relative', width: 52, padding: `${RAIL_PAD}px 0`, borderRadius: 'var(--radius-md)', border: '1px solid transparent', background: open ? 'var(--color-elevated)' : 'transparent', cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: RAIL_GAP }}>
        {/* One highlight behind the open thread's ring. It slides to the next account when the thread
            changes (owner, 2026-11-13); every slot has the same size, so no ring moves. */}
        {currentIdx >= 0 && (
          <span data-testid="usage-ring-highlight" aria-hidden
            style={{ position: 'absolute', top: RAIL_PAD, left: '50%', width: 46, height: RAIL_SLOT, marginLeft: -23, boxSizing: 'border-box', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-accent) 55%, transparent)', background: 'color-mix(in srgb, var(--color-accent) 10%, transparent)', pointerEvents: 'none',
              transform: `translateY(${currentIdx * (RAIL_SLOT + RAIL_GAP)}px)`, transition: reducedMotion() ? 'none' : 'transform 260ms cubic-bezier(0.2, 0.8, 0.2, 1)',
              display: 'flex', alignItems: 'flex-end', justifyContent: 'center', paddingBottom: 5 }}>
            <span style={{ font: '600 7px var(--font-mono)', lineHeight: 1.15, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--color-accent)', textAlign: 'center' }}>{'This '}<br />thread</span>
          </span>
        )}
        {rings.map((r) => (
          <span key={`${r.provider}|${r.accountId}`} data-rail-slot data-testid={isCurrent(r) ? 'usage-ring-current' : undefined}
            style={{ position: 'relative', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', width: 46, height: RAIL_SLOT, paddingTop: 5, boxSizing: 'border-box', flexShrink: 0 }}>
            <ProviderRing ring={r} size={30} />
          </span>
        ))}
      </button>
      {open && (
        // Fixed to the window, not the chip (2026-11-09): with four accounts the flyout grew past the top edge.
        <div role="dialog" aria-label="Usage limits" style={{ position: 'fixed', left: 70, bottom: 12, zIndex: 300, width: 380, maxWidth: 'calc(100vw - 80px)', maxHeight: 'calc(100vh - 24px)', overflowY: 'auto', overscrollBehavior: 'contain', boxSizing: 'border-box', padding: 10, background: 'var(--color-pane)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', boxShadow: '0 20px 60px -20px var(--color-shadow-strong)' }}>
          <div style={{ fontSize: fontVar(14), fontWeight: 600, marginBottom: 8 }}>Usage</div>
          <UsageRings summary={summary} now={now} current={only ?? current} dense />
        </div>
      )}
    </div>
  );
}
