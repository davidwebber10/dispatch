#!/usr/bin/env node
// A fake APNs server: plain-text HTTP/2 on 127.0.0.1. vitest imports `startFakeApns`; the end-to-end check of
// the 4.22.0 plan runs it as a program (`node scripts/fake-apns.mjs --port N`) and points the daemon at it with
// DISPATCH_APNS_ORIGIN. It never talks to Apple.
//
// Default answer: status 200 with an empty body. A test changes the answer with `respond(fn)`. A non-200 answer
// has the body {"reason": "<reason>"}, as Apple sends it.
import http2 from 'node:http2';
import { fileURLToPath } from 'node:url';

/**
 * @param {{ port?: number, onRequest?: (r: { path: string, headers: Record<string, string>, body: string }) => void }} [opts]
 */
export function startFakeApns(opts = {}) {
  /** @type {{ path: string, headers: Record<string, string>, body: string }[]} */
  const requests = [];
  /** @type {null | ((r: { path: string, headers: Record<string, string>, body: string }) => { status: number, reason?: string, delayMs?: number })} */
  let answer = null;
  const sessions = new Set();
  const timers = new Set();
  const server = http2.createServer();
  server.on('session', (s) => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
    s.on('error', () => { /* a client that went away */ });
  });
  server.on('stream', (stream, rawHeaders) => {
    /** @type {Record<string, string>} */
    const headers = {};
    for (const [k, v] of Object.entries(rawHeaders)) if (typeof v === 'string') headers[k] = v;
    stream.on('error', () => { /* the client closed the stream (a timeout) */ });
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => {
      const req = { path: headers[':path'] ?? '', headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(req);
      try { opts.onRequest?.(req); } catch { /* a printer that failed must not stop the answer */ }
      const a = (answer ? answer(req) : null) ?? { status: 200 };
      const reply = () => {
        if (stream.destroyed || stream.closed) return;
        try {
          if (a.status === 200) { stream.respond({ ':status': 200 }); stream.end(); return; }
          stream.respond({ ':status': a.status, 'content-type': 'application/json' });
          stream.end(JSON.stringify(a.reason === undefined ? {} : { reason: a.reason }));
        } catch { /* the stream went away meanwhile */ }
      };
      if (a.delayMs && a.delayMs > 0) {
        const t = setTimeout(() => { timers.delete(t); reply(); }, a.delayMs);
        timers.add(t);
      } else reply();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        requests,
        respond(fn) { answer = fn; },
        close() {
          for (const t of timers) clearTimeout(t);
          timers.clear();
          return new Promise((done) => {
            server.close(() => done());
            for (const s of sessions) s.destroy();
          });
        },
      });
    });
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const i = process.argv.indexOf('--port');
  const port = i >= 0 ? Number(process.argv[i + 1]) : 0;
  const fake = await startFakeApns({
    port,
    onRequest(r) {
      let payload = r.body;
      try { payload = JSON.parse(r.body); } catch { /* keep the text */ }
      process.stdout.write(JSON.stringify({ path: r.path, topic: r.headers['apns-topic'] ?? null, collapseId: r.headers['apns-collapse-id'] ?? null, payload }) + '\n');
    },
  });
  process.stdout.write(`fake-apns listening on ${fake.port}\n`);
  const stop = () => { void fake.close().then(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
