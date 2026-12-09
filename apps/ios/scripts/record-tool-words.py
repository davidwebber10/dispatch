#!/usr/bin/env python3
"""Record what the WEB client says for a corpus of tool calls, so `swift test` can check that the app
says the same (DispatchKit/Tests/DispatchKitTests/Fixtures/tool-words.json, CallViewTests.webClientAgrees).

It copies the real functions out of packages/web/src (no change to them), runs them with Node's type
stripping (Node 22.6 or later; no npm package is needed), and writes the fixture.

    python3 apps/ios/scripts/record-tool-words.py

Run it again after a change to the tool-call rules of the web client, then run `swift test`.
"""
import json, os, re, subprocess, sys, tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
WEB = os.path.join(ROOT, 'packages', 'web', 'src', 'components', 'tabs')
OUT = os.path.join(ROOT, 'apps', 'ios', 'DispatchKit', 'Tests', 'DispatchKitTests', 'Fixtures', 'tool-words.json')

def read(rel):
    with open(os.path.join(WEB, rel)) as f:
        return f.read()

def block(src, start, end_marker='\n}\n'):
    """The text from the line that starts with `start` to the first line that is `}` alone."""
    at = src.index(start)
    stop = src.index(end_marker, at) + len(end_marker)
    return src[at:stop]

tool_look = read('chat/timeline/toolLook.ts')
tool_look = re.sub(r"^import type .*$", '', tool_look, flags=re.M)
fold = read('chat/timeline/activityFold.tsx')
fold_part = fold[fold.index('export type StepKind'):fold.index('// No provider gives a time per call')]
edit_stat = block(read('ToolCall.tsx'), 'export function editDiffStat')
views = read('chat/timeline/toolLookViews.tsx')
views_part = views[views.index('const KIND_ICON'):views.index('// ---- Small parts')]
views_part = views_part.replace(': Record<StepKind, Icon>', '').replace(': [RegExp, Icon][]', '').replace('): Icon {', '): string {')
views_part = views_part.replace('icon: Icon;', 'icon: string;')
icons = ['FileText', 'PencilSimple', 'TerminalWindow', 'MagnifyingGlass', 'Globe', 'Robot', 'Wrench', 'PlugsConnected', 'ChartLine',
         'EnvelopeSimple', 'CalendarBlank', 'GoogleDriveLogo', 'GithubLogo', 'Database', 'ShoppingBag', 'Browser', 'TagSimple',
         'ChartBar', 'ChatsCircle', 'ListChecks']
icon_consts = '\n'.join(f"const {n} = '{n[0].lower() + n[1:]}';" for n in icons)

oracle = f"""
type ConvItem = any; type ToolPair = {{ tool: any; result?: any }}; type Chip = {{ text: string; tone: string }};
{tool_look}
{edit_stat}
{fold_part}
{icon_consts}
{views_part.replace("const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p;", '// base: from activityFold.tsx above')}
"""

# The corpus: tool names of each harness, inputs that are good, odd, cut or not JSON, and results that pass,
# fail with and without the flag, exit quietly, or are empty.
names = ['Bash', 'Shell', 'run_terminal_command', 'run_command', 'LocalShell', 'Read', 'read_file',
         'Edit', 'MultiEdit', 'Write', 'ApplyPatch', 'Grep', 'Glob', 'ToolSearch',
         'WebSearch', 'search_replace', 'WebFetch', 'Task', 'TodoWrite', 'AskUserQuestion',
         'mcp__GoogleAnalytics__ga_run_report', 'mcp:GoogleTagManager/gtm_list_tags', 'mcp__claude_ai_Gmail__search_threads',
         'mcp__plugin_playwright_playwright__browser_click', 'mcp__plugin-previews__preview', 'mcp__plugin-previews__inbox_secret',
         'mcp__dispatch__read_thread', 'mcp__acumatica__acumatica_get_order', 'mcp__shopify__get_order', 'mcp__DebugBear__analyze_page',
         'mcp__srv', 'mcp:a/b/c', 'MCP__A__B', 'mcp__', '']
inputs = [
    {'file_path': '/Users/me/src/components/common/SearchSelect.tsx'},
    {'file_path': '/a.ts', 'old_string': 'a\nb\nc', 'new_string': 'x\n' * 11 + 'x'},
    {'file_path': '/w/new.ts', 'content': 'one\ntwo'},
    {'edits': [{'old_string': 'a', 'new_string': 'b'}, {'old_string': '', 'new_string': 'x\ny'}]},
    {'path': 'src/lib', 'pattern': 'useUsageLimits', 'glob': '*.tsx', 'type': 'ts'},
    {'pattern': 'describeCall|stepPhrase\nsecond line'},
    {'query': 'swift regex unicode'},
    {'command': 'cd /repo && pnpm vitest run src/a.test.ts', 'description': 'Run the menu tests'},
    {'command': "bash -lc 'cd /repo && rg -n needle src'"},
    {'command': ['git', 'status', '--short']},
    {'command': '\n  python3 - <<EOF\nprint(1)\nEOF\n'},
    {'command': 'FOO=1 sudo /usr/bin/grep -rn x f || true; diff a b'},
    {'url': 'https://Example.com:8080/docs/a?x=1', 'prompt': 'Summarize'},
    {'url': 'not a url'},
    {'url': 'https://example.com'},
    {'description': 'Review the diff', 'subagent_type': 'reviewer', 'prompt': 'Look'},
    {'todos': [{'content': 'a', 'status': 'pending'}]},
    {'property': 'properties/1', 'dateRanges': [{'startDate': '7daysAgo', 'endDate': 'today'}], 'metrics': [{'name': 'sessions'}, {'name': 'users'}]},
    {'limit': 5, 'zeta': 'z', 'q': 'term', 'url': 'https://a', 'id': 'x'},
    {'ids': [1, 2, 3, 4, 5], 'filter': {'name': 'Orders'}, 'deep': {'a': {'b': 1}}, 'rate': 0.5, 'big': 1e21, 'tiny': 1e-7, 'flag': False},
    {'range': {'from': None, 'to': 3}, 'span': {'start': 1, 'end': 2}, 'camelCase_key-x': 'v', '2': 'two', '1': 'one'},
    {'file_path': '', 'path': 'x.ts'},
    {'old_string': None, 'new_string': 'b'},
    {'old_string': 5, 'new_string': 'b'},
    {},
]
raw_inputs = ['', 'not json', '[1,2]', 'null', '"str"', '{"file_path":"/a/b/lea', '{"command":"pnpm te', '{"id":', '  {"pattern":"x"}  ']
results = [None, {'text': 'ok'}, {'text': ''}, {'text': 'a\nb\nc\n'}, {'text': 'Exit code 1', 'isError': True},
           {'text': 'Exit code 2\nFAIL x', 'isError': True}, {'text': 'Exit code 1\nFAIL a\nFAIL b'},
           {'text': '<tool_use_error>File does not exist.</tool_use_error>'}, {'text': 'step one\nsaw Exit code 1 in the old run'},
           {'text': '{"rowCount":7,"rows":[]}'}, {'text': '{"threads":[1,2,3]}'}, {'text': '[1]'}, {'text': '{"openTickets":[1]}'},
           {'text': 'Exit code 1\ngrep: x: No such file or directory', 'isError': True}, {'text': 'Exit code 1\n1c1\n< a\n---\n> b', 'isError': True},
           {'text': 'Permission denied\nsee the admin', 'isError': True}, {'text': 'Error: Exit code 127'}, {'text': '  \n'}]

cases = []
for n in names:
    for inp in inputs:
        cases.append({'name': n, 'input': json.dumps(inp, ensure_ascii=False, separators=(',', ':'))})
    for r in raw_inputs:
        cases.append({'name': n, 'input': r})
# Each result on a few calls of each kind.
for n in ['Bash', 'Read', 'Grep', 'Edit', 'mcp__GoogleAnalytics__ga_run_report', 'WebFetch', 'TodoWrite']:
    for inp in [inputs[0], inputs[1], inputs[7], inputs[11], {'command': 'rg needle'}, {'command': 'git diff --quiet'}]:
        for r in results:
            if r is None:
                continue
            cases.append({'name': n, 'input': json.dumps(inp, separators=(',', ':')), 'result': {'text': r['text'], 'isError': bool(r.get('isError'))}})

runner = oracle + """
import { readFileSync } from 'node:fs';
const cases = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const out = cases.map((c: any) => {
  const tool = { kind: 'tool', toolId: 'x', toolName: c.name, toolInput: c.input };
  const result = c.result ? { kind: 'tool-result', toolId: 'x', text: c.result.text, ...(c.result.isError ? { isError: true } : {}) } : undefined;
  const v = describeCall(tool, result);
  const ap = argPairs(c.input);
  return { ...c, kind: stepKind(c.name), live: stepPhrase(tool, true), done: stepPhrase(tool, false),
    view: { kind: v.kind, icon: v.icon, server: v.server ?? null, title: v.title, summary: v.summary?.text ?? null, mono: !!v.summary?.mono,
            pairs: v.summary?.pairs ?? [], chips: v.chips, state: v.state, error: v.error ?? null },
    argPairs: ap, mcp: mcpParts(c.name), diff: editDiffStat(c.name, c.input) };
});
const NL = String.fromCharCode(10);
process.stdout.write('[' + NL + out.map((o: any) => JSON.stringify(o)).join(',' + NL) + NL + ']');
"""

with tempfile.TemporaryDirectory() as tmp:
    src = os.path.join(tmp, 'oracle.ts')
    with open(src, 'w') as f:
        f.write(runner)
    corpus = os.path.join(tmp, 'corpus.json')
    with open(corpus, 'w') as f:
        json.dump(cases, f)
    res = subprocess.run(['node', '--experimental-strip-types', '--no-warnings', src, corpus], capture_output=True, text=True)
    if res.returncode != 0:
        sys.stderr.write(res.stderr)
        sys.exit(1)
    with open(OUT, 'w') as f:
        f.write(res.stdout + '\n')
print(f'wrote {len(cases)} cases to {os.path.relpath(OUT, ROOT)}')
