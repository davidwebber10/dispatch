import type Database from 'better-sqlite3';
import type { ApnsEnvironment } from '../push/apns.js';

/**
 * The APNs token of each signed-in device that runs the iPhone app (design 6.1). The row is keyed by the
 * device id of the cookie (auth/devices.ts), so a revoke of that device can remove it. A token is never
 * shown: the owner's list shows the APNs host only.
 */
export interface ApnsDevice { deviceId: string; token: string; environment: ApnsEnvironment; label: string | null; createdAt: string; lastSentAt: string | null }

interface Row { device_id: string; token: string; environment: ApnsEnvironment; label: string | null; created_at: string; last_sent_at: string | null }

/**
 * Store or refresh the token of a device. In one transaction: a row of ANOTHER device with this token goes
 * (a phone that signed in again keeps one row), then the row of this device is inserted or updated. An
 * update keeps `created_at`.
 */
export function upsert(db: Database.Database, d: { deviceId: string; token: string; environment: ApnsEnvironment; label: string | null }): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare('DELETE FROM apns_devices WHERE token = ? AND device_id != ?').run(d.token, d.deviceId);
    db.prepare(`INSERT INTO apns_devices (device_id, token, environment, label, created_at, updated_at)
      VALUES (@deviceId, @token, @environment, @label, @now, @now)
      ON CONFLICT(device_id) DO UPDATE SET token=@token, environment=@environment,
        label=COALESCE(@label, label), updated_at=@now`)
      .run({ deviceId: d.deviceId, token: d.token, environment: d.environment, label: d.label ?? null, now });
  })();
}

/** Every row, oldest first. */
export function list(db: Database.Database): ApnsDevice[] {
  return (db.prepare('SELECT device_id, token, environment, label, created_at, last_sent_at FROM apns_devices ORDER BY created_at ASC, rowid ASC').all() as Row[])
    .map((r) => ({ deviceId: r.device_id, token: r.token, environment: r.environment, label: r.label, createdAt: r.created_at, lastSentAt: r.last_sent_at }));
}

export function markSent(db: Database.Database, deviceId: string): void {
  db.prepare('UPDATE apns_devices SET last_sent_at = ? WHERE device_id = ?').run(new Date().toISOString(), deviceId);
}

/** Returns true when a row was removed. */
export function remove(db: Database.Database, deviceId: string): boolean {
  return db.prepare('DELETE FROM apns_devices WHERE device_id = ?').run(deviceId).changes > 0;
}
