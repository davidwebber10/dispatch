// Guards tests/harness/loopback-listen.ts: in the test process a server started without a host listens on
// 127.0.0.1, so a request to 127.0.0.1:<port> cannot reach another program on the same port.
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import net from 'node:net';
import request from 'supertest';
import { WebSocketServer } from 'ws';
import { listenOnAllAddresses, withLoopbackHost } from './loopback-listen.js';

const open: net.Server[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined))))); });

const listening = (s: net.Server, ...args: unknown[]) => new Promise<string>((resolve, reject) => {
  open.push(s);
  s.once('error', reject);
  s.once('listening', () => resolve((s.address() as net.AddressInfo).address));
  (s.listen as (...a: unknown[]) => unknown)(...args);
});

describe('loopback-listen setup', () => {
  it('a port-0 listen with no host binds 127.0.0.1, in every call shape', async () => {
    expect(await listening(http.createServer(), 0)).toBe('127.0.0.1');
    expect(await listening(http.createServer(), 0, () => {})).toBe('127.0.0.1');
    expect(await listening(http.createServer(), 0, undefined, () => {})).toBe('127.0.0.1');
    expect(await listening(http.createServer(), { port: 0 })).toBe('127.0.0.1');
    expect(await listening(http.createServer())).toBe('127.0.0.1');
    expect(await listening(net.createServer(), () => {})).toBe('127.0.0.1');
  });

  it('express app.listen(0) binds 127.0.0.1, and the address is there on the next line (supertest relies on it)', async () => {
    const s = express().listen(0);
    open.push(s);
    expect(s.address()).toMatchObject({ address: '127.0.0.1' });
    await new Promise((r) => s.once('listening', r));
    expect((s.address() as net.AddressInfo).address).toBe('127.0.0.1');
  });

  it('a request to 127.0.0.1 reaches this server, not a program that holds 127.0.0.1 on another port', async () => {
    const s = http.createServer((_q, r) => r.end('mine'));
    await listening(s, 0);
    const port = (s.address() as net.AddressInfo).port;
    // Nobody else can hold 127.0.0.1 on this port now: the bind is exclusive.
    const other = net.createServer();
    await expect(listening(other, port, '127.0.0.1')).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const body = await new Promise<string>((resolve, reject) => http.get(`http://127.0.0.1:${port}/`, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => resolve(b)); }).on('error', reject));
    expect(body).toBe('mine');
  });

  it('other dns lookups are not changed', async () => {
    const dns = await import('node:dns');
    const r = await new Promise<string>((resolve, reject) => dns.lookup('127.0.0.1', (e, a) => (e ? reject(e) : resolve(a))));
    expect(r).toBe('127.0.0.1');
  });

  it("supertest's own server binds 127.0.0.1", async () => {
    const app = express();
    app.get('/', (req, res) => { res.json({ local: req.socket.localAddress }); });
    const res = await request(app).get('/');
    expect(res.body.local).toBe('127.0.0.1');
  });

  it('a ws server with a port and no host binds 127.0.0.1', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise((r) => wss.once('listening', r));
    expect((wss.address() as net.AddressInfo).address).toBe('127.0.0.1');
    await new Promise((r) => wss.close(r));
  });

  it('an explicit host wins', async () => {
    expect(await listening(http.createServer(), 0, '0.0.0.0')).toBe('0.0.0.0');
    expect(await listening(http.createServer(), { port: 0, host: '0.0.0.0' })).toBe('0.0.0.0');
  });

  it('a server marked with listenOnAllAddresses keeps the wildcard bind', async () => {
    expect(['::', '0.0.0.0']).toContain(await listening(listenOnAllAddresses(http.createServer()), 0));
  });

  it('a pipe path and a handle are left alone', () => {
    expect(withLoopbackHost(['/tmp/x.sock'])).toEqual(['/tmp/x.sock']);
    const handle = { fd: 3 };
    expect(withLoopbackHost([handle])).toEqual([handle]);
    expect(withLoopbackHost([{ path: '/tmp/x.sock' }])).toEqual([{ path: '/tmp/x.sock' }]);
    expect(withLoopbackHost([0, 511])).toEqual([0, '127.0.0.1', 511]);
  });
});
