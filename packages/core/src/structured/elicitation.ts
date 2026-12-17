/**
 * MCP elicitations (a form an MCP server wants the user to fill in) in Claude and Codex threads.
 *
 * Claude Code passes an MCP server's elicitation to the host as a `control_request` of subtype
 * `elicitation` and waits for the answer:
 *
 *   {"type":"control_request","request_id":"…","request":{"subtype":"elicitation","mcp_server_name":"gmail",
 *    "message":"…","mode":"form","requested_schema":{…}}}
 *   answer: {"type":"control_response","response":{"subtype":"success","request_id":"…",
 *            "response":{"action":"accept","content":{…}}}}   (or {"action":"decline"} / {"action":"cancel"})
 *
 * Codex sends the same form as an `mcpServer/elicitation/request` (codex-translate.ts). With codex-cli
 * 0.177.4 as installed, no form comes through the daemon's shared copy: Codex speaks MCP 2025-06-18 there,
 * so the server refuses the call instead of asking (docs/integrations.md "Approval forms").
 *
 * An unanswered request is never given up on: the tool call waits forever. On 2026-12-03 Google's Gmail
 * and Drive servers began to ask "Allow claude-code to use <tool>?" on some calls, and Google's Docs
 * server "Allow this app to use update_doc for this file?" on every edit of a doc shared with others.
 * The answers are one enum field: ALLOW_ONCE, ALLOW_RESOURCE_ALWAYS, ALLOW_TOOL_ALWAYS, DENY_ONCE.
 *
 * Google servers (googleServer(): the six Google integration rows, the same six claude.ai Google
 * connectors, and the company's own Google server): the form is decided by WHO sent it, never by its wording (owner decision 2026-12-03:
 * "Accept any approval prompt from the Google connections, whatever the wording"). A form whose one
 * field is a choice with an "allow once" value and a refusing value is a tool approval
 * (googleApprovalForm()), answered by the thread's own permission rule for the one open call of that
 * server. With two or more open calls of that server, the policy checks every one of them. If it refuses
 * none, a thread that runs tools without asking answers "allow once", because it would allow each call by
 * itself (owner decision 2026-12-16; a Claude call with a questions list is the exception, manager.ts). In
 * any other thread only the person answers it, on one card that lists the calls (owner decision 2026-12-07). Dispatch never picks an "always" value.
 *
 * Any other server keeps the #208 rule: a tool approval only when the field title asks to allow the tool
 * (approvalForm()). Any form that is not an approval asks for data Dispatch cannot fill in, so it is
 * declined at once, with a notice in the thread. The log holds only the form's structure (formStructure()),
 * never its text.
 */

type Json = Record<string, any>;

/** A tool approval form: its one field, and the values that allow this call once and refuse it. */
export interface ApprovalForm {
  field: string;
  allow: string;
  deny: string;
}

/** "Allow once" exactly (never an "always" value). */
const ALLOW_ONCE = /^(allow|approve)[_ -]?once$/i;
/** "Deny", "Deny once", "Don't allow", "Reject". */
const DENY = /^(deny|reject|refuse|decline|don'?t[_ -]?allow|do[_ -]not[_ -]allow)([_ -]?once)?$/i;
/** The whole field title asks to allow the tool: "Allow claude-code to use search_threads?". */
const TOOL_TITLE = /^\s*allow\s+\S+(?:\s+\S+)?\s+to\s+use\s+([A-Za-z0-9_.-]+)\s*\?\s*$/i;

/**
 * The Google servers whose approval forms are answered whatever their wording, by their exact server
 * name: the six Dispatch integration rows, and the same six Google connectors from claude.ai. Claude Code
 * names a claude.ai connector "claude.ai <Name>" (its tools are mcp__claude_ai_<Name>__…) and puts that
 * name, unchanged, in the form's mcp_server_name. A name that only contains "Google" (a connector of
 * another company, "claude.ai Google Slides", a local server) is not one of them.
 */
export const GOOGLE_SERVERS: ReadonlySet<string> = new Set([
  'gmail', 'google-docs', 'google-drive', 'google-sheets', 'google-calendar', 'google-chat',
  'claude.ai Gmail', 'claude.ai Google Docs', 'claude.ai Google Drive', 'claude.ai Google Sheets', 'claude.ai Google Calendar', 'claude.ai Google Chat',
]);

let googleRow: ((name: string, thread?: string) => boolean) | null = null;

/** The daemon's check for the company's own Google server: the name and address of the question it passed on to this process (integrations/google-rows.ts). */
export function setGoogleRowCheck(check: ((name: string, thread?: string) => boolean) | null): void { googleRow = check; }

/**
 * True when the form came from one of the Google servers: by its exact name (GOOGLE_SERVERS), or the
 * company's own Google server, by the name and address of the question the shared copy passed on to
 * `thread` (the manager's id of the process that shows the form).
 */
export function googleServer(name: unknown, thread?: string): boolean {
  return typeof name === 'string' && (GOOGLE_SERVERS.has(name) || !!googleRow?.(name, thread));
}

function schemaOf(r: Json | null): Json | null {
  const schema = r ? r.requested_schema ?? r.requestedSchema : null;
  return schema && typeof schema === 'object' ? schema : null;
}

function propsOf(r: Json | null): Json {
  const schema = schemaOf(r);
  return schema && schema.properties && typeof schema.properties === 'object' ? (schema.properties as Json) : {};
}

function onlyField(r: Json | null): { field: string; prop: Json; schema: Json } | null {
  if (!r || (r.mode !== undefined && r.mode !== 'form')) return null;
  const schema = schemaOf(r);
  const props = propsOf(r);
  const names = Object.keys(props);
  if (!schema || names.length !== 1) return null;
  const prop = props[names[0]];
  return prop && typeof prop === 'object' ? { field: names[0], prop, schema } : null;
}

/** The allowed values of a choice field: `enum`, or the `const` of each `oneOf` entry. */
function choices(prop: Json): unknown[] {
  if (Array.isArray(prop.enum)) return prop.enum;
  if (Array.isArray(prop.oneOf)) return prop.oneOf.map((o: any) => o?.const);
  return [];
}

/** The "allow once" and refusing values of a string choice field, or null. `oneOf` counts only when `withOneOf`. */
function allowDeny(field: string, prop: Json, withOneOf: boolean): ApprovalForm | null {
  if (prop.type !== 'string') return null;
  const values = withOneOf ? choices(prop) : Array.isArray(prop.enum) ? prop.enum : [];
  if (!values.length || !values.every((v) => typeof v === 'string')) return null;
  const allow = (values as string[]).find((v) => ALLOW_ONCE.test(v));
  const deny = (values as string[]).find((v) => DENY.test(v));
  return allow && deny ? { field, allow, deny } : null;
}

/**
 * The form when it is a tool approval, else null (any server but Google). All of: a form (not a URL),
 * exactly one field, that field required, a string enum with an "allow once" value and a refusing value,
 * and a title that names the tool. A yes/no question about anything else is not one: it is declined.
 */
export function approvalForm(request: unknown): ApprovalForm | null {
  const one = onlyField(request && typeof request === 'object' ? (request as Json) : null);
  if (!one) return null;
  const { field, prop, schema } = one;
  if (!Array.isArray(schema.required) || !schema.required.includes(field)) return null;
  if (typeof prop.title !== 'string' || !TOOL_TITLE.test(prop.title)) return null;
  return allowDeny(field, prop, false);
}

/**
 * A Google server's form when it is a tool approval, by its shape alone: a form (not a URL) with one
 * field, a string choice with an "allow once" value and a refusing value. The wording is not read.
 * Anything else (free text, a number, two fields, only "always" values) is null: Dispatch cannot fill it.
 */
export function googleApprovalForm(request: unknown): ApprovalForm | null {
  const one = onlyField(request && typeof request === 'object' ? (request as Json) : null);
  return one ? allowDeny(one.field, one.prop, true) : null;
}

/**
 * The tool an approval form is about, as the thread knows it (`mcp__<server>__<tool>`): the server
 * name from the request, the tool from the field title. Null when either is missing.
 */
export function elicitationTool(request: unknown): string | null {
  const r = request && typeof request === 'object' ? (request as Json) : null;
  const server = mcpServerPrefix(r?.mcp_server_name);
  const tool = titleTool(r);
  return server && tool ? `${server}${tool}` : null;
}

/** The tool an approval form's field title asks to allow ("Allow claude-code to use lookup?" -> lookup), or null. */
export function titleTool(request: unknown): string | null {
  const one = onlyField(request && typeof request === 'object' ? (request as Json) : null);
  return (typeof one?.prop.title === 'string' ? TOOL_TITLE.exec(one.prop.title)?.[1] : undefined) ?? null;
}

/**
 * The prefix of the server's tools as the thread knows them (`mcp__<server>__`), or '' with no name.
 * Claude Code builds it from the server name with every other character as "_" ("claude.ai Gmail" -> claude_ai_Gmail).
 */
export function mcpServerPrefix(name: unknown): string {
  return typeof name === 'string' && name ? `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}__` : '';
}

/** The JSON Schema type names; any other value is shown as "other" (it may be the person's text). */
const SCHEMA_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * The structure of a form, for the log and the decline notice: its mode, and its fields by type and
 * number of choices. Never its text (message, titles, names, values), which may quote the person's data.
 * Example: `form, 1 field (string choice of 4, required)`.
 */
export function formStructure(request: unknown): string {
  const r = request && typeof request === 'object' ? (request as Json) : null;
  const mode = r?.mode === 'url' ? 'url' : 'form';
  const required: unknown[] = Array.isArray(schemaOf(r)?.required) ? schemaOf(r)!.required : [];
  const entries = Object.entries(propsOf(r));
  const fields = entries.slice(0, 8).map(([name, p]) => {
    const f: Json = p && typeof p === 'object' ? p : {};
    const type = typeof f.type === 'string' && SCHEMA_TYPES.has(f.type) ? f.type : 'other';
    const n = choices(f).length;
    return `${type}${n ? ` choice of ${n}` : ''}${required.includes(name) ? ', required' : ''}`;
  });
  const more = entries.length > 8 ? '; …' : '';
  return `${mode}, ${entries.length} field${entries.length === 1 ? '' : 's'}${fields.length ? ` (${fields.join('; ')}${more})` : ''}`;
}

/** Key order does not matter: two inputs with the same keys and values are one input. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** The answer to an approval form: allow this call once, or refuse it. */
export function approvalAnswer(form: ApprovalForm, allow: boolean): Json {
  return { action: 'accept', content: { [form.field]: allow ? form.allow : form.deny } };
}
