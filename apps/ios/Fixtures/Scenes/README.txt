Scenes for a DEBUG build: run the app with the launch argument `-scene <name>`. The app then answers
from <name>/routes.json (FixtureTransport) and plays <name>/events.jsonl (FixtureSocket). Each scene
starts paired at http://mini.tail1a2b.ts.net:3456, but `pairing` and `pairing-421` (no credential, no address).

- pairing: screen 9. Any code signs in; the code ZZZZ-2222 answers 401 bad_code.
- pairing-421: a Mac with Dispatch 4.21: the sign-in works, but whoami names no device (review C8).
- revoked: whoami answers {"kind":"owner"} with no deviceId: the Mac revoked this iPhone.
- chat: a paired Mac ("Mac mini", Dispatch 4.22.0) with the recorded rows (screen 10 with the sheet open).

The JSON files are copies of DispatchKit/Tests/DispatchKitTests/Fixtures (recorded), but for
whoami, host-context, update and tailscale, which are by hand.
