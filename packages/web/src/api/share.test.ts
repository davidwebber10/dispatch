import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiError } from './client';
import { approvePrompt, shareApi, shareErrorText, sharePromptImageUrl } from './share';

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

test('GET and POST on /api/terminals/:tid/share; PATCH and DELETE on /share/:mode', async () => {
  mockJson({ view: null, interact: null });
  mockJson({ id: 'a', mode: 'interact' });
  mockJson({ id: 'a', mode: 'interact' });
  mockJson({ ok: true });
  expect(await shareApi.getThreadShares('t1')).toEqual({ view: null, interact: null });
  expect(await shareApi.startThreadShare('t1', { mode: 'interact', tools: ['Read'], minutes: 60, approval: 'ask', history: false })).toEqual({ id: 'a', mode: 'interact' });
  await shareApi.changeThreadShare('t1', 'interact', { minutes: 60 });
  await shareApi.stopThreadShare('t1', 'view');
  expect(call(0)[0]).toBe('/api/terminals/t1/share');
  expect(call(0)[1].method).toBe('GET');
  expect(call(1)[0]).toBe('/api/terminals/t1/share');
  expect(call(1)[1].method).toBe('POST');
  expect(JSON.parse(call(1)[1].body as string)).toEqual({ mode: 'interact', tools: ['Read'], minutes: 60, approval: 'ask', history: false });
  expect(call(2)[0]).toBe('/api/terminals/t1/share/interact');
  expect(call(2)[1].method).toBe('PATCH');
  expect(JSON.parse(call(2)[1].body as string)).toEqual({ minutes: 60 });
  expect(call(3)[0]).toBe('/api/terminals/t1/share/view');
  expect(call(3)[1].method).toBe('DELETE');
});

test('PATCH never sends mode, even when a caller slips one in', async () => {
  mockJson({ id: 'a' });
  await shareApi.changeThreadShare('t1', 'view', { minutes: null, mode: 'interact' } as never);
  const body = JSON.parse(call()[1].body as string);
  expect(body).toEqual({ minutes: null });
  expect('mode' in body).toBe(false);
});

test('PATCH sends history (the Show earlier messages switch of a live link)', async () => {
  mockJson({ share: { id: 'a' } });
  await shareApi.changeThreadShare('t1', 'interact', { history: true });
  expect(JSON.parse(call()[1].body as string)).toEqual({ history: true });
});

test('PATCH sends maskSecrets (the Hide secrets switch)', async () => {
  mockJson({ id: 'a' });
  await shareApi.changeThreadShare('t1', 'view', { maskSecrets: false });
  expect(JSON.parse(call()[1].body as string)).toEqual({ maskSecrets: false });
});

test('an older daemon: { share } goes under its own mode, and a wrapped POST answer is unwrapped', async () => {
  mockJson({ share: { id: 'a', mode: 'interact' } });
  mockJson({ share: { id: 'b', mode: 'view' } });
  expect(await shareApi.getThreadShares('t1')).toEqual({ view: null, interact: { id: 'a', mode: 'interact' } });
  expect(await shareApi.startThreadShare('t1', { mode: 'view', tools: [], minutes: 60, approval: 'filter', history: false })).toEqual({ id: 'b', mode: 'view' });
});

test('approve and decline POST to the prompt routes of the share', async () => {
  mockJson({ ok: true });
  mockJson({ ok: true });
  await shareApi.approveSharePrompt('abc', 'p1', 1);
  await shareApi.declineSharePrompt('abc', 'p2');
  expect(call(0)[0]).toBe('/api/shares/abc/prompts/p1/approve');
  expect(call(0)[1].method).toBe('POST');
  expect(call(1)[0]).toBe('/api/shares/abc/prompts/p2/decline');
});

test('approve always sends the revision the owner saw (Fable H1), with { text } for an edit; approvePrompt is the same call', async () => {
  mockJson({ ok: true });
  mockJson({ ok: true });
  await shareApi.approveSharePrompt('abc', 'p1', 2, 'my words');
  await approvePrompt('a b', 'p/2', 3);
  expect(call(0)[0]).toBe('/api/shares/abc/prompts/p1/approve');
  expect(JSON.parse(String(call(0)[1].body))).toEqual({ rev: 2, text: 'my words' });
  expect(call(1)[0]).toBe('/api/shares/a%20b/prompts/p%2F2/approve');
  expect(JSON.parse(String(call(1)[1].body))).toEqual({ rev: 3 });
});

test('shareErrorText: a changed message (409) and a missing revision are in plain words', () => {
  expect(shareErrorText(new Error('POST /api/shares/a/prompts/p/approve failed: 409 — prompt_changed'))).toBe('The message changed. Read it again before you approve.');
  expect(shareErrorText(new Error('POST /api/shares/a/prompts/p/approve failed: 400 — bad_rev'))).toBe('Reload the page, then approve again.');
});

test('Allow images: PATCH sends images; approve can remove the image (image: false); the image URL of a prompt', async () => {
  mockJson({ id: 'a' });
  mockJson({ ok: true });
  mockJson({ ok: true });
  await shareApi.changeThreadShare('t1', 'interact', { images: true });
  await shareApi.approveSharePrompt('abc', 'p1', 4, undefined, { dropImage: true });
  await shareApi.approveSharePrompt('abc', 'p1', 5, 'my words', { dropImage: true });
  expect(JSON.parse(call(0)[1].body as string)).toEqual({ images: true });
  expect(JSON.parse(String(call(1)[1].body))).toEqual({ rev: 4, image: false });
  expect(JSON.parse(String(call(2)[1].body))).toEqual({ rev: 5, text: 'my words', image: false });
  expect(sharePromptImageUrl('a b', 'p/1')).toBe('/api/shares/a%20b/prompts/p%2F1/image');
});

test('shareErrorText: images that do not fit the link are in plain words', () => {
  expect(shareErrorText(new Error('400 — bad_images'))).toBe('Images need an Interact link on a Pretty thread, with Ask me or AI filter.');
});

test('shareErrorText: a bad edit is in plain words', () => {
  expect(shareErrorText(new Error('POST /api/shares/a/prompts/p/approve failed: 400 — bad_text'))).toBe('The edited message is empty or too long.');
});

test('shareErrorText: each daemon code in plain words; an unknown error keeps its message', () => {
  expect(shareErrorText(new Error('POST /api/terminals/t1/share failed: 409 — exists'))).toBe('This link is already live.');
  expect(shareErrorText(new Error('POST /api/terminals/t1/share failed: 400 — interact_not_allowed'))).toBe('Interact needs a Claude thread.');
  expect(shareErrorText(new Error('PATCH x failed: 400 — mode_fixed'))).toBe('A link keeps its mode. End it and make a new one.');
  expect(shareErrorText(new Error('PATCH x failed: 404 — no_share'))).toBe('This link has ended.');
  expect(shareErrorText(new Error('PATCH x failed: 429 — share_server_busy'))).toBe('The share server is busy. Try again in a moment.');
  expect(shareErrorText(new Error('POST x failed: 404 — no_viewer_turn'))).toBe("No viewer's message is running now.");
  expect(shareErrorText(new ApiError('x', 410, 'share_gone'))).toBe('This link has ended on the share server.');
  expect(shareErrorText(new Error('network down'))).toBe('network down');
});
