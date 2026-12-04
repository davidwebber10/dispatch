// The owner's display name, sent to the relay so no viewer can join under it (protocol CreateShareBody.ownerName).
import os from 'node:os';
import { spawnSync } from 'node:child_process';

let cached: string | null | undefined;

/** macOS: the account's full name (`id -F`); elsewhere, or when that fails, the user name. Cached. */
export function ownerDisplayName(): string | null {
  if (cached !== undefined) return cached;
  let name = '';
  if (process.platform === 'darwin') {
    try { const r = spawnSync('id', ['-F'], { encoding: 'utf8', timeout: 2000 }); if (r.status === 0) name = r.stdout.trim(); } catch { /* fall back */ }
  }
  if (!name) { try { name = os.userInfo().username; } catch { name = ''; } }
  cached = name ? name.slice(0, 40) : null;
  return cached;
}
