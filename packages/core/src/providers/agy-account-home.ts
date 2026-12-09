import fs from 'fs';
import path from 'path';
import { linkEntries, removeLinksBelow } from './link-entries.js';
import { AGY_LINK_KEYCHAINS } from './account-providers.js';

/**
 * The home folder of an added Antigravity account (spec 2026-12-08, section 5.3; plan Task 12). A
 * thread of the account starts with `HOME=<folder>`, and this folder stands in for the real home:
 *   - each entry of the real home is a link, except `.gemini` and `Library`;
 *   - `Library` is a real folder whose entries are links, except `Keychains` and
 *     `Preferences/com.apple.security.plist` (outcome K; `Preferences` is then a real folder of links),
 *     so the account does not find the first account's keychain item. Outcome N links `Library` whole;
 *   - `.gemini` is a real folder. With a known list of login files it mirrors the real `.gemini`
 *     with those files left out. With NO known login file (the state of this release: Task 11, the
 *     owner test that finds them, has not run) it is EMPTY and holds no link at all, because any of
 *     its files could hold or mark the first account's login.
 * It is made again at each start of a thread of the account (AccountsStore.prepare).
 *
 * Known and accepted: the data dir is inside the real home, so the link `.dispatch` leads back to the
 * account folder. A tool reaches it only through a symlink.
 */

/**
 * The files of `.gemini` that hold or mark a login, relative to `.gemini` (the L1 list of Task 11).
 * Empty: none is known, so `.gemini` is an empty folder. A later, non-empty list is the only change
 * needed to mirror the rest of the real `.gemini` (rules, MCP servers, conversations).
 */
export const AGY_LOGIN_FILES: readonly string[] = [];

/**
 * Outcome N of Task 11: true, `Library` is one link and the account keeps the owner's keychain.
 * Outcome K (assumed until the owner test runs): false, `Library/Keychains` is not linked. The value
 * lives in the provider table (shared with the web, which states the cost on the account's page).
 */
export { AGY_LINK_KEYCHAINS };

/** The files of `Library/Preferences` that name keychains (review A11a): not linked under outcome K. */
export const AGY_KEYCHAIN_PREFERENCE_HOLES: readonly string[] = ['Library/Preferences/com.apple.security.plist'];

export interface AgyAccountHomeSpec {
  /** The account folder (`<dataDir>/agy-accounts/<id>`). Made when absent. */
  dir: string;
  /** The owner's real home folder. */
  realHome: string;
  /** Defaults to AGY_LOGIN_FILES. */
  loginFiles?: readonly string[];
  /** Defaults to AGY_LINK_KEYCHAINS. */
  linkKeychains?: boolean;
}

function lstat(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

/** Build or refresh the account's home folder. Never throws; never writes into the real home. */
export function refreshAgyAccountHome(spec: AgyAccountHomeSpec): void {
  const loginFiles = spec.loginFiles ?? AGY_LOGIN_FILES;
  const linkKeychains = spec.linkKeychains ?? AGY_LINK_KEYCHAINS;
  const { dir, realHome } = spec;
  try {
    const st = lstat(dir);
    // An account folder that is a link or a file is never written through.
    if (st && (st.isSymbolicLink() || !st.isDirectory())) return;
    if (!st) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
    const mirrorGemini = loginFiles.length > 0;
    const holes = [
      ...(mirrorGemini ? loginFiles.map((f) => `.gemini/${f}`) : ['.gemini']),
      // Outcome K: no keychain of the first login. `com.apple.security.plist` can list keychains by full
      // path (the search list), which would reach the first login's keychain too (review A11a).
      ...(linkKeychains ? [] : ['Library/Keychains', ...AGY_KEYCHAIN_PREFERENCE_HOLES]),
    ];
    const realFolders = [...(mirrorGemini ? ['.gemini'] : []), ...(linkKeychains ? [] : ['Library'])];
    linkEntries(realHome, dir, holes, realFolders);
    // `.gemini` is always a real folder, also when the real home has none (the sign-in writes there).
    const gemini = path.join(dir, '.gemini');
    const g = lstat(gemini);
    if (g?.isSymbolicLink()) { try { fs.unlinkSync(gemini); } catch { return; } }
    if (!lstat(gemini)) { try { fs.mkdirSync(gemini, { mode: 0o700 }); } catch { /* best effort */ } }
    // No known login file: no link at all in `.gemini` (one from an earlier, longer list goes too).
    // Only the mirror's links: a link that agy made in its own .gemini stays (review A7).
    if (!mirrorGemini) removeLinksBelow(gemini, path.join(realHome, '.gemini'));
  } catch { /* best effort: a thread still starts, and the CLI says what it misses */ }
}
