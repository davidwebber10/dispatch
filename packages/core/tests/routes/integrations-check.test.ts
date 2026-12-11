import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { createIntegrationsRouter } from '../../src/routes/integrations.js';
import { IntegrationsService } from '../../src/integrations/service.js';
import type { IntegrationHealth } from '../../src/integrations/health.js';
import type { LiveIntegrations } from '../../src/integrations/live-servers.js';

function app() {
  const d = new Database(':memory:'); initSchema(d);
  const svc = new IntegrationsService(d, null, () => true);
  // A stand-in for the check: the server needs a sign-in, as a 401 would say.
  const state = new Map<string, string>();
  const health = {
    status: (i: any) => (state.has(i.id) ? { state: state.get(i.id) } : null),
    check: vi.fn(async (i: any) => { svc.markOAuth(i.id); state.set(i.id, 'needs_sign_in'); return { state: 'needs_sign_in' }; }),
    checkAll: vi.fn(async (rows: any[]) => { for (const r of rows) await health.check(r); }),
    forget: vi.fn(),
  };
  const live = { added: vi.fn(async () => ({ updated: [{ id: 't1', label: 'one', type: 'claude-code' }], needRestart: [{ id: 't2', label: 'two', type: 'codex', busy: false }] })) };
  const a = express();
  a.use(express.json());
  a.use('/api/integrations', createIntegrationsRouter(svc, null, { health: health as unknown as IntegrationHealth, live: live as unknown as LiveIntegrations }));
  return { a, svc, health, live };
}

describe('integrations routes: the check and the running threads', () => {
  it('POST / checks the new row at once and answers what the running threads got', async () => {
    const { a, health, live } = app();
    const res = await request(a).post('/api/integrations').send({ type: 'remote', name: 'zendesk', url: 'https://mcp.example.com/mcp' });
    expect(res.status).toBe(200);
    expect(health.check).toHaveBeenCalledTimes(1);
    expect(live.added).toHaveBeenCalledWith(['zendesk']);
    expect(res.body.live).toEqual({ updated: [{ id: 't1', label: 'one', type: 'claude-code' }], needRestart: [{ id: 't2', label: 'two', type: 'codex', busy: false }] });
  });

  it('POST /:id/check answers the row as it is now: marked OAuth, needs sign-in', async () => {
    const { a, svc } = app();
    const row = svc.add({ type: 'remote', name: 'zendesk', url: 'https://mcp.example.com/mcp' });
    const res = await request(a).post(`/api/integrations/${row.id}/check`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: row.id, auth: { oauth: true }, status: { state: 'needs_sign_in' } });
  });

  it('POST /check checks every row that is on and lists them', async () => {
    const { a, svc, health } = app();
    svc.add({ type: 'remote', name: 'one', url: 'https://one.example.com/mcp' });
    const off = svc.add({ type: 'remote', name: 'two', url: 'https://two.example.com/mcp' });
    svc.setEnabled(off.id, false);
    const res = await request(a).post('/api/integrations/check').send({});
    expect(res.status).toBe(200);
    expect(health.checkAll).toHaveBeenCalledTimes(1);
    expect(res.body.integrations.find((i: any) => i.name === 'one').status).toEqual({ state: 'needs_sign_in' });
  });

  it('turning a row on reaches the running threads; turning it off does not', async () => {
    const { a, svc, live } = app();
    const row = svc.add({ type: 'remote', name: 'zendesk', url: 'https://mcp.example.com/mcp' });
    await request(a).patch(`/api/integrations/${row.id}`).send({ enabled: false });
    expect(live.added).not.toHaveBeenCalled();
    const on = await request(a).patch(`/api/integrations/${row.id}`).send({ enabled: true });
    expect(live.added).toHaveBeenCalledWith(['zendesk']);
    expect(on.body.live.needRestart).toHaveLength(1);
  });

  it('the MCP route of a row named "check" is not taken by the check route', async () => {
    const { a, health } = app();
    const res = await request(a).post('/api/integrations/mcp/check').send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(health.check).not.toHaveBeenCalled();
    expect(res.status).toBe(403); // the MCP route answers: only a thread on this machine calls it
  });
});
