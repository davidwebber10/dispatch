/**
 * Voice tools (4.17.0): the tools of the hybrid voice. The voice looks things up by itself, read
 * only, with no spoken yes, and sends visuals to the owner's Inbox. Work and changes still go to
 * Chat with a brief and a spoken yes (start_work, gate.ts).
 *
 *   The starting set   named tools for the sources the owner uses most (Jira, Gmail, Calendar,
 *                      meetings, local files). Each maps to one MCP tool, with fixed inputs.
 *   find_tool          a word search in the catalog of all MCP tools (catalog.ts).
 *   call_tool          call a tool that find_tool gave, by its full name. Read tools only.
 *   send_to_user       a link, a picture, a table or a card to the owner's Inbox (a pop-up during Talk).
 *
 * The realtime session gets these ~20 definitions, never the ~370 MCP schemas.
 */
import type { VoiceTool } from './types.js';

export const TOOL_FIND = 'find_tool';
export const TOOL_CALL = 'call_tool';
export const TOOL_SEND = 'send_to_user';
export const TOOL_LIST_FILES = 'list_files';
export const TOOL_READ_FILE = 'read_file';

/** One tool of the starting set: its voice definition and how its inputs become the MCP tool's inputs. */
export interface Starter {
  def: VoiceTool;
  mcp: string;
  /** The MCP inputs from the voice's inputs. `cloudId` is added by the hub for Atlassian. */
  map: (a: Record<string, unknown>) => Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown, max: number, dflt: number): number => (typeof v === 'number' && v > 0 ? Math.min(max, Math.floor(v)) : dflt);
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : typeof v === 'string' && v.trim() ? [v.trim()] : undefined);
const clean = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const obj = (properties: Record<string, unknown>, required: string[] = []): VoiceTool['parameters'] => ({ type: 'object', properties, required });
const s = (description: string) => ({ type: 'string', description });

export const STARTERS: Starter[] = [
  {
    def: { type: 'function', name: 'jira_search', description: 'Search Jira issues with JQL. Use it for "what is open in", "tickets about", "my issues". It only reads.', parameters: obj({ jql: s('A JQL query, e.g. text ~ "tax rounding" ORDER BY updated DESC, or assignee = currentUser() AND statusCategory != Done.'), max_results: { type: 'number', description: 'At most this many issues (default 8).' } }, ['jql']) },
    mcp: 'mcp__Atlassian__searchJiraIssuesUsingJql',
    map: (a) => clean({ jql: str(a.jql), maxResults: num(a.max_results, 20, 8), view: 'compact' }),
  },
  {
    def: { type: 'function', name: 'jira_issue', description: 'Read one Jira issue by its key, such as PW-4182: status, assignee, summary, description. It only reads.', parameters: obj({ key: s('The issue key, such as PW-4182.') }, ['key']) },
    mcp: 'mcp__Atlassian__getJiraIssue',
    map: (a) => clean({ issueIdOrKey: str(a.key), view: 'compact' }),
  },
  {
    def: { type: 'function', name: 'jira_comments', description: 'Read the newest comments of one Jira issue. It only reads.', parameters: obj({ key: s('The issue key.') }, ['key']) },
    mcp: 'mcp__Atlassian__listJiraIssueComments',
    map: (a) => clean({ issueIdOrKey: str(a.key), maxResults: 8, orderBy: '-created', view: 'compact' }),
  },
  {
    def: { type: 'function', name: 'gmail_search', description: 'Search the owner\'s email with Gmail query syntax (from:, subject:, newer_than:2d). Gives message ids; read one with gmail_message. It gives at most max_results messages: when it gives that many, there can be more, so say "at least". It only reads.', parameters: obj({ query: s('A Gmail query, e.g. from:jeff newer_than:7d freight.'), max_results: { type: 'number', description: 'Default 8.' } }, ['query']) },
    mcp: 'mcp__google__gmail_search',
    map: (a) => clean({ query: str(a.query), max_results: num(a.max_results, 20, 8) }),
  },
  {
    def: { type: 'function', name: 'gmail_message', description: 'Read one email by its message id (from gmail_search): subject, from, date and body. It only reads.', parameters: obj({ message_id: s('The message id.') }, ['message_id']) },
    mcp: 'mcp__google__gmail_get_message',
    map: (a) => clean({ message_id: str(a.message_id) }),
  },
  {
    def: { type: 'function', name: 'calendar_events', description: 'List the owner\'s calendar events between two dates. It only reads.', parameters: obj({ start_date: s('YYYY-MM-DD'), end_date: s('YYYY-MM-DD') }, ['start_date', 'end_date']) },
    mcp: 'mcp__google__calendar_list_events',
    map: (a) => clean({ start_date: str(a.start_date), end_date: str(a.end_date) }),
  },
  {
    def: { type: 'function', name: 'meetings_find', description: 'Find the owner\'s recorded meetings (Mossad), newest first: by words, people or dates. Gives call ids; read one with meeting_read. It only reads.', parameters: obj({ query: s('Words in the title, summary or transcript.'), people: { type: 'array', items: { type: 'string' }, description: 'Names of people in the meeting.' }, from: s('YYYY-MM-DD'), to: s('YYYY-MM-DD') }) },
    mcp: 'mcp__Mossad__find_meetings',
    map: (a) => clean({ query: str(a.query), people: list(a.people), from: str(a.from), to: str(a.to), limit: 8 }),
  },
  {
    def: { type: 'function', name: 'meeting_read', description: 'Read one recorded meeting in full: people, summary, decisions, action items. Read it before you say what someone agreed to. It only reads.', parameters: obj({ call_id: s('The call id from meetings_find.') }, ['call_id']) },
    mcp: 'mcp__Mossad__read_meeting',
    map: (a) => clean({ call_id: str(a.call_id) }),
  },
  {
    def: { type: 'function', name: 'meetings_upcoming', description: 'The owner\'s upcoming meetings. It only reads.', parameters: obj({ query: s('Optional words to filter by.'), days: { type: 'number', description: 'How many days ahead (default 7).' } }) },
    mcp: 'mcp__Mossad__upcoming_meetings',
    map: (a) => clean({ query: str(a.query), days: num(a.days, 30, 7), limit: 10 }),
  },
  {
    def: { type: 'function', name: 'transcripts_search', description: 'Find what was said in meetings: transcript lines with a word or phrase. It only reads.', parameters: obj({ query: s('The word or phrase.'), people: { type: 'array', items: { type: 'string' } } }, ['query']) },
    mcp: 'mcp__Mossad__search_transcripts',
    map: (a) => clean({ query: str(a.query), people: list(a.people), limit: 10 }),
  },
];

export const HUB_TOOLS: VoiceTool[] = [
  {
    type: 'function', name: TOOL_LIST_FILES,
    description: 'List one folder of the owner\'s files under Sites or Documents. It only reads.',
    parameters: obj({ path: s('A folder: "~/Sites/shop", or a name under Sites, such as "dispatch/docs". Empty: Sites.') }),
  },
  {
    type: 'function', name: TOOL_READ_FILE,
    description: 'Read the start of one text file under Sites or Documents. It only reads.',
    parameters: obj({ path: s('The file, such as "~/Sites/dispatch/README.md".') }, ['path']),
  },
  {
    type: 'function', name: TOOL_FIND,
    description: 'Find a tool in all the owner\'s connected systems (about 370 tools: Jira, Confluence, Gmail, Google Docs, meetings, analytics, ads, orders, n8n and more) when no other tool fits. Gives the best matches with their inputs and whether you may call them.',
    parameters: obj({ query: s('What the tool must do, in a few words, with the system name: "google analytics sessions report", "acumatica order".') }, ['query']),
  },
  {
    type: 'function', name: TOOL_CALL,
    description: 'Call a tool that find_tool gave you, by its full name, with its inputs. Only a tool that only reads runs; a tool that changes something needs Chat (start_work).',
    parameters: obj({ name: s('The full tool name from find_tool, such as mcp__GoogleAnalytics__ga_run_report.'), arguments: { type: 'object', description: 'The inputs of the tool, as find_tool listed them.' } }, ['name']),
  },
  {
    type: 'function', name: TOOL_SEND,
    description: 'Send something to the owner\'s Inbox instead of saying it: a link, a picture, a short table or list, or a card. Use it for every URL, id, number list or table. Then say one short line, such as "I sent it to your Inbox."',
    parameters: obj({
      kind: { type: 'string', enum: ['url', 'image', 'markdown', 'card'], description: 'url: a link. image: a picture by its http address. markdown: a short table or list. card: a title, a short body, label and value pairs, and an optional link.' },
      title: s('A short title.'),
      url: s('url and image: the http(s) address. card: where a tap goes (optional).'),
      body: s('markdown: the text. card: one to three sentences. url: one line about the link (optional).'),
      fields: { type: 'array', description: 'card: label and value pairs, at most 8.', items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'string' } }, required: ['label', 'value'] } },
    }, ['kind', 'title']),
  },
];

export const STARTER_BY_NAME = new Map(STARTERS.map((st) => [st.def.name, st]));

/** The http(s) address of a send, or null. Anything else (javascript:, data:, file:) is refused. */
export function httpUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  try { const u = new URL(v.trim()); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; }
}

export interface VoiceSend { kind: 'url' | 'image' | 'markdown' | 'card'; title: string; url?: string; body?: string; fields?: { label: string; value: string }[] }

/** A send as the voice asked for it, checked. A string: why it was refused (for the voice). */
export function checkSend(a: Record<string, unknown>): VoiceSend | string {
  const kind = a.kind;
  if (kind !== 'url' && kind !== 'image' && kind !== 'markdown' && kind !== 'card') return 'kind must be url, image, markdown or card';
  const title = str(a.title)?.slice(0, 200);
  if (!title) return 'a send needs a title';
  const url = a.url === undefined || a.url === '' ? undefined : httpUrl(a.url);
  if (a.url && !url) return 'the url must be an http or https address';
  if ((kind === 'url' || kind === 'image') && !url) return `a ${kind} needs its http address in url`;
  const body = str(a.body)?.slice(0, 8000);
  if (kind === 'markdown' && !body) return 'markdown needs its text in body';
  const fields = Array.isArray(a.fields)
    ? a.fields.flatMap((f) => (f && typeof f === 'object' && typeof (f as any).label === 'string' && typeof (f as any).value === 'string' ? [{ label: String((f as any).label).slice(0, 40), value: String((f as any).value).slice(0, 120) }] : [])).slice(0, 8)
    : undefined;
  return { kind, title, ...(url ? { url } : {}), ...(body ? { body } : {}), ...(fields?.length ? { fields } : {}) };
}
