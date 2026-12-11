import type { Response } from 'express';

/**
 * File types a browser runs or renders as a page when it is opened in a tab: markup that can carry a
 * script. SVG is the one people forget, because it also works as an image.
 */
const ACTIVE_TYPES = new Set([
  'image/svg+xml', 'text/html', 'application/xhtml+xml', 'text/xml', 'application/xml', 'text/xsl', 'application/xslt+xml',
]);

/** An HTML file a thread made runs with an opaque origin: no cookie, no app API, no framing of the app. */
export const HTML_SANDBOX_CSP = 'sandbox allow-scripts allow-popups allow-forms allow-modals';

export function isActiveContent(mime: string): boolean {
  return ACTIVE_TYPES.has(mime.split(';')[0].trim().toLowerCase()) || /\+xml$/i.test(mime.split(';')[0].trim());
}

/**
 * Headers for a response that sends a file the user or a thread made. Every such response says
 * `nosniff`, so the browser keeps the type we send. An active type is also sandboxed: opened directly in
 * a tab it gets an opaque origin, so a script inside it has no cookie, no app API and no access to the
 * app's page. The policy applies inside an `<iframe>` too. An `<img>` is not affected, so images still show.
 * `sandboxPolicy` overrides the policy for a type that needs more (HTML previews allow scripts).
 */
export function setFileHeaders(res: Response, mime: string, sandboxPolicy = 'sandbox'): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The app shows an HTML page or a pdf in an <iframe> of its own origin (the file viewer). The global
  // X-Frame-Options: DENY (auth/security-headers.ts) forbade that frame, so the page opened white (owner,
  // 2026-11-25). A page of the same origin may frame it; no other origin may. That is the whole origin, not the
  // daemon's base path: a header cannot name a path. An HTML page still runs in its sandbox, in an opaque
  // origin with no access to the app.
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (isActiveContent(mime)) res.setHeader('Content-Security-Policy', sandboxPolicy);
  // A pdf keeps the app's own policy, and that one also says frame-ancestors 'none', which a browser obeys
  // before X-Frame-Options: the frame said "refused to connect" (2026-12-10). Only that directive changes.
  else if (/^application\/pdf\s*(;|$)/i.test(mime)) {
    const policy = res.getHeader('Content-Security-Policy');
    if (typeof policy === 'string') res.setHeader('Content-Security-Policy', policy.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
  }
}
