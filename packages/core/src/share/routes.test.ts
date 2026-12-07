// The owner's image route and the approve body's `image: false` (spec 2026-12-01-share-viewer-images-design.md).
import { describe, expect, test } from 'vitest';
import express from 'express';
import request from 'supertest';
import { KeyRegistry } from '../auth/principals.js';
import { nullKeyScope } from '../auth/key-scope.js';
import { createPrincipalMiddleware } from '../auth/request-principal.js';
import { createShareRouter } from './routes.js';
import type { ShareService } from './service.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function build(fake: Partial<ShareService>) {
  const registry = new KeyRegistry();
  const app = express();
  app.use(createPrincipalMiddleware({ registry, scope: { ...nullKeyScope }, via: 'test' }));
  app.use(express.json());
  app.use('/api', createShareRouter(fake as ShareService));
  return { app, registry };
}

describe('share routes: viewer images', () => {
  test('GET the waiting image: the canonical bytes, its type, no-store, nosniff and a closed CSP', async () => {
    const { app } = build({ promptImage: (id, pid) => (id === 's1' && pid === 'p1' ? { mediaType: 'image/png', data: PNG } : null) });
    const res = await request(app).get('/api/shares/s1/prompts/p1/image').buffer(true).parse((r, cb) => {
      const parts: Buffer[] = []; r.on('data', (c: Buffer) => parts.push(c)); r.on('end', () => cb(null, Buffer.concat(parts)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
    expect(Buffer.compare(res.body as Buffer, PNG)).toBe(0);
    expect((await request(app).get('/api/shares/s1/prompts/nope/image')).status).toBe(404);
  });

  test('a thread key cannot read a viewer image', async () => {
    const { app, registry } = build({ promptImage: () => ({ mediaType: 'image/png', data: PNG }) });
    const { key } = registry.mint({ kind: 'thread', terminalId: 't1' });
    expect((await request(app).get('/api/shares/s1/prompts/p1/image').set('Authorization', `Bearer ${key}`)).status).toBe(403);
  });

  test('approve passes the body on: `rev`, the edit and `image: false` (the owner removes the image)', async () => {
    const calls: unknown[][] = [];
    const { app } = build({ approve: (...a: unknown[]) => { calls.push(a); return true; } } as Partial<ShareService>);
    const res = await request(app).post('/api/shares/s1/prompts/p1/approve').send({ rev: 2, text: 'hi', image: false });
    expect(res.status).toBe(200);
    expect(calls).toEqual([['s1', 'p1', { rev: 2, text: 'hi', image: false }]]);
  });
});
