// packages/core/src/limits/account.ts
// Which login a provider CLI is signed in with right now, so a limit figure from one account is
// never shown as current after the owner switches to another. Reads the CLI's own local files.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { codexHome } from '../platform/codex-home.js';
import { ORG_PLANS } from './claude-usage.js';

const cache = new Map<string, { sig: string; id: string }>();

/** One string from a JSON file, cached by the file's mtime and size. `what` keeps two reads of one file apart. '' when it cannot be read. */
function readId(file: string, pick: (json: any) => unknown, what = 'id'): string {
  try {
    const st = fs.statSync(file);
    const sig = `${st.mtimeMs}:${st.size}`;
    const key = `${what}\0${file}`;
    const hit = cache.get(key);
    if (hit?.sig === sig) return hit.id;
    const v = pick(JSON.parse(fs.readFileSync(file, 'utf-8')));
    const id = typeof v === 'string' ? v : '';
    cache.set(key, { sig, id });
    return id;
  } catch { return ''; }
}

const claudeJson = (env: NodeJS.ProcessEnv, home: string): string =>
  env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');

/**
 * Claude Code: `oauthAccount.accountUuid` in `.claude.json`, with the `organizationUuid` when there is one.
 * The account uuid is the person, the same in each organization they belong to: a person in a personal
 * Ultra org and a Team org signs the CLI in to one of them, and the limits are the org's (2026-12-01:
 * the CLI moved from personal Ultra to the POLYWOOD Team seat and the card kept "Ultra"). '' when it cannot be told.
 */
export function claudeAccountId(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return readId(claudeJson(env, home), (j) => {
    const o = j?.oauthAccount;
    const person = o?.accountUuid ?? o?.emailAddress;
    if (typeof person !== 'string' || !person) return person;
    return typeof o?.organizationUuid === 'string' && o.organizationUuid ? `${person}:${o.organizationUuid}` : person;
  });
}

/**
 * The plan of a Claude Code login, from its own `.claude.json` (plan 2026-12-21, 2.5): `oauthAccount.planDisplayName`
 * (`Ultra`), else the organization type through the same names as the profile (`claude_team` is `Team`). '' when the
 * file cannot be read or names no plan: a caller keeps the plan it had (a failed read must not rename the plan).
 */
export function claudePlanName(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return readId(claudeJson(env, home), (j) => {
    const o = j?.oauthAccount;
    if (typeof o?.planDisplayName === 'string' && o.planDisplayName) return o.planDisplayName;
    return typeof o?.organizationType === 'string' ? ORG_PLANS[o.organizationType] : undefined;
  }, 'plan');
}

/** Codex: `tokens.account_id` in `auth.json`. '' when it cannot be told. */
export function codexAccountId(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const file = path.join(codexHome(env, home), 'auth.json');
  return readId(file, (j) => j?.tokens?.account_id);
}

export function accountIdFor(provider: string): string {
  return provider === 'claude-code' ? claudeAccountId() : provider === 'codex' ? codexAccountId() : '';
}

/** A headless box signs in with an injected token, not the CLI's own file: the account is that token (hashed, never stored raw). */
export function tokenAccountId(token: string | null | undefined): string {
  return token ? `token:${createHash('sha256').update(token).digest('hex').slice(0, 16)}` : '';
}

/** When the Codex login file was last written: figures a Codex session file holds from before that may belong to another account. */
export function codexLoginChangedAt(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): number {
  try { return fs.statSync(path.join(codexHome(env, home), 'auth.json')).mtimeMs; } catch { return 0; }
}
