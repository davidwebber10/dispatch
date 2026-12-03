// packages/core/tests/structured/fake-claude-elicit.mjs
// A stand-in `claude` (stream-json) for MCP elicitations. Claude Code 2.1.333 passes an MCP server's
// elicitation (Google's Gmail and Drive servers ask "Allow claude-code to use <tool>?") to the host as
// a `control_request` of subtype `elicitation`, then waits for the host's answer. It echoes each answer
// back as a tool_result `ELICITED:<response JSON>` so a test sees what the host wrote.
import readline from 'node:readline';

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
send({ type: 'system', subtype: 'init', model: 'fake', session_id: 's1', permissionMode: process.env.FAKE_PERMISSION_MODE ?? 'default' });

// The form Google's Gmail MCP server sent on 2026-12-03 (captured live, message shortened).
const approval = (tool) => ({
  subtype: 'elicitation',
  mcp_server_name: 'gmail',
  message: 'To answer your request, this agent needs permission to read **2 external items**.',
  mode: 'form',
  requested_schema: {
    type: 'object',
    properties: {
      approval_choice: {
        type: 'string',
        title: `Allow claude-code to use ${tool}?`,
        enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
        enumNames: ['Allow once', 'Always allow this tool', "Don't allow"],
      },
    },
    required: ['approval_choice'],
  },
  property_order: ['approval_choice'],
});
const otherForm = {
  subtype: 'elicitation',
  mcp_server_name: 'gmail',
  message: 'Which account?',
  mode: 'form',
  requested_schema: { type: 'object', properties: { account: { type: 'string', title: 'Account' } }, required: ['account'] },
};
const callInput = { query: 'newer_than:1d', pageSize: 3 };
const toolUse = (id, input = callInput) => send({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__gmail__search_threads', input }] },
  parent_tool_use_id: null,
});

let n = 0;
const waiting = new Map(); // request id -> what to do with the answer
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'user') {
    const text = typeof m.message?.content === 'string' ? m.message.content : JSON.stringify(m.message?.content);
    const id = `tu-${++n}`;
    if (text.includes('ELICIT_APPROVAL')) {
      toolUse(id);
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
    } else if (text.includes('PARALLEL_ELICIT')) {
      // Two calls of one tool with different inputs; the form names only the tool.
      toolUse(id, { query: 'from:a' });
      toolUse(`${id}-b`, { query: 'from:b' });
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
    } else if (text.includes('ELICIT_THEN_RESULT')) {
      // The form of a background call is still open when the main turn ends.
      toolUse(id);
      waiting.set(`el-${n}`, { toolUseId: id, noResult: true });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
      send({ type: 'result', subtype: 'success', is_error: false, result: 'main turn done', session_id: 's1' });
    } else if (text.includes('ELICIT_CANCEL')) {
      // The CLI drops the form it waits on (an interrupt): its card goes.
      toolUse(id);
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
      setTimeout(() => {
        send({ type: 'control_cancel_request', request_id: `el-${n}` });
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'CANCELLED' }] }, parent_tool_use_id: null });
      }, 200);
    } else if (text.includes('TWO_FORMS')) {
      // Two different tools at once: the second form waits behind the first card.
      toolUse(id);
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `${id}-t`, name: 'mcp__gmail__get_thread', input: { id: 'x' } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id, noResult: true });
      waiting.set(`el-${n}-t`, { toolUseId: `${id}-t` });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
      send({ type: 'control_request', request_id: `el-${n}-t`, request: approval('get_thread') });
    } else if (text.includes('ELICIT_OTHER')) {
      toolUse(id);
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: otherForm });
    } else if (text.includes('CALL_THEN_ELICIT')) {
      // The permission step for the call first; the server's form comes after the call was allowed.
      toolUse(id);
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}` });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: 'mcp__gmail__search_threads', input: callInput, tool_use_id: id } });
    }
    return;
  }
  if (m.type === 'control_response') {
    const rid = m.response?.request_id;
    const w = waiting.get(rid);
    if (!w) return;
    waiting.delete(rid);
    if (w.then) {
      if (m.response?.response?.behavior !== 'allow') {
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: w.toolUseId, content: 'DENIED' }] }, parent_tool_use_id: null });
        return;
      }
      waiting.set(w.then, { toolUseId: w.toolUseId });
      send({ type: 'control_request', request_id: w.then, request: approval('search_threads') });
      return;
    }
    send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: w.toolUseId, content: `ELICITED:${JSON.stringify(m.response.response)}` }] }, parent_tool_use_id: null });
    if (!w.noResult) send({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1' });
  }
});
