#!/bin/sh
# Writes the scene `chat-2000` (Task 35, the budget tests): 2,000 rows with a fixed seed, served in pages as the
# daemon does: the tail (`GET /api/endless/messages`, 60 rows) and each page of 200 rows `before` the first row of
# the page after it. About 40% `unii` rows of 1 to 12 lines of Markdown, 20% `user` rows, 25% runs of `tool` and
# `echo` rows, 10% `unii` rows with a code block of 3 to 30 lines, 5% `work` rows. Run it again after a change,
# then `xcodegen generate`.
#
#     sh apps/ios/scripts/make-scene-2000.sh
set -eu
IOS=$(cd "$(dirname "$0")/.." && pwd)
python3 -I - "$IOS" <<'PY'
import json, os, random, shutil, sys

IOS = sys.argv[1]
SCENES = os.path.join(IOS, "Fixtures", "Scenes")
D = os.path.join(SCENES, "chat-2000")
COUNT, TAIL, PAGE = 2000, 60, 200
T0 = 1796810400000          # 2026-12-09 10:00 UTC
rnd = random.Random(2000)
REPO = "/Users/owner/Sites/dispatch/packages/web/src/components"
WORDS = ("the menu account usage figure test release note phone thread report fold step row list page scroll cache "
         "socket daemon window search reply model token limit build layout frame budget bubble shelf tab").split()

def sentence(n=None):
    n = n or rnd.randint(6, 16)
    w = [rnd.choice(WORDS) for _ in range(n)]
    return w[0].capitalize() + " " + " ".join(w[1:]) + "."

def markdown(lines):
    out = []
    while len(out) < lines:
        k = rnd.random()
        if k < 0.5:
            s = sentence()
            if rnd.random() < 0.3: s = s.replace(" the ", " **the** ", 1)
            if rnd.random() < 0.3: s = s.replace(" row ", " `row` ", 1)
            out.append(s)
        elif k < 0.8:
            for j in range(min(rnd.randint(2, 4), lines - len(out))):
                out.append("%d. %s" % (j + 1, sentence(6)))
        else:
            for _ in range(min(rnd.randint(2, 3), lines - len(out))):
                out.append("- " + sentence(5))
        if len(out) < lines: out.append("")
    return "\n".join(out[:lines]).strip()

def code(n):
    body = "\n".join("    const value%d = await load(\"%s\", %d)" % (k, rnd.choice(WORDS), k) for k in range(n))
    return "```ts\n%s\n```" % body

rows, i, t = [], 1, T0
def add(kind, text, **extra):
    global i, t
    row = {"i": i, "kind": kind, "text": text, "size": len(text.encode()), "project": None, "ref": None, "media": [],
           "createdAt": t, "projectName": None}
    row.update(extra)
    rows.append(row); i += 1; t += 4000

def tool_run():
    for _ in range(rnd.randint(1, 4)):
        ref = "toolu_2000_%d" % i
        m = rnd.randint(0, 3)
        if m == 0:
            call, out = "Read " + json.dumps({"file_path": "%s/common/File%d.tsx" % (REPO, i)}), "\n".join("line %d" % k for k in range(1, rnd.randint(5, 80)))
        elif m == 1:
            call, out = "Grep " + json.dumps({"pattern": "needle%d" % i, "path": REPO}), "\n".join("%s/a%d.tsx:%d" % (REPO, k, k) for k in range(rnd.randint(1, 9)))
        elif m == 2:
            call, out = "Edit " + json.dumps({"file_path": "%s/common/File%d.tsx" % (REPO, i), "old_string": "a", "new_string": "a\nb"}), "The file was updated."
        else:
            call, out = "Bash " + json.dumps({"command": "pnpm vitest run src/File%d.test.tsx" % i, "description": "Run test %d" % i}), "\n".join("ok %d" % k for k in range(1, 13))
        add("tool", call, ref=ref)
        add("echo", out, ref=ref, **({"isError": True} if rnd.random() < 0.05 else {}))

while len(rows) < COUNT:
    k = rnd.random()
    # The weights of a pick, by the rows that it makes (a run of calls is 5 rows on average).
    if k < 0.5: add("unii", markdown(rnd.randint(1, 12)))
    elif k < 0.75: add("user", sentence()[:-1] + "?", clientId="scene2000-%d" % i)
    elif k < 0.8125: tool_run()
    elif k < 0.9375: add("unii", sentence() + "\n\n" + code(rnd.randint(3, 30)))
    else: add("work", "[Release note %d] report: %s" % (i, sentence()), ref="term-%d" % i)
rows = rows[:COUNT]
if rows[-1]["kind"] == "tool":     # a run cut at the end: its call gets its result
    rows[-1] = dict(rows[-1], kind="echo", text="ok", size=2)

if os.path.isdir(D): shutil.rmtree(D)
os.makedirs(D)
for f in ["host-context.json", "projects.json", "settings.json", "tailscale.json", "update.json", "whoami.json", "state.json"]:
    shutil.copy(os.path.join(SCENES, "chat", f), os.path.join(D, f))
state = json.load(open(os.path.join(D, "state.json")))
state["turn"] = {"status": "idle", "error": None}
json.dump(state, open(os.path.join(D, "state.json"), "w"), indent=1)

def page(rs, name):
    json.dump({"messages": rs, "hasMore": rs[0]["i"] > 1, "hasMoreAfter": rs[-1]["i"] < COUNT}, open(os.path.join(D, name), "w"),
              separators=(",", ":"))
    return name

routes = {
    "GET /api/whoami": "whoami.json", "GET /api/host-context": "host-context.json", "GET /api/state/update": "update.json",
    "GET /api/state/tailscale": "tailscale.json", "GET /api/endless/state": "state.json", "GET /api/endless/settings": "settings.json",
    "GET /api/endless/projects": "projects.json",
    "GET /api/endless/messages": page(rows[-TAIL:], "messages-tail.json"),
}
end = COUNT - TAIL               # the rows 1...end come in pages of 200, each before the first row of the page after it
while end > 0:
    start = max(0, end - PAGE)
    before = rows[end]["i"]
    routes["GET /api/endless/messages?before=%d&limit=%d" % (before, PAGE)] = page(rows[start:end], "messages-before-%d.json" % before)
    end = start
json.dump(routes, open(os.path.join(D, "routes.json"), "w"), indent=2)
settings = '{"type":"endless:settings","harness":"claude","harnesses":["claude","codex"],"model":null,"effort":"high","defaultModel":"opus","fast":false,"fastAvailable":true,"accountId":null}'
open(os.path.join(D, "events.jsonl"), "w").write(settings + "\n")
kinds = {}
for r in rows: kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
print("chat-2000:", len(rows), "rows", kinds, len(routes), "routes")
PY
