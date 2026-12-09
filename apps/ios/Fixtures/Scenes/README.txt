Scenes for a DEBUG build: run the app with the launch argument `-scene <name>`. The app then answers
from <name>/routes.json (FixtureTransport) and plays <name>/events.jsonl (FixtureSocket). Each scene
starts paired at http://mini.tail1a2b.ts.net:3456, but `pairing` (no credential, no address).

- pairing: screen 9. Any code signs in; the code ZZZZ-2222 answers 401 bad_code.
- revoked: whoami answers {"kind":"owner"} with no deviceId: the Mac revoked this iPhone.
- chat: a paired Mac ("Mac mini", Dispatch 4.22.0) with the recorded rows, then the conversation of screens 1
  and 2 (scripts/make-scenes.py): the transcript (Task 17), and screen 10 with the sheet open.

The JSON files are copies of DispatchKit/Tests/DispatchKitTests/Fixtures (recorded), but for
whoami, host-context, update and tailscale, which are by hand.

scripts/make-scenes.py writes the rows of the transcript scenes (chat after its recorded rows, and the
scenes of the tool call rows). Run it after a change, then `xcodegen generate`.
