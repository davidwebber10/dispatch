#!/usr/bin/env node
// packages/core/src/os/os-mcp-bridge.ts
// The stdio form of ONE company-system MCP server (os/os-servers.ts). A harness that can take a
// loopback HTTP entry with the thread key in a header (Claude Code, the Codex CLI, Codex Pretty,
// OpenCode) reaches the daemon route directly and runs no process; a harness that cannot (Grok, the
// Codex CLI view whose key is a file) runs this bridge, one per system.
//
// It is a pipe, not a server of its own: each JSON-RPC line from the CLI goes to the daemon's
// loopback route POST /api/os/mcp/<system> (DISPATCH_OS_SYSTEM) with the thread's own key
// (DISPATCH_AUTH, or the key file of DISPATCH_AUTH_FILE). The route renames the tools and forwards to
// POLYWOOD OS as the box (os/tools-proxy.ts). Each answer goes back as one line.
//
// When the daemon is not reachable, the bridge stays up: `initialize` is answered locally,
// `tools/list` is empty, a tools call returns a plain error, and the bridge tries again in the
// background. When the list comes back it sends `notifications/tools/list_changed`.
//
// The same bridge serves a shared integration (integrations/shared-proxy.ts): with DISPATCH_MCP_PATH
// (/api/integrations/mcp/<name>) and DISPATCH_MCP_NAME it posts to that route instead.
//
// After `initialize` it also opens the route's event stream (GET, Accept: text/event-stream) and passes
// each notification on it to the CLI: `list_changed` when the person connected this system mid-thread.
import * as readline from 'node:readline';
import http from 'node:http';
import { PLATFORM_NAME } from './platform-name.js';
import { authHeaders } from '../overseer/agency-shared.js';
import { serverNameFor } from './os-servers.js';

type Json = Record<string, any>;

export interface BridgeOptions {
  /** The daemon's address (DISPATCH_API). */
  api: string;
  /** The OS system this bridge serves (DISPATCH_OS_SYSTEM). */
  system: string;
  /** A shared integration instead: the daemon route (DISPATCH_MCP_PATH) and the server's name (DISPATCH_MCP_NAME). */
  integration?: { path: string; name: string };
  write: (line: string) => void;
  fetchImpl?: typeof fetch;
  headers?: (url: string) => Record<string, string> | undefined;
  /** Background retry of a failed tools/list, in ms. 0: off (tests). */
  retryMs?: number;
  /**
   * Open the route's event stream after `initialize` and pass each notification from it to the CLI
   * (`notifications/tools/list_changed` when the person connected the system). Off by default (tests).
   */
  stream?: boolean;
  /** Wait before the event stream is opened again after it dropped, in ms (default 5 s). */
  streamRetryMs?: number;
}

/** The JSON-RPC messages of a text/event-stream chunk sequence: complete events only; the rest is kept. */
export function takeSseMessages(buffer: string): { messages: unknown[]; rest: string } {
  const text = buffer.replace(/\r\n/g, '\n');
  const blocks = text.split('\n\n');
  const rest = blocks.pop() ?? '';
  const messages: unknown[] = [];
  for (const block of blocks) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data.trim()) continue;
    try { messages.push(JSON.parse(data)); } catch { /* not JSON: skipped */ }
  }
  return { messages, rest };
}

const localInit = (system: string) => ({
  protocolVersion: '2025-06-18',
  capabilities: { tools: { listChanged: true } },
  serverInfo: { name: serverNameFor(system), version: '1' },
  instructions: `Company tools from ${PLATFORM_NAME}.`,
});

/**
 * A POST with node:http, which has no response deadline of its own: Node's fetch gives up after five
 * minutes without headers, and a shared integration's tool call may take up to thirty (shared-proxy.ts).
 */
/** Plain HTTP to this machine: the only place an integration bridge sends the thread key. */
export function isLocalHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname.replace(/^\[|\]$/g, ''));
  } catch { return false; }
}

/**
 * `onEvent`: an answer that comes as an event stream (a shared integration passes a server's question on to the
 * CLI this way, then the call's answer) gives each message to it as it arrives, and `streamed` is true.
 */
export function httpPost(url: string, headers: Record<string, string>, body: string, onEvent?: (m: unknown) => void): Promise<{ status: number; text: string; streamed?: boolean }> {
  return new Promise((resolve, reject) => {
    // Plain HTTP to this machine only: never send the thread key to another scheme or host.
    if (!isLocalHttp(url)) {
      reject(new Error('the integration route is plain HTTP on this machine only'));
      return;
    }
    const u = new URL(url);
    const req = http.request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => {
      if (onEvent && /text\/event-stream/i.test(String(res.headers['content-type'] ?? ''))) {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { const got = takeSseMessages(buf + c); buf = got.rest; for (const m of got.messages) onEvent(m); });
        res.on('end', () => { const got = takeSseMessages(buf + '\n\n'); for (const m of got.messages) onEvent(m); resolve({ status: res.statusCode ?? 0, text: '', streamed: true }); });
        res.on('error', reject);
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The plain text of an error answer from the daemon or OS. */
function plainError(status: number, body: any, integration?: string): string {
  if (body && typeof body.message === 'string' && body.message) return body.message;
  if (integration) {
    if (status === 403 || status === 401) return "This thread's Dispatch key is not valid for the integration. Start the thread again.";
    if (status === 404) return `The ${integration} integration is turned off or removed in Dispatch.`;
    return `The ${integration} integration failed (HTTP ${status}).`;
  }
  if (status === 404) return `Company tools are turned off for you in ${PLATFORM_NAME}.`;
  if (status === 401) return `${PLATFORM_NAME} did not accept this box. Ask your administrator.`;
  if (status === 403) return "This thread's Dispatch key is not valid for company tools. Start the thread again.";
  return `Company tools failed (HTTP ${status}).`;
}

export function createBridge(opts: BridgeOptions) {
  const intg = opts.integration;
  const url = intg ? `${opts.api.replace(/\/+$/, '')}${intg.path}` : `${opts.api.replace(/\/+$/, '')}/api/os/mcp/${encodeURIComponent(opts.system)}`;
  // Checked once, before either transport (the POST or the event stream) may send the key.
  const destinationOk = !intg || isLocalHttp(url);
  const LOCAL_INIT = intg
    ? { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: intg.name, version: '1' }, instructions: `The "${intg.name}" integration of Dispatch is not reachable right now.` }
    : localInit(opts.system);
  const doFetch = opts.fetchImpl ?? fetch;
  const headers = opts.headers ?? ((u: string) => authHeaders(u, {}));
  /** The version the server agreed to at `initialize`: the header of every request after it. */
  let protocolVersion: string | null = null;
  let listFailed = false;
  let retryTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  let streamAbort: AbortController | null = null;
  let streamTimer: NodeJS.Timeout | null = null;
  let streamOpened = 0;

  /**
   * The daemon's event stream for this system: each notification on it goes to the CLI as one line.
   * When it drops (a daemon restart), it opens again; the CLI then gets one list_changed, because a
   * change may have happened while it was closed. A daemon without the stream (405) is left alone.
   */
  async function openStream(): Promise<void> {
    if (!opts.stream || stopped || streamAbort || !destinationOk) return;
    const ac = new AbortController();
    streamAbort = ac;
    let reopen = true;
    try {
      const res = await doFetch(url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}), ...(headers(url) ?? {}) },
        signal: ac.signal,
      });
      if (res.status === 405 || res.status === 404) { reopen = false; return; }
      if (res.status >= 300 || !res.body) return;
      if (streamOpened++ > 0) send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const got = takeSseMessages(buf + decoder.decode(chunk, { stream: true }));
        buf = got.rest;
        for (const m of got.messages) {
          if (m && typeof m === 'object' && typeof (m as Json).method === 'string' && (m as Json).id === undefined) send(m);
        }
      }
    } catch { /* dropped: opened again below */ } finally {
      if (streamAbort === ac) streamAbort = null;
      if (reopen && !stopped && opts.stream) {
        streamTimer = setTimeout(() => { streamTimer = null; void openStream(); }, opts.streamRetryMs ?? 5_000);
        streamTimer.unref?.();
      }
    }
  }

  async function post(msg: Json): Promise<{ status: number; body: any; streamed?: boolean }> {
    if (!destinationOk) throw new Error('the integration route is plain HTTP on this machine only');
    if (intg && !opts.fetchImpl) {
      const r = await httpPost(url, { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}), ...(headers(url) ?? {}) }, JSON.stringify(msg), send);
      // Every message of a stream went to the CLI as it came (a question first, the answer last).
      if (r.streamed) return { status: r.status, body: null, streamed: true };
      return parsed(r);
    }
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}), ...(headers(url) ?? {}) },
      body: JSON.stringify(msg),
    });
    return parsed({ status: res.status, text: await res.text() });
  }
  function parsed(r: { status: number; text: string }): { status: number; body: any } {
    let body: any = null;
    try { body = r.text ? JSON.parse(r.text) : null; } catch { body = { message: r.text.slice(0, 300) }; }
    return { status: r.status, body };
  }

  const send = (m: unknown) => opts.write(JSON.stringify(m));
  const answers = (body: any): Json[] => (Array.isArray(body) ? body : body && typeof body === 'object' && 'jsonrpc' in body ? [body] : []);

  function scheduleListRetry(): void {
    if (!opts.retryMs || retryTimer) return;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      try {
        const r = await post({ jsonrpc: '2.0', id: '__os_probe', method: 'tools/list', params: {} });
        if (r.status < 300 && answers(r.body).some((a) => a.result)) {
          listFailed = false;
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
          return;
        }
      } catch { /* still down */ }
      scheduleListRetry();
    }, opts.retryMs);
    retryTimer.unref?.();
  }

  async function handle(msg: Json): Promise<void> {
    const isRequest = msg && msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
    if (msg?.method === 'initialize') protocolVersion = null;
    let r: { status: number; body: any; streamed?: boolean };
    try {
      r = await post(msg);
    } catch (err) {
      r = { status: 502, body: { message: `The Dispatch daemon did not answer: ${(err as Error)?.message ?? err}` } };
    }
    if (r.streamed && r.status < 300) return;
    if (r.status < 300) {
      const out = answers(r.body);
      for (const a of out) send(a);
      if (msg?.method === 'tools/list' && out.some((a) => a.result)) listFailed = false;
      if (msg?.method === 'initialize') {
        const agreed = out.find((a) => a.result)?.result.protocolVersion;
        if (typeof agreed === 'string') protocolVersion = agreed;
        void openStream();
      }
      return;
    }
    if (!isRequest) return; // a notification that failed: nothing to answer
    // Stay usable while OS is away: a local initialize, an empty tool list, a plain error for a call.
    if (msg.method === 'initialize') {
      protocolVersion = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      send({ jsonrpc: '2.0', id: msg.id, result: { ...LOCAL_INIT, protocolVersion: protocolVersion ?? LOCAL_INIT.protocolVersion } });
      void openStream();
      return;
    }
    if (msg.method === 'tools/list') {
      listFailed = true;
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
      scheduleListRetry();
      return;
    }
    if (msg.method === 'tools/call') {
      const code = r.status === 404 ? 'not_permitted' : r.status === 502 || r.status >= 500 ? (intg ? 'unreachable' : 'os_unreachable') : 'tool_failed';
      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code, message: plainError(r.status, r.body, intg?.name) }) }] } });
      if (r.status >= 500) scheduleListRetry();
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: plainError(r.status, r.body, intg?.name) } });
  }

  return {
    handle,
    /** One line from the CLI. A line that is not JSON gets a parse error (JSON-RPC -32700). */
    async line(raw: string): Promise<void> {
      if (!raw.trim()) return;
      let msg: any;
      try { msg = JSON.parse(raw); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
      if (Array.isArray(msg)) { for (const m of msg) await handle(m); return; }
      await handle(msg);
    },
    get listFailed() { return listFailed; },
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      if (streamTimer) clearTimeout(streamTimer);
      streamTimer = null;
      streamAbort?.abort();
      streamAbort = null;
    },
  };
}

function main(): void {
  const api = process.env.DISPATCH_API || `http://127.0.0.1:${process.env.DISPATCH_PORT || 3456}`;
  const system = process.env.DISPATCH_OS_SYSTEM || '';
  const mcpPath = process.env.DISPATCH_MCP_PATH || '';
  const integration = /^\/api\/integrations\/mcp\/[^/]+$/.test(mcpPath) ? { path: mcpPath, name: process.env.DISPATCH_MCP_NAME || 'integration' } : undefined;
  if (!system && !integration) { process.stderr.write('DISPATCH_OS_SYSTEM (or DISPATCH_MCP_PATH) is not set\n'); process.exit(2); }
  const bridge = createBridge({ api, system, ...(integration ? { integration } : {}), write: (l) => process.stdout.write(l + '\n'), retryMs: 30_000, stream: true });
  const rl = readline.createInterface({ input: process.stdin });
  // Requests run concurrently (a slow tool must not hold a tools/list); each answer carries its id.
  rl.on('line', (l) => { void bridge.line(l); });
  rl.on('close', () => { bridge.stop(); process.exit(0); });
}

if (process.argv[1] && /os-mcp-bridge\.(js|ts)$/.test(process.argv[1])) main();
