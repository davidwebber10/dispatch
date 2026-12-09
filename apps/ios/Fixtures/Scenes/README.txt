Scenes for a DEBUG build: run the app with the launch argument `-scene <name>`. The app then answers
from <name>/routes.json (FixtureTransport) and plays <name>/events.jsonl (FixtureSocket). Each scene
starts paired at http://mini.tail1a2b.ts.net:3456, but `pairing` and `pairing-421` (no credential, no address).

- pairing: screen 9. Any code signs in; the code ZZZZ-2222 answers 401 bad_code.
- pairing-421: a Mac with Dispatch 4.21: the sign-in works, but whoami names no device (review C8).
- revoked: whoami answers {"kind":"owner"} with no deviceId: the Mac revoked this iPhone.
- chat: a paired Mac ("Mac mini", Dispatch 4.22.0) with the recorded rows, then the conversation of screens 1
  and 2 (scripts/make-scenes.py): the transcript (Task 17), and screen 10 with the sheet open.

The JSON files are copies of DispatchKit/Tests/DispatchKitTests/Fixtures (recorded), but for
whoami, host-context, update and tailscale, which are by hand.

scripts/make-scenes.py writes the rows of the transcript scenes (chat after its recorded rows, and the
scenes of the tool call rows). Run it after a change, then `xcodegen generate`.
- streaming: screen 2 while the reply streams (the socket plays the turn, the deltas and the reply row).
- fold-running: screen 12, a fold of 6 steps whose last run has no result, turn running.
  With the DEBUG launch argument `-marqueeOffset -330`: screen 13 (the line held, both edges fade).
- fold-done: screen 14, the fold of 7 steps (1 failed, +16 −4) and the reply, turn idle.
