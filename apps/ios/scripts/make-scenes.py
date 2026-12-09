#!/usr/bin/env python3
"""Writes the rows of the transcript scenes (Fixtures/Scenes/<name>/messages-tail.json and the
files beside it) from the conversation of the mockups (screens 1, 2, 12 to 14). Run it again after a
change here, then `xcodegen generate`. The rows are made by hand in the daemon's row format; the
recorded rows of the scene `chat` (i 0 to 12, from DispatchKit's fixtures) stay at its start.

    python3 apps/ios/scripts/make-scenes.py
"""
import json
import os
import shutil
import struct
import zlib

IOS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCENES = os.path.join(IOS, "Fixtures", "Scenes")
RECORDED = os.path.join(IOS, "DispatchKit", "Tests", "DispatchKitTests", "Fixtures", "messages-tail.json")

# 2026-12-09 10:00 UTC; each row is 4 s after the one before it.
T0 = 1796810400000


class Rows:
    def __init__(self, first_i, t0=T0):
        self.rows = []
        self.i = first_i
        self.t = t0

    def add(self, kind, text, **extra):
        row = {"i": self.i, "kind": kind, "text": text, "size": len(text.encode()), "project": None, "ref": None,
               "media": [], "createdAt": self.t, "projectName": None}
        row.update(extra)
        self.rows.append(row)
        self.i += 1
        self.t += 4000
        return row

    def user(self, text, **extra):
        return self.add("user", text, clientId="scene-%d" % self.i, **extra)

    def reply(self, text):
        return self.add("unii", text)

    def tool(self, name, inp, out=None, error=False):
        ref = "toolu_scene_%d" % self.i
        self.add("tool", "%s %s" % (name, json.dumps(inp, separators=(",", ":"))), ref=ref)
        if out is not None:
            extra = {"ref": ref}
            if error:
                extra["isError"] = True
            self.add("echo", out, **extra)


def lines(n, word="line"):
    return "\n".join("%s %d" % (word, k + 1) for k in range(n))


REPO = "/Users/owner/Sites/dispatch/packages/web/src/components"


def seven_steps(r, running=False):
    """The fold of screens 1 and 14: two reads, one search, two edits (+12 -3, +4 -1), two runs of the menu tests.
    `running`: screen 12, the first five steps and a test run that has no result yet (6 steps)."""
    r.tool("Read", {"file_path": REPO + "/common/SearchSelect.tsx"}, lines(229))
    r.tool("Read", {"file_path": REPO + "/NewThreadModal.tsx"}, lines(140))
    r.tool("Grep", {"pattern": "useUsageLimits", "path": REPO}, lines(14, REPO + "/a.tsx:"))
    r.tool("Edit", {"file_path": REPO + "/common/SearchSelect.tsx", "old_string": "a\nb\nc",
                    "new_string": "\n".join("n%d" % k for k in range(12))}, "The file was updated.")
    r.tool("Edit", {"file_path": REPO + "/NewThreadModal.tsx", "old_string": "x", "new_string": "w\nx\ny\nz"},
           "The file was updated.")
    test = {"command": "pnpm vitest run src/components/common/SearchSelect.test.tsx src/components/NewThreadModal.test.tsx",
            "description": "Run the menu tests"}
    if running:
        # Screen 12 names the command of the run that goes on (a call with no description).
        r.tool("Bash", {"command": test["command"]})
        return
    r.tool("Bash", test, "Exit code 1\nFAIL src/components/common/SearchSelect.test.tsx > keeps the old label", error=True)
    r.tool("Bash", test, lines(62, "ok"))


def chat_rows():
    recorded = json.load(open(RECORDED))["messages"]
    r = Rows(recorded[-1]["i"] + 1)
    r.user("Put the usage figure in the account menu, and run the tests.")
    seven_steps(r)
    r.reply("Done. Each account now shows its usage at the right of its row, and the figure is red at 95% or more.\n\n"
            "The first test run failed on one old assertion. I fixed it, and **62 tests pass**.")
    r.user("Can the account menu ship today? What is left?")
    r.reply("The menu is done. **Two things are left:**\n\n1. A test of Grok usage with a second account.\n"
            "2. The release note for 4.22.0.\n\nI started a thread to write the note.")
    for f in ["docs/releases/v4.21.0.md", "docs/releases/v4.20.1.md", "docs/RELEASING.md", "package.json"]:
        r.tool("Read", {"file_path": "/Users/owner/Sites/dispatch/" + f}, lines(40))
    r.tool("mcp__dispatch__ledger_list", {"project": "dispatch"}, '{"items":[]}')
    ref = "toolu_scene_spawn"
    r.add("tool", "mcp__memory__spawn_agent " + json.dumps({"name": "Release note 4.22.0", "project": "dispatch",
                                                            "task": "Write the release note for 4.22.0."}), ref=ref)
    r.add("echo", json.dumps({"agentId": "agent-scene-1", "label": "Release note 4.22.0", "projectId": "p-dispatch",
                              "project": "dispatch"}), ref=ref)
    r.user("Notify me when it is done.")
    r.reply("I will. Your phone gets a notification when the thread reports.")
    r.user("How do I pair a second phone?")
    r.tool("Read", {"file_path": "/Users/owner/Sites/dispatch/docs/pairing.md"}, lines(80))
    r.reply(PAIR_REPLY)
    return recorded + r.rows


def fold_rows(done):
    r = Rows(1)
    r.reply("I will. Your phone gets a notification when the thread reports.")
    r.user("Put the usage figure in the account menu, and run the tests.")
    if done:
        seven_steps(r)
        r.reply("Done. Each account now shows its usage at the right of its row, and the figure is red at 95% or more.\n\n"
                "The first test run failed on one old assertion. I fixed it, and **62 tests pass**.")
    else:
        seven_steps(r, running=True)
    return r.rows


def png(width, height, rgb):
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def write(name, rows, turn="idle", copy_from="chat", routes_extra=None, files_extra=None, events=None):
    d = os.path.join(SCENES, name)
    os.makedirs(d, exist_ok=True)
    if name != copy_from:
        for f in ["host-context.json", "projects.json", "settings.json", "tailscale.json", "update.json", "whoami.json"]:
            shutil.copy(os.path.join(SCENES, copy_from, f), os.path.join(d, f))
    json.dump({"messages": rows, "hasMore": False, "hasMoreAfter": False}, open(os.path.join(d, "messages-tail.json"), "w"), indent=1)
    state = json.load(open(os.path.join(SCENES, "chat", "state.json")))
    state["turn"] = {"status": turn, "error": None}
    json.dump(state, open(os.path.join(d, "state.json"), "w"), indent=1)
    routes = {
        "GET /api/whoami": "whoami.json",
        "GET /api/host-context": "host-context.json",
        "GET /api/state/update": "update.json",
        "GET /api/state/tailscale": "tailscale.json",
        "GET /api/endless/messages": "messages-tail.json",
        "GET /api/endless/state": "state.json",
        "GET /api/endless/settings": "settings.json",
        "GET /api/endless/projects": "projects.json",
        "DELETE /api/access/devices/dev-scene": {"status": 200, "body": {"ok": True}},
        # Send: the daemon takes a send and a Stop (Task 26). `-sendFails` changes the send's answer (SceneTransport).
        "POST /api/endless/send": {"status": 202, "body": {"ok": True}},
        "POST /api/endless/stop": {"status": 202, "body": {"ok": True}},
        "POST /api/endless/retry": {"status": 202, "body": {"ok": True}},
    }
    routes.update(routes_extra or {})
    json.dump(routes, open(os.path.join(d, "routes.json"), "w"), indent=2)
    for fname, data in (files_extra or {}).items():
        open(os.path.join(d, fname), "wb").write(data)
    settings = '{"type":"endless:settings","harness":"claude","harnesses":["claude","codex"],"model":null,"effort":"high","defaultModel":"opus","fast":false,"fastAvailable":true,"accountId":null}'
    open(os.path.join(d, "events.jsonl"), "w").write("\n".join([settings] + (events or [])) + "\n")


PAIR_REPLY = ("Make a pairing code on the Mac. The code works one time and lasts 5 minutes.\n\n"
              "```bash\n./bin/dispatch access --link mini.tail1a2b.ts.net\n```\n\n"
              "Then open the app on the new phone and scan the code. The phone shows in **Settings › Devices**, "
              "and you can remove it there.")


def streaming():
    """Screen 2 while the reply streams: the rows up to the question and its fold; then the socket plays the
    turn, the deltas of the reply (40 ms apart, after 1.5 s), the reply row and the end of the turn."""
    rows = chat_rows()
    reply = rows.pop()
    assert reply["kind"] == "unii" and reply["text"] == PAIR_REPLY
    events = [json.dumps({"type": "endless:turn", "status": "running", "error": None, "_afterMs": 300}),
              json.dumps({"type": "endless:delta", "kind": "thinking", "text": "The owner asks how to pair a phone.", "_afterMs": 200})]
    text = reply["text"]
    for k in range(0, len(text), 4):
        events.append(json.dumps({"type": "endless:delta", "kind": "text", "text": text[k:k + 4], "_afterMs": 1500 if k == 0 else 40},
                                 ensure_ascii=False))
    events.append(json.dumps({"type": "endless:message", "message": reply, "_afterMs": 400}, ensure_ascii=False))
    events.append(json.dumps({"type": "endless:turn", "status": "idle", "error": None, "_afterMs": 50}))
    return rows, events


def main():
    media = {
        "GET /api/endless/media/1796794789259-0-d99807b1.png": "media-chart.png",
        "GET /api/endless/media/1796794789259-1-be722dd4-q4-notes.txt": "media-notes.txt",
    }
    files = {"media-chart.png": png(320, 200, (0x4A, 0x8E, 0x9A)),
             "media-notes.txt": b"Q4 notes\n\nThe menu ships in 4.22.0.\n"}
    # The composer's sheet (Task 25): accounts.json and usage-summary.json are kept by hand in the chat scene.
    sheet = {"GET /api/accounts": "accounts.json", "GET /api/usage-limits/summary": "usage-summary.json",
             "GET /api/codex/model-efforts": {"status": 200, "body": {"live": None, "defaults": None}}}
    write("chat", chat_rows(), routes_extra={**media, **sheet}, files_extra=files)
    rows, events = streaming()
    write("streaming", rows, turn="running", events=events)
    write("fold-done", fold_rows(True))
    write("fold-running", fold_rows(False), turn="running")


if __name__ == "__main__":
    main()
