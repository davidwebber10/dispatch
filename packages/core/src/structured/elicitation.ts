/**
 * MCP elicitations in Claude stream-json threads.
 *
 * Claude Code passes an MCP server's elicitation (a form the server wants the user to fill in) to the
 * host as a `control_request` of subtype `elicitation` and waits for the answer:
 *
 *   {"type":"control_request","request_id":"…","request":{"subtype":"elicitation","mcp_server_name":"gmail",
 *    "message":"…","mode":"form","requested_schema":{…}}}
 *   answer: {"type":"control_response","response":{"subtype":"success","request_id":"…",
 *            "response":{"action":"accept","content":{…}}}}   (or {"action":"decline"} / {"action":"cancel"})
 *
 * An unanswered request is never given up on: the tool call waits forever. On 2026-12-03 Google's Gmail
 * and Drive servers began to ask "Allow claude-code to use <tool>?" on some calls (one required enum
 * field: ALLOW_ONCE, ALLOW_TOOL_ALWAYS, DENY_ONCE), and two threads waited until the person stopped them.
 *
 * Such a form is a tool approval, so the manager answers it by the thread's own permission rule (the
 * same rule as a `can_use_tool` request). Any other form asks for data Dispatch cannot fill in, so it
 * is declined at once.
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

function onlyField(r: Json | null): { field: string; prop: Json; schema: Json } | null {
  if (!r || (r.mode !== undefined && r.mode !== 'form')) return null;
  const schema = r.requested_schema ?? r.requestedSchema;
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? (schema.properties as Json) : null;
  if (!props) return null;
  const names = Object.keys(props);
  if (names.length !== 1) return null;
  const prop = props[names[0]];
  return prop && typeof prop === 'object' ? { field: names[0], prop, schema } : null;
}

/**
 * The form when it is a tool approval, else null. All of: a form (not a URL), exactly one field, that
 * field required, a string enum with an "allow once" value and a refusing value, and a title that
 * names the tool. A yes/no question about anything else is not one: it is declined.
 */
export function approvalForm(request: unknown): ApprovalForm | null {
  const one = onlyField(request && typeof request === 'object' ? (request as Json) : null);
  if (!one) return null;
  const { field, prop, schema } = one;
  if (!Array.isArray(schema.required) || !schema.required.includes(field)) return null;
  if (prop.type !== 'string' || typeof prop.title !== 'string' || !TOOL_TITLE.test(prop.title)) return null;
  const values: unknown[] = Array.isArray(prop.enum) ? prop.enum : [];
  if (!values.length || !values.every((v) => typeof v === 'string')) return null;
  const allow = (values as string[]).find((v) => ALLOW_ONCE.test(v));
  const deny = (values as string[]).find((v) => DENY.test(v));
  return allow && deny ? { field, allow, deny } : null;
}

/**
 * The tool an approval form is about, as the thread knows it (`mcp__<server>__<tool>`): the server
 * name from the request, the tool from the field title. Null when either is missing.
 */
export function elicitationTool(request: unknown): string | null {
  const r = request && typeof request === 'object' ? (request as Json) : null;
  const one = onlyField(r);
  // Claude Code builds a tool name from the server name with every other character as "_" ("claude.ai Gmail" -> claude_ai_Gmail).
  const server = typeof r?.mcp_server_name === 'string' ? r.mcp_server_name.replace(/[^A-Za-z0-9_-]/g, '_') : '';
  const tool = typeof one?.prop.title === 'string' ? TOOL_TITLE.exec(one.prop.title)?.[1] : undefined;
  return server && tool ? `mcp__${server}__${tool}` : null;
}

/** The answer to an approval form: allow this call once, or refuse it. */
export function approvalAnswer(form: ApprovalForm, allow: boolean): Json {
  return { action: 'accept', content: { [form.field]: allow ? form.allow : form.deny } };
}
