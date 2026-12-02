import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { shareApi } from './share';

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => vi.unstubAllGlobals());

function mockJson(body: unknown, status = 200) {
  (fetch as any).mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });
}
const call = (i = 0) => (fetch as any).mock.calls[i] as [string, RequestInit];

test('getShareServerSettings GETs the settings route', async () => {
  mockJson({ configured: false, url: null, defaults: { mode: 'view', minutes: 120, tools: [] } });
  const s = await shareApi.getShareServerSettings();
  expect(call()[0]).toBe('/api/settings/share-server');
  expect(call()[1].method).toBe('GET');
  expect(s.configured).toBe(false);
});

test('putShareServerSettings PUTs the patch, the secret included', async () => {
  mockJson({ configured: true, url: 'https://lookwith.me', defaults: { mode: 'view', minutes: 120, tools: [] } });
  await shareApi.putShareServerSettings({ url: 'https://lookwith.me', secret: 's3cret' });
  expect(call()[0]).toBe('/api/settings/share-server');
  expect(call()[1].method).toBe('PUT');
  expect(JSON.parse(call()[1].body as string)).toEqual({ url: 'https://lookwith.me', secret: 's3cret' });
});

test('testShareServer POSTs the test route', async () => {
  mockJson({ ok: true, version: '1.0.0' });
  expect(await shareApi.testShareServer()).toEqual({ ok: true, version: '1.0.0' });
  expect(call()[0]).toBe('/api/settings/share-server/test');
  expect(call()[1].method).toBe('POST');
});

test('listShares GETs /api/shares', async () => {
  mockJson({ shares: [] });
  await shareApi.listShares();
  expect(call()[0]).toBe('/api/shares');
});

test('the thread share routes use GET, POST, PATCH and DELETE on /api/terminals/:tid/share', async () => {
  mockJson({ share: null });
  mockJson({ share: { id: 'a' } });
  mockJson({ share: { id: 'a' } });
  mockJson({ ok: true });
  await shareApi.getThreadShare('t1');
  await shareApi.startThreadShare('t1', { mode: 'interact', tools: ['Read'], minutes: 60, approval: 'ask', history: false });
  await shareApi.changeThreadShare('t1', { minutes: 60 });
  await shareApi.stopThreadShare('t1');
  expect(call(0)[0]).toBe('/api/terminals/t1/share');
  expect(call(0)[1].method).toBe('GET');
  expect(call(1)[1].method).toBe('POST');
  expect(JSON.parse(call(1)[1].body as string)).toEqual({ mode: 'interact', tools: ['Read'], minutes: 60, approval: 'ask', history: false });
  expect(call(2)[1].method).toBe('PATCH');
  expect(JSON.parse(call(2)[1].body as string)).toEqual({ minutes: 60 });
  expect(call(3)[1].method).toBe('DELETE');
});

test('approve and decline POST to the prompt routes of the share', async () => {
  mockJson({ ok: true });
  mockJson({ ok: true });
  await shareApi.approveSharePrompt('abc', 'p1');
  await shareApi.declineSharePrompt('abc', 'p2');
  expect(call(0)[0]).toBe('/api/shares/abc/prompts/p1/approve');
  expect(call(0)[1].method).toBe('POST');
  expect(call(1)[0]).toBe('/api/shares/abc/prompts/p2/decline');
});
