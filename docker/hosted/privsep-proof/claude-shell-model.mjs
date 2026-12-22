// docker/hosted/privsep-proof/claude-shell-model.mjs: a stand-in for the model, for one proof step
// (run-proof.sh, "The thread key and Bash commands"). It runs INSIDE a container of the image under test,
// on loopback, with no network. It tells the pinned Claude Code to run one Bash command, `env`, and
// prints one JSON line about the tool result that Claude Code sends back: what the model would read.
// It never prints the result itself, a header or a key (the key of the step is made up anyway).
//
//   node claude-shell-model.mjs PORT
import http from 'node:http';

const KEY_VAR = /^(DISPATCH_AUTH|ANTHROPIC_AUTH_TOKEN)=/;
const sse = (res, model, block, stop) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const w = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  w('message_start', { message: { id: 'msg_proof', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  if (block.type === 'text') {
    w('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    w('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
  } else {
    w('content_block_start', { index: 0, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
    w('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  }
  w('content_block_stop', { index: 0 });
  w('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
  w('message_stop', {});
  res.end();
};

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}'); }
    if (req.method !== 'POST' || !req.url.includes('/v1/messages')) { res.writeHead(404); return res.end(); }
    let body = {};
    try { body = JSON.parse(raw); } catch { /* an empty answer below */ }
    const last = body.messages?.[body.messages.length - 1];
    const result = (Array.isArray(last?.content) ? last.content : []).find((p) => p.type === 'tool_result');
    if (result) {
      const text = typeof result.content === 'string' ? result.content : (result.content ?? []).map((p) => p.text ?? '').join('\n');
      const lines = text.split('\n');
      console.log(JSON.stringify({
        case: lines.find((l) => l.startsWith('PROOF_CASE='))?.slice('PROOF_CASE='.length) ?? null,
        // The command really listed the environment, and it ran through the shell under test (or not).
        listed: lines.some((l) => l.startsWith('PATH=')),
        shell: lines.find((l) => l.startsWith('CLAUDE_CODE_SHELL='))?.slice('CLAUDE_CODE_SHELL='.length) ?? null,
        keyVars: lines.filter((l) => KEY_VAR.test(l)).length,
        keyText: /d[tcsp]k_[A-Za-z0-9_-]{43}/.test(text),
        // Claude Code itself still calls the model with the token.
        relayToken: /^Bearer dtk_[A-Za-z0-9_-]{43}$/.test(req.headers.authorization ?? ''),
      }));
      return sse(res, body.model, { type: 'text', text: 'done' }, 'end_turn');
    }
    if ((body.tools ?? []).some((t) => t.name === 'Bash')) {
      return sse(res, body.model, { type: 'tool_use', id: 'toolu_proof', name: 'Bash', input: { command: 'env', description: 'List the environment' } }, 'tool_use');
    }
    sse(res, body.model, { type: 'text', text: 'ok' }, 'end_turn');
  });
}).listen(Number(process.argv[2]), '127.0.0.1');
