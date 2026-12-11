#!/usr/bin/env node
// The Previews plugin's MCP server (docs/superpowers/specs/2026-10-28-previews-design.md): one
// tool, `preview`, that registers files of the thread's project with the daemon and stores one
// preview document in the plugin's storage. It runs under the THREAD's own key (DISPATCH_AUTH or
// DISPATCH_AUTH_FILE), so it can write into the thread's own project only; the daemon checks every
// path (inside the project, a known type, a regular file, size-capped) and serves it to the owner.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { KINDS, MAX_STEPS, checkArgs, codeText, expireSecret } from './kinds.mjs';

const PLUGIN = process.env.DISPATCH_PLUGIN || 'previews';
const API = (process.env.DISPATCH_API || `http://127.0.0.1:${process.env.DISPATCH_PORT || 3456}`).replace(/\/$/, '');
const CALL_TIMEOUT_MS = 15_000;
/** Past this many documents the oldest seen ones go (a plugin holds at most 2000). */
const PRUNE_AT = 1800;
const PRUNE_TO = 1500;
const DISABLED = 'The Inbox plugin (id previews) is disabled in Dispatch: the owner can enable it in Settings → Plugins.';
/**
 * On a hosted box (DISPATCH_HOSTED=1, set by the daemon) the names a person reads say "Inbox": the tool's
 * `title` and `annotations.title` and the server's `serverInfo.title` (MCP 2025-06-18). The ids stay
 * (`preview`, `plugin-previews`, `dispatch-previews`): clients match on them.
 */
const HOSTED = process.env.DISPATCH_HOSTED === '1';
const INBOX_TITLE = 'Put in Inbox';
/**
 * A thread of a business person on a hosted box (DISPATCH_BUSINESS=1, set by the daemon with DISPATCH_HOSTED):
 * Send a secret is not part of that workspace, so `inbox_secret` is not offered (not listed, refused when
 * called) and the `preview` description does not send the person to it. A developer box and a local install
 * keep both.
 */
const BUSINESS = HOSTED && process.env.DISPATCH_BUSINESS === '1';
const SEND_A_SECRET_HINT =
  'Never ask the user to paste a password, token or API key into the chat: ask them to use Inbox → Send a secret ' +
  'and give you its ID, then call `inbox_secret`.';

function key() {
  if (process.env.DISPATCH_AUTH) return process.env.DISPATCH_AUTH.trim();
  if (process.env.DISPATCH_AUTH_FILE) { try { return fs.readFileSync(process.env.DISPATCH_AUTH_FILE, 'utf8').trim(); } catch { return null; } }
  return null;
}

async function call(method, route, body) {
  const k = key();
  if (!k) throw new Error('no Dispatch key in this process (DISPATCH_AUTH)');
  const res = await fetch(API + route, {
    method, signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${k}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && (data.message || data.error) ? String(data.message || data.error) : `${res.status} ${res.statusText}`;
    const err = new Error(msg); err.status = res.status; throw err;
  }
  return data;
}

const TOOLS = [{
  name: 'preview',
  description:
    'Hand the user something to LOOK AT or COPY, wherever they are (phone or desktop, terminal mode ' +
    'or Pretty mode): it lands in their Inbox, with a badge, and opens in the app. Tell the user "I put it in your Inbox". In terminal mode ' +
    'they cannot select text, so anything they must copy goes here, never only in your reply. ' +
    'Pass `paths` (files inside this project: png/jpg/gif/webp/svg images, pdf, html, md, txt, csv, json; ' +
    'up to 20) and/or `text` (up to 64 KB), a short `title` and a one-line `note`. Set `kind` for the look. ' +
    'The field each kind NEEDS: ' +
    '`command` → `text` (one command per line) or `commands` (a list); optional `cwd`. Each gets its own Copy button. ' +
    '`link` → `url` (http/https). ' +
    '`code` → `text` (the snippet), or exactly ONE file in `paths` (any source file; it is read for you); optional `language`. ' +
    '`secret` → `text` (the value) only; masked, removed after 24 hours; never repeat it in title or note. ' +
    '`steps` → `steps`: [{ text, command? }], max 30. ' +
    '`diff` → `text` (a unified diff). ' +
    '`table` → CSV `text`, or one .csv/.json file in `paths`. ' +
    '`doc` → `text` (markdown). `text` → `text`. ' +
    '`images` / `files` → `paths`. ' +
    'Without `kind`, images show as pictures, a URL as a link, markdown as a document and other text as text to copy.' +
    (BUSINESS ? '' : ' ' + SEND_A_SECRET_HINT),
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: KINDS, description: 'The look of the drop, and the field it needs. command: `text` or `commands`; link: `url`; code: `text`, or one file in `paths`; secret: `text`; steps: `steps`; diff: `text`; table: CSV `text` or one .csv/.json file in `paths`; doc and text: `text`; images and files: `paths`; card: `text` and/or `fields`, optional `url`. Default: inferred from text and paths.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Files inside the project working directory (relative or absolute). kind=code: ONE source file, read as the snippet when `text` is absent. kind=images/files: required.' },
      text: { type: 'string', description: 'A string for the user to copy. Required for secret, diff, doc and text. command: one command per line. code: the snippet (or pass one file in `paths`). table: CSV.' },
      commands: { type: 'array', items: { type: 'string' }, description: 'kind=command: the commands, one per item (instead of text).' },
      cwd: { type: 'string', description: 'kind=command: the folder the commands run in.' },
      url: { type: 'string', description: 'kind=link: an http:// or https:// address. kind=card: where a tap goes (optional).' },
      fields: { type: 'array', maxItems: 12, items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'string' } }, required: ['label', 'value'] }, description: 'kind=card: label and value pairs (status, owner, due).' },
      language: { type: 'string', description: 'kind=code: the language name (ts, python, bash, ...).' },
      steps: { type: 'array', maxItems: MAX_STEPS, items: { type: 'object', properties: { text: { type: 'string' }, command: { type: 'string' } }, required: ['text'] }, description: 'kind=steps: the steps in order; a step with a command gets its own Copy.' },
      title: { type: 'string', description: 'A short name for the drop (default: the first file name, or a name for the kind).' },
      note: { type: 'string', description: 'One line of context: what this is and why it matters.' },
    },
  },
  ...(HOSTED ? { title: INBOX_TITLE, annotations: { title: INBOX_TITLE } } : {}),
}, {
  name: 'inbox_secret',
  description:
    'Use a secret the user sent you through Inbox → Send a secret: they give you its ID (6 characters, e.g. K7Q2M4). ' +
    'Never ask the user to paste a password, token or API key into the chat; ask them to use Send a secret and to give you the ID. ' +
    'The value is written for you, so it never enters this conversation. Pick ONE destination: ' +
    '`file` { path, name? } writes it into a file of this project (with `name`: a NAME=value line in a dotenv file such as .env.local; ' +
    'without: the value is the whole file), mode 0600; `doppler` { name } sets it as a Doppler secret; ' +
    '`reveal: true` returns the value, for when the command really needs it in the transcript; prefer a file or Doppler. One use: the value is then removed from the Inbox. ' +
    'Then use it by reference (load the file into the command\'s environment, or doppler run). Never print the value.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The ID the user gave you (6 characters, e.g. K7Q2M4).' },
      file: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'A file inside this project, relative or absolute (e.g. .env.local).' },
          name: { type: 'string', description: 'The variable name for a NAME=value line (e.g. STRIPE_KEY). Leave it out to write the value as the whole file.' },
        },
        required: ['path'],
        description: 'Write the value into a file of this project.',
      },
      doppler: {
        type: 'object',
        properties: { name: { type: 'string', description: 'The Doppler secret name (upper case, e.g. STRIPE_KEY).' } },
        required: ['name'],
        description: 'Set the value as a Doppler secret.',
      },
      reveal: { type: 'boolean', description: 'Return the value itself, for when the command really needs it in the transcript; prefer a file or Doppler.' },
    },
    required: ['id'],
  },
}];

/** The tools this process offers: without `inbox_secret` for a business person (see BUSINESS). */
const LISTED_TOOLS = BUSINESS ? TOOLS.filter((t) => t.name !== 'inbox_secret') : TOOLS;

const disabledIfGone =(e) => { if (e && e.status === 404 && /unknown plugin/i.test(String(e.message))) return new Error(DISABLED); return e; };

async function preview(args) {
  const a = args && typeof args === 'object' ? args : {};
  // The kind's checks (kinds.mjs): a plain message for each refusal, before anything is written.
  const checked = checkArgs(a);
  const { kind, paths, fields, defaultTitle, codeFile } = checked;
  let { text } = checked;
  const who = await call('GET', '/api/whoami');
  if (who.kind !== 'thread' || !who.sessionId) throw new Error('the preview tool runs inside a Dispatch thread only');
  // kind=code with one file and no text: the DAEMON reads it (its path policy and credential checks).
  if (codeFile) {
    let body;
    try { body = await call('POST', `/api/plugins/${encodeURIComponent(PLUGIN)}/files/text`, { path: path.resolve(process.cwd(), codeFile) }); }
    catch (e) { const d = disabledIfGone(e); throw d === e ? new Error(`code: ${e.message}`) : d; }
    text = codeText(codeFile, body);
  }
  // Paths are made absolute from this server's cwd (the thread's folder, a worktree perhaps), so the
  // daemon checks the file the thread meant. A refusal rolls back the references made before it.
  const files = [];
  for (const p of paths) {
    let f;
    try { f = await call('POST', `/api/plugins/${encodeURIComponent(PLUGIN)}/files`, { path: path.resolve(process.cwd(), p.trim()) }); }
    catch (e) {
      for (const made of files) { try { await call('DELETE', `/api/plugins/${encodeURIComponent(PLUGIN)}/files/${encodeURIComponent(made.fileId)}`); } catch { /* best effort */ } }
      throw disabledIfGone(e);
    }
    files.push({ fileId: f.fileId, name: f.name, mime: f.mime, size: f.size });
  }
  let terminalLabel = null;
  try { const t = await call('GET', `/api/terminals/${encodeURIComponent(who.terminalId)}`); terminalLabel = (t && t.label) || null; } catch { /* the label is a nicety */ }
  let sessionName = null;
  try {
    const s = await call('GET', '/api/sessions');
    const rows = Array.isArray(s) ? s : (s && s.sessions) || [];
    const row = rows.find((x) => x.id === who.sessionId);
    sessionName = row ? row.name : null;
  } catch { /* same */ }
  const id = randomUUID();
  const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim().slice(0, 200) : files.length ? files[0].name : defaultTitle || 'Text';
  const note = typeof a.note === 'string' && a.note.trim() ? a.note.trim().slice(0, 1000) : null;
  const doc = { id, sessionId: who.sessionId, sessionName, terminalId: who.terminalId, terminalLabel, title, note, text, files, createdAt: new Date().toISOString(), seenAt: null };
  // No kind: no `kind` key, as before (the app infers the look).
  if (kind) Object.assign(doc, { kind }, fields);
  try { await call('PUT', `/api/plugins/${encodeURIComponent(PLUGIN)}/data/preview:${id}`, { value: doc }); }
  catch (e) { throw disabledIfGone(e); }
  void prune().catch(() => {});
  return { ok: true, id, title, files: files.map((f) => f.name) };
}

/**
 * The text the model reads after a drop: ONE JSON object (callers parse it: the OS view's Inbox card, the
 * proof script), whose first field is a plain sentence, so the model tells the person and does not post
 * the same thing again. Then `ok`, `id`, `title`, `files` as before.
 */
function sentText(result) {
  return JSON.stringify({ message: `Sent to the person's Inbox: ${result.title}. They can open it now; do not send it again.`, ...result });
}

/**
 * Keep the store under the cap: past PRUNE_AT documents, the oldest seen previews go (their files with them).
 * And a secret's text goes 24 hours after it was posted (Drops, 2026-11-11). This runs at each post; the
 * app does the same when it loads the list. No timer.
 * Since security review 2 (C1) the daemon lists only this thread's own items to a thread key, removes old secret
 * values itself and keeps the whole Inbox under the cap at each new drop (routes/plugins.ts); this stays as a
 * harmless second pass over the thread's own items.
 */
async function prune() {
  const list = await call('GET', `/api/plugins/${encodeURIComponent(PLUGIN)}/data?values=1`);
  const docs = ((list && list.docs) || []).filter((d) => d.key.startsWith('preview:') && d.value && typeof d.value === 'object');
  for (const d of docs) {
    const gone = expireSecret(d.value);
    if (!gone) continue;
    try { await call('PUT', `/api/plugins/${encodeURIComponent(PLUGIN)}/data/${encodeURIComponent(d.key)}`, { value: gone }); d.value = gone; } catch { /* the next post tries again */ }
  }
  if (docs.length <= PRUNE_AT) return;
  const seen = docs.filter((d) => d.value.seenAt).sort((a, b) => (a.value.createdAt < b.value.createdAt ? -1 : 1));
  for (const d of seen.slice(0, Math.max(0, docs.length - PRUNE_TO))) {
    try { await call('DELETE', `/api/plugins/${encodeURIComponent(PLUGIN)}/data/${encodeURIComponent(d.key)}`); } catch { continue; }
  }
}

/**
 * Inbox → Send a secret (2026-11-12): the daemon does the write (a project file or Doppler) under this thread's
 * key, so the value never comes to this process; only `reveal`, which the owner allows per secret, brings it.
 */
async function inboxSecret(args) {
  const a = args && typeof args === 'object' ? args : {};
  if (typeof a.id !== 'string' || !a.id.trim()) throw new Error('give the `id` the user sent you (6 characters, e.g. K7Q2M4)');
  const body = { id: a.id.trim() };
  if (a.file !== undefined && a.file !== null) {
    const f = a.file && typeof a.file === 'object' ? a.file : {};
    // Relative to this server's cwd (the thread's folder, a worktree perhaps), as the preview tool does.
    body.file = { ...(typeof f.path === 'string' && f.path.trim() ? { path: path.resolve(process.cwd(), f.path.trim()) } : {}), ...(f.name !== undefined ? { name: f.name } : {}) };
  }
  if (a.doppler !== undefined && a.doppler !== null) body.doppler = a.doppler;
  if (a.reveal !== undefined && a.reveal !== false) body.reveal = a.reveal;
  const r = await call('POST', '/api/plugins/previews/secrets/use', body);
  const content = [{ type: 'text', text: String((r && r.message) || 'Done.') }];
  if (r && typeof r.value === 'string') content.push({ type: 'text', text: r.value });
  return content;
}

async function callTool(name, args) {
  try {
    if (name === 'inbox_secret' && !BUSINESS) return { content: await inboxSecret(args) };
    if (name !== 'preview') return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
    const result = await preview(args);
    return { content: [{ type: 'text', text: sentText(result) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e && e.message ? e.message : String(e)}` }], isError: true };
  }
}

async function handle(req) {
  const { id, method, params } = req;
  const notification = id === undefined || id === null;
  try {
    switch (method) {
      case 'initialize': return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dispatch-previews', version: '1.0.0', ...(HOSTED ? { title: 'Inbox' } : {}) } } };
      case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: LISTED_TOOLS } };
      case 'tools/call': return { jsonrpc: '2.0', id, result: await callTool(params && params.name, params && params.arguments) };
      case 'ping': return { jsonrpc: '2.0', id, result: {} };
      default:
        if (notification) return null;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (e) {
    if (notification) return null;
    return { jsonrpc: '2.0', id, error: { code: -32603, message: e && e.message ? e.message : String(e) } };
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
  void handle(req).then((res) => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); }).catch(() => { /* never crash on one request */ });
});
rl.on('close', () => process.exit(0));
