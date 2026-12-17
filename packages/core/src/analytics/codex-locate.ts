import fs from 'fs';
import path from 'path';
import { codexSessionsRoot, codexArchivedRoot } from '../platform/codex-home.js';

/**
 * Find a Codex transcript from the thread id Dispatch stores.
 *
 * The uuid in `rollout-<timestamp>-<uuid>.jsonl` IS the external_id — verified
 * against real rows. `session_index.jsonl` looks like the obvious answer and is not:
 * it went stale in June and carries no path field.
 *
 * The date directories are LOCAL time while `terminals.created_at` is UTC, so a
 * session started late in the evening sits in a bucket a naive UTC conversion would
 * never look in. Hence a walk over all buckets rather than a computed path. It reads
 * directory entries only — no file contents — which measured 0.00s over 441 files.
 */
export function locateCodexTranscript(
  externalId: string,
  roots: { sessions?: string; archived?: string } = {},
): string | undefined {
  if (!externalId) return undefined;
  const suffix = `-${externalId}.jsonl`;

  const inDir = (dir: string): string | undefined => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const hit = inDir(full);
        if (hit) return hit;
      } else if (e.name.startsWith('rollout-') && e.name.endsWith(suffix)) {
        return full;
      }
    }
    return undefined;
  };

  return inDir(roots.sessions ?? codexSessionsRoot()) ?? inDir(roots.archived ?? codexArchivedRoot());
}

/**
 * Whether one Codex login holds a conversation: `home` is its CODEX_HOME. Codex compresses the file of an
 * older conversation (`….jsonl.zst`) and can archive it; both still belong to that login. Reads names only.
 * Null: a folder is there and could not be read, so nobody can say. A folder that is not there holds nothing.
 */
export function codexHomeHolds(home: string, externalId: string): boolean | null {
  if (!home || !externalId) return false;
  const ends = [`-${externalId}.jsonl`, `-${externalId}.jsonl.zst`];
  let unread = false;
  for (const name of ['sessions', 'archived_sessions']) {
    const dir = path.join(home, name);
    let names: string[];
    try { names = fs.readdirSync(dir, { recursive: true }) as string[]; } catch (err) {
      // A day folder that went away during the walk is an unread folder, not an empty one.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT' || fs.existsSync(dir)) unread = true;
      continue;
    }
    if (names.some((n) => { const b = path.basename(n); return b.startsWith('rollout-') && ends.some((e) => b.endsWith(e)); })) return true;
  }
  return unread ? null : false;
}
