/**
 * MCP elicitations: a question an MCP server puts to the person in the middle of a tool call
 * ("Allow this app to use trash_file for this file?", or a form that asks for values). Harness-neutral
 * core: each harness adapter turns its own wire request into a ServerQuestion and the answer back.
 *
 * Claude Code passes the request to the host as a `control_request` of subtype `elicitation` and waits:
 *
 *   {"type":"control_request","request_id":"…","request":{"subtype":"elicitation","mcp_server_name":"gmail",
 *    "message":"…","mode":"form","requested_schema":{…}}}
 *   answer: {"type":"control_response","response":{"subtype":"success","request_id":"…",
 *            "response":{"action":"accept","content":{…}}}}   (or {"action":"decline"} / {"action":"cancel"})
 *
 * Codex sends the same form as an `mcpServer/elicitation/request` (codex-translate.ts).
 *
 * Any server's question is shown to the person as a card (owner decision 2026-12-17: "It should work for
 * any MCP not a list"; "Card is fine"): there is no list of trusted servers. Three kinds:
 * - approval: one choice field with an "allow once" value and a refusing value (Google's ALLOW_ONCE /
 *   DENY_ONCE): Allow once / Always allow / Don't allow. Dispatch answers with the "allow once" or the
 *   refusing value, never a server's own "always" value: an "Always allow" is Dispatch's own rule
 *   (question-rules.ts), so the person can take it back in Dispatch.
 * - confirm: a form with no fields (a plain yes/no): the same three buttons, answered accept/decline.
 * - form: fields Dispatch can draw (text, number, yes/no, one choice): Send / Decline. Never "Always".
 * A URL question, or fields Dispatch cannot draw, is declined at once with a notice in the thread.
 *
 * The card's server and tool come from Dispatch's own record (the harness's server name and the open
 * call), never from the server's text. The server's message is data: shown as plain text, capped.
 * The log holds only a form's structure (formStructure()), never its text.
 */

type Json = Record<string, any>;

/** A tool approval form: its one field, and the values that allow this call once and refuse it. */
export interface ApprovalForm {
  field: string;
  allow: string;
  deny: string;
}

/** One field of a form question, as the card draws it. */
export interface QuestionField {
  name: string;
  title?: string;
  description?: string;
  type: 'string' | 'number' | 'integer' | 'boolean';
  required: boolean;
  /** A single choice: the values, with their labels. */
  choices?: { value: string; label: string }[];
  default?: string | number | boolean;
  /** A string's format hint (email, uri, date, date-time). */
  format?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

/** A server's question, as every view sees it (harness-neutral). */
export interface ServerQuestion {
  /** The server's name in the thread's config (from the harness, not from the server's message). */
  server: string;
  /** The tool of the open call the question is about (short name), or null when Dispatch cannot tell. */
  tool: string | null;
  kind: 'approval' | 'confirm' | 'form';
  /** The server's own message: untrusted text, shown as plain text. */
  message: string;
  fields?: QuestionField[];
  /** When Dispatch answers "Don't allow" / "Decline" by itself (epoch ms). */
  expiresAt: number;
}

/** How long a card waits for the person before Dispatch declines it (owner decision 2026-12-17: 30 minutes). */
let timeoutMs = 30 * 60 * 1000;
export function questionTimeoutMs(): number { return timeoutMs; }
/** Tests only. */
export function setQuestionTimeoutMs(ms: number): void { timeoutMs = ms; }

/** "Allow once" exactly (never an "always" value). */
const ALLOW_ONCE = /^(allow|approve)[_ -]?once$/i;
/** "Deny", "Deny once", "Don't allow", "Reject". */
const DENY = /^(deny|reject|refuse|decline|don'?t[_ -]?allow|do[_ -]not[_ -]allow)([_ -]?once)?$/i;
/** A field title that asks to allow a named tool: "Allow claude-code to use search_threads?". */
const TOOL_TITLE = /^\s*allow\s+\S+(?:\s+\S+)?\s+to\s+use\s+([A-Za-z0-9_.-]+)/i;
const MAX_MESSAGE = 2000;
const MAX_FIELDS = 12;

function schemaOf(r: Json | null): Json | null {
  const schema = r ? r.requested_schema ?? r.requestedSchema : null;
  return schema && typeof schema === 'object' ? schema : null;
}

function propsOf(r: Json | null): Json {
  const schema = schemaOf(r);
  return schema && schema.properties && typeof schema.properties === 'object' ? (schema.properties as Json) : {};
}

function asObject(request: unknown): Json | null {
  return request && typeof request === 'object' ? (request as Json) : null;
}

/** The allowed values of a choice field: `enum`, or the `const` of each `oneOf` entry. */
function choices(prop: Json): unknown[] {
  if (Array.isArray(prop.enum)) return prop.enum;
  if (Array.isArray(prop.oneOf)) return prop.oneOf.map((o: any) => o?.const);
  return [];
}

/** The labels of a choice field: `enumNames`, or each `oneOf` entry's title, else the value. */
function choiceLabels(prop: Json, values: string[]): string[] {
  if (Array.isArray(prop.oneOf)) return prop.oneOf.map((o: any, i: number) => (typeof o?.title === 'string' && o.title ? o.title : values[i]));
  if (Array.isArray(prop.enumNames)) return values.map((v, i) => (typeof prop.enumNames[i] === 'string' ? prop.enumNames[i] : v));
  return values;
}

/** Plain text of a server's string: control characters out, cut to `max`. */
export function plainText(v: unknown, max = MAX_MESSAGE): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- the point is to strip them
  const t = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * The form when it is a tool approval, by its shape alone, from any server: a form (not a URL) with one
 * field, a string choice with an "allow once" value and a refusing value. The wording is not read.
 */
export function approvalShape(request: unknown): ApprovalForm | null {
  const r = asObject(request);
  if (!r || (r.mode !== undefined && r.mode !== 'form')) return null;
  const props = propsOf(r);
  const names = Object.keys(props);
  if (!schemaOf(r) || names.length !== 1) return null;
  const prop = props[names[0]];
  if (!prop || typeof prop !== 'object' || prop.type !== 'string') return null;
  const values = choices(prop);
  if (!values.length || !values.every((v) => typeof v === 'string')) return null;
  const allow = (values as string[]).find((v) => ALLOW_ONCE.test(v));
  const deny = (values as string[]).find((v) => DENY.test(v));
  return allow && deny ? { field: names[0], allow, deny } : null;
}

/** The tool a form's one field title asks to allow ("Allow claude-code to use lookup?" -> lookup), or null. */
export function titleTool(request: unknown): string | null {
  const props = propsOf(asObject(request));
  const names = Object.keys(props);
  const title = names.length === 1 ? props[names[0]]?.title : undefined;
  return (typeof title === 'string' ? TOOL_TITLE.exec(title)?.[1] : undefined) ?? null;
}

/** A field Dispatch can draw, or null. */
function fieldOf(name: string, p: Json, required: boolean): QuestionField | null {
  if (!p || typeof p !== 'object') return null;
  const base = {
    name,
    required,
    ...(typeof p.title === 'string' && p.title ? { title: plainText(p.title, 200) } : {}),
    ...(typeof p.description === 'string' && p.description ? { description: plainText(p.description, 500) } : {}),
  };
  if (p.type === 'string') {
    const values = choices(p);
    if (values.length) {
      if (!values.every((v) => typeof v === 'string') || values.length > 50) return null;
      const labels = choiceLabels(p, values as string[]);
      return { ...base, type: 'string', choices: (values as string[]).map((v, i) => ({ value: v, label: plainText(labels[i], 200) || v })), ...(typeof p.default === 'string' && values.includes(p.default) ? { default: p.default } : {}) };
    }
    return {
      ...base, type: 'string',
      ...(typeof p.format === 'string' ? { format: p.format } : {}),
      ...(Number.isInteger(p.maxLength) ? { maxLength: p.maxLength } : {}),
      ...(typeof p.default === 'string' ? { default: plainText(p.default, 2000) } : {}),
    };
  }
  if (p.type === 'number' || p.type === 'integer') {
    return {
      ...base, type: p.type,
      ...(typeof p.minimum === 'number' ? { minimum: p.minimum } : {}),
      ...(typeof p.maximum === 'number' ? { maximum: p.maximum } : {}),
      ...(typeof p.default === 'number' ? { default: p.default } : {}),
    };
  }
  if (p.type === 'boolean') return { ...base, type: 'boolean', ...(typeof p.default === 'boolean' ? { default: p.default } : {}) };
  return null;
}

/**
 * The question from a server's elicitation request, or null when Dispatch cannot show it (a URL
 * question, more than 12 fields, or a field it cannot draw). `server` is the harness's name for the
 * server; `tool` the open call's tool (short name) when Dispatch knows it.
 */
export function serverQuestion(request: unknown, server: string, tool: string | null, now = Date.now()): { question: ServerQuestion; approval?: ApprovalForm } | null {
  const r = asObject(request);
  if (!r || (r.mode !== undefined && r.mode !== 'form')) return null;
  const base = { server, tool, message: plainText(r.message), expiresAt: now + timeoutMs };
  const approval = approvalShape(r);
  if (approval) return { question: { ...base, kind: 'approval' }, approval };
  const schema = schemaOf(r);
  const props = propsOf(r);
  const names = Object.keys(props);
  if (!names.length) return { question: { ...base, kind: 'confirm' } };
  if (!schema || names.length > MAX_FIELDS) return null;
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  const fields: QuestionField[] = [];
  for (const n of names) {
    const f = fieldOf(n, props[n], required.includes(n));
    if (!f) return null;
    fields.push(f);
  }
  return { question: { ...base, kind: 'form', fields } };
}

/**
 * The values of a form answer, checked against its fields: unknown keys dropped, numbers and yes/no
 * from their text, a choice only from its values. Null when a required field is missing or a value is wrong.
 */
export function formContent(fields: QuestionField[], raw: unknown): Record<string, string | number | boolean> | null {
  const input = asObject(raw) ?? {};
  const out: Record<string, string | number | boolean> = {};
  for (const f of fields) {
    let v: unknown = input[f.name];
    if (v === undefined || v === null || v === '') {
      if (f.required) return null;
      continue;
    }
    if (f.type === 'boolean') {
      if (typeof v === 'string') v = v === 'true' ? true : v === 'false' ? false : v;
      if (typeof v !== 'boolean') return null;
    } else if (f.type === 'number' || f.type === 'integer') {
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
      if (!Number.isFinite(n) || (f.type === 'integer' && !Number.isInteger(n))) return null;
      if ((f.minimum !== undefined && n < f.minimum) || (f.maximum !== undefined && n > f.maximum)) return null;
      v = n;
    } else {
      if (typeof v !== 'string') return null;
      if (f.choices && !f.choices.some((c) => c.value === v)) return null;
      if (f.maxLength !== undefined && v.length > f.maxLength) return null;
    }
    out[f.name] = v as string | number | boolean;
  }
  return out;
}

/**
 * The MCP answer to a question. `allow`: Allow once / Always allow / Send. A form answer needs its
 * values (formContent()); with wrong values it is null. The answer never carries an "always" value.
 */
export function questionAnswer(q: ServerQuestion, approval: ApprovalForm | undefined, allow: boolean, content?: unknown): Json | null {
  if (q.kind === 'approval' && approval) return approvalAnswer(approval, allow);
  if (!allow) return { action: 'decline' };
  if (q.kind === 'confirm') return { action: 'accept', content: {} };
  const values = formContent(q.fields ?? [], content);
  return values ? { action: 'accept', content: values } : null;
}

/** The answer to an approval form: allow this call once, or refuse it. */
export function approvalAnswer(form: ApprovalForm, allow: boolean): Json {
  return { action: 'accept', content: { [form.field]: allow ? form.allow : form.deny } };
}

/** The word for an answer in the log: the form's value, or accept / decline. */
export function answerWord(q: ServerQuestion, approval: ApprovalForm | undefined, allow: boolean): string {
  if (approval) return allow ? approval.allow : approval.deny;
  return allow ? 'accept' : 'decline';
}

/**
 * The prefix of the server's tools as the thread knows them (`mcp__<server>__`), or '' with no name.
 * Claude Code builds it from the server name with every other character as "_" ("claude.ai Gmail" -> claude_ai_Gmail).
 */
export function mcpServerPrefix(name: unknown): string {
  return typeof name === 'string' && name ? `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}__` : '';
}

/** The open tools a question's title can mean: each one with exactly that name (the first reading first), and each one that ends with it as a whole word, with what stands in front. `every`: also the readings between the title and the title without its full stops. */
function titleMatches(request: unknown, prefix: string, tools: string[], every = false): { exact: string[]; ends: Array<{ tool: string; front?: string }> } {
  const title = titleTool(request);
  if (!title) return { exact: [], ends: [] };
  // A full stop at the end may be the sentence's or the name's own: both readings count.
  const stops = title.length - title.replace(/\.+$/, '').length;
  const names = Array.from({ length: stops + 1 }, (_, n) => title.slice(0, title.length - n)).filter((name, n) => name && (every || n === 0 || n === stops));
  return {
    exact: names.filter((n) => tools.includes(`${prefix}${n}`)),
    ends: tools.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length))
      .map((tool) => ({ tool, front: names.map((n) => (tool.endsWith(n) ? tool.slice(0, -n.length) : '')).find((f) => /[^A-Za-z0-9]$/.test(f)) }))
      .filter((e) => e.front),
  };
}

/**
 * The title is the name of one open tool and also fits another: as its short name (`send_message` with `gmail_send_message`
 * open), or by the other reading of a full stop at the end (`send_message.` with `send_message` open). It does not tell which.
 */
export function titleFitsTwo(request: unknown, prefix: string, openNames: string[]): boolean {
  const { exact, ends } = titleMatches(request, prefix, openNames, true);
  return exact.length > 0 && exact.length + ends.length > 1;
}

/**
 * The tool a question is about, from the open calls of its server (full names, `mcp__<server>__<tool>`):
 * the open tool its field title names, else the one tool of all the calls, else null. Never from the
 * message's text alone: a title that names a tool with no open call is not trusted.
 *
 * A server in front of other servers gives their tools a service prefix and passes their questions on as
 * they are: the call is `slides_update_presentation`, the title says `update_presentation`. So, with no
 * exact match, the title also names the one open tool that ends with that name, when one word and "_" stand
 * in front of it. Two open tools that end with the name: null, whatever stands in front (`reply` with
 * `gmail_reply` and `drive_add_comment_reply` open). So the match never picks one of several candidates.
 * This holds for any server: the title only picks one of that server's own open calls, and a server could
 * already name any of them exactly. The result is always the open call's own name, for the policy and the rules.
 */
export function questionTool(request: unknown, prefix: string, openNames: string[]): string | null {
  const tools = [...new Set(openNames)];
  const { exact, ends } = titleMatches(request, prefix, tools);
  if (exact.length) return exact[0];
  if (ends.length === 1 && /^[A-Za-z0-9-]+_$/.test(ends[0].front!)) return ends[0].tool;
  return tools.length === 1 && tools[0].startsWith(prefix) ? tools[0].slice(prefix.length) : null;
}

/** The JSON Schema type names; any other value is shown as "other" (it may be the person's text). */
const SCHEMA_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * The structure of a form, for the log and the decline notice: its mode, and its fields by type and
 * number of choices. Never its text (message, titles, names, values), which may quote the person's data.
 * Example: `form, 1 field (string choice of 4, required)`.
 */
export function formStructure(request: unknown): string {
  const r = asObject(request);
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
