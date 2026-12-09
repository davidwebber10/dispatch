import { useState } from 'react';
import { Modal } from '../common/Modal';
import { api } from '../../api/client';
import { useAgents } from '../../stores/agents';
import { useProjects } from '../../stores/projects';
import type { AgentSchedule, CreateScheduleInput } from '../../api/types';
import { Select } from '../common/Select';
import { fontVar } from '../../lib/fontSize';
import { HARNESSES } from '../../lib/harnesses';

const AUTOMATION_HARNESSES = HARNESSES.filter((h) => h.features.automations);

type Mode = 'manual' | 'interval' | 'daily' | 'weekly' | 'cron';
const MODES: Mode[] = ['manual', 'interval', 'daily', 'weekly', 'cron'];
const WEEKDAYS: { l: string; d: number }[] = [
  { l: 'M', d: 1 }, { l: 'T', d: 2 }, { l: 'W', d: 3 }, { l: 'T', d: 4 }, { l: 'F', d: 5 }, { l: 'S', d: 6 }, { l: 'S', d: 0 },
];

interface SchedState { mode: Mode; intervalN: number; intervalUnit: 'minutes' | 'hours'; time: string; days: number[]; cron: string; }

function ruleFor(s: SchedState): { scheduleKind: 'one-shot' | 'recurring'; recurrenceRule: string | null } {
  switch (s.mode) {
    case 'manual': return { scheduleKind: 'one-shot', recurrenceRule: null };
    case 'interval': {
      const everyMinutes = s.intervalUnit === 'hours' ? s.intervalN * 60 : s.intervalN;
      return { scheduleKind: 'recurring', recurrenceRule: JSON.stringify({ type: 'interval', everyMinutes }) };
    }
    case 'daily': return { scheduleKind: 'recurring', recurrenceRule: JSON.stringify({ type: 'daily', time: s.time }) };
    case 'weekly': return { scheduleKind: 'recurring', recurrenceRule: JSON.stringify({ type: 'weekly', days: [...s.days].sort(), time: s.time }) };
    case 'cron': return { scheduleKind: 'recurring', recurrenceRule: JSON.stringify({ type: 'cron', expr: s.cron.trim() }) };
  }
}

// A human-readable cron preview derived from the picker state (display only).
function cronPreview(s: SchedState): string {
  if (s.mode === 'manual') return 'No schedule — run manually';
  if (s.mode === 'cron') return s.cron.trim() || '— enter a cron expression —';
  const [h, m] = s.time.split(':').map(Number);
  if (s.mode === 'daily') return `${m} ${h} * * *`;
  if (s.mode === 'weekly') return `${m} ${h} * * ${s.days.length ? [...s.days].sort().join(',') : '*'}`;
  // interval
  if (s.intervalUnit === 'minutes' && 60 % s.intervalN === 0 && s.intervalN < 60) return `*/${s.intervalN} * * * *`;
  if (s.intervalUnit === 'hours' && 24 % s.intervalN === 0) return `0 */${s.intervalN} * * *`;
  return `every ${s.intervalN} ${s.intervalUnit}`;
}

function initSched(existing: AgentSchedule | null): SchedState {
  const base: SchedState = { mode: 'daily', intervalN: 6, intervalUnit: 'hours', time: '09:00', days: [1, 2, 3, 4, 5], cron: '0 9 * * 1-5' };
  if (!existing) return base;
  if (existing.scheduleKind === 'one-shot') return { ...base, mode: 'manual' };
  try {
    const r = existing.recurrenceRule ? JSON.parse(existing.recurrenceRule) : null;
    if (r?.type === 'manual') return { ...base, mode: 'manual' };
    if (r?.type === 'interval' || r?.type === 'interval-minutes') return { ...base, mode: 'interval', intervalN: r.everyMinutes >= 60 && r.everyMinutes % 60 === 0 ? r.everyMinutes / 60 : r.everyMinutes, intervalUnit: r.everyMinutes >= 60 && r.everyMinutes % 60 === 0 ? 'hours' : 'minutes' };
    if (r?.type === 'interval-hours') return { ...base, mode: 'interval', intervalN: r.hours, intervalUnit: 'hours' };
    if (r?.type === 'daily') return { ...base, mode: 'daily', time: r.time ?? '09:00' };
    if (r?.type === 'weekly') return { ...base, mode: 'weekly', time: r.time ?? '09:00', days: Array.isArray(r.days) ? r.days : [1, 2, 3, 4, 5] };
    if (r?.type === 'cron') return { ...base, mode: 'cron', cron: r.expr ?? '' };
  } catch { /* fall through */ }
  return base;
}

const input: React.CSSProperties = { height: 34, width: '100%', padding: '0 12px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', fontSize: fontVar(13) };
const seg = (active: boolean): React.CSSProperties => ({ padding: '6px 12px', borderRadius: 'var(--radius-sm)', border: 'none', cursor: 'pointer', fontSize: fontVar(12.5), textTransform: 'capitalize', background: active ? 'var(--color-accent)' : 'transparent', color: active ? 'var(--color-on-accent)' : 'var(--color-text-secondary)', fontWeight: active ? 600 : 400 });

/** Fields a plugin fills for a new automation (coach spec section 4.1): the person reviews them and saves. */
export interface AutomationPrefill { prompt?: string; cron?: string; name?: string }

export function EditAgentModal({ scheduleId, presetProjectId, prefill, onClose, onSaved }: { scheduleId: string | null; presetProjectId?: string | null; prefill?: AutomationPrefill; onClose: () => void; onSaved?: (id: string, projectId: string) => void }) {
  const existing = useAgents((s) => s.schedules.find((x) => x.id === scheduleId)) ?? null;
  const sessions = useProjects((s) => s.sessions);

  const [projectId, setProjectId] = useState(existing?.projectId ?? presetProjectId ?? sessions[0]?.id ?? '');
  const [name, setName] = useState(existing?.name ?? prefill?.name ?? '');
  const [provider, setProvider] = useState<AgentSchedule['provider']>(existing?.provider ?? 'claude-code');
  const [prompt, setPrompt] = useState(existing?.prompt ?? prefill?.prompt ?? '');
  const [sched, setSched] = useState<SchedState>(() => {
    const s = initSched(existing);
    return !existing && prefill?.cron ? { ...s, mode: 'cron', cron: prefill.cron } : s;
  });
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<SchedState>) => setSched((s) => ({ ...s, ...patch }));

  async function save() {
    const project = sessions.find((s) => s.id === projectId);
    if (!project || !name.trim()) return;
    setBusy(true);
    try {
      const { scheduleKind, recurrenceRule } = ruleFor(sched);
      const payload: CreateScheduleInput = {
        projectId, name: name.trim(), provider, workingDir: project.workingDir, prompt,
        scheduleKind, runAt: null, recurrenceRule,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        enabled: true, nextRunAt: null, defaultTerminalLabel: null,
      };
      const saved = existing ? await api.updateSchedule(existing.id, payload) : await api.createSchedule(payload);
      await useAgents.getState().loadSchedules();
      if (saved?.id) { await useAgents.getState().select(saved.id); onSaved?.(saved.id, projectId); }
      onClose();
    } finally { setBusy(false); }
  }

  return (
    <Modal open onClose={onClose} title={existing ? 'Edit Automation' : 'New Automation'}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
        <Select ariaLabel="Project" value={projectId} onChange={setProjectId} options={sessions.map((s) => ({ value: s.id, label: s.name }))} style={{ height: 34, fontSize: fontVar(13) }} />
        <input style={input} placeholder="Automation name" value={name} onChange={(e) => setName(e.target.value)} />
        <div style={{ display: 'inline-flex', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', padding: 3, width: 'fit-content' }}>
          {/* Every harness that can run an automation (catalog `features.automations`). */}
          {AUTOMATION_HARNESSES.map((h) => (
            <button key={h.type} onClick={() => setProvider(h.type as AgentSchedule['provider'])} style={seg(provider === h.type)}>{h.label}</button>
          ))}
        </div>
        <textarea placeholder="Instructions / trigger prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} style={{ ...input, height: 94, padding: 12, fontFamily: 'var(--font-mono)', resize: 'vertical' }} />

        {/* Schedule */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          <span style={{ font: `500 ${fontVar(10)} var(--font-mono)`, letterSpacing: '1.2px', color: 'var(--color-text-tertiary)' }}>SCHEDULE</span>
          <div style={{ display: 'inline-flex', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', padding: 3, gap: 2, width: 'fit-content' }}>
            {MODES.map((m) => <button key={m} onClick={() => set({ mode: m })} style={seg(sched.mode === m)}>{m}</button>)}
          </div>

          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', minHeight: 34 }}>
            {sched.mode === 'interval' && (<>
              <input type="number" min={1} value={sched.intervalN} onChange={(e) => set({ intervalN: Math.max(1, Number(e.target.value)) })} style={{ ...input, width: 80 }} />
              <div style={{ display: 'inline-flex', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', padding: 3 }}>
                {(['minutes', 'hours'] as const).map((u) => <button key={u} onClick={() => set({ intervalUnit: u })} style={seg(sched.intervalUnit === u)}>{u}</button>)}
              </div>
            </>)}
            {sched.mode === 'daily' && <input type="time" value={sched.time} onChange={(e) => set({ time: e.target.value })} style={{ ...input, width: 120 }} />}
            {sched.mode === 'weekly' && (<>
              <input type="time" value={sched.time} onChange={(e) => set({ time: e.target.value })} style={{ ...input, width: 120 }} />
              <div style={{ display: 'flex', gap: 6 }}>
                {WEEKDAYS.map((w, i) => {
                  const on = sched.days.includes(w.d);
                  return (
                    <button key={i} onClick={() => set({ days: on ? sched.days.filter((x) => x !== w.d) : [...sched.days, w.d] })}
                      style={{ width: 26, height: 26, borderRadius: '50%', cursor: 'pointer', font: `600 ${fontVar(11)} var(--font-mono)`, background: on ? 'var(--color-accent)' : 'var(--color-elevated)', color: on ? 'var(--color-on-accent)' : 'var(--color-text-tertiary)', border: on ? 'none' : '1px solid var(--color-border-strong)' }}>{w.l}</button>
                  );
                })}
              </div>
            </>)}
            {sched.mode === 'cron' && <input value={sched.cron} onChange={(e) => set({ cron: e.target.value })} placeholder="0 9 * * 1-5" style={{ ...input, width: 200, fontFamily: 'var(--font-mono)' }} />}
          </div>

          <div style={{ font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>
            {sched.mode === 'manual' ? 'No schedule — run manually with “Run now”.' : <>cron <span style={{ color: 'var(--color-text-secondary)' }}>{cronPreview(sched)}</span> · {Intl.DateTimeFormat().resolvedOptions().timeZone}</>}
          </div>
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <button onClick={onClose} style={{ height: 32, padding: '0 14px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', cursor: 'pointer' }}>Cancel</button>
        <button disabled={busy} onClick={() => void save()} style={{ height: 32, padding: '0 18px', background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-md)', color: 'var(--color-on-accent)', fontWeight: 600, cursor: 'pointer' }}>Save Automation</button>
      </div>
    </Modal>
  );
}
