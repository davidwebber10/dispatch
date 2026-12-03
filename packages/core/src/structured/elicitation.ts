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

const ALLOW_ONCE = /^(allow|approve|accept)(_|-|\s)?once$/i;
const ALLOW = /^(allow|approve|accept|yes)\b/i;
const ALWAYS = /always|forever|permanent/i;
const DENY = /^(deny|reject|refuse|decline|no|don'?t|do not)\b/i;

/**
 * The form when it is a tool approval: a form (not a URL) with exactly one field, a string enum with a
 * value that allows once (never an "always" value) and a value that refuses. Else null.
 */
export function approvalForm(request: unknown): ApprovalForm | null {
  const r = request && typeof request === 'object' ? (request as Json) : null;
  if (!r || (r.mode !== undefined && r.mode !== 'form')) return null;
  const schema = r.requested_schema ?? r.requestedSchema;
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? (schema.properties as Json) : null;
  if (!props) return null;
  const names = Object.keys(props);
  if (names.length !== 1) return null;
  const field = names[0];
  const values: unknown[] = Array.isArray(props[field]?.enum) ? props[field].enum : [];
  if (!values.length || !values.every((v) => typeof v === 'string')) return null;
  const strs = values as string[];
  const allow = strs.find((v) => ALLOW_ONCE.test(v)) ?? strs.find((v) => ALLOW.test(v) && !ALWAYS.test(v));
  const deny = strs.find((v) => DENY.test(v.replace(/_/g, ' ')));
  return allow && deny ? { field, allow, deny } : null;
}

/**
 * The tool an approval form is about, as the thread knows it (`mcp__<server>__<tool>`): the server
 * name from the request, the tool from the field title ("Allow claude-code to use search_threads?").
 * Null when the title names no tool.
 */
export function elicitationTool(request: unknown): string | null {
  const r = request && typeof request === 'object' ? (request as Json) : null;
  const server = typeof r?.mcp_server_name === 'string' ? r.mcp_server_name : '';
  const schema = r?.requested_schema ?? r?.requestedSchema;
  const props = schema?.properties && typeof schema.properties === 'object' ? (schema.properties as Json) : {};
  const title = Object.values(props).map((p: any) => (typeof p?.title === 'string' ? p.title : '')).join(' ');
  const tool = /\buse\s+([A-Za-z0-9_.-]+)\s*\?/.exec(title)?.[1];
  return server && tool ? `mcp__${server}__${tool}` : null;
}

/** The answer to an approval form: allow this call once, or refuse it. */
export function approvalAnswer(form: ApprovalForm, allow: boolean): Json {
  return { action: 'accept', content: { [form.field]: allow ? form.allow : form.deny } };
}
