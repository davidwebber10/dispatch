import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import type { StatusService } from '../status/service.js';
import type { PushService } from './service.js';

/**
 * The title of a push about one thread: `<project> · <thread label>`, or the bare label when the project has no
 * name or is gone. The thread bell and the `notify` tool use it, so a thread never sets its own title. Null:
 * no such thread.
 */
export function threadPushTitle(db: Database.Database, terminalId: string): { title: string; label: string; sessionId: string } | null {
  const row = terminalsDb.getById(db, terminalId);
  if (!row) return null;
  // Lead the title with the project name so a device juggling many projects can
  // tell at a glance which one fired — "<project> · <thread>", mirroring the
  // app's project→thread hierarchy.
  const label = row.label || 'Thread';
  const project = sessionsDb.getById(db, row.session_id)?.name?.trim();
  return { title: project ? `${project} · ${label}` : label, label, sessionId: row.session_id };
}

/**
 * Wires the "thread settled" edge (working → needs_input/waiting) to web push.
 * Per-thread opt-in: only threads with config.alertsEnabled (the bell UI) alert.
 * Copy is template-only — thread label + what happened, never model content.
 */
export function wireThreadSettledPush(
  db: Database.Database,
  statusService: StatusService,
  pushService: Pick<PushService, 'notifyThread'>,
): void {
  statusService.addThreadSettledListener(({ terminalId, sessionId, threadStatus }) => {
    const row = terminalsDb.getById(db, terminalId);
    if (!row) return;
    let config: Record<string, any> = {};
    try { config = JSON.parse(row.config || '{}'); } catch { /* malformed → alerts off */ }
    if (config.alertsEnabled !== true) return;
    const body = threadStatus === 'needs_input' ? 'Is asking a question' : 'Completed its task';
    const t = threadPushTitle(db, terminalId);
    if (!t) return;
    void pushService.notifyThread({ terminalId, sessionId, title: t.title, body });
  });
}
