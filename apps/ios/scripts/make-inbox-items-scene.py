#!/usr/bin/env python3
"""Writes the scene Fixtures/Scenes/inbox-items (Task 28): the six rows of screen 5, then one item of each
other kind, a secret that expired, a drop with kind null, a kind from a newer daemon, a text of 64 KB and a
table of 1,000 rows. Each drop has its GET, its read and its DELETE route; the secret its value route; each
file its file route. No value here looks like a real secret.

Run it from apps/ios: python3 scripts/make-inbox-items-scene.py, then `xcodegen generate`.
"""
import json
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
SCENE = os.path.join(HERE, "..", "Fixtures", "Scenes", "inbox-items")
BASE = os.path.join(HERE, "..", "Fixtures", "Scenes", "inbox")
P_DISPATCH = "3ed9dd5f-68cc-4ab0-8f3e-21e8ed17476e"
P_ANALYTICS = "7c1e2a40-5d1f-4b8e-9a0c-2f6b1d3e4a55"
FAKE_VALUE = "sk-test-EXAMPLE-not-a-key"


def png(w, h, top, bottom):
    """A PNG of two bands (top and bottom colours), so a pager shows one picture from the next."""
    rows = b""
    for y in range(h):
        c = top if y < h * 0.62 else bottom
        rows += b"\x00" + bytes(c) * w
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def drop(id, title, kind, at, read=False, note=None, project=("Dispatch", P_DISPATCH), thread=None, **extra):
    d = {
        "id": id, "threadId": f"t-{id}" if thread else None, "threadTitle": thread,
        "projectId": project[1], "projectName": project[0], "title": title, "note": note, "kind": kind,
        "createdAt": at, "read": read, "readAt": at if read else None, "files": [], "text": None,
    }
    d.update(extra)
    return d


def files(id, specs):
    return [{"id": f, "name": n, "size": s, "type": t, "url": f"/api/inbox/drops/{id}/files/{f}"} for f, n, s, t in specs]


def main():
    os.makedirs(SCENE, exist_ok=True)
    big_text = ""
    k = 0
    while len(big_text) < 64 * 1024:
        k += 1
        big_text += f"Line {k:04d}: the build log goes on, with a path /Users/owner/Sites/dispatch/apps/ios and a time.\n"
    big_text = big_text[: 64 * 1024]
    big_csv = "id,account,turns,note\n" + "".join(f'{i},"Account, {i % 7}",{i * 3},{"" if i % 5 else "quiet"}\n' for i in range(1000))
    usage_csv = "Account,Turns,Cost\n" + "".join(f'"Work, team {i}",{800 - i * 9},"${i * 1.5:.2f}"\n' for i in range(42))

    shots = [("f1", "menu-phone.png"), ("f2", "menu-desktop.png"), ("f3", "menu-open.png"), ("f4", "menu-closed.png")]
    colours = [((111, 180, 192), (19, 19, 21)), ((232, 176, 75), (26, 26, 29)), ((62, 207, 106), (34, 34, 38)), ((240, 97, 109), (19, 19, 21))]
    images = []
    for (fid, name), (top, bottom) in zip(shots, colours):
        data = png(300, 520, top, bottom)
        with open(os.path.join(SCENE, f"file-{fid}.png"), "wb") as f:
            f.write(data)
        images.append((fid, name, len(data), "image/png"))
    notes_txt = "Build notes\n\n1. Run setup.\n2. Run install.\n"
    with open(os.path.join(SCENE, "file-n1.txt"), "w") as f:
        f.write(notes_txt)
    with open(os.path.join(SCENE, "file-z1.zip"), "wb") as f:
        f.write(b"PK\x05\x06" + b"\x00" * 18)

    drops = [
        drop("d-install", "Install the app on your iPhone", "command", "2026-12-09T14:38:00.000Z", thread="iOS build",
             note="Connect the iPhone to the Mac. Run the two commands in order.",
             cwd="~/Sites/dispatch/apps/ios", commands=["./scripts/setup.sh", "./scripts/install.sh"]),
        drop("d-screens", "Screens of the account menu", "images", "2026-12-09T14:12:00.000Z", thread="Menu usage",
             note="4 images, phone and desktop", files=files("d-screens", images)),
        drop("d-apns", "APNs key ID", "secret", "2026-12-09T13:50:00.000Z", thread="Notifications",
             note="The key ID of the APNs key", secret={"present": True, "expired": False}),
        drop("d-release", "Release 4.21.0", "link", "2026-12-07T15:20:00.000Z", read=True, thread="Release",
             url="https://github.com/example/dispatch/releases/tag/v4.21.0"),
        drop("d-fix", "Fix for the stuck status", "diff", "2026-12-06T18:05:00.000Z", read=True, thread="Diagnose", note="3 files changed",
             text="--- a/packages/core/src/status.ts\n+++ b/packages/core/src/status.ts\n@@ -12,3 +12,3 @@\n const busy = turn.running;\n-  if (busy) return;\n+  if (busy && !stale) return;\n   send(status);\n"),
        drop("d-usage", "Usage by account, November", "table", "2026-12-05T16:30:00.000Z", read=True, thread="Deep dive",
             project=("Analytics", P_ANALYTICS), note="42 rows", text=usage_csv),
        drop("d-code", "The retry helper", "code", "2026-12-04T10:00:00.000Z", read=True, thread="Retry",
             language="swift", text="func retry(_ n: Int, _ body: () async throws -> Void) async rethrows {\n    for k in 0..<n {\n        do { return try await body() } catch where k < n - 1 { continue }\n    }\n}\n"),
        drop("d-steps", "Turn on notifications", "steps", "2026-12-04T09:00:00.000Z", read=True, thread="Notifications",
             steps=[{"text": "Open Settings on the Mac."}, {"text": "Make the APNs key.", "command": "./scripts/apns-key.sh"},
                    {"text": "Send a test notification.", "command": "dispatch notify --test"}]),
        drop("d-doc", "Release notes 4.22.0.md", "doc", "2026-12-03T12:00:00.000Z", read=True, thread="Release",
             text="# Dispatch 4.22.0\n\nThe **iPhone app** is here.\n\n- Chat in full\n- The Inbox\n- Voice\n\n```sh\n./scripts/install.sh\n```\n\n| Part | State |\n|---|---|\n| Chat | done |\n| Inbox | done |\n"),
        drop("d-text", "The build log", "text", "2026-12-03T11:00:00.000Z", read=True, thread="iOS build",
             text="** BUILD SUCCEEDED **\nThe app is on the iPhone.\nOpen it and pair with the Mac."),
        drop("d-files", "Build notes and the archive", "files", "2026-12-02T11:00:00.000Z", read=True, thread="iOS build",
             files=files("d-files", [("n1", "notes.txt", len(notes_txt), "text/plain"), ("z1", "build.zip", 22, "application/zip")])),
        drop("d-card", "Deploy is done", "card", "2026-12-02T10:00:00.000Z", read=True, thread="Release",
             text="The staging deploy finished in 4 minutes. All checks passed.", url="https://staging.example.com/status"),
        drop("d-old", "Old database password", "secret", "2026-11-30T10:00:00.000Z", read=True, thread="Notifications",
             secret={"present": False, "expired": True}),
        drop("d-null", "A drop with no kind", None, "2026-11-29T10:00:00.000Z", read=True, thread="iOS build",
             text="An old drop: the thread gave no kind, so the app reads the text."),
        drop("d-future", "A hologram from a newer Mac", "hologram", "2026-11-28T10:00:00.000Z", read=True, thread="iOS build",
             text="A newer kind: the app shows the text it has."),
        drop("d-bigtext", "A long log", "text", "2026-11-27T10:00:00.000Z", read=True, thread="iOS build", text=big_text),
        drop("d-bigtable", "A thousand rows", "table", "2026-11-26T10:00:00.000Z", read=True, thread="Deep dive",
             project=("Analytics", P_ANALYTICS), text=big_csv),
    ]
    unread = sum(1 for d in drops if not d["read"])

    def write(name, obj):
        with open(os.path.join(SCENE, name), "w") as f:
            json.dump(obj, f, indent=1)
            f.write("\n")

    write("inbox.json", {"drops": drops, "hasMore": False, "unread": unread})
    write("inbox-unread-only.json", {"drops": [d for d in drops if not d["read"]], "hasMore": False, "unread": unread})
    write("inbox-unread.json", {"total": unread, "byThread": {}, "byProject": {P_DISPATCH: unread}})
    write("projects.json", {
        "projects": [{"id": P_DISPATCH, "name": "Dispatch"}, {"id": P_ANALYTICS, "name": "Analytics"}],
        "threads": [
            {"id": "t-ios", "project": P_DISPATCH, "label": "iOS build", "harness": "claude", "state": "working", "startedBy": "chat",
             "startedAt": "2026-12-09T13:00:00.000Z", "lastActivityAt": "2026-12-09T14:38:00.000Z", "question": None, "structured": True},
            {"id": "t-notify", "project": P_DISPATCH, "label": "Notifications", "harness": "claude", "state": "idle", "startedBy": "user",
             "startedAt": "2026-12-09T12:00:00.000Z", "lastActivityAt": "2026-12-09T13:50:00.000Z", "question": None, "structured": True},
        ],
        "truncated": False,
    })

    routes = {}
    for name in ["whoami", "host-context", "update", "tailscale", "messages-tail", "state", "settings"]:
        with open(os.path.join(BASE, f"{name}.json")) as f:
            content = f.read()
        with open(os.path.join(SCENE, f"{name}.json"), "w") as f:
            f.write(content)
    routes.update({
        "GET /api/whoami": "whoami.json", "GET /api/host-context": "host-context.json", "GET /api/state/update": "update.json",
        "GET /api/state/tailscale": "tailscale.json", "GET /api/endless/messages": "messages-tail.json",
        "GET /api/endless/state": "state.json", "GET /api/endless/settings": "settings.json", "GET /api/endless/projects": "projects.json",
        "GET /api/inbox": "inbox.json", "GET /api/inbox?limit=60&unread=1": "inbox-unread-only.json",
        "GET /api/inbox/unread": "inbox-unread.json", "POST /api/inbox/read": {"status": 200, "body": {"marked": unread}},
    })
    for d in drops:
        i = d["id"]
        routes[f"GET /api/inbox/drops/{i}"] = {"status": 200, "body": {"drop": d}}
        routes[f"POST /api/inbox/drops/{i}/read"] = {"status": 200, "body": {"drop": dict(d, read=True, readAt="2026-12-09T14:41:00.000Z")}}
        routes[f"DELETE /api/inbox/drops/{i}"] = {"status": 204, "body": None}
        for fl in d["files"]:
            ext = os.path.splitext(fl["name"])[1]
            routes[f"GET {fl['url']}"] = {"status": 200, "file": f"file-{fl['id']}{ext}",
                                          "headers": {"Content-Type": fl["type"], "Content-Disposition": "attachment"}}
    routes["GET /api/inbox/drops/d-apns/secret"] = {"status": 200, "body": {"value": FAKE_VALUE}, "headers": {"Cache-Control": "no-store"}}
    routes["GET /api/inbox/drops/d-old/secret"] = {"status": 410, "body": {"error": "secret_expired", "message": "The value was removed 24 hours after it was posted."}}
    # An item that the Mac removed: the list still has it, the page answers 404.
    gone = drop("d-gone", "Removed on the Mac", "text", "2026-11-25T10:00:00.000Z", read=True, thread="iOS build", text="gone")
    drops_with_gone = drops + [gone]
    write("inbox.json", {"drops": drops_with_gone, "hasMore": False, "unread": unread})
    routes["GET /api/inbox/drops/d-gone"] = {"status": 404, "body": {"error": "drop not found"}}
    routes["POST /api/inbox/drops/d-gone/read"] = {"status": 404, "body": {"error": "drop not found"}}
    # Send a secret: the record of secret-store.ts (no value in it).
    routes["POST /api/plugins/previews/secrets"] = {"status": 201, "body": {
        "id": "7KQ2MX", "sessionId": P_DISPATCH, "terminalId": None, "terminalLabel": None, "name": "Stripe key", "allowReveal": False,
        "createdAt": "2026-12-09T14:41:00.000Z", "expiresAt": "2026-12-10T14:41:00.000Z", "usedAt": None, "usedBy": None,
        "usedByLabel": None, "usedTo": None, "state": "waiting"}}
    write("routes.json", routes)
    with open(os.path.join(SCENE, "events.jsonl"), "w") as f:
        f.write("")
    print(f"Wrote {len(drops_with_gone)} drops and {len(routes)} routes to {os.path.normpath(SCENE)}")


if __name__ == "__main__":
    main()
