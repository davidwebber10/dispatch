import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import type { StatusService } from '../status/service.js';
import type { PushService } from './service.js';
import { cleanNoticeLine } from './thread-notify.js';

/** The longest project name and thread label, in code points, that a notification title shows. */
export const TITLE_PART_MAX = 40;

const TYPE_NAME: Record<string, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', grok: 'Grok', opencode: 'OpenCode', antigravity: 'Antigravity', shell: 'Shell',
};

/** The name of a thread type for a title: the known name, else the cleaned type, else `Thread`. */
export function threadTypeName(type: string | null | undefined): string {
  return TYPE_NAME[type ?? ''] ?? (cleanNoticeLine(type, TITLE_PART_MAX) || 'Thread');
}

/**
 * The title of a notification about one thread, from parts a thread can set (it can rename its project and
 * itself): `<project> \u00B7 <label>`, or `Thread \u00B7 <label>` when the project has no usable name. Each part is
 * one clean line of at most 40 code points; an empty label becomes the thread's type name. So the title always
 * has two parts and can never be exactly `Chat`, `Inbox` or `Dispatch`.
 */
export function composeThreadTitle(project: string | null | undefined, label: string | null | undefined, type: string | null | undefined): { title: string; label: string } {
  const l = cleanNoticeLine(label, TITLE_PART_MAX) || threadTypeName(type);
  const p = cleanNoticeLine(project, TITLE_PART_MAX) || 'Thread';
  return { title: `${p} \u00B7 ${l}`, label: l };
}

/**
 * The title of a push about one thread (`composeThreadTitle` of its project and label). The thread bell and the
 * `notify` tool use it, so a thread never sets its own title. Null: no such thread.
 */
export function threadPushTitle(db: Database.Database, terminalId: string): { title: string; label: string; sessionId: string } | null {
  const row = terminalsDb.getById(db, terminalId);
  if (!row) return null;
  const project = sessionsDb.getById(db, row.session_id)?.name;
  return { ...composeThreadTitle(project, row.label, row.type), sessionId: row.session_id };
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
