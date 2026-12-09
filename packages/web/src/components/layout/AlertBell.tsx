import { HEADER_BOX, HEADER_INNER, HEADER_PAD } from './headerButton';
import { useState } from 'react';
import { Bell } from '@phosphor-icons/react';
import { useTabs, findTerminal } from '../../stores/tabs';
import { canReceiveAlerts, ensurePushEnrolled } from '../../lib/push';
import { useHint } from '../../stores/hint';
import { isAgentType } from '../../lib/harnessFeatures';

/**
 * Per-thread alert (bell) toggle for an AI thread's header. Two looks, mirroring
 * ModeToggle: compact inline pill (mobile header) and floating glassy (desktop,
 * over the terminal's top-right). Alerts fire on any harness's settle (core push/notify.ts).
 * Renders nothing for non-agent threads or in a
 * context that can't receive web push — per design, incapable contexts show no
 * alert UI at all. Enabling from an un-enrolled device runs enrollment inline.
 */
export function AlertBell({ terminalId, floating = false, bar = false }: { terminalId: string | null | undefined; floating?: boolean; /** The OS top bar's 32px icon button (hosted look). */ bar?: boolean }) {
  const tab = useTabs((s) => (terminalId ? findTerminal(s.byProject, terminalId) : undefined));
  const [busy, setBusy] = useState(false);
  if (!terminalId || !tab || !isAgentType(tab.type)) return null;
  if (!canReceiveAlerts()) return null;
  const on = !!(tab.config as { alertsEnabled?: boolean })?.alertsEnabled;
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (!on) { const err = await ensurePushEnrolled(); if (err) { useHint.getState().show(err); return; } }
      await useTabs.getState().setAlertsEnabled(terminalId, !on);
    } finally { setBusy(false); }
  };
  if (bar) {
    return (
      <button type="button" className="os-icon-btn" aria-pressed={on} title={on ? 'Alerts on for this thread' : 'Alerts off for this thread'}
        aria-label={on ? 'Turn off alerts for this thread' : 'Turn on alerts for this thread'} onClick={() => void toggle()}
        style={{ width: 32, height: 32, color: on ? 'var(--color-accent)' : undefined }}>
        <Bell size={16} weight={on ? 'fill' : 'regular'} />
      </button>
    );
  }
  const dim = floating ? { w: 46, h: 32, icon: 19, radius: 'var(--radius-md)', pad: 3 } : { w: 36, h: HEADER_INNER, icon: 17, radius: 'var(--radius-sm)', pad: HEADER_PAD };
  return (
    <div style={{
      display: 'flex', padding: dim.pad,
      ...(floating ? { borderRadius: 'var(--radius-lg)', background: 'color-mix(in srgb, var(--color-pane) 55%, transparent)', border: '1px solid color-mix(in srgb, var(--color-text-emphasis) 10%, transparent)' } : HEADER_BOX),
      ...(floating ? { backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', boxShadow: '0 6px 18px -8px var(--color-shadow)' } : {}),
    }}>
      <button title={on ? 'Alerts on — click to disable' : 'Alerts off — click to enable'} onClick={() => void toggle()} style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', width: dim.w, height: dim.h, borderRadius: dim.radius, border: 'none', cursor: 'pointer',
        background: on ? (floating ? 'color-mix(in srgb, var(--color-text-emphasis) 14%, transparent)' : 'var(--color-hover)') : 'transparent',
        color: on ? 'var(--color-accent)' : 'var(--color-text-secondary)',
        transition: 'background .12s ease, color .12s ease',
      }}>
        <Bell size={dim.icon} weight={on ? 'fill' : 'regular'} />
      </button>
    </div>
  );
}
