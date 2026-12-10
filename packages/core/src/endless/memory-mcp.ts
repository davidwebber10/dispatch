/**
 * Endless Chat memory MCP server: zoom, date, the thread tools, and the Chat ledger tools.
 * A standalone stdio JSON-RPC 2.0 process (NDJSON), spawned by every turn and every
 * compaction through `--mcp-config`. It answers by calling the daemon's HTTP API:
 *   DISPATCH_AUTH the Chat key (dck_), sent only to DISPATCH_API
 *   DISPATCH_API  base URL (default http://localhost:${DISPATCH_PORT || 3456})
 * The tool list and descriptions never change: they are part of the cached prefix. One exception: the
 * memory read tools (memory-reader-tools.ts) are listed only while memory is on, so turning memory on or
 * off changes the prefix once.
 */
import { untrustedBlock } from '../security/untrusted-text.js';
import * as readline from 'readline';
import {
  createWorker, sendTask, pendingQuestionOf, questionOfPermission, authHeaders, keyErrorFrom, AGENT_TYPES, HARNESSES, HARNESS_ARG_DESCRIPTION, TITLE_RULES, CARD_FIELDS_SCHEMA, type AgentType,
} from '../overseer/agency-shared.js';
import { MEMORY_READER_TOOLS, MEMORY_READER_TOOL_NAMES, callMemoryReaderTool, memoryReaderOn } from './memory-reader-tools.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'dispatch-memory', version: '0.1.0' } as const;

function apiBase(): string {
  return process.env.DISPATCH_API || `http://localhost:${process.env.DISPATCH_PORT || 3456}`;
}

const PROJECT_ARG = { type: 'string', description: 'The project: its name or id, as the status block shows it.' } as const;

/**
 * The ledger card fields for Chat: the Control Plane's CARD_FIELDS_SCHEMA without the source
 * kind "user" (Chat has no quote of the user; the route refuses it too). A derived copy, so the
 * Control Plane schema stays as it is.
 */
const { source: CP_SOURCE, ...CARD_FIELDS_NO_SOURCE } = CARD_FIELDS_SCHEMA;
const CHAT_CARD_FIELDS_SCHEMA = {
  ...CARD_FIELDS_NO_SOURCE,
  source: {
    ...CP_SOURCE,
    properties: {
      ...CP_SOURCE.properties,
      kind: { type: 'string', enum: CP_SOURCE.properties.kind.enum.filter((k) => k !== 'user') },
      ref: {
        type: 'string',
        description: CP_SOURCE.properties.ref.description.replace(" user: the user's exact words;", ''),
      },
    },
  },
};

export const TOOLS = [
  {
    name: 'zoom',
    description: 'Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'The first message of the line: the number before "+".' },
        n: { type: 'integer', description: 'The number of messages the line covers: the number after "+", a power of 2.' },
      },
      required: ['id', 'n'],
    },
  },
  {
    name: 'date',
    description: 'The date and time of message id.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'The message id.' } }, required: ['id'] },
  },
  {
    name: 'list_threads',
    description:
      'List Dispatch threads, newest activity first: id, project, label, type, status and last activity. With no filter it lists only the ' +
      'live threads (working, needs_input) and the ones active in the last 24 hours. Filter with project, status, since or query; all: true lists every thread.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'A project name (or part of it) or a project id.' },
        status: { type: 'array', items: { type: 'string', enum: ['working', 'needs_input', 'waiting', 'error'] }, description: 'Only threads with these statuses.' },
        since: { type: 'string', description: 'Only threads active since then: "30m", "24h", "7d" or an ISO date.' },
        query: { type: 'string', description: 'Only threads whose label holds this text.' },
        limit: { type: 'integer', description: 'The most threads to list (default 50, at most 500).' },
        all: { type: 'boolean', description: 'Without other filters: every thread, not only the live and recent ones.' },
      },
    },
  },
  {
    name: 'read_thread',
    description:
      "Read a thread's newest messages (the user's and the assistant's texts, oldest first) and the tools it ran since. A working thread shows " +
      'its text so far. The id may be a full id or a unique prefix of one (the 8 characters list_threads links show).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The thread id, or a unique prefix of it (from list_threads).' },
        tail: { type: 'integer', description: 'How many recent messages to read (default 10, at most 60).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'spawn_agent',
    description:
      'Start a Dispatch thread in a project\'s folder and give it a task. Its report reaches you later as a work ' +
      'message starting "[Name]"; never wait for it. Pick agentType by the work: researcher to investigate, planner ' +
      'to plan, implementer to build, reviewer to check, design-reviewer or code-reviewer only to gate a plan or a ' +
      'finished diff. Returns the thread id.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        agentType: { type: 'string', enum: AGENT_TYPES, description: 'The kind of thread.' },
        task: { type: 'string', description: 'The task brief: everything the thread needs, with absolute paths. The thread does not see your memory.' },
        name: { type: 'string', description: 'Optional short label for the thread. Its report starts with it.' },
        mission: { type: 'string', description: 'Optional mission name that groups related threads in the project.' },
        model: { type: 'string', description: 'Optional model override for its harness. Omit to use the default for the type.' },
        harness: { type: 'string', enum: HARNESSES, description: HARNESS_ARG_DESCRIPTION },
      },
      required: ['project', 'agentType', 'task'],
    },
  },
  {
    name: 'message_thread',
    description: 'Send a message to any agent thread, in any project, to steer it or relay what the user asked. A thread you started with spawn_agent: if it waits on a question card, the text answers the card (use the user\'s own words or a clear earlier instruction of the user; otherwise ask the user first), and it reports again when it next finishes. A thread you did not start (the user\'s own, or another project\'s): send only when the user asked you to; the text arrives as a normal turn under a "From Dispatch Chat" line, it does not answer its question cards, and it does not report back (read it with read_thread).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The thread id (from spawn_agent or list_threads).' },
        text: { type: 'string', description: 'The message.' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'read_agent',
    description: "Read a thread's status and its newest messages and tools (as read_thread). The id may be a unique prefix.",
    inputSchema: { type: 'object', properties: { agentId: { type: 'string', description: 'The thread id, or a unique prefix of it.' } }, required: ['agentId'] },
  },
  {
    name: 'ledger_list',
    description: "List a project's decision ledger: the open items, the recent decisions, and the project rules.",
    inputSchema: { type: 'object', properties: { project: PROJECT_ARG }, required: ['project'] },
  },
  {
    name: 'ledger_show',
    description: "Show items of a project's ledger as full cards: pass ids (e.g. [\"N17\"]), or all: true for every open item.",
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        ids: { type: 'array', items: { type: 'string' }, description: 'Item ids, e.g. ["N17"].' },
        all: { type: 'boolean', description: 'true shows every open item.' },
      },
      required: ['project'],
    },
  },
  {
    name: 'ledger_add',
    description:
      'Record an item that needs the user in a project\'s decision ledger: kind "go" (a merge, deploy or release ' +
      'approval), "decide" (a choice) or "do" (a manual step for the user). A go or decide item is a full decision ' +
      'card: it needs context, default and source; a decide item also needs at least 2 options with a ' +
      'recommendation and why. Every item needs a title. The source kind "user" is not available here. ' +
      'Returns { id, line }.',
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        kind: { type: 'string', enum: ['go', 'decide', 'do'], description: 'go = an approval, decide = a choice, do = a manual step for the user.' },
        text: { type: 'string', description: 'The question as the user will see it: one decision. It never changes after creation.' },
        title: { type: 'string', description: `${TITLE_RULES} Required.` },
        ...CHAT_CARD_FIELDS_SCHEMA,
        blocks: { type: 'string', description: 'Optional: what this item holds up.' },
        mission: { type: 'string', description: 'Optional mission name this item belongs to.' },
      },
      required: ['project', 'kind', 'text', 'title'],
    },
  },
  {
    name: 'ledger_resolve',
    description: "Withdraw an open item of a project's ledger, with a reason. The user answers or parks items in the project's Control Plane.",
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        id: { type: 'string', description: 'The item id, e.g. "N12".' },
        status: { type: 'string', enum: ['withdrawn'], description: 'Always "withdrawn".' },
        reason: { type: 'string', description: 'Why the item is no longer needed.' },
      },
      required: ['project', 'id', 'status', 'reason'],
    },
  },
  {
    name: 'ledger_set_title',
    description: "Set or change the title of an item in a project's ledger.",
    inputSchema: {
      type: 'object',
      properties: {
        project: PROJECT_ARG,
        id: { type: 'string', description: 'The item id, e.g. "N12".' },
        title: { type: 'string', description: TITLE_RULES },
      },
      required: ['project', 'id', 'title'],
    },
  },
] as const;

type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** Call the daemon; a failure throws the route's own `{ error }` text. */
async function requestJson(method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method,
    headers: authHeaders(url, body !== undefined ? { 'content-type': 'application/json' } : undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text().catch(() => '');
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) { const keyErr = keyErrorFrom(res.status, text); if (keyErr) throw keyErr; }
  if (!res.ok) throw Object.assign(new Error(typeof data?.error === 'string' ? data.error : `${method} ${url} -> ${res.status}`), { status: res.status });
  return data;
}
const getJson = (url: string): Promise<any> => requestJson('GET', url);
const asText = (v: unknown): { content: McpContent[] } => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] });
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** Take back the report one arm owed. Best effort: the send error is what the tool returns. */
const disarm = (terminalId: string): Promise<unknown> =>
  requestJson('POST', `${apiBase()}/api/endless/disarm`, { terminalId }).catch(() => null);

/**
 * The pending question of a thread that Chat started. Chat's key may read nothing else of this route
 * (a thread of the owner's gives 403), so the row's origin is checked first and no refused request is made.
 */
async function pendingQuestionOfChatThread(row: any, id: string): Promise<Awaited<ReturnType<typeof pendingQuestionOf>>> {
  return row?.config?.origin === 'endless' ? pendingQuestionOf(apiBase(), id) : null;
}

/** The thread row, or null when it cannot be read. */
const rowOf = (id: string): Promise<any> => getJson(`${apiBase()}/api/terminals/${encodeURIComponent(id)}`).catch(() => null);

const OTHER_THREAD_NOTE =
  'Chat did not start this thread. The text went as a normal turn under a line that says it is from Dispatch Chat, not the owner. ' +
  'It will not report back to you: read it later with read_thread. If it waits on a question card, the text queues behind the card; the owner answers the card.';

const WAITING_NOTE =
  'This thread is waiting on a question card: it is blocked until the question is answered. ' +
  'message_thread with the answer as the text answers the card; the thread then continues. ' +
  "Answer with the user's own words or a clear earlier instruction of the user; if you do not have one, ask the user. " +
  'If the thread runs on a harness that cannot take a reply to a card (Codex), the text queues behind the card and the card must be answered in the browser.';

/**
 * A thread parked on an AskUserQuestion card still reads "working" with stale text. When a question
 * is pending, say so: status needs_input, the question with its options, and what to do about it.
 */
function withPendingQuestion(out: object, pending: Awaited<ReturnType<typeof pendingQuestionOf>>): object {
  return pending ? { ...out, status: 'needs_input', pendingQuestion: pending, note: WAITING_NOTE } : out;
}

/**
 * Send Chat's text to a thread. A thread parked on a question card takes a normal turn only after
 * the card resolves, so the text answers the card (the same reply as the thread's own chat box).
 * When the card is gone (404) or the harness cannot take a reply (409), the text goes as a normal turn.
 */
async function deliverMessage(id: string, text: string): Promise<Record<string, unknown>> {
  const pending = await pendingQuestionOf(apiBase(), id);
  let fellBack = '';
  if (pending) {
    try {
      await requestJson('POST', `${apiBase()}/api/terminals/${encodeURIComponent(id)}/permission`, { decision: 'deny', reply: text, requestId: pending.requestId });
      return { ok: true, id, path: 'question-answer', note: 'The thread was waiting on a question card. Your text answered the question card; the thread is working again.' };
    } catch (err: any) {
      if (err?.status === 409) fellBack = 'The thread was waiting on a question card, but its harness cannot take a reply to a question. The text was sent as a normal turn, which may stay queued until the card is answered in the browser.';
      else if (err?.status === 404) {
        // The card may be gone, or replaced by a new question: the text was for the old one, so do not send it behind the new one.
        // A strict read: a failed read must not pass for "no new card" and send the old answer behind a new one.
        const now = questionOfPermission(await getJson(`${apiBase()}/api/terminals/${encodeURIComponent(id)}/permission`));
        if (now) throw new Error(`The question changed while you were answering: a new question card is pending (requestId ${now.requestId}). Nothing was sent. Read it with read_agent and answer again.`);
        fellBack = 'The question card was already gone. The text was sent as a normal turn.';
      }
      else throw err;
    }
  }
  await sendTask(apiBase(), id, text);
  return { ok: true, id, path: 'turn', ...(fellBack ? { note: fellBack } : {}) };
}

/**
 * A thread's newest messages from the daemon (GET /api/endless/thread, endless/thread-read.ts): the
 * route resolves a prefix and fails loudly for an unknown id. The texts are data, in one untrusted block.
 */
async function readThreadOut(ref: string, tail?: number): Promise<Record<string, unknown> & { id: string }> {
  const q = new URLSearchParams({ id: ref, tail: String(tail ?? 10) });
  const r = await getJson(`${apiBase()}/api/endless/thread?${q}`);
  const id = String(r?.id ?? ref);
  const messages: { role: string; text: string }[] = Array.isArray(r?.messages) ? r.messages : [];
  const tools: string[] = Array.isArray(r?.tools) ? r.tools.map(String) : [];
  const body = messages.map((m) => `[${m.role}] ${m.text}`).join('\n\n').trim();
  const output = body
    ? untrustedBlock(`thread ${id}`, body)
    : tools.length ? `(no message yet; it ran: ${tools.slice(-10).join(', ')})` : '(no message yet)';
  const out = {
    id, ...(r?.label ? { label: r.label } : {}), ...(r?.projectName ? { project: r.projectName } : {}),
    ...(typeof r?.status === 'string' ? { status: r.status } : {}), ...(r?.lastActivityAt ? { lastActivityAt: r.lastActivityAt } : {}),
    ...(r?.archived ? { archived: true } : {}), output, tools,
  };
  return withPendingQuestion(out, await pendingQuestionOfChatThread(await rowOf(id), id)) as typeof out;
}

export async function callTool(name: string, args: any): Promise<{ content: McpContent[]; isError?: boolean }> {
  try {
    const a = args ?? {};
    if (MEMORY_READER_TOOL_NAMES.includes(name)) {
      if (!(await memoryReaderOn(apiBase()))) throw new Error('Memory is not available in Chat: it is off, or this turn has no key.');
      return asText(await callMemoryReaderTool(apiBase(), name, a));
    }
    switch (name) {
      case 'zoom': {
        const r = await getJson(`${apiBase()}/api/endless/zoom?id=${Number(a.id)}&n=${Number(a.n)}`);
        const images: McpContent[] = (Array.isArray(r?.images) ? r.images : []).map((im: any) => ({ type: 'image', data: String(im.data), mimeType: String(im.mimeType) }));
        return { content: [{ type: 'text', text: String(r?.text ?? '') }, ...images] };
      }
      case 'date': {
        const r = await getJson(`${apiBase()}/api/endless/date?id=${Number(a.id)}`);
        return { content: [{ type: 'text', text: String(r?.text ?? '') }] };
      }
      case 'list_threads': {
        const q = new URLSearchParams({ view: 'list' });
        if (str(a.project)) q.set('project', str(a.project));
        const status = Array.isArray(a.status) ? a.status.map(String).filter(Boolean) : str(a.status) ? [str(a.status)] : [];
        if (status.length) q.set('status', status.join(','));
        if (str(a.since)) q.set('since', str(a.since));
        if (str(a.query)) q.set('query', str(a.query));
        if (Number.isInteger(a.limit) && a.limit > 0) q.set('limit', String(a.limit));
        if (a.all === true) q.set('all', '1');
        const r = await getJson(`${apiBase()}/api/endless/threads?${q}`);
        return { content: [{ type: 'text', text: JSON.stringify(r) }] };
      }
      case 'read_thread': {
        if (!str(a.id)) throw new Error('id is required');
        return asText(await readThreadOut(str(a.id), Number.isInteger(a.tail) && a.tail > 0 ? a.tail : undefined));
      }
      case 'spawn_agent': {
        if (!AGENT_TYPES.includes(a.agentType)) throw new Error(`agentType must be one of: ${AGENT_TYPES.join(', ')}`);
        if (!str(a.task)) throw new Error('task is required');
        const project = await requestJson('GET', `${apiBase()}/api/endless/project?ref=${encodeURIComponent(str(a.project))}`);
        const label = str(a.name) || `${a.agentType} agent`;
        const agentId = await createWorker(apiBase(), project.id, {
          agentType: a.agentType as AgentType, label, mission: str(a.mission), model: str(a.model), harness: str(a.harness), spawnDepth: 1, origin: 'endless',
        });
        // A thread that never got its task must not owe a report, nor stay as an empty thread.
        let armed = false;
        try {
          await requestJson('POST', `${apiBase()}/api/endless/arm`, { terminalId: agentId });
          armed = true;
          await sendTask(apiBase(), agentId, String(a.task));
        } catch (err) {
          if (armed) await disarm(agentId);
          await requestJson('DELETE', `${apiBase()}/api/terminals/${encodeURIComponent(agentId)}`).catch(() => {});
          throw err;
        }
        return asText({ agentId, label, project: project.name, projectId: project.id, folder: project.folder });
      }
      case 'message_thread': {
        if (!str(a.id)) throw new Error('id is required');
        if (!str(a.text)) throw new Error('text is required');
        let id = str(a.id);
        let row = await rowOf(id);
        if (!row) {
          // A prefix (the 8 characters links show) or an unknown id: the daemon resolves it or says why it cannot.
          id = String((await getJson(`${apiBase()}/api/endless/thread?${new URLSearchParams({ id, tail: '1' })}`))?.id ?? id);
          row = await rowOf(id);
        }
        // A thread Chat did not start (the owner's own, another project's): a plain turn under the daemon's
        // "From Dispatch Chat" line. No arm (it owes Chat no report) and no card answer (only Chat's threads).
        if (row && row.config?.origin !== 'endless') {
          await sendTask(apiBase(), id, String(a.text));
          return asText({ ok: true, id, path: 'turn', note: OTHER_THREAD_NOTE });
        }
        await requestJson('POST', `${apiBase()}/api/endless/arm`, { terminalId: id });
        try {
          return asText(await deliverMessage(id, String(a.text)));
        } catch (err) {
          await disarm(id); // the message never arrived: it owes no report
          throw err;
        }
      }
      case 'read_agent': {
        if (!str(a.agentId)) throw new Error('agentId is required');
        const { id, ...rest } = await readThreadOut(str(a.agentId));
        return asText({ agentId: id, ...rest });
      }
      case 'ledger_list': {
        const r = await requestJson('POST', `${apiBase()}/api/endless/ledger/list`, { project: a.project });
        const rules: string[] = Array.isArray(r?.rules) ? r.rules : [];
        return asText([String(r?.text ?? ''), ...(rules.length ? [['Project rules:', ...rules.map((x) => `- ${x}`)].join('\n')] : [])].join('\n\n'));
      }
      case 'ledger_show': {
        const r = await requestJson('POST', `${apiBase()}/api/endless/ledger/show`, a);
        return asText(String(r?.text ?? ''));
      }
      case 'ledger_add':
        return asText(await requestJson('POST', `${apiBase()}/api/endless/ledger/add`, a));
      case 'ledger_resolve':
        return asText(await requestJson('POST', `${apiBase()}/api/endless/ledger/resolve`, a));
      case 'ledger_set_title':
        return asText(await requestJson('POST', `${apiBase()}/api/endless/ledger/title`, a));
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err: any) {
    return { content: [{ type: 'text', text: `Error: ${err?.message ?? String(err)}` }], isError: true };
  }
}

interface JsonRpcRequest { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: any }
interface JsonRpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

export async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case 'initialize':
      return { jsonrpc: '2.0', id: id ?? null, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    case 'tools/list':
      // The memory read tools only while memory is on (and the turn has a key).
      return { jsonrpc: '2.0', id: id ?? null, result: { tools: (await memoryReaderOn(apiBase())) ? [...TOOLS, ...MEMORY_READER_TOOLS] : TOOLS } };
    case 'tools/call':
      return { jsonrpc: '2.0', id: id ?? null, result: await callTool(params?.name, params?.arguments) };
    case 'ping':
      return { jsonrpc: '2.0', id: id ?? null, result: {} };
    default:
      if (isNotification) return null;
      return { jsonrpc: '2.0', id: id ?? null, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

export function startStdioServer(): void {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try { req = JSON.parse(trimmed); } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    void handleRequest(req).then((res) => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); }).catch(() => {});
  });
  rl.on('close', () => process.exit(0));
}

// Start only when run as the entry point (`node dist/endless/memory-mcp.js`), not when imported by tests.
if (process.argv[1] && /memory-mcp\.(js|mjs|ts)$/.test(process.argv[1])) {
  startStdioServer();
}
