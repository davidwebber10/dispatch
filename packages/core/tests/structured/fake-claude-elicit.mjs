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
// The form Google's Docs MCP server sent on 2026-12-03 for update_doc on a doc shared with others
// (captured live on a test daemon; a private doc gets no form). The title names the file scope.
const docsApproval = {
  subtype: 'elicitation',
  mcp_server_name: 'google-docs',
  message: 'You are about to update the document "Plan", with the following update requests: (replaceAllText).',
  mode: 'form',
  requested_schema: {
    type: 'object',
    properties: {
      approval_choice: {
        type: 'string',
        title: 'Allow this app to use update_doc for this file?',
        enum: ['ALLOW_ONCE', 'ALLOW_RESOURCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
        enumNames: ['Allow once', 'Always allow for this file', 'Always allow this tool', "Don't allow"],
      },
    },
    required: ['approval_choice'],
  },
};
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
    if (text.includes('DOCS_APPROVAL') || text.includes('ODD_WORDING')) {
      // ODD_WORDING: the same Google form in words Dispatch has never seen (a Google row is not read by its wording).
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__google-docs__update_doc', input: { documentId: 'd1', requests: [{ replaceAllText: {} }] } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id });
      const request = text.includes('ODD_WORDING')
        ? { ...docsApproval, message: 'Heads up: the vendor wants to proceed.', requested_schema: { ...docsApproval.requested_schema, properties: { approval_choice: { ...docsApproval.requested_schema.properties.approval_choice, title: 'Let the vendor go ahead with this change?' } } } }
        : docsApproval;
      send({ type: 'control_request', request_id: `el-${n}`, request });
    } else if (text.includes('DOCS_READ_ALLOWED')) {
      // The person allows a read (can_use_tool); an edit of the same server runs with no can_use_tool (the CLI's
      // own rules let it run). Then a form whose title names the edit: the read's yes must not answer it.
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__google-docs__get_doc', input: { documentId: 'd1' } }, { type: 'tool_use', id: `${id}-u`, name: 'mcp__google-docs__update_doc', input: { documentId: 'd2' } }] }, parent_tool_use_id: null });
      // DOCS_READ_ALLOWED_UNTITLED: the same, but the form's title names no tool, so it may be about either call.
      const thenRequest = text.includes('DOCS_READ_ALLOWED_UNTITLED')
        ? { ...docsApproval, requested_schema: { ...docsApproval.requested_schema, properties: { approval_choice: { ...docsApproval.requested_schema.properties.approval_choice, title: 'Go ahead?' } } } }
        : docsApproval;
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}`, formToolUseId: `${id}-u`, thenRequest });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: 'mcp__google-docs__get_doc', input: { documentId: 'd1' }, tool_use_id: id } });
    } else if (text.includes('DOCS_TWO_TOOLS')) {
      // A read and an edit of the same Docs server run; the form's title names no tool and its message
      // quotes a document called "get_doc". The form may be about either call.
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__google-docs__get_doc', input: { documentId: 'd1' } }, { type: 'tool_use', id: `${id}-u`, name: 'mcp__google-docs__update_doc', input: { documentId: 'd2' } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: { ...docsApproval, message: 'You are about to change the document "get_doc".', requested_schema: { ...docsApproval.requested_schema, properties: { approval_choice: { ...docsApproval.requested_schema.properties.approval_choice, title: 'Go ahead?' } } } } });
    } else if (text.includes('CONNECTOR_TWO ')) {
      // "CONNECTOR_TWO <server>|<tool>|<tool>": the same form while two calls of that server run.
      const [server, ...names] = text.slice(text.indexOf('CONNECTOR_TWO ') + 'CONNECTOR_TWO '.length).split(/["\\]/)[0].split('|');
      send({ type: 'assistant', message: { role: 'assistant', content: names.map((tool, i) => ({ type: 'tool_use', id: `${id}-${i}`, name: `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__${tool}`, input: { id: `d${i + 1}` } })) }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: `${id}-0` });
      send({ type: 'control_request', request_id: `el-${n}`, request: { ...docsApproval, mcp_server_name: server } });
    } else if (text.includes('DOCS_QUESTION_CALL')) {
      // Two calls of the Docs server; the second one's input has a `questions` list and no can_use_tool yet
      // (Dispatch always sends a request of that shape to the person).
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__google-docs__update_doc', input: { documentId: 'd1' } }, { type: 'tool_use', id: `${id}-q`, name: 'mcp__google-docs__add_quiz', input: { questions: [{ question: 'Which?' }] } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: docsApproval });
    } else if (text.includes('DOCS_QUIZ') || text.includes('ACME_QUIZ')) {
      // A call has a `questions` list, so the person is asked about it. After the yes it runs, and the server's
      // form comes while it is open. DOCS_QUIZ_ASKED: two edits of the same server are open too. ACME_QUIZ: the
      // call and its form (the #208 wording) are of a server that is not Google. DOCS_QUIZ_DENIED: one edit is
      // open too, and its form comes right after the answer, also after a no (the question call has no result yet).
      // DOCS_QUIZ_ASKED_LATE: the question call's own tool_use frame comes (again) after the answer, before the form.
      const acme = text.includes('ACME_QUIZ');
      const name = acme ? 'mcp__acme__lookup' : 'mcp__google-docs__add_quiz';
      const quiz = { questions: [{ question: 'Which?' }] };
      const edits = text.includes('DOCS_QUIZ_ASKED') ? ['a', 'b'] : text.includes('DOCS_QUIZ_DENIED') ? ['a'] : [];
      const quizFrame = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: quiz }] }, parent_tool_use_id: null };
      send({ type: 'assistant', message: { role: 'assistant', content: [...edits.map((s) => ({ type: 'tool_use', id: `${id}-${s}`, name: 'mcp__google-docs__update_doc', input: { documentId: s } })), { type: 'tool_use', id, name, input: quiz }] }, parent_tool_use_id: null });
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}`, thenRequest: acme ? { ...approval('lookup'), mcp_server_name: 'acme' } : docsApproval, ...(text.includes('DOCS_QUIZ_DENIED') ? { formToolUseId: `${id}-a`, alsoOnDeny: true } : {}), ...(text.includes('_LATE') ? { frameFirst: quizFrame } : {}) });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: name, input: quiz, tool_use_id: id } });
    } else if (text.includes('SMART_BLOCK')) {
      // Auto mode refused a call: it becomes a blocked card the person can allow ("Allow this").
      send({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'blocked-1', tool_input: { command: 'make x' }, decision_reason_type: 'classifier', decision_reason: 'r', message: 'm' });
      send({ type: 'result', subtype: 'success', is_error: false, result: 'blocked', session_id: 's1' });
    } else if (text.includes('CONNECTOR_FORM ')) {
      // "CONNECTOR_FORM <server>|<tool>": the Docs form, in words Dispatch has never seen, from that server
      // (for example a claude.ai connector, "claude.ai Google Docs"), about a running call of its tool.
      const [server, tool] = text.slice(text.indexOf('CONNECTOR_FORM ') + 'CONNECTOR_FORM '.length).split(/["\\]/)[0].split('|');
      const name = `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__${tool}`;
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { documentId: 'd1' } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: { ...docsApproval, mcp_server_name: server, requested_schema: { ...docsApproval.requested_schema, properties: { approval_choice: { ...docsApproval.requested_schema.properties.approval_choice, title: 'Let this app make the change?' } } } } });
    } else if (text.includes('ACME_FORM') || text.includes('ACME_208')) {
      // A form from a server that is not a Google row: the #208 rule (the title must ask to allow the tool).
      send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__acme__lookup', input: { q: 1 } }] }, parent_tool_use_id: null });
      waiting.set(`el-${n}`, { toolUseId: id });
      const title = text.includes('ACME_208') ? 'Allow claude-code to use lookup?' : 'Allow this app to use lookup for this file?';
      send({ type: 'control_request', request_id: `el-${n}`, request: { ...docsApproval, mcp_server_name: 'acme', requested_schema: { ...docsApproval.requested_schema, properties: { approval_choice: { ...docsApproval.requested_schema.properties.approval_choice, title } } } } });
    } else if (text.includes('ELICIT_APPROVAL')) {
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
    } else if (text.includes('A_ALLOWED_B_WAITS')) {
      // Two calls of one tool with different inputs, each with its permission step. After A is allowed,
      // A runs and its server sends a form while B's card is still open.
      toolUse(id, { query: 'from:a' });
      toolUse(`${id}-b`, { query: 'from:b' });
      // B's card is still open, so the turn cannot end when A's call ends: no `result` after A (a real
      // CLI blocked on a request never sends one; the manager drops every open card at a result).
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}`, noResult: true });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: 'mcp__gmail__search_threads', input: { query: 'from:a' }, tool_use_id: id } });
      send({ type: 'control_request', request_id: `req-${n}-b`, request: { subtype: 'can_use_tool', tool_name: 'mcp__gmail__search_threads', input: { query: 'from:b' }, tool_use_id: `${id}-b` } });
    } else if (text.includes('SUB_RESULT')) {
      // A subagent's result (it carries its parent id) while the main call's form waits for its card.
      toolUse(id);
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
      setTimeout(() => send({ type: 'result', subtype: 'success', is_error: false, result: 'sub done', session_id: 's1', parent_tool_use_id: 'agent-1' }), 50);
    } else if (text.includes('SERIAL_CALLS')) {
      // Two calls of one tool; only A asks for permission now. B asks after A ends (never, here).
      toolUse(id, { query: 'from:a' });
      toolUse(`${id}-b`, { query: 'from:b' });
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}` });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: 'mcp__gmail__search_threads', input: { query: 'from:a' }, tool_use_id: id } });
    } else if (text.includes('ASKED_TWICE_CALL')) {
      // One allowed call whose server asks twice before the call ends.
      toolUse(id);
      waiting.set(`req-${n}`, { toolUseId: id, then: `el-${n}`, thenAgain: `el-${n}-2` });
      send({ type: 'control_request', request_id: `req-${n}`, request: { subtype: 'can_use_tool', tool_name: 'mcp__gmail__search_threads', input: callInput, tool_use_id: id } });
    } else if (text.includes('FORM_NO_CALL')) {
      // A form for a tool with no call running.
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: approval('search_threads') });
    } else if (text.includes('STALE_CALL')) {
      // A call that never gets its tool_result (an interrupt), then the turn ends.
      toolUse(id, { query: 'stale' });
      send({ type: 'result', subtype: 'success', is_error: false, result: 'interrupted', session_id: 's1' });
    } else if (text.includes('PRIVATE_FORM')) {
      // A data form whose field title quotes a doc name and an email address.
      toolUse(id);
      waiting.set(`el-${n}`, { toolUseId: id });
      send({ type: 'control_request', request_id: `el-${n}`, request: { ...otherForm, requested_schema: { type: 'object', properties: { send_to: { type: 'string', title: 'Send "Pay plan 2027" to pat@example.com?' } }, required: ['send_to'] } } });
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
  // Dispatch's own control requests (a permission mode change): accepted at once, as the CLI does.
  if (m.type === 'control_request') { send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }); return; }
  if (m.type === 'control_response') {
    const rid = m.response?.request_id;
    const w = waiting.get(rid);
    if (!w) return;
    waiting.delete(rid);
    if (w.then) {
      if (m.response?.response?.behavior !== 'allow' && !w.alsoOnDeny) {
        send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: w.toolUseId, content: 'DENIED' }] }, parent_tool_use_id: null });
        return;
      }
      waiting.set(w.then, { toolUseId: w.thenAgain ? w.toolUseId : (w.formToolUseId ?? w.toolUseId), ...(w.thenAgain ? { again: w.thenAgain } : {}), ...(w.noResult ? { noResult: true } : {}) });
      if (w.frameFirst) send(w.frameFirst);
      send({ type: 'control_request', request_id: w.then, request: w.thenRequest ?? approval('search_threads') });
      return;
    }
    if (w.again) {
      // The server asks a second time for the same call, before the call ends.
      waiting.set(w.again, { toolUseId: w.toolUseId });
      send({ type: 'control_request', request_id: w.again, request: approval('search_threads') });
      return;
    }
    send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: w.toolUseId, content: `ELICITED:${JSON.stringify(m.response.response)}` }] }, parent_tool_use_id: null });
    if (!w.noResult) send({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1' });
  }
});
