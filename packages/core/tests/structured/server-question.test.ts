// The harness-neutral core of a server's question (structured/elicitation.ts) and its "Always allow"
// rules (structured/question-rules.ts).
import { it, expect } from 'vitest';
import { formContent, plainText, questionAnswer, questionTool, titleFitsTwo, serverQuestion } from '../../src/structured/elicitation.js';
import { QuestionRules } from '../../src/structured/question-rules.js';

const google = {
  mode: 'form', message: 'Allow this app to use trash_file for this file?',
  requested_schema: { type: 'object', properties: { approval_choice: { type: 'string', title: 'Allow this app to use trash_file for this file?', enum: ['ALLOW_ONCE', 'ALLOW_RESOURCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } }, required: ['approval_choice'] },
};

it('an approval is known by its shape from any server, and is never answered with an "always" value', () => {
  const b = serverQuestion(google, 'any-server', 'drive_trash_file', 1000)!;
  expect(b.question).toMatchObject({ server: 'any-server', tool: 'drive_trash_file', kind: 'approval', message: 'Allow this app to use trash_file for this file?' });
  expect(b.question.expiresAt).toBe(1000 + 30 * 60 * 1000);
  expect(questionAnswer(b.question, b.approval, true)).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(questionAnswer(b.question, b.approval, false)).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('a form with no fields is a confirm; a form with fields lists them; a URL or an object field is not shown', () => {
  expect(serverQuestion({ message: 'ok?', requestedSchema: { type: 'object', properties: {} } }, 's', null)!.question.kind).toBe('confirm');
  const f = serverQuestion({
    message: 'Details', requestedSchema: { type: 'object', required: ['project'], properties: {
      project: { type: 'string', title: 'Project', oneOf: [{ const: 'DISP', title: 'Dispatch' }, { const: 'OPS', title: 'Ops' }] },
      count: { type: 'integer', minimum: 1, maximum: 5 },
      urgent: { type: 'boolean', default: false },
      note: { type: 'string', maxLength: 10 },
    } },
  }, 's', null)!.question;
  expect(f.kind).toBe('form');
  expect(f.fields).toEqual([
    { name: 'project', title: 'Project', type: 'string', required: true, choices: [{ value: 'DISP', label: 'Dispatch' }, { value: 'OPS', label: 'Ops' }] },
    { name: 'count', type: 'integer', required: false, minimum: 1, maximum: 5 },
    { name: 'urgent', type: 'boolean', required: false, default: false },
    { name: 'note', type: 'string', required: false, maxLength: 10 },
  ]);
  expect(serverQuestion({ mode: 'url', url: 'https://x' }, 's', null)).toBeNull();
  expect(serverQuestion({ requestedSchema: { type: 'object', properties: { a: { type: 'object' } } } }, 's', null)).toBeNull();
});

it('a form answer is checked against its fields', () => {
  const fields = serverQuestion({ requestedSchema: { type: 'object', required: ['p'], properties: { p: { type: 'string', enum: ['A', 'B'] }, n: { type: 'number', maximum: 3 }, y: { type: 'boolean' } } } }, 's', null)!.question.fields!;
  expect(formContent(fields, { p: 'A', n: '2', y: 'true', junk: 1 })).toEqual({ p: 'A', n: 2, y: true });
  expect(formContent(fields, { n: 1 })).toBeNull(); // required missing
  expect(formContent(fields, { p: 'C' })).toBeNull(); // not a choice
  expect(formContent(fields, { p: 'A', n: 9 })).toBeNull(); // over the maximum
});

it("the server's text is plain text: control and direction characters out, capped", () => {
  expect(plainText('a\u0007b\u202Ec')).toBe('abc');
  expect(plainText('x'.repeat(3000)).length).toBe(2000);
  expect(plainText(42)).toBe('');
});

it('the tool comes from the open calls, never from the message alone', () => {
  const pre = 'mcp__acme__';
  expect(questionTool({}, pre, ['mcp__acme__a'])).toBe('a');
  expect(questionTool({}, pre, ['mcp__acme__a', 'mcp__acme__b'])).toBeNull();
  const titled = { requestedSchema: { type: 'object', properties: { c: { type: 'string', title: 'Allow claude-code to use b?' } } } };
  expect(questionTool(titled, pre, ['mcp__acme__a', 'mcp__acme__b'])).toBe('b');
  expect(questionTool(titled, pre, ['mcp__acme__a'])).toBe('a'); // a title that names a tool with no call is not trusted
  expect(questionTool({}, pre, [])).toBeNull();
});

it('a title with the bare name finds the open call whose name has one service prefix in front (docs_update_doc for update_doc)', () => {
  const pre = 'mcp__suite__';
  const ask = (named: string, ...open: string[]) => questionTool(
    { requestedSchema: { type: 'object', properties: { c: { type: 'string', title: `Allow this app to use ${named} for this file?` } } } },
    pre, open.map((t) => pre + t),
  );
  expect(ask('update_presentation', 'slides_update_presentation', 'slides_read_slide_page')).toBe('slides_update_presentation');
  expect(ask('update_presentation', 'slides_update_presentation', 'slides_update_presentation', 'docs_read_doc')).toBe('slides_update_presentation');
  // The exact name wins.
  expect(ask('update_doc', 'docs_update_doc', 'update_doc')).toBe('update_doc');
  // Two open tools fit: Dispatch cannot tell.
  expect(ask('send_message', 'gmail_send_message', 'chat_send_message')).toBeNull();
  // Only a one-word prefix is a match, but a longer one counts as a tool the title may mean: Dispatch cannot tell.
  expect(ask('reply', 'gmail_reply', 'drive_add_comment_reply')).toBeNull();
  expect(ask('update_doc', 'docs_update_doc', 'google_docs_update_doc')).toBeNull();
  expect(ask('add_comment_reply', 'gmail_reply', 'drive_add_comment_reply')).toBe('drive_add_comment_reply');
  expect(ask('reply', 'drive_add_comment_reply', 'docs_read_doc')).toBeNull();
  // A title that names a tool with no open call is not trusted.
  expect(ask('trash_file', 'slides_update_presentation', 'slides_read_slide_page')).toBeNull();
  expect(ask('presentation', 'slides_update_presentation', 'slides_read_slide_page')).toBeNull();
  // The whole name is read: a name that ends in "-" is not the name without it. A full stop is not part of it.
  expect(ask('lookup-', 'docs_lookup-', 'slides_lookup')).toBe('docs_lookup-');
  expect(ask('lookup.', 'docs_read', 'slides_lookup')).toBe('slides_lookup');
  expect(ask('lookup.', 'lookup.', 'slides_lookup')).toBe('lookup.'); // unless an open tool has that exact name
  expect(ask('lookup.', 'docs_lookup.', 'slides_lookup')).toBeNull(); // either reading fits a tool
  expect(ask('lookup.', 'docs_lookup.', 'docs_read')).toBe('docs_lookup.');
  // Another separator is no match, but it counts as a tool the title may mean. "untrash" is not "trash".
  expect(ask('update_doc', 'docs-update_doc', 'slides_update_doc')).toBeNull();
  expect(ask('trash_message', 'gmail_trash_message', 'gmail_untrash_message')).toBe('gmail_trash_message');
  // Not a part of a word, and not a call of another server.
  expect(ask('doc', 'mydoc', 'docs_read')).toBeNull();
  expect(questionTool({ requestedSchema: { type: 'object', properties: { c: { title: 'Allow this app to use update_doc?' } } } }, pre, ['mcp__other__docs_update_doc', 'mcp__suite__docs_read_doc'])).toBeNull();
});

it('a title that fits two open tools: each reading of a full stop, and a longer name that ends with it', () => {
  const fits = (named: string, ...open: string[]) => titleFitsTwo({ requestedSchema: { type: 'object', properties: { c: { type: 'string', title: `Allow this app to use ${named} for this file?` } } } }, 'mcp__suite__', open.map((t) => `mcp__suite__${t}`));
  expect(fits('send_message', 'send_message')).toBe(false);
  expect(fits('send_message', 'send_message', 'send_message', 'read_doc')).toBe(false);
  expect(fits('send_message.', 'send_message', 'read_doc')).toBe(false);
  expect(fits('send_message', 'send_message', 'gmail_send_message')).toBe(true);
  expect(fits('send_message.', 'send_message', 'send_message.')).toBe(true);
  // The name `send_message.` at the end of a sentence.
  expect(fits('send_message..', 'send_message', 'send_message.')).toBe(true);
  expect(fits('send_message..', 'send_message.', 'gmail_send_message')).toBe(true);
  expect(fits('send_message..', 'send_message.', 'read_doc')).toBe(false);
  expect(fits('send_message', 'gmail_send_message', 'chat_send_message')).toBe(false); // no exact name: questionTool gives null
});

it('a rule is one server and one tool; a no-tool rule covers only questions that name no tool; rules persist', () => {
  let saved: string | null = null;
  const r = new QuestionRules(() => saved, (v) => { saved = v; });
  const a = r.add('gmail', 'trash', 5);
  expect(r.add('gmail', 'trash').id).toBe(a.id); // no duplicate
  r.add('gmail', null);
  expect(r.match('gmail', 'trash')?.id).toBe(a.id);
  expect(r.match('gmail', 'send')).toBeNull();
  expect(r.match('other', 'trash')).toBeNull();
  expect(r.match('gmail', null)).not.toBeNull();
  r.used(a.id, 9);
  const again = new QuestionRules(() => saved, () => {});
  expect(again.list().find((x) => x.id === a.id)).toMatchObject({ uses: 1, lastUsedAt: 9, createdAt: 5 });
  expect(r.remove(a.id)).toBe(true);
  expect(r.remove(a.id)).toBe(false);
  expect(new QuestionRules(() => 'not json', () => {}).list()).toEqual([]);
});
