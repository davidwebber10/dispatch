Scenes for a DEBUG build: run the app with the launch argument `-scene <name>`. The app then answers
from <name>/routes.json (FixtureTransport) and plays <name>/events.jsonl (FixtureSocket). Each scene
starts paired at http://mini.tail1a2b.ts.net:3456, but `pairing` and `pairing-421` (no credential, no address).

- pairing: screen 9. Any code signs in; the code ZZZZ-2222 answers 401 bad_code.
- pairing-421: a Mac with Dispatch 4.21: the sign-in works, but whoami names no device (review C8).
- revoked: whoami answers {"kind":"owner"} with no deviceId: the Mac revoked this iPhone.
- not-my-mac: security A1. Another machine has the address: POST /api/access/prove answers a proof that does not
  verify, and whoami answers 401. No request with the cookie leaves; the status line and the Connection sheet
  (`-sheet connection`) say "not your Mac", with "Try again" and "Pair again".
- chat: a paired Mac ("Mac mini", Dispatch 4.22.0) with the recorded rows, then the conversation of screens 1
  and 2 (scripts/make-scenes.py): the transcript (Task 17), and screen 10 with the sheet open.
  Screens 1, 3 and 4 too: `-attachDemo 1` (two attachments, the plus menu open), `-sheet model` (the model sheet;
  add `-now 2026-12-09T14:41:00Z` for fresh usage). The accounts and the usage are by hand. A PUT of the settings is kept
  for the next GET, and `-requestLog <path>` writes each request line to that file (SceneTransport).
  The search window of "pair" (rows 0 to 10) has a newer page (`after=10`): the rest of the rows, with none after them, so a
  scroll at the bottom of the window makes it the tail (Task 35's review item: the newer page of a search window).
- inbox: screen 5, the six rows of the mockup (3 unread). Add `-now 2026-12-09T14:41:00Z` for the mockup's times, `-open inbox` to open it.
- inbox-items: screen 6 and Send a secret (Task 28): the six rows of screen 5, then one item of each other kind, an
  expired secret (its route answers 410), a drop with kind null, a kind from a newer Mac, a text of 64 KB, a table of
  1,000 rows and an item that the Mac removed (404). `-open item:d-install` opens screen 6 at launch, `-open send-secret`
  the sheet. A scene skips Face ID. scripts/make-inbox-items-scene.py writes it.
- threads: screen 8, five threads of Chat (bells on for two) and one thread of the owner with no bell (not listed). `-open threads` opens the sheet.
- push: the inbox scene and the threads of the threads scene (GET /api/terminals/<id>). `-openPush <kind>` gives
  Fixtures/Push/<kind>.apns to the handler of a tap, as from a cold start (Task 31). `-askPush` shows the permission sheet.
- voice: screen 7. The voice button starts a call with a stand-in media (no WebRTC, no microphone); after the
  start the app plays voice-events.jsonl (listening, one card). `-open voice` starts it at launch, `-voiceElapsed 42` sets the clock.

Each scene's Mac proves itself (POST /api/access/prove, security A1): FixtureTransport answers it in a DEBUG
build from the scene's cookie (FixtureTransport.sceneCookie), unless the scene has a route for it (not-my-mac).

The JSON files are copies of DispatchKit/Tests/DispatchKitTests/Fixtures (recorded), but for
whoami, host-context, update and tailscale, which are by hand.

scripts/make-scenes.py writes the rows of the transcript scenes (chat after its recorded rows, and the
scenes of the tool call rows). Run it after a change, then `xcodegen generate`.
- streaming: screen 2 while the reply streams (the socket plays the turn, the deltas and the reply row).
- fold-running: screen 12, a fold of 6 steps whose last run has no result, turn running.
  With the DEBUG launch argument `-marqueeOffset -330`: screen 13 (the line held, both edges fade).
- fold-done: screen 14, the fold of 7 steps (1 failed, +16 −4) and the reply, turn idle.
- fold-open: screens 15 to 17, the fold of fold-done (closed at launch; a tap opens it). The steps are in the order of
  screen 15; the first test run fails (its output is the one of screen 16); the first edit is the diff of screen 17.
- fold-grow: the fold of fold-running with a thinking text under it; 4 s after the start the run ends and 3 more calls come.
- fold-200: one fold of 200 calls, then the reply (Task 35).
- report: a long report (it folds to its head and the first line of its body), a short report, and a reply whose first
  words link the thread (`[Chat pill thread](/p/<project>/t/<thread>)`). GET /api/terminals/<id> answers both threads.
- settings: a paired Mac ("Mac mini", Dispatch 4.22.0) with no rows, for Settings (Task 33): the text switch of
  /api/settings/usage-limits (a PUT answers with the value it got), an APNs key, a test notification that fails for
  one device ("iPad"), and the device list. `-open settings` opens Settings; `-sheet connection` the Connection sheet (its last row opens
  Settings); `-keepDefaults 1` keeps the defaults of the last launch (a test of a restart).
- chat-2000: 2,000 rows with a fixed seed (scripts/make-scene-2000.sh), the tail and each page of 200 rows by `before`, for
  the budget tests (Task 35, BudgetUITests). `-perf 1` shows the label `perf`; `-offline 1` makes each route fail and
  `-keepCache 1` keeps the cache of the last launch (a cold start to the cached conversation).
- studio: a second Mac ("Studio" in tailscale.json) with four rows of its own, for the scene of two servers.
- servers: two servers (servers.json): "Mac mini" (main, the rows of chat) and "Studio" (an added server, the rows of
  studio, at https://studio.example.com). Each server answers from its own scene folder, with its own device id
  (`dev-scene`, `dev-studio`: DeviceSceneTransport writes it where the fixtures say dev-scene) and its own cookie
  (`v2.<device>.sig`), so the two servers never share a cookie. `-server <id>` makes another server active at launch.
  "Add a server" in any scene answers from the pairing scene with a device id of its own (`dev-<first 8 of its id>`).
