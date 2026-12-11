import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { contentSecurityPolicy, securityHeaders } from '../auth/security-headers.js';
import { setFileHeaders, HTML_SANDBOX_CSP } from './active-content.js';

// Owner, 2026-11-25: an HTML page in the Inbox opened white. The app shows it in an <iframe> of its own
// origin, and the daemon's global X-Frame-Options: DENY forbade every frame. A file the app shows in its
// viewer may be framed by its own origin (SAMEORIGIN), and by no other; the page keeps its sandbox.
// 2026-12-10: a pdf stayed blocked, because the global policy also says frame-ancestors 'none'. So these
// tests run behind the daemon's real global headers, and read BOTH frame headers.
const headersOf = async (mime: string, policy?: string) => {
  const app = express().use(securityHeaders);
  app.get('/file', (_req, res) => { setFileHeaders(res, mime, policy); res.end('x'); });
  return (await request(app).get('/file').set('Host', 'localhost:3456')).headers;
};
const APP_POLICY = contentSecurityPolicy('localhost:3456');

describe('setFileHeaders', () => {
  it('lets the same origin frame an HTML file, and keeps the HTML sandbox', async () => {
    const h = await headersOf('text/html', HTML_SANDBOX_CSP);
    expect(h['x-frame-options']).toBe('SAMEORIGIN');
    expect(h['content-security-policy']).toBe(HTML_SANDBOX_CSP);
    expect(h['content-security-policy']).not.toMatch(/allow-same-origin/);
    expect(h['x-content-type-options']).toBe('nosniff');
  });

  it.each(['application/pdf', 'application/pdf; charset=utf-8'])('lets the same origin, and no other, frame a pdf (%s)', async (mime) => {
    const h = await headersOf(mime);
    expect(h['x-frame-options']).toBe('SAMEORIGIN');
    expect(APP_POLICY).toContain("frame-ancestors 'none'");
    expect(h['content-security-policy']).toBe(APP_POLICY.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
    expect(h['x-content-type-options']).toBe('nosniff');
  });

  it.each(['image/png', 'text/plain', 'text/markdown', 'application/octet-stream'])("keeps the app's whole policy, with frame-ancestors 'none', on %s", async (mime) => {
    expect((await headersOf(mime))['content-security-policy']).toBe(APP_POLICY);
  });
});
