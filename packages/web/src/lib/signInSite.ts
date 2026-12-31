/**
 * What the sign-in banner says about a link: the host, a plain name for a sign-in page it knows,
 * and whether an address is the CLI's own callback on the daemon's machine.
 */

/**
 * Sign-in pages by EXACT host (or `*.` for a domain where every host belongs to the company). Never a
 * loose suffix: anyone can host a page under amazonaws.com or google.com, and "Sign in to AWS" over
 * such a page would vouch for it. A host that is not here shows as its host name only.
 */
const SITES: readonly (readonly [string, readonly RegExp[]])[] = [
  ['AWS', [/^oidc\.[a-z0-9-]+\.amazonaws\.com$/, /^device\.sso\.[a-z0-9-]+\.amazonaws\.com$/, /^[a-z0-9-]+\.awsapps\.com$/, /^([a-z0-9-]+\.)?signin\.aws\.amazon\.com$/]],
  ['GitHub', [/^github\.com$/]],
  ['Claude', [/^claude\.ai$/, /^(platform\.)?claude\.com$/, /^console\.anthropic\.com$/]],
  ['OpenAI', [/^auth\.openai\.com$/, /^chatgpt\.com$/]],
  ['Grok', [/^(auth|accounts)\.x\.ai$/]],
  ['Google', [/^accounts\.google\.com$/]],
  ['Microsoft', [/^login\.microsoftonline\.com$/, /^login\.live\.com$/]],
  ['Atlassian', [/^(auth|id|mcp)\.atlassian\.com$/]],
  ['Shopify', [/^(accounts|admin)\.shopify\.com$/]],
  ['Slack', [/^slack\.com$/]],
  ['Notion', [/^(www\.)?notion\.so$/, /^(api|mcp)\.notion\.com$/]],
  ['Linear', [/^(mcp\.)?linear\.app$/]],
  ['Figma', [/^www\.figma\.com$/]],
  ['Vercel', [/^vercel\.com$/]],
  ['Cloudflare', [/^dash\.cloudflare\.com$/]],
  ['GitLab', [/^gitlab\.com$/]],
  ['Doppler', [/^dashboard\.doppler\.com$/]],
];

/** The host (with its port), as the browser reads it: no user info, and punycode for a look-alike name. */
export function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** A plain name for a known https sign-in page, else null. */
export function signInSite(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.port) return null;
  return SITES.find(([, hosts]) => hosts.some((h) => h.test(u.hostname)))?.[0] ?? null;
}

/** Same rule as the daemon's callback route (core auth/service.ts isLoopbackHost). */
export const isLoopback = (hostname: string): boolean => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);

/**
 * The CLI's callback address from what the user pasted, or null when it is something else. Safari's
 * address bar copies `localhost:39461/…` without its scheme, so that is added. Checked here so a
 * wrong clipboard (a password, a note) is never sent to the daemon.
 */
export function callbackAddress(raw: string): string | null {
  const text = raw.trim();
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && isLoopback(u.hostname) ? url : null;
  } catch {
    return null;
  }
}

/** A web address (with or without its scheme), as opposed to a note or a password. */
export const looksLikeAddress = (raw: string): boolean => /^(https?:\/\/\S+|[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?\/\S*)$/i.test(raw.trim());
