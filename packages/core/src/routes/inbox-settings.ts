import type { Router } from 'express';
import type Database from 'better-sqlite3';
import { policyRouter } from '../auth/route-policy.js';
import { getInboxAutoDelete, setInboxAutoDelete, INBOX_AUTO_DELETE_DAYS } from '../inbox/auto-delete.js';

/** GET/PUT /api/settings/inbox: the Inbox auto-delete switch and its period (Settings > Inbox). */
export function createInboxSettingsRouter(db: Database.Database): Router {
  const router = policyRouter();
  const view = () => ({ autoDelete: getInboxAutoDelete(db), periods: INBOX_AUTO_DELETE_DAYS });
  router.get('/', (_req, res) => { res.json(view()); });
  router.put('/', (req, res) => {
    const b = (req.body?.autoDelete ?? {}) as { enabled?: unknown; days?: unknown; includeUnread?: unknown };
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') { res.status(400).json({ error: 'autoDelete.enabled must be a boolean' }); return; }
    if (b.includeUnread !== undefined && typeof b.includeUnread !== 'boolean') { res.status(400).json({ error: 'autoDelete.includeUnread must be a boolean' }); return; }
    if (b.days !== undefined && !(typeof b.days === 'number' && INBOX_AUTO_DELETE_DAYS.includes(b.days))) {
      res.status(400).json({ error: `autoDelete.days must be one of ${INBOX_AUTO_DELETE_DAYS.join(', ')}` }); return;
    }
    setInboxAutoDelete(db, { enabled: b.enabled as boolean | undefined, days: b.days as number | undefined, includeUnread: b.includeUnread as boolean | undefined });
    res.json(view());
  });
  return router;
}
