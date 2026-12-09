# Dispatch for iPhone (Chat as a Native App) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build "Dispatch for iPhone": the Chat of Dispatch (the conversation, the composer, the Inbox, voice, the Threads sheet and notifications) as a native Swift app in `apps/ios`, which any person can build with their own Apple team.

**Architecture:** A Swift package, `DispatchKit`, holds all that has no UI: the wire types, the HTTP client, the events socket, the SQLite cache, the stores, and the pure rules that are ported from the web client (the words of a tool call, the fold figures, the Marquee). `swift test` runs it on the Mac with no simulator. The app target `Dispatch` (SwiftUI) draws the screens, and the transcript is one `UICollectionView`. One `DaemonRoute` gives the `URLSessionConfiguration` for all traffic (HTTP, the socket, the one web view): a direct address, or the loopback SOCKS5 proxy of TailscaleKit.

**Tech Stack:** Swift 6.4 in language mode 6 (strict concurrency), SwiftUI and UIKit, iOS 26.0 minimum, Xcode 27.0, XcodeGen 2.45.3, Swift Testing for `DispatchKit`, XCTest and XCUITest for the app, the system `SQLite3` library, Keychain Services. Packages: `stasel/WebRTC` 158.0.0, `swiftlang/swift-markdown` 0.9.0, and TailscaleKit built from `tailscale/libtailscale` at a pinned commit (optional at build time). Icons: Phosphor SVG files from `phosphor-icons/core` v2.0.8 in an asset catalog.

**Spec:** `docs/superpowers/specs/2026-12-08-iphone-chat-app-design.md`, all sections but section 6. Section 6 (the daemon) is the plan `docs/superpowers/plans/2026-12-08-daemon-apns-and-notify.md`. Its sections "Contract" and "Decisions that the code forced" are fixed, and this plan agrees with them. The mockups are `mockups/ios-chat/index.html` and `mockups/ios-chat/screen-01.png` to `screen-17.png`.

## Global Constraints

- Work only in the worktree of branch `release/4.22.0`. Never read or write in the live checkout of Dispatch. Never start a daemon against the real `~/.dispatch`.
- All new files are in `apps/ios/`, but for `docs/ios-app.md` (Task 36). This plan changes no file in `packages/`. The folder `apps/ios` is outside the pnpm workspace.
- Git has no team id, no bundle id of a person, no key, no token, no device token, no host name of a person and no e-mail address. `Config/Local.xcconfig`, `Dispatch.xcodeproj`, `Frameworks/` and `.build/` are in `apps/ios/.gitignore`.
- Swift 6 language mode with strict concurrency in each target. Deployment target iOS 26.0. iPhone only (`TARGETED_DEVICE_FAMILY = 1`).
- `DispatchKit` imports no UIKit and no SwiftUI. It must build for macOS, because `swift test` runs it on the Mac.
- Packages: only the three of the Tech Stack line. No other package.
- No emoji as an icon, in the app or in a test fixture that the app draws. Each icon is a Phosphor icon through `IconName` (Task 6).
- The app is dark only in version 1.0 (the mockups give dark values only). All colours, sizes and radii come from `Theme` (Task 6). A view has no literal colour.
- No web view for a main screen. The one web view is the thread page of Task 30.
- Each request and each socket upgrade sends `Cookie: dispatch_access=<value>` and `User-Agent: Dispatch-iOS/<version> (iPhone)`. No request sends an `Origin` header.
- The credential is in the Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. It is never in `UserDefaults`, the cache, a log or a fixture.
- A secret value of the Inbox, and the value of "Send a secret", are never written to the cache, a log, the pasteboard history (use `UIPasteboard` with `.localOnly` and an expiry of 60 s) or a fixture.
- The app does not send a message later by itself. A message that failed waits for a tap on Retry.
- Exact text that the spec fixes: "Update Dispatch on the Mac to 4.22.0 or later"; the status line never shows a spinner alone.
- Test runs: run the test filter of the task while you work. Run all of `swift test` and all app tests one time in Task 36. Do not pipe a test run through `head` or `tail`. Write the output to a file, then read the file. Never kill a process that you did not start.
- Commit after each task. Never use `git stash`, `git reset`, `git checkout -- .` or `git clean`. Never push. Never tag.
- A task with the mark **OWNER STEP** needs the owner (his iPhone, his Apple account, his Tailscale sign-in or his voice). An agent does not do it and does not wait for it. No other task needs its result, but for Task 32, which says so.

## Build order for the night of 2026-12-08 (the owner is not present)

The owner asked for the build to run through the night, with no plan approval. These rules replace the plan text where they differ:

- The work is in the worktree `dispatch-worktrees/r422-ios` (branch `r422/ios`), which starts from `release/4.22.0`. It merges back after the group reviews.
- Opus agents build the tasks in groups. One Fable review covers each group (C, D, E, F), and one covers the whole branch.
- Tasks 4 and 37 (OWNER STEP) wait for the morning.
- **Task 32 is built tonight when Task 1 gives `Decision: tailscale-builds yes`.** The owner asked for the built-in Tailscale connection by name, so the app ships it as a switch in the Connection sheet, off until the owner signs in, with the direct route as the fallback. The owner's test of Task 4 Step 2 confirms it or turns it off.
- G6 stays as the plan's call (one row for each tool call, no group row). The owner saw screen 15 in that form and said "everything looks good".

## Review Focus

1. **The socket comes back after it lost deltas** (the phone slept in the middle of a reply). The owner expects the whole reply one time: no half bubble that stays, no row two times. Pinned in Task 10 (`resyncDropsLiveTextAndTakesTheTail`).
2. **A send whose answer never arrives** (the network drops after the daemon took the message). The owner expects one message and one turn. Pinned in Task 26 (`retryKeepsTheClientId`, `lateEchoConfirmsAFailedRow`).
3. **A tool row with input that is not JSON, or cut by the row split, or an output of 1 MB.** The owner expects the row with its name, no crash, and a shelf that stays fast. Pinned in Task 14 (`brokenInputStillGivesAPhrase`) and Task 21 (`hugeOutputIsClipped`).
4. **The Mac revoked this iPhone while the app was in the background.** Over a tailnet the gate still admits reads, so nothing fails. The owner expects the pairing screen at the next open, with the address kept and no old content on screen. Pinned in Task 8 (`whoamiWithNoDeviceIdMeansPairAgain`) and Task 11.
5. **A Reply from a notification when the Mac is not reachable.** The owner expects that the text is not lost and that the phone says so. Pinned in Task 31 (`testFailedReplyGoesToTheDraft`).

## Shared facts (each task uses these)

**Commands.** Paste these lines at the start of each shell call.

```bash
W=$(git rev-parse --show-toplevel); IOS=$W/apps/ios
OUT=${TMPDIR:-/tmp}/dispatch-ios-plan; mkdir -p "$OUT"
SIM='platform=iOS Simulator,name=iPhone 17 Pro'
kit() { (cd $IOS/DispatchKit && swift test "$@" > "$OUT/kit.txt" 2>&1; echo "exit $?"); }         # kit --filter WireTests
gen() { (cd $IOS && TS=false && [ -d Frameworks/TailscaleKit.xcframework ] && [ -f Tailscale.yml ] && TS=true; DISPATCH_TAILSCALE=$TS xcodegen generate > "$OUT/gen.txt" 2>&1; echo "exit $?"); }
app() { (cd $IOS && xcodebuild -project Dispatch.xcodeproj -scheme Dispatch -destination "$SIM" "$@" > "$OUT/app.txt" 2>&1; echo "exit $?"); }
# app build     app test -only-testing:DispatchTests/ThemeTests     app test -only-testing:DispatchUITests/PairingUITests
```

A simulator build needs no Apple team: Xcode signs it for local use. `kit` and `app` print `exit 0` when they pass. A step that says "Run `kit --filter X`. Expected: FAIL" means `exit 1` and the named symbol missing in `$OUT/kit.txt`.

**Tests.** `DispatchKit` uses Swift Testing (`import Testing`, `@Test`, `#expect`). One suite for each test file, with the name of the file. The app uses XCTest (`DispatchTests`, hosted in the app) and XCUITest (`DispatchUITests`).

**Scenes.** From Task 11, a DEBUG build takes the launch argument `-scene <name>`. The app then uses `FixtureTransport` and `FixtureSocket` (Tasks 8 and 9) on the folder `apps/ios/Fixtures/Scenes/<name>/`, and it starts paired (the scene `pairing` starts with no credential). A scene holds `routes.json` (a map from `"<METHOD> <path>"` to a file of the folder) and `events.jsonl` (frames that the fake socket plays, one for each line, with an optional `"_afterMs"`). Each view task adds the scene that makes its mockup screen.

**Screen check.** A view task ends with this check. Run the app with the scene, take `xcrun simctl io booted screenshot "$OUT/task-N.png"`, read that file and the named `mockups/ios-chat/screen-NN.png`, and compare the points that the task lists. The check passes when each listed point agrees.

**An isolated daemon** (Tasks 7 and 36 only). Build in the worktree (`cd $W && pnpm install && pnpm build`). Then:

```bash
D=$OUT/daemon; mkdir -p $D/home $D/bin; PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
HOME=$D/home PATH=$D/bin:$PATH PORT=$PORT DISPATCH_TELEMETRY=0 DISPATCH_WEB_DIST=$W/packages/web/dist \
  node $W/packages/core/dist/server.js > $D/log.txt 2>&1 &  echo $! > $D/pid
umask 077; printf 'Authorization: Bearer %s\n' "$(cat $D/home/.dispatch/access-token)" > $D/owner.hdr   # never print the token
```

It is ready when `$D/log.txt` has `Dispatch server listening on port`. Stop it with `kill $(cat $D/pid)` (a process that you started). `$D/bin` holds a stand-in `claude` (Task 7), so no model is called.

**The wire contract** (verified in `packages/core/src` at 4.21.0, plus the daemon plan):

| Use | Route or event | Facts |
|---|---|---|
| Sign in | `POST /api/access/login {code}` | `200 {ok:true}` and `Set-Cookie: dispatch_access=<v>`. `401 {error:'bad_code'}`, `429 {error:'too_many_tries'}`, `400 {error:'bad_request'}`. The code is 8 characters of `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`; case, dash and space are ignored. The pairing link is `<address>/#code=XXXX-XXXX`. |
| Check | `GET /api/whoami` | `{kind:'owner', deviceId}` for a device cookie (4.22.0). No `deviceId`: pair again. |
| Facts | `GET /api/host-context`, `GET /api/state/update`, `GET /api/state/tailscale` | `capabilities: string[]` (`inbox-v1`, `apns-v1`, `notify-v1`, `chat-client-id`); `currentVersion`; `{ip, hostname, online}`. |
| Rows | `GET /api/endless/messages?limit&before&around` | `{messages, hasMore, hasMoreAfter}`. A row: `{i, kind, text, size, project, ref, media: string[], createdAt (ms), isError?: true, projectName, clientId?}`. Kinds: `user, unii, tool, echo, work, note`. `limit` 1 to 200. |
| State | `GET /api/endless/state`, `GET`/`PUT /api/endless/settings` | `turn: {status, error}`, status `idle, waiting, running, failed, interrupted`. Settings: `{harness, harnesses, model, effort, defaultModel, accountId?, fast, fastAvailable, fastReason?}`. |
| Commands | `POST /api/endless/send`, `/retry`, `/stop` | Send body `{text, project, images:[{media_type,data}], files:[{name,media_type,data}], clientId?}`. `202 {ok:true}` new; `200 {ok:true, duplicate:true}` same `clientId` inside 10 minutes; `400 {error}`. `clientId` is 1 to 64 characters of `[A-Za-z0-9_-]`. Retry and stop: `202`, or `409 {error}`. |
| Other Chat | `GET /api/endless/search?q&limit`, `GET /api/endless/projects`, `GET /api/endless/media/:name` | Search: `{results:[{i, kind, project, createdAt, snippet, projectName}]}`, marks `\u0002` and `\u0003` in `snippet`. Projects: `{projects, threads, truncated}`. Each Chat route answers `503 {error:'Chat is unavailable'}` while Chat starts. |
| Socket | `WS /api/events` | `endless:message {message}`, `endless:delta {kind:'text'\|'thinking', text}`, `endless:turn {status, error?}`, `endless:settings`, `endless:signed-out {entries}`, `plugin:data {id, key, deleted?}`, `voice:state {id, state, reason?, error?}`, `voice:send {sessionId, item}`, `terminal:created\|status\|exit\|removed`, `session:tabs-changed {sessionId}`, `usage-limits`. Text `ping` gets `{"type":"pong"}`. Deltas are not replayed. |
| Inbox | `GET /api/inbox`, `/api/inbox/unread`, `/api/inbox/drops/:id`, `POST …/read`, `POST /api/inbox/read`, `DELETE /api/inbox/drops/:id`, `GET …/secret`, `GET …/files/:fileId`, `POST /api/plugins/previews/secrets` | See Tasks 27 and 28. |
| Push | `POST`/`DELETE /api/push/apns/devices`, `POST /api/push/presence`, `GET /api/push/apns` | Register: `{token (hex), environment}` gives `200 {ok:true, deviceId}`; `400 {error:'bad_token'}`; `403 {error:'device_required'}`. Presence: `{deviceId, foreground, view?:'chat'}`, good for 90 s. |
| Payload | APNs | `{aps:{alert:{title,body}, sound, 'thread-id', badge, category?:'CHAT_REPLY'}, dispatch:{kind, i?, terminalId?, sessionId?, dropId?, url?}}`, kinds `chat, notify, thread, inbox, account, plugin, share, role`. |

**A daemon that lacks a capability.** The app does not refuse it. It turns the feature off and says why, with the text "Update Dispatch on the Mac to 4.22.0 or later" (see "Spec gaps and calls", G1). No `apns-v1`: no token registration, and Settings shows the text. No `chat-client-id`: the send has no `clientId`, and a Retry after an unknown result asks first. No `inbox-v1`: the Inbox button is off.

## File map

| Path in `apps/ios/` | Responsibility |
|---|---|
| `project.yml`, `Config/Base.xcconfig`, `Config/Local.xcconfig.example` | The XcodeGen project and the build settings. A person's values are only in `Config/Local.xcconfig`. |
| `scripts/setup.sh`, `install.sh`, `build-tailscale.sh`, `sync-icons.sh`, `record-fixtures.sh`, `fake-claude-fixture.mjs` | Setup, install on a phone, the optional framework, the icons, the fixtures. |
| `DispatchKit/Sources/DispatchKit/Wire/` | Wire types and decoders. |
| `…/Net/` | `DaemonAddress`, `DaemonClient`, `CredentialStore`, `EventsSocket`, `DaemonRoute`, the fixture transport. |
| `…/Chat/` | `ChatCache`, `ChatStore`, `Reconcile`, `ConvItems`, `Timeline`, `Outbox`, `SlashCommand`, `ChatModelCatalog`, `UsageText`, `AttachmentRules`. |
| `…/Tools/` | The ported tool-call rules: `StepKind`, `ToolLook`, `CallView`, `FoldStats`, `SeenClock`, `OpenState`, `Marquee`, `ToolViews`. |
| `…/Inbox/`, `…/Threads/`, `…/Voice/`, `…/Push/` | `InboxStore`, `ThreadsStore`, `VoiceSession`, `PushPayload`, `PresenceReporter`. |
| `DispatchKit/Tests/DispatchKitTests/`, `…/Fixtures/` | Swift Testing suites and the recorded JSON. |
| `App/` | `DispatchApp`, `AppModel`, and one folder for each screen: `Theme/`, `Pairing/`, `Connection/`, `Chat/`, `Tools/`, `Composer/`, `Inbox/`, `Voice/`, `Threads/`, `Push/`, `Settings/`, `Perf/`, `Resources/`. |
| `AppTests/`, `AppUITests/`, `Fixtures/Scenes/` | App tests and the scenes. |
| `Spikes/` | The three spikes and `RESULTS.md`. Not part of the app target. |
| `README.md` | The guide for a person who builds the app. |

---

# Spikes (before group C)

Each spike writes its result in `apps/ios/Spikes/RESULTS.md` under its own heading, with the line `Decision: <text>`. Later tasks read that line.

### Task 1: Spike A, TailscaleKit builds and the app gets a login URL

**Files:**
- Create: `apps/ios/.gitignore`, `apps/ios/Config/Base.xcconfig`, `apps/ios/Config/Local.xcconfig.example`
- Create: `apps/ios/scripts/build-tailscale.sh`
- Create: `apps/ios/Spikes/project.yml`, `apps/ios/Spikes/Tailscale/SpikeTailscaleApp.swift`, `apps/ios/Spikes/UITests/TailscaleSpikeUITests.swift`, `apps/ios/Spikes/RESULTS.md`

**Interfaces:**
- Consumes: nothing.
- Produces: `Config/Base.xcconfig` (it has `#include? "Local.xcconfig"`, `IPHONEOS_DEPLOYMENT_TARGET = 26.0`, `SWIFT_VERSION = 6.0`, `SWIFT_STRICT_CONCURRENCY = complete`, `TARGETED_DEVICE_FAMILY = 1`, `DEVELOPMENT_TEAM =`, `PRODUCT_BUNDLE_IDENTIFIER = com.example.dispatch`, `CODE_SIGN_STYLE = Automatic`). `Config/Local.xcconfig.example` (two lines: `DEVELOPMENT_TEAM = YOUR_TEAM_ID`, `PRODUCT_BUNDLE_IDENTIFIER = com.yourname.dispatch`). `scripts/build-tailscale.sh` (exit 0: `Frameworks/TailscaleKit.xcframework` exists; exit 3: Go is missing, with the text "Go is not installed. The app builds with the direct address only."). The `RESULTS.md` line `Decision: tailscale-builds yes|no`.

Facts that this plan verified on 2026-12-08: the repository is `https://github.com/tailscale/libtailscale` (BSD 3-Clause, no release tags; `HEAD` began with `6e39932dde8b`). Its `go.mod` needs Go 1.27.4. `swift/README.md` needs Xcode 16.1 or later. `make -C swift ios-fat` builds `TailscaleKit.xcframework` (device and simulator) into `swift/build/Build/Products`; the framework is not signed. The API: `Configuration(hostName:path:authKey:controlURL:ephemeral:)`, `kDefaultControlURL`, `actor TailscaleNode` with `init(config:logger:) throws`, `up() async throws`, `loopback() throws -> LoopbackConfig` (`ip`, `port`, `proxyCredential`), `close()`; `URLSessionConfiguration.tailscaleSession(_ node:) async throws -> (URLSessionConfiguration, TailscaleNode.LoopbackConfig)`. That function sets `proxyConfigurations = [ProxyConfiguration(socksv5Proxy:)]` with the user name `tsnet` and the password `proxyCredential`. The login URL comes from `LocalAPIClient.watchIPNBus` (the field `browseToURL`). The Mac of this plan has no Go.

- [ ] **Step 1: Write `.gitignore` and the two config files** with the values of the Produces block. `.gitignore` lines: `Dispatch.xcodeproj/`, `Spikes/*.xcodeproj/`, `Config/Local.xcconfig`, `Frameworks/`, `.build/`, `build/`, `DerivedData/`, `*.xcuserstate`.

- [ ] **Step 2: Write `scripts/build-tailscale.sh`.** It checks `command -v go` (else exit 3). It clones the repository into `apps/ios/.build/libtailscale` at the commit in the variable `LIBTAILSCALE_COMMIT`. Read the full SHA with `git ls-remote https://github.com/tailscale/libtailscale HEAD`, and write it in the script and in `RESULTS.md`. It runs `make -C swift ios-fat` and copies the xcframework to `apps/ios/Frameworks/`.

- [ ] **Step 3: Run it.** If Go is missing, install it with `brew install go` (spec 5.3 says the framework needs Go). Run: `$IOS/scripts/build-tailscale.sh > $OUT/ts.txt 2>&1; echo "exit $?"`. Expected: `exit 0` and `ls $IOS/Frameworks/TailscaleKit.xcframework` lists `ios-arm64` and a simulator slice.

- [ ] **Step 4: Write the spike app and its UI test.** `Spikes/project.yml` has the target `SpikeTailscale` (it embeds and signs the xcframework, uses `../Config/Base.xcconfig`, and has `NSAllowsArbitraryLoads`). The app has one screen. At start it makes a node (`hostName: "dispatch-iphone-spike"`, `path:` a folder in Application Support, `authKey: nil`, `ephemeral: false`), calls `up()`, and shows the `browseToURL` in a `Text` with the accessibility identifier `login-url`. It has a text field `address` and three buttons that show the time to the first byte in ms and `ok` or the error: `probe-http` (a `GET <address>/api/whoami` through `tailscaleSession`), `probe-socket` (a `URLSessionWebSocketTask` on the same configuration to `/api/events`, send `ping`, wait for `{"type":"pong"}`), `probe-web` (a `WKWebView` whose `WKWebsiteDataStore.nonPersistent()` has `proxyConfigurations` set to the same SOCKS5 configuration, load `<address>/`). A fourth button, `probe-token`, calls `registerForRemoteNotifications` and shows the token as hex (Task 4 uses it).

```swift
func testLoginURLAppears() {
    let app = XCUIApplication(); app.launch()
    let url = app.staticTexts["login-url"]
    XCTAssertTrue(url.waitForExistence(timeout: 30))
    XCTAssertTrue(url.label.hasPrefix("https://login.tailscale.com/"))
}
```

- [ ] **Step 5: Run the spike.** `(cd $IOS/Spikes && xcodegen generate && xcodebuild -project Spikes.xcodeproj -scheme SpikeTailscale -destination "$SIM" test > $OUT/spikeA.txt 2>&1; echo "exit $?")`. Then build for a device with no signing: the same command with `-destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build`. Expected: `exit 0` two times.

- [ ] **Step 6: Write the result.** `Decision: tailscale-builds yes` when Steps 3 and 5 passed, else `no` with the error. Write also: does `up()` return before the sign-in, and the size of the framework (`du -sh`). With `no`, Task 32 is not built, and Task 12 (the direct route and its hint) is the product.

- [ ] **Step 7: Commit.** `git add apps/ios/.gitignore apps/ios/Config apps/ios/scripts/build-tailscale.sh apps/ios/Spikes && git commit -m "spike(ios): TailscaleKit builds and gives a login URL"`

### Task 2: Spike B, the WebRTC package builds and makes an offer

**Files:**
- Modify: `apps/ios/Spikes/project.yml` (target `SpikeWebRTC`, target `SpikeWebRTCTests`)
- Create: `apps/ios/Spikes/WebRTC/SpikeWebRTCApp.swift`, `apps/ios/Spikes/WebRTC/OfferMaker.swift`, `apps/ios/Spikes/WebRTCTests/OfferTests.swift`
- Modify: `apps/ios/Spikes/RESULTS.md`

**Interfaces:**
- Consumes: `Config/Base.xcconfig` (Task 1).
- Produces: the `RESULTS.md` line `Decision: webrtc stasel|livekit`. Task 29 reads it.

Facts verified on 2026-12-08: `https://github.com/stasel/WebRTC.git`, tag `158.0.0` (2026-11-18), a binary xcframework of Google's WebRTC with no changes, module `WebRTC`, slices for iOS arm64 and the arm64 simulator. The build scripts are BSD 3-Clause, and WebRTC has its own BSD licence. The fallback is `https://github.com/livekit/webrtc-xcframework` (MIT, module `LiveKitWebRTC`, class names with the prefix `LK`). This plan did not check a version of the fallback.

A WebRTC call does not need the tailnet. The audio goes from the phone to the provider over the internet (spec 5.7). Only the offer goes to the daemon, and that is an HTTP `POST` of `DaemonClient`.

- [ ] **Step 1: Add the package** to `Spikes/project.yml`: `packages: { WebRTC: { url: https://github.com/stasel/WebRTC.git, exactVersion: 158.0.0 } }`.

- [ ] **Step 2: Write the failing test.**

```swift
func testOfferHasAudioAndTheEventsChannel() async throws {
    let sdp = try await OfferMaker().makeOffer()          // an audio track, and a data channel "oai-events"
    XCTAssertTrue(sdp.contains("m=audio"))
    XCTAssertTrue(sdp.contains("m=application"))
    XCTAssertTrue(sdp.hasPrefix("v=0"))
}
```

- [ ] **Step 3: Run it.** `xcodebuild … -scheme SpikeWebRTC -destination "$SIM" test`. Expected: FAIL (`OfferMaker` missing).

- [ ] **Step 4: Implement `final class OfferMaker { func makeOffer() async throws -> String }`** in `OfferMaker.swift` with `@preconcurrency import WebRTC`: one `RTCPeerConnectionFactory`, one `RTCPeerConnection` with unified plan and no ICE server, one audio track, one data channel with the label `oai-events`, then `offer(for:)` and `setLocalDescription`.

- [ ] **Step 5: Run it again, then build for a device** (`generic/platform=iOS`, `CODE_SIGNING_ALLOWED=NO`). Expected: PASS, and a build with no Swift 6 concurrency error.

- [ ] **Step 6: Write the result.** `Decision: webrtc stasel` when Step 5 passed. Write the size of `WebRTC.framework` in the built app. If the package does not build with Xcode 27 in Swift 6 mode, repeat Steps 1 to 5 with the fallback and write `Decision: webrtc livekit` and its version.

- [ ] **Step 7: Commit.** `git commit -m "spike(ios): WebRTC package makes an offer"`

### Task 3: Spike C, 2,000 rows inside the scroll budget

**Files:**
- Modify: `apps/ios/Spikes/project.yml` (target `SpikeScroll`, target `SpikeScrollUITests`)
- Create: `apps/ios/Spikes/Scroll/FrameMeter.swift`, `RowMeasurer.swift`, `SpikeRows.swift`, `SpikeScrollApp.swift`, `apps/ios/Spikes/ScrollUITests/ScrollBudgetUITests.swift`
- Modify: `apps/ios/Spikes/RESULTS.md`

**Interfaces:**
- Consumes: `Config/Base.xcconfig` (Task 1).
- Produces: `FrameMeter` and `RowMeasurer` (Task 17 moves them into `App/`), and the `RESULTS.md` line `Decision: layout list|measured`.

```swift
@MainActor final class FrameMeter {                 // a CADisplayLink
    private(set) var total = 0, long = 0; private(set) var worstMs = 0.0
    func start(); func stop(); func reset()
    var summary: String { get }                     // "long=0 total=1840 worst=11.2"
}
// A frame is long when (timestamp - previous timestamp) > 2 * (targetTimestamp - timestamp).
final class RowMeasurer: Sendable {                 // TextKit, off the main thread
    func height(of text: NSAttributedString, width: CGFloat) -> CGFloat
}
```

- [ ] **Step 1: Write `SpikeRows`.** A generator with a fixed seed makes 2,000 rows: 40% reply text of 1 to 12 lines, 20% user bubbles, 25% fold rows of two lines, 10% code blocks of 3 to 30 lines, 5% cards. One row in 10 is an open fold with 200 step rows of 38 pt (spec 5.4.1, Budget).

- [ ] **Step 2: Write the two layouts.** The launch argument `-layout list` uses `UICollectionViewCompositionalLayout.list` with cells that size themselves (estimated height 80). `-layout measured` uses a `UICollectionViewLayout` subclass that takes each height from `RowMeasurer`, computed off the main thread and kept by `(row id, width, content size category)`. The two use `UICollectionViewDiffableDataSource` and the same cells. A label with the identifier `frame-meter` shows `FrameMeter.summary`.

- [ ] **Step 3: Write the UI test.**

```swift
func run(_ layout: String) -> (long: Int, total: Int) {
    let app = XCUIApplication(); app.launchArguments = ["-layout", layout]; app.launch()
    let list = app.collectionViews.firstMatch
    for _ in 0..<30 { list.swipeUp(velocity: .fast) }
    for _ in 0..<30 { list.swipeDown(velocity: .fast) }
    return parse(app.staticTexts["frame-meter"].label)        // "long=N total=M worst=X"
}
func testListLayout()     { let r = run("list");     XCTAssertGreaterThan(r.total, 600); XCTAssertLessThanOrEqual(r.long, 2) }
func testMeasuredLayout() { let r = run("measured"); XCTAssertGreaterThan(r.total, 600); XCTAssertLessThanOrEqual(r.long, 2) }
```

The simulator shares the Mac's processor, so its limit is 2 long frames. The limit on the iPhone is 0 (Task 4).

- [ ] **Step 4: Run it in a Release build.** `xcodebuild … -scheme SpikeScroll -configuration Release -destination "$SIM" test > $OUT/spikeC.txt 2>&1`. Write the two summaries in `RESULTS.md`.

- [ ] **Step 5: Write the result.** `Decision: layout list` when `testListLayout` passed. Else `Decision: layout measured` when `testMeasuredLayout` passed. If the two fail, write the numbers and `Decision: layout measured`, and add the line `Open: scroll budget not met on the simulator` (Task 4 gives the true figure).

- [ ] **Step 6: Commit.** `git commit -m "spike(ios): scroll budget with 2,000 rows"`

### Task 4: OWNER STEP, the spikes on the iPhone and one real APNs send

**Files:**
- Modify: `apps/ios/Spikes/RESULTS.md`

**Interfaces:**
- Consumes: the spike apps of Tasks 1 and 3. For the last step, a 4.22.0 daemon build that has Tasks 1 to 4 of the daemon plan.
- Produces: the `RESULTS.md` lines `Decision: tailscale ship|direct-only` (Task 32 is built only with `ship`) and `Decision: layout list|measured` (it replaces the line of Task 3 when the phone disagrees).

No agent task waits for this task, but for Task 32.

- [ ] **Step 1: Sign the spikes.** `cp $IOS/Config/Local.xcconfig.example $IOS/Config/Local.xcconfig`, then put the team id and a bundle id in it. Connect the iPhone, trust the Mac, turn on Developer Mode.

- [ ] **Step 2: Tailscale, with the Tailscale app off.** Run `SpikeTailscale` on the iPhone. Open the login URL and sign in one time. Type the tailnet address of the Mac. Tap the three probes. Then close the app, wait one minute, open it from cold and tap `probe-http` at once. Then put the app in the background for 10 minutes and tap again.
  Pass (spec 5.3), all of: `probe-http`, `probe-socket` and `probe-web` show `ok`; the cold probe shows 2000 ms or less; the probe after the background needs no new sign-in.
  Write `Decision: tailscale ship` or `Decision: tailscale direct-only` with the figures.

- [ ] **Step 3: Scroll.** Run `SpikeScroll` (Release) on the iPhone with each layout. Scroll fast through the list and back. Pass: `long=0`. Write the two summaries and the `Decision: layout` line.

- [ ] **Step 4: One real notification.** Make one APNs key in the Apple developer account. Start a 4.22.0 daemon (an isolated one is enough: a second `HOME` and port, reachable from the phone). Give it the key in Settings > Notifications > iPhone app. In `SpikeTailscale`, tap `probe-token` and copy the token. Send it with a paired cookie to `POST /api/push/apns/devices` (`environment: 'sandbox'`), then press "Send a test". Pass: the phone shows "Dispatch · Test notification". If the daemon work is not ready, send one notification to the token from Apple's Push Notifications Console in place of the daemon, and do this step again in Task 37.

- [ ] **Step 5: Commit `RESULTS.md`.** Check first that the file has no token, no team id and no host name.

---

# Group C: the app base (DispatchKit, connection, pairing, cache)

### Task 5: The project, the package and the setup script

**Files:**
- Create: `apps/ios/project.yml`, `apps/ios/scripts/setup.sh`
- Create: `apps/ios/DispatchKit/Package.swift`, `DispatchKit/Sources/DispatchKit/DispatchKit.swift`, `DispatchKit/Tests/DispatchKitTests/SmokeTests.swift`
- Create: `apps/ios/App/DispatchApp.swift`, `App/Dispatch.entitlements`, `AppTests/SmokeTests.swift`, `AppUITests/LaunchUITests.swift`

**Interfaces:**
- Consumes: `Config/Base.xcconfig`, `Config/Local.xcconfig.example`, `.gitignore` (Task 1). `RESULTS.md` line `Decision: webrtc …` (Task 2).
- Produces: the commands `kit`, `gen` and `app` work. `public enum DispatchKit { public static func userAgent(version: String) -> String }`. The schemes `Dispatch` (app, `DispatchTests`, `DispatchUITests`).

Decisions:
- `Package.swift`: `// swift-tools-version: 6.2`, `platforms: [.iOS(.v26), .macOS(.v15)]`, one library `DispatchKit`, one test target with `resources: [.copy("Fixtures")]`, Swift language mode 6, no dependency.
- `project.yml`: `configFiles` point each configuration at `Config/Base.xcconfig`. Packages: `DispatchKit` (`path: DispatchKit`), the WebRTC package of the Task 2 decision (exact version), `Markdown` (`https://github.com/swiftlang/swift-markdown.git`, `exactVersion: 0.9.0`, Apache 2.0). The line `include: [{ path: Tailscale.yml, enable: ${DISPATCH_TAILSCALE} }]` is there from the start; `Tailscale.yml` comes in Task 32, and `gen` sets the variable to `false` until the framework and that file exist.
- Info keys (the `info:` block of the target): `NSAppTransportSecurity: {NSAllowsArbitraryLoads: true}`, `UIBackgroundModes: [audio]`, `UILaunchScreen: {}`, portrait only, `CFBundleShortVersionString: "1.0"`, and a usage text for the camera ("Scan the pairing code, and attach a photo."), the microphone ("Talk to Chat."), Face ID ("Show a secret from the Inbox.") and the local network ("Reach Dispatch on your Mac.").
- `App/Dispatch.entitlements`: `aps-environment` = `development`.
- `scripts/setup.sh`: it asks for the team id and the bundle id (or takes `--team` and `--bundle`), writes `Config/Local.xcconfig`, and runs `xcodegen generate` (not with `--no-generate`). It prints no value back.

- [ ] **Step 1: Write the failing tests.**

```swift
// DispatchKit/Tests/DispatchKitTests/SmokeTests.swift
@Test func userAgent() { #expect(DispatchKit.userAgent(version: "1.0") == "Dispatch-iOS/1.0 (iPhone)") }
// AppUITests/LaunchUITests.swift
func testTheAppStarts() { let app = XCUIApplication(); app.launch(); XCTAssertTrue(app.otherElements["root"].waitForExistence(timeout: 10)) }
```

- [ ] **Step 2: Run `kit --filter SmokeTests`.** Expected: FAIL (no package yet).
- [ ] **Step 3: Write the package, `project.yml`, the app entry (`DispatchApp` shows an empty view with the identifier `root`) and `setup.sh`.**
- [ ] **Step 4: Run `kit --filter SmokeTests`, then `gen`, then `app build`, then `app test -only-testing:DispatchUITests/LaunchUITests`.** Expected: `exit 0` four times.
- [ ] **Step 5: Check that nothing of a person is in git.** Run `$IOS/scripts/setup.sh --team ABCDE12345 --bundle com.example.test --no-generate && git -C $W check-ignore -q apps/ios/Config/Local.xcconfig && echo ignored; git -C $W status --short apps/ios | grep -c "Local.xcconfig$"`. Expected: `ignored`, then `0`. Then delete that `Local.xcconfig`.
- [ ] **Step 6: Commit.** `git add apps/ios && git commit -m "feat(ios): project scaffold, DispatchKit package and setup script"`

### Task 6: The Theme file and the icons

**Files:**
- Create: `apps/ios/DispatchKit/Sources/DispatchKit/IconName.swift`
- Create: `apps/ios/App/Theme/Theme.swift`, `App/Theme/IconImage.swift`
- Create: `apps/ios/scripts/sync-icons.sh`, `scripts/icons.txt`, `App/Resources/Icons.xcassets/` (one image set for each icon), `App/Resources/PHOSPHOR-LICENSE`
- Test: `apps/ios/AppTests/ThemeTests.swift`

**Interfaces:**
- Consumes: the app target (Task 5).
- Produces:

```swift
// DispatchKit: the raw value is the Phosphor file name. A case that ends in "Fill" is the fill weight.
public enum IconName: String, Sendable, CaseIterable { case treeStructure = "tree-structure", checkCircleFill = "check-circle-fill" /* … the list below */ }
// App
enum Theme { enum Color { static let bg: UIColor /* … */ }; enum Font { static func reply() -> UIFont /* … */ }; enum Metric { static let stepRowHeight: CGFloat = 38 /* … */ } }
extension IconName { var image: UIImage { get } }          // a template image, "ph-<rawValue>" in Icons.xcassets
struct IconView: View { init(_ name: IconName, size: CGFloat) } // tinted by foregroundStyle
```

**Plan's call (icons):** the app takes the Phosphor SVG files that it uses from `https://github.com/phosphor-icons/core` (MIT, tag `v2.0.8`), and keeps them in an asset catalog in git. The path of a file is `assets/regular/<name>.svg` or `assets/fill/<name>-fill.svg`. The other choice, the package `https://github.com/phosphor-icons/swift` (MIT, 2.1.0 of 2024-04, `Ph.<name>.<weight>` gives an `Image`), puts each icon in each of six weights into the app, and its last release is old. The web client uses `@phosphor-icons/react` 2.1.7, the same family.

Icons (regular): `tree-structure, tray, file-text, file, files, magnifying-glass, pencil-simple, terminal-window, terminal, chart-bar, chart-line, caret-right, caret-down, caret-left, plus, copy, image, camera, folder, x, arrow-up, arrow-clockwise, check, check-circle, circle, key, link, git-diff, table, lock, dots-three, microphone-slash, speaker-high, question, bell, qr-code, warning-circle, globe, robot, wrench, plugs-connected, envelope-simple, calendar-blank, google-drive-logo, github-logo, database, shopping-bag, browser, tag-simple, chats-circle, list-checks, list-numbers, text-align-left, cards, gear, trash, export`. Icons (fill): `check-circle, waveform, stop, lightning, phone-disconnect, bell, tray`.

**Colours** (`Theme.Color`, copied from `:root` and the rules of `mockups/ios-chat/index.html`):

| Name | Value | Name | Value |
|---|---|---|---|
| `bg` | `#09090B` | `surface` | `#131315` |
| `raised` | `#1A1A1D` | `raised2` | `#222226` |
| `hair` | white 7% | `hair2` | white 11% |
| `text` | `#EFEFF2` | `body` | `#D6D6DB` |
| `sec` | `#8E8E96` | `dim` | `#5F5F67` |
| `faint` | `#3C3C43` | `accent` | `#6FB4C0` |
| `accentInk` | `#06262B` | `accentSoft` | `#6FB4C0` 13% |
| `accentLine` | `#6FB4C0` 32% | `red` | `#F0616D` |
| `amber` | `#E8B04B` | `green` | `#3ECF6A` |
| `addText` | `#9FD8AE` | `warnBg` | `#E8B04B` 13% |
| `diffAddBg` | `#3ECF6A` 10% | `diffAddText` | `#BDE6C8` |
| `diffDelBg` | `#F0616D` 10% | `diffDelText` | `#F0AEB3` |
| `sheet` | `#151517` | `composer` | `rgb(30,30,34)` 82%, blur 30 |
| `menu` | `rgb(38,38,43)` 90% | `scrim` | black 42% |
| `segOn` | `#2C2C31` | `rail` | `rgb(104,104,111)` 60% |
| `openRow` | white 3.5% | `listBg` | white 4% |
| `syntaxKeyword` | `#C678DD` | `syntaxString` | `#98C379` |
| `markTop` | `#8FD0DB` | `markBottom` | `#4A8E9A` |

**Type** (`Theme.Font`; SF Pro is the system font, SF Mono is the system monospaced design; each size scales with Dynamic Type through `UIFontMetrics`):

| Name | Size, weight, line | Name | Size, weight, line |
|---|---|---|---|
| `reply` | 17, regular, 1.5 | `bubble` | 17, regular, 1.38 |
| `replyBold` | 17, semibold | `inlineCode` | mono 14.5 |
| `code` | mono 14, 1.55 | `codeHeader` | mono 11.5 medium, upper case |
| `dayLabel` | mono 11 medium, upper case, tracking 0.09 em | `status` | 15 medium |
| `badge` | 11.5 bold | `listNumber` | mono 13 medium |
| `foldLine` | 15.5 regular, line 22 (live: medium) | `foldMeta` | mono 12 |
| `stepTitle` | 14.5 medium | `stepArgs` | mono 12.5 |
| `chip` | mono 12 medium | `shelfTab` | 13 (on: semibold) |
| `shelfText` | mono 12.5, 1.6 | `diffHeader` | mono 12 |
| `placeholder` | 17 | `modelPill` | 14 medium |
| `sheetTitle` | 24 bold | `sectionLabel` | mono 11 medium, upper case, tracking 0.1 em |
| `segment` | 15 medium | `listName` | 16.5 medium |
| `usage` | mono 13 medium | `bigTitle` | 34 bold |
| `filterChip` | 14.5 medium | `inboxTitle` | 16.5 semibold (read: medium) |
| `preview` | 14.5 | `meta` | mono 12 |
| `detailTitle` | 27 bold, 1.15 | `fromLine` | mono 13 |
| `note` | 16.5, 1.45 | `command` | mono 14.5 |
| `cwd` | mono 12.5 | `voiceState` | 28 semibold |
| `voiceSub` | 16, 1.45 | `voiceMeta` | mono 11 medium, upper case |
| `threadTitle` | 16 semibold | `threadSub` | 13.5 |
| `cardTitle` | 15.5 semibold | `cardSub` | 13.5 |
| `pairTitle` | 30 bold, 1.12 | `pairHint` | mono 12 medium |
| `link` | 16.5 medium | `kvLabel` | 16 |
| `kvValue` | mono 14 | `statTitle` | 21 bold |
| `fab` | 16.5 semibold | `menuRow` | 17 |

**Sizes** (`Theme.Metric`, in points):

| Group | Values |
|---|---|
| Top bar | height 52; padding leading 20, trailing 16; dot 8 with a halo of 4; round button 42 with an icon of 21; badge minimum 19 |
| Transcript | side padding 20; row gap 20; paragraph gap 11; bubble maximum width 82%, padding 11 by 16, radii 22, 22, 7 (bottom trailing), 22; card radius 18, padding 14 by 16, glyph 38 with radius 11; code block radius 14, text padding 12 by 14; inline code radius 6; caret 9 by 19, radius 2; list number column 24 |
| Fold row | columns 20, flexible, 12; gap 11; padding 7 by 20; icon 19; caret 12; spinner 17 with a ring of 2; meta line top 5, gap 10; kind icon 13, gap 6; warn badge padding 1 by 8, radius 9; `marqueeFade` 22 |
| Step row | `stepRowHeight` 38; side padding 20; gap 10; icon box 20 by 24, icon 16; `railX` 29.25; `railWidth` 1.5; `railGap` 2; title maximum 60%; chip gap 8 |
| Shelf | margins top 2, trailing 20, bottom 8, leading 49; radius 12; `shelfMaxHeight` 360; tab padding 6 by 13, radius 8; text padding 11 by 13; diff header padding 9, 13, 7 |
| Composer | inset 12; bottom 30; radius 28; padding 14, 10, 10, 18; round button 36; stop icon 15; voice icon 20; model pill height 36; attachment 58 high, radius 13, remove badge 20; attach menu width 236, radius 20, row padding 13 by 14 |
| Sheets | top radius 34; padding 10, 20, 40; grabber 38 by 5; section label margins 20, 4, 9; segmented control radius 13, padding 3, segment height 36, radius 10; list radius 16, row padding 14 by 16, minimum height 54 |
| Inbox | filter chip height 34, radius 17; row columns 44, flexible, auto; gap 14; row padding 15; kind tile 44, radius 13; unread dot 9; "Send a secret" height 54, radius 27; Copy pill height 36, radius 18; command card radius 16, padding 14, 12, 14, 16 |
| Voice | orb 176 in a box of 236; rings at insets 0, -34 and -70; controls 66, the end control 78; gap 26; bottom 58 |
| Threads | row columns 38, flexible, auto; gap 13; padding 13 by 16; bell 20 |
| Pairing | mark 64, radius 19; scan box 268, radius 34; corner marks 44 long, 3.5 wide; link bottom 52 |
| Connection | state tile 52, radius 16 |

- [ ] **Step 1: Write the failing test.**

```swift
func testTokensAreTheMockupValues() {
    XCTAssertEqual(Theme.Color.bg.hex, "#09090B");      XCTAssertEqual(Theme.Color.accent.hex, "#6FB4C0")
    XCTAssertEqual(Theme.Color.amber.hex, "#E8B04B");   XCTAssertEqual(Theme.Color.accentSoft.alpha, 0.13, accuracy: 0.001)
    XCTAssertEqual(Theme.Metric.stepRowHeight, 38);     XCTAssertEqual(Theme.Metric.railX, 29.25)
    XCTAssertEqual(Theme.Metric.shelfMaxHeight, 360);   XCTAssertEqual(Theme.Metric.marqueeFade, 22)
    XCTAssertEqual(Theme.Font.reply().pointSize, UIFontMetrics.default.scaledValue(for: 17))
}
func testEachIconHasAnAsset() { for icon in IconName.allCases { XCTAssertNotNil(UIImage(named: "ph-\(icon.rawValue)"), icon.rawValue) } }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchTests/ThemeTests`.** Expected: FAIL (`Theme` missing).
- [ ] **Step 3: Write `scripts/icons.txt` (one `<name> <regular|fill>` for each line) and `scripts/sync-icons.sh`.** For each line the script downloads `https://raw.githubusercontent.com/phosphor-icons/core/v2.0.8/assets/<weight>/<file>.svg`, replaces `fill="currentColor"` with `fill="#000"`, and writes an image set `ph-<file>.imageset` with `"template-rendering-intent": "template"` and `"preserves-vector-representation": true`. It stops with an error on an answer that is not 200. It also writes the MIT licence text of that repository to `App/Resources/PHOSPHOR-LICENSE`. Run it one time and commit the files; a build needs no network.
- [ ] **Step 4: Write `IconName` (one case for each line of `icons.txt`), `Theme` (each row of the three tables) and `IconImage.swift`.** `Theme.Color` gives `UIColor` and has a SwiftUI `Color` accessor. The app sets `.preferredColorScheme(.dark)` at its root.
- [ ] **Step 5: Run the test again.** Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): Theme tokens from the mockups and Phosphor icon assets"`

### Task 7: Fixtures from an isolated daemon, and the wire types

**Files:**
- Create: `apps/ios/scripts/record-fixtures.sh`, `apps/ios/scripts/fake-claude-fixture.mjs`
- Create: `apps/ios/DispatchKit/Tests/DispatchKitTests/Fixtures/` (the files below and `MANIFEST.json`)
- Create: `DispatchKit/Sources/DispatchKit/Wire/JSONValue.swift`, `ChatWire.swift`, `EventWire.swift`, `InboxWire.swift`, `ThreadWire.swift`, `VoiceWire.swift`, `UsageWire.swift`, `HostWire.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/WireTests.swift`, `Fixture.swift` (the loader)

**Interfaces:**
- Consumes: the package (Task 5); the isolated daemon of "Shared facts".
- Produces (all `public`, `Sendable`, `Equatable`, each struct with a public memberwise `init`; optional fields decode from a missing key or from `null`; an unknown key is ignored):

```swift
enum RowKind: String, Codable { case user, unii, tool, echo, work, note }
struct ChatRow: Codable, Identifiable { var i: Int; var kind: RowKind; var text: String; var size: Int; var project: String?; var ref: String?
    var media: [String]; var createdAt: Int64; var isError: Bool?; var projectName: String?; var clientId: String?; var id: Int { i } }
struct MessagesPage: Decodable { var messages: [ChatRow]; var hasMore: Bool; var hasMoreAfter: Bool }
enum TurnStatus: String, Codable { case idle, waiting, running, failed, interrupted }
struct TurnState: Codable { var status: TurnStatus; var error: String? }
struct SignedOutEntry: Codable { var provider: String; var accountId: String; var signedOut: Bool; var at: Int64 }
struct ChatState: Decodable { var turn: TurnState; var total: Int }
struct ChatSettings: Codable { var harness: String; var harnesses: [String]; var model: String?; var effort: String?; var defaultModel: String
    var accountId: String?; var fast: Bool; var fastAvailable: Bool; var fastReason: String? }
struct SearchHit: Decodable { var i: Int; var kind: RowKind; var project: String?; var createdAt: Int64; var snippet: String; var projectName: String? }
enum DeltaKind: String, Codable { case text, thinking }
enum VoiceState: String, Codable { case connecting, listening, hearing, thinking, speaking, confirming, ended }
struct VoiceCard: Decodable { var id: String; var kind: String; var title: String; var url: String?; var body: String?; var at: Int64 }
enum TerminalChange { case created(id: String), status(id: String), exit(id: String), removed(id: String), tabs(sessionId: String) }
enum ServerEvent { case message(ChatRow), delta(DeltaKind, String), turn(TurnState), settings(ChatSettings), signedOut([SignedOutEntry])
    case pluginData(id: String, key: String, deleted: Bool), voiceState(id: String, state: VoiceState, reason: String?, error: String?)
    case voiceSend(sessionId: String, item: VoiceCard), terminal(TerminalChange), usageLimits, pong, unknown(type: String)
    static func decode(_ frame: Data) -> ServerEvent }                       // never throws
enum InboxKind: String { case command, link, code, secret, steps, diff, table, doc, text, images, files, card, unknown }
struct InboxFile: Decodable { var id: String; var name: String; var size: Int; var type: String; var url: String }
struct InboxStep: Decodable { var text: String; var command: String? }
struct InboxDrop: Decodable, Identifiable { var id: String; var threadId: String?; var threadTitle: String?; var projectId: String?; var projectName: String?
    var title: String; var note: String?; var kind: InboxKind; var createdAt: String /* ISO */; var read: Bool; var files: [InboxFile]; var text: String?
    var url: String?; var commands: [String]?; var cwd: String?; var language: String?; var steps: [InboxStep]?; var secret: SecretFacts? }
struct SecretFacts: Decodable { var present: Bool; var expired: Bool }
struct InboxPage: Decodable { var drops: [InboxDrop]; var hasMore: Bool; var unread: Int }
struct InboxUnread: Decodable { var total: Int }
enum PaneState: String { case working, needs_you, queued, error, done, idle }
struct PaneThread: Decodable, Identifiable { var id: String; var project: String; var label: String; var harness: String; var state: PaneState
    var startedBy: String; var startedAt: String; var lastActivityAt: String?; var question: String?; var structured: Bool }
struct ProjectStatus: Decodable, Identifiable { var id: String; var name: String }
struct ProjectsPage: Decodable { var projects: [ProjectStatus]; var threads: [PaneThread]; var truncated: Bool }
struct VoiceProvider: Decodable { var id: String; var label: String; var kind: String /* webrtc | pipeline */; var needsKey: Bool; var keyState: String }
struct VoiceStatus: Decodable { var keySet: Bool; var settings: JSONValue; var providers: [VoiceProvider] }
struct VoiceAnswer: Decodable { var id: String; var sdp: String; var provider: String; var model: String }
struct UsageWindow: Decodable { var usedPercent: Double; var resetsAt: String? }
struct UsageProvider: Decodable { var provider: String; var accountId: String; var label: String; var asOf: String?; var windows: [String: UsageWindow] }
struct UsageSummary: Decodable { var warnPercent: Double; var providers: [UsageProvider] }
struct PublicAccount: Decodable, Identifiable { var id: String; var label: String; var isCli: Bool; var signedIn: Bool? }
struct AccountsPage: Decodable { var claude: [PublicAccount]; var codex: [PublicAccount] }
struct WhoAmI: Decodable { var kind: String; var deviceId: String? }
struct HostContext: Decodable { var capabilities: [String] }
struct UpdateState: Decodable { var currentVersion: String }
struct TailscaleState: Decodable { var hostname: String?; var online: Bool? }
```

The recorded fixture is the judge. If a field of a fixture has a different type or name than this block, the fixture wins: change the type and name the change in the commit message.

Facts about a row (verified in `packages/core/src/endless/service.ts` and `store.ts`): a `tool` row has the text `<name> <JSON input>` and `ref` is the tool-use id. An `echo` row has `ref` equal to that id, and `isError: true` when the call failed. A long text is split into rows that follow each other, and only the first has `media`. A `work` row of a thread report has the text `[<label>] report: …` and `ref` is the thread id; a notice (4.22.0) has `[<label>] notice: <text>`. A voice `user` row has `ref == "voice"`. A media name has the form `<time>-<k>-<8 hex>-<name>`.

- [ ] **Step 1: Write `fake-claude-fixture.mjs` and `record-fixtures.sh`.** The stand-in `claude` reads stream-json lines on stdin. For each `user` line it writes: thinking and text deltas, one `assistant` message with a `tool_use` (`Read`, `{"file_path":"/etc/hosts"}`), one `user` message with its `tool_result`, one `assistant` message with Markdown text (a heading, a list, a table, a code block), and one `result`. Take the line shapes from `packages/core/tests/fixtures/claude-stream.jsonl` and from `packages/core/tests/endless/fake-claude-tool.mjs`. The script writes `$D/bin/claude` (a two-line shell file that runs the stand-in with `node`), starts the isolated daemon, opens `WS /api/events` with the owner header and writes each frame to `events.jsonl`, makes a pairing code (`POST /api/access/pair-code`), signs in with it (it keeps the cookie in `$D/cookie`, mode 0600), sends one Chat message with one small PNG and a `clientId`, waits for `endless:turn` with `idle`, and then saves these answers: `messages-tail.json` (`?limit=60`), `state.json`, `settings.json`, `search.json` (`?q=hosts`), `projects.json`, `whoami.json`, `host-context.json`, `update.json` (`/api/state/update`), `tailscale.json`, `voice-status.json`, `usage-summary.json`, `accounts.json`, `inbox-unread.json`. It stops the daemon.
- [ ] **Step 2: Record the Inbox.** Run `(cd $W/packages/core && env -u DISPATCH_API -u DISPATCH_AUTH INBOX_CAPTURE=$OUT/inbox-capture.json npx vitest run tests/routes/inbox.test.ts > $OUT/inbox.txt 2>&1; echo "exit $?")`. The script copies the `/api/inbox` answer and the `plugin:data` frames of that file into `inbox.json` and `events.jsonl`.
- [ ] **Step 3: Clean and list.** The script replaces `$D` with `/fixture`, removes the cookie value and the token from each file, and fails when `grep -rl "$USER\|dispatch_access=v2\." Fixtures/` finds a file. It writes `MANIFEST.json`: for each file and for each row kind, event type and Inbox kind, the word `recorded` or `by-hand`. A kind that the run did not make (a `work` row, a `note` row, a `voice:*` frame, a `terminal:*` frame, an Inbox kind that the capture lacks) is added by hand from the type in `packages/core/src` (`endless/store.ts`, `ws/server-events.ts`, `plugins/previews/mcp/kinds.mjs`), with `by-hand` and the source file in the manifest.
- [ ] **Step 4: Write the failing tests.**

```swift
@Test func eachRowKindDecodes() throws {
    let page = try Fixture.decode(MessagesPage.self, "messages-tail.json")
    #expect(Set(page.messages.map(\.kind)) == [.user, .unii, .tool, .echo, .work, .note])
    let tool = try #require(page.messages.first { $0.kind == .tool })
    #expect(tool.text.hasPrefix("Read {"));  #expect(tool.ref != nil)
    #expect(page.messages.contains { $0.kind == .echo && $0.ref == tool.ref && $0.i > tool.i })
    #expect(page.messages.first { $0.kind == .user }?.clientId != nil)          // needs chat-client-id in the daemon
}
@Test func eachRecordedFrameHasADecoder() throws {
    for line in try Fixture.lines("events.jsonl") { if case .unknown(let t) = ServerEvent.decode(line) { Issue.record("no decoder for \(t)") } }
}
@Test func aFrameThatIsNewOrBrokenIsUnknown() {
    #expect(ServerEvent.decode(Data(#"{"type":"future:thing","x":1}"#.utf8)) == .unknown(type: "future:thing"))
    #expect(ServerEvent.decode(Data("not json".utf8)) == .unknown(type: ""))
    #expect(ServerEvent.decode(Data(#"{"type":"pong"}"#.utf8)) == .pong)
}
@Test func eachInboxKindDecodes() throws {
    let page = try Fixture.decode(InboxPage.self, "inbox.json")
    #expect(Set(page.drops.map(\.kind)).isSuperset(of: [.command, .link, .code, .secret, .steps, .diff, .table, .doc, .text, .images, .files, .card]))
    #expect(try JSONDecoder().decode(InboxDrop.self, from: Fixture.patched("inbox.json", firstDropKind: "hologram")).kind == .unknown)
}
@Test func theOtherAnswersDecode() throws {
    #expect(try Fixture.decode(WhoAmI.self, "whoami.json").kind == "owner")
    #expect(try Fixture.decode(HostContext.self, "host-context.json").capabilities.contains("inbox-v1"))
    _ = try Fixture.decode(ChatState.self, "state.json");        _ = try Fixture.decode(ChatSettings.self, "settings.json")
    _ = try Fixture.decode(ProjectsPage.self, "projects.json");  _ = try Fixture.decode(VoiceStatus.self, "voice-status.json")
    _ = try Fixture.decode(UsageSummary.self, "usage-summary.json"); _ = try Fixture.decode(AccountsPage.self, "accounts.json")
}
```

- [ ] **Step 5: Run `kit --filter WireTests`.** Expected: FAIL (types missing).
- [ ] **Step 6: Write the wire types.** `JSONValue` is an enum for a field of free form. `InboxKind` and `PaneState` decode an unknown text to `.unknown` and `.idle`.
- [ ] **Step 7: Run `kit --filter WireTests`.** Expected: PASS. If the daemon of the worktree has no `chat-client-id` yet, the `clientId` line fails: add the field by hand to the fixture row, write `by-hand` in the manifest, and record again in Task 36.
- [ ] **Step 8: Commit.** `git commit -m "feat(ios): wire types and fixtures recorded from an isolated daemon"`

### Task 8: The address, the credential and the client

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Net/DaemonAddress.swift`, `CredentialStore.swift`, `HTTPTransport.swift`, `DaemonClient.swift`, `PairingCheck.swift`, `FixtureTransport.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/AddressTests.swift`, `ClientTests.swift`

**Interfaces:**
- Consumes: `WhoAmI`, `HostContext`, `UpdateState`, `TailscaleState` (Task 7); `DispatchKit.userAgent(version:)` (Task 5).
- Produces:

```swift
public struct DaemonAddress: Sendable, Equatable, Codable {
    public let url: URL                                  // scheme, host and port; no path
    public init?(_ text: String)                         // adds "http://" when there is no scheme; nil for no host
    public var isPlainHTTP: Bool { get }
    public var isPrivateOrTailnet: Bool { get }          // 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 100.64/10, fc00::/7, fe80::/10, *.ts.net, *.local, a host with no dot
    public var isTailnet: Bool { get }                   // 100.64/10 or *.ts.net
    public var needsPlainHTTPWarning: Bool { get }       // isPlainHTTP && !isPrivateOrTailnet
    public var eventsURL: URL { get }                    // ws:// or wss:// + "/api/events"
    public var firstLabel: String { get }                // "mini" for mini.tail1a2b.ts.net
}
public struct PairingLink: Sendable, Equatable {
    public let address: DaemonAddress; public let code: String
    public init?(scanned: String)                        // "<address>/#code=XXXX-XXXX"
    public static func normalize(code: String) -> String?  // 8 characters of ABCDEFGHJKLMNPQRSTUVWXYZ23456789, upper case; else nil
}
public protocol CredentialStore: Sendable { func read() -> String?; func write(_ value: String) throws; func clear() }
public final class KeychainCredentialStore: CredentialStore { public init(service: String = "dispatch.access") }   // AfterFirstUnlockThisDeviceOnly
public final class MemoryCredentialStore: CredentialStore { public init(_ value: String? = nil) }
public protocol HTTPTransport: Sendable { func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) }
public struct URLSessionTransport: HTTPTransport { public init(configuration: URLSessionConfiguration) }       // no cookie storage, no cache
public final class FixtureTransport: HTTPTransport { public init(directory: URL) }                             // reads routes.json; 404 for a route that is not there
public enum DaemonError: Error, Equatable { case unreachable(URLError.Code), http(status: Int, error: String), badAnswer(String) }
public actor DaemonClient {
    public init(address: DaemonAddress, credentials: CredentialStore, transport: HTTPTransport, appVersion: String)
    public nonisolated func request(_ method: String, _ path: String, query: [String: String] = [:]) -> URLRequest   // Cookie, User-Agent, no Origin
    public func get<T: Decodable & Sendable>(_ path: String, query: [String: String] = [:]) async throws -> T
    public func send<T: Decodable & Sendable>(_ method: String, _ path: String, body: some Encodable & Sendable) async throws -> T
    public func call(_ method: String, _ path: String, body: Data? = nil) async throws -> (Data, HTTPURLResponse)   // throws .http for a status of 400 or more
    public func login(code: String) async throws                                                                   // keeps dispatch_access from Set-Cookie
}
public enum Capability: String, Sendable, CaseIterable { case inbox = "inbox-v1", apns = "apns-v1", notify = "notify-v1", chatClientId = "chat-client-id" }
public struct DaemonFacts: Sendable, Equatable { public var version: String; public var capabilities: Set<String>; public var deviceId: String; public var macName: String
    public var missing: [Capability] { get }; public func has(_ c: Capability) -> Bool }
public enum PairingCheck: Sendable, Equatable { case paired(DaemonFacts), mustPair, unreachable(URLError.Code) }
extension DaemonClient { public func check() async -> PairingCheck }
public let updateText = "Update Dispatch on the Mac to 4.22.0 or later"
```

`check()` calls `GET /api/whoami`, `GET /api/host-context`, `GET /api/state/update` and `GET /api/state/tailscale` together. `mustPair`: no stored credential, a `401`, or an answer with no `deviceId`; the function then clears the credential. `macName` is the `hostname` of the tailscale answer, else `address.firstLabel`. The error text of `DaemonError.http` is the `error` field of the JSON body, else the status as text.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func addressRules() {
    #expect(DaemonAddress("mini.tail1a2b.ts.net:3456")?.url.absoluteString == "http://mini.tail1a2b.ts.net:3456")
    #expect(DaemonAddress("https://d.example.com/")?.url.absoluteString == "https://d.example.com")
    #expect(DaemonAddress("http://100.101.102.103:3456")!.needsPlainHTTPWarning == false)
    #expect(DaemonAddress("http://192.168.1.20:3456")!.needsPlainHTTPWarning == false)
    #expect(DaemonAddress("http://203.0.113.9:3456")!.needsPlainHTTPWarning == true)
    #expect(DaemonAddress("https://203.0.113.9")!.needsPlainHTTPWarning == false)
    #expect(DaemonAddress("http://mini.tail1a2b.ts.net:3456")!.eventsURL.absoluteString == "ws://mini.tail1a2b.ts.net:3456/api/events")
    #expect(DaemonAddress("   ") == nil)
}
@Test func pairingLinkRules() {
    let l = PairingLink(scanned: "http://mini.tail1a2b.ts.net:3456/#code=ABCD-2345")
    #expect(l?.address.url.absoluteString == "http://mini.tail1a2b.ts.net:3456");  #expect(l?.code == "ABCD2345")
    #expect(PairingLink.normalize(code: "abcd 2345") == "ABCD2345")
    #expect(PairingLink.normalize(code: "ABCD-234") == nil);  #expect(PairingLink.normalize(code: "ABCD-2340") == nil)   // 0 is not in the alphabet
    #expect(PairingLink(scanned: "https://example.com/") == nil)
}
@Test func eachRequestHasTheCookieAndTheUserAgentAndNoOrigin() async throws {
    let t = RecordingTransport([.json(200, #"{"kind":"owner","deviceId":"dev-1"}"#)])
    let c = DaemonClient(address: A, credentials: MemoryCredentialStore("v2.dev-1.sig"), transport: t, appVersion: "1.0")
    let _: WhoAmI = try await c.get("/api/whoami")
    #expect(t.requests[0].value(forHTTPHeaderField: "Cookie") == "dispatch_access=v2.dev-1.sig")
    #expect(t.requests[0].value(forHTTPHeaderField: "User-Agent") == "Dispatch-iOS/1.0 (iPhone)")
    #expect(t.requests[0].value(forHTTPHeaderField: "Origin") == nil)
}
@Test func loginKeepsTheCookieAndNamesTheErrors() async throws {
    let store = MemoryCredentialStore()
    let ok = RecordingTransport([.json(200, #"{"ok":true}"#, headers: ["Set-Cookie": "dispatch_access=v2.dev-9.abc; Path=/; Max-Age=34560000; HttpOnly; SameSite=Lax"])])
    try await DaemonClient(address: A, credentials: store, transport: ok, appVersion: "1.0").login(code: "ABCD2345")
    #expect(store.read() == "v2.dev-9.abc")
    let bad = RecordingTransport([.json(401, #"{"error":"bad_code"}"#)])
    await #expect(throws: DaemonError.http(status: 401, error: "bad_code")) { try await DaemonClient(address: A, credentials: store, transport: bad, appVersion: "1.0").login(code: "ZZZZ2222") }
}
@Test func whoamiWithNoDeviceIdMeansPairAgain() async {
    let store = MemoryCredentialStore("v2.dev-1.sig")
    let c = client(store, answers: ["/api/whoami": #"{"kind":"owner"}"#])            // the other three routes answer from the fixtures
    #expect(await c.check() == .mustPair);  #expect(store.read() == nil)
}
@Test func aDaemonOf4_21IsPairedWithItsMissingCapabilitiesNamed() async {
    let c = client(MemoryCredentialStore("v2.dev-1.sig"), answers: ["/api/host-context": #"{"capabilities":["inbox-v1"]}"#])
    guard case .paired(let f) = await c.check() else { Issue.record("not paired"); return }
    #expect(f.missing == [.apns, .notify, .chatClientId]);  #expect(f.deviceId == "dev-1")
}
@Test func noNetworkIsUnreachableAndKeepsTheCredential() async { /* the transport throws URLError(.timedOut): check() == .unreachable(.timedOut); store.read() != nil */ }
```

- [ ] **Step 2: Run `kit --filter AddressTests` and `kit --filter ClientTests`.** Expected: FAIL.
- [ ] **Step 3: Write the six source files.** `URLSessionTransport` sets `httpShouldSetCookies = false`, `httpCookieStorage = nil`, `urlCache = nil` and `timeoutIntervalForRequest = 15`.
- [ ] **Step 4: Run the two filters again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): daemon address, Keychain credential, client and pairing check"`

### Task 9: The events socket

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Net/ReconnectPolicy.swift`, `EventsSocket.swift`, `FixtureSocket.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/EventsSocketTests.swift`

**Interfaces:**
- Consumes: `ServerEvent.decode(_:)` (Task 7); `DaemonClient.request(_:_:query:)` and `DaemonAddress.eventsURL` (Task 8).
- Produces:

```swift
public struct ReconnectPolicy: Sendable {
    public static let connectTimeout: Duration = .seconds(8), firstDelay: Duration = .milliseconds(500), maxDelay: Duration = .seconds(5), aliveTimeout: Duration = .seconds(4)
    public init();  public mutating func nextDelay() -> Duration;  public mutating func opened()
}
public protocol SocketConnection: Sendable { func send(text: String) async throws; func receive() async throws -> Data; func cancel() }
public protocol SocketConnector: Sendable { func connect(_ request: URLRequest) async throws -> SocketConnection }
public struct URLSessionConnector: SocketConnector { public init(configuration: URLSessionConfiguration) }
public final class FixtureSocket: SocketConnector { public init(directory: URL) }          // plays events.jsonl, answers "ping"
public enum LinkState: Sendable, Equatable { case connecting, open, closed }
public actor EventsSocket {
    public init(request: @escaping @Sendable () -> URLRequest, connector: SocketConnector, sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) })
    public nonisolated let events: AsyncStream<ServerEvent>
    public nonisolated let states: AsyncStream<LinkState>
    public func start();  public func stop()
    public func reconnect()          // reports .closed, then connects at once
    public func checkAlive()         // sends "ping"; no frame in 4 s gives reconnect()
}
```

The rules are those of `packages/web/src/api/events-socket.ts` and `lib/resumeSockets.ts`. A connect that is not open after 8 s is dropped: the socket reports `.closed` and connects again at once, with no wait. After a close, the socket waits 500 ms, then two times as long after each close, to 5 s at most. An open sets the wait back to 500 ms. The app sends the text `ping` when it returns to the foreground and when the network path changes; the daemon answers `{"type":"pong"}`. Port the cases of `packages/web/src/api/events-socket.test.ts` that have no browser part.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func theWaitGoesFrom500msTo5sAndAnOpenSetsItBack() {
    var p = ReconnectPolicy()
    #expect((0..<6).map { _ in p.nextDelay() } == [.milliseconds(500), .seconds(1), .seconds(2), .seconds(4), .seconds(5), .seconds(5)])
    p.opened();  #expect(p.nextDelay() == .milliseconds(500))
}
@Test func aConnectThatIsNotOpenAfter8sIsDroppedAndTheNextStartsAtOnce() async { /* a connector that never answers the first time:
    the recorded sleeps are [8 s] before connect number 2; states == [.connecting, .closed, .connecting] */ }
@Test func aCloseWaitsBeforeTheNextConnect() async { /* connection 1 opens, then receive() throws: sleeps contain 500 ms; states end with [.open, .closed, .connecting] */ }
@Test func aPingWithNoFrameIn4sReconnects() async { /* checkAlive() on a silent connection: "ping" was sent; after the 4 s sleep a second connect happens */ }
@Test func aPongKeepsTheConnection() async { /* the fake answers {"type":"pong"}: one connect only */ }
@Test func framesBecomeEventsInOrder() async { /* frames endless:turn, endless:delta, endless:message give .turn, .delta, .message */ }
@Test func theUpgradeHasTheCookie() async { /* connector.requests[0] has Cookie "dispatch_access=…" and no Origin */ }
```

- [ ] **Step 2: Run `kit --filter EventsSocketTests`.** Expected: FAIL.
- [ ] **Step 3: Write the three files.** The tests give `sleep` a function that records the duration and returns at once.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): events socket with the web client's reconnect rules"`

### Task 10: The cache and the conversation store

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/ChatCache.swift`, `Reconcile.swift`, `ChatAPI.swift`, `ChatStore.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ChatCacheTests.swift`, `ReconcileTests.swift`, `ChatStoreTests.swift`

**Interfaces:**
- Consumes: `ChatRow`, `MessagesPage`, `ChatState`, `TurnState`, `ChatSettings`, `SearchHit`, `ProjectsPage`, `ServerEvent` (Task 7); `DaemonClient` (Task 8).
- Produces:

```swift
public final class ChatCache: Sendable {                              // the system SQLite3; tables rows(i INTEGER PRIMARY KEY, json BLOB), kv(key TEXT PRIMARY KEY, value TEXT)
    public static let keep = 2000
    public init(url: URL) throws
    public func tail(limit: Int) -> [ChatRow];  public func upsert(_ rows: [ChatRow]);  public func replaceAll(with rows: [ChatRow])
    public func value(_ key: String) -> String?;  public func set(_ key: String, _ value: String?);  public func wipe()
}
public enum Reconcile {
    public static func tail(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow]      // fetched, plus the rows of current with i > the last fetched i
    public static func refresh(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow]   // overlap: current plus the fetched rows with a larger i. No overlap: fetched
    public static func older(current: [ChatRow], fetched: [ChatRow]) -> [ChatRow]     // fetched before current, no i two times
}
public struct SendImage: Codable, Sendable, Equatable { public var media_type: String; public var data: String }
public struct SendFile: Codable, Sendable, Equatable { public var name: String; public var media_type: String; public var data: String }
public struct SendBody: Codable, Sendable, Equatable { public var text: String; public var project: String? /* encoded as null when nil */; public var images: [SendImage]; public var files: [SendFile]; public var clientId: String? /* left out when nil */ }
public enum SendAnswer: Sendable, Equatable { case accepted, duplicate }
// A field that is nil is left out. A field that is .some(nil) is sent as null (the default model, the default account).
public struct SettingsPatch: Encodable, Sendable { public var harness: String?; public var model: String??; public var effort: String??; public var accountId: String??; public var fast: Bool? }
public protocol ChatAPI: Sendable {
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage
    func state() async throws -> ChatState;  func settings() async throws -> ChatSettings;  func putSettings(_ patch: SettingsPatch) async throws
    func send(_ body: SendBody) async throws -> SendAnswer;  func retry() async throws;  func stop() async throws
    func search(_ q: String, limit: Int) async throws -> [SearchHit];  func projects() async throws -> ProjectsPage
}
extension DaemonClient: ChatAPI {}
@MainActor @Observable public final class ChatStore {
    public static let page = 60
    public private(set) var rows: [ChatRow], hasMore: Bool, atTail: Bool, focus: Int?
    public private(set) var turn: TurnState, liveText: String, liveThinking: String, settings: ChatSettings?, unavailable: String?, signedOut: [SignedOutEntry]
    public var onUserRows: (@MainActor ([ChatRow]) -> Void)?       // each user row of an event or of a loaded page (Task 26 uses it)
    public init(api: ChatAPI, cache: ChatCache)
    public func openFromCache()                    // no await: rows = cache.tail(limit: 60)
    public func loadTail() async                   // messages?limit=60, the state and the settings together; Reconcile.tail; cache.upsert
    public func loadOlder() async                  // before = rows.first.i; Reconcile.older
    public func open(at i: Int) async              // around = i; atTail = !hasMoreAfter; focus = i
    public func backToLatest() async
    public func apply(_ event: ServerEvent)
    public func resyncAfterReconnect() async       // settings, the tail (Reconcile.refresh) and the state; liveText and liveThinking become ""
}
```

Rules of `apply` (those of `applyEvent` in `packages/web/src/stores/endless.ts`): a `.message` adds its row when `atTail` and no row has that `i`, and goes to the cache. A `unii` row sets `liveText` to `""`. A `unii` row or a `tool` row sets `liveThinking` to `""`. A `.delta` adds to `liveText` or `liveThinking`. A `.turn` sets `turn`; the statuses `idle`, `failed` and `interrupted` set the two live texts to `""`. A `503` sets `unavailable` to "Chat is unavailable". A `.signedOut` event sets `signedOut`. A row of the daemon never changes, so a row with a known `i` is the same row. Port the cases of `packages/web/src/stores/endless.test.ts` that test these rules.

- [ ] **Step 1: Write the failing tests** (`rows(a...b)` makes `unii` rows with those numbers).

```swift
@Test func tailKeepsNewerBroadcastRows() { #expect(Reconcile.tail(current: rows(58...61), fetched: rows(1...60)).map(\.i) == Array(1...61)) }
@Test func refreshAddsOnOverlapAndReplacesOnAGap() {
    #expect(Reconcile.refresh(current: rows(1...60), fetched: rows(41...100)).map(\.i) == Array(1...100))
    #expect(Reconcile.refresh(current: rows(1...60), fetched: rows(200...259)).map(\.i) == Array(200...259))
}
@Test func olderHasNoRowTwoTimes() { #expect(Reconcile.older(current: rows(41...100), fetched: rows(1...45)).map(\.i) == Array(1...100)) }
@Test func theCacheGivesTheLast60InOrderAndKeeps2000() throws {
    let c = try ChatCache(url: tmp());  c.upsert(rows(1...2100))
    #expect(c.tail(limit: 60).map(\.i) == Array(2041...2100));  #expect(c.tail(limit: 5000).count == 2000)
    c.wipe();  #expect(c.tail(limit: 60).isEmpty)
}
@Test @MainActor func openFromCacheNeedsNoNetwork() throws { let s = store(cached: rows(1...80), api: NeverAPI());  s.openFromCache();  #expect(s.rows.map(\.i) == Array(21...80)) }
@Test @MainActor func aReplyRowReplacesTheLiveText() {
    let s = store();  s.apply(.turn(.init(status: .running, error: nil)));  s.apply(.delta(.thinking, "hm"));  s.apply(.delta(.text, "Hel"));  s.apply(.delta(.text, "lo"))
    #expect(s.liveText == "Hello");  #expect(s.liveThinking == "hm")
    s.apply(.message(row(7, .unii, "Hello")));  #expect(s.liveText == "");  #expect(s.liveThinking == "");  #expect(s.rows.last?.i == 7)
    s.apply(.message(row(7, .unii, "Hello")));  #expect(s.rows.filter { $0.i == 7 }.count == 1)
}
@Test @MainActor func aTurnThatEndsClearsTheLiveText() { for st in [TurnStatus.idle, .failed, .interrupted] { let s = store();  s.apply(.delta(.text, "x"));  s.apply(.turn(.init(status: st, error: nil)));  #expect(s.liveText == "") } }
@Test @MainActor func resyncDropsLiveTextAndTakesTheTail() async {
    let api = FakeAPI(tail: rows(1...63), turn: .init(status: .idle, error: nil))
    let s = store(api: api, rows: rows(1...60));  s.apply(.delta(.text, "half a rep"))
    await s.resyncAfterReconnect()
    #expect(s.liveText == "");  #expect(s.rows.map(\.i) == Array(1...63));  #expect(s.turn.status == .idle)
}
@Test @MainActor func aMessageWhileTheOwnerReadsOldRowsIsNotAdded() async { /* open(at: 10) with hasMoreAfter true: atTail == false; .message(row 99) leaves rows as they are */ }
```

- [ ] **Step 2: Run `kit --filter ReconcileTests`, `ChatCacheTests`, `ChatStoreTests`.** Expected: FAIL.
- [ ] **Step 3: Write the four files.** `putSettings` reads no body; the store calls `settings()` after it. A `.settings` event that arrives while a `putSettings` is in flight must not put the old value back: count the puts as `stores/endless.ts` does.
- [ ] **Step 4: Run the three filters.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): SQLite cache and the conversation store with reconcile by row number"`

### Task 11: The app model, pairing and the first start (screen 9)

**Files:**
- Create: `apps/ios/App/AppModel.swift`, `App/Pairing/PairingView.swift`, `App/Pairing/ScannerView.swift`, `App/Pairing/TypedAddressForm.swift`, `App/Chat/ChatScreen.swift` (the frame only)
- Modify: `apps/ios/App/DispatchApp.swift`
- Create: `apps/ios/Fixtures/Scenes/pairing/`, `Scenes/revoked/`, `Scenes/chat/` (each with `routes.json` and `events.jsonl`, made from the fixtures of Task 7)
- Test: `apps/ios/AppTests/AppModelTests.swift`, `apps/ios/AppUITests/PairingUITests.swift`

**Interfaces:**
- Consumes: `DaemonAddress`, `PairingLink`, `DaemonClient`, `PairingCheck`, `DaemonFacts`, `KeychainCredentialStore`, `FixtureTransport` (Task 8); `EventsSocket`, `FixtureSocket`, `URLSessionConnector` (Task 9); `ChatStore`, `ChatCache` (Task 10); `Theme`, `IconView` (Task 6).
- Produces:

```swift
@MainActor @Observable final class AppModel {
    enum Phase: Equatable { case pairing(address: String?), ready }
    private(set) var phase: Phase;  private(set) var facts: DaemonFacts?;  private(set) var link: LinkState
    let chat: ChatStore
    var client: DaemonClient? { get }
    init(environment: AppEnvironment)                         // AppEnvironment.live or .scene(URL), from the launch arguments
    func start() async                                        // chat.openFromCache() first, then check(), then the socket
    func pair(address: DaemonAddress, code: String) async throws
    func disconnect() async                                   // clears the credential and the cache; phase = .pairing(address: kept)
    func sceneBecameActive() async                            // socket.checkAlive(), then check()
}
```

Rules: the address is kept in `UserDefaults` (key `daemon.address`). `start()` draws the cache before any network answer. `.mustPair` calls `chat` to clear, wipes the cache, and sets `.pairing(address: kept)`. `.unreachable` keeps `.ready` and the cached rows; Task 12 shows the reason. After each socket `.open` that is not the first, the model calls `chat.resyncAfterReconnect()` and `check()`.

Screen 9 (`mockups/ios-chat/screen-09.png`): the mark (64, radius 19, gradient `markTop` to `markBottom`, icon `trayFill` in `accentInk`), the title "Connect to your Mac" (`pairTitle`), the text "Scan the code that Dispatch shows on your Mac." (`sec`), the scan box (268, radius 34, four corner marks in `accent`), the hint "Settings › Devices › Add a device" (`pairHint`, the last part in `text`), and the link "Type the address" (`link`, `accent`, 52 from the bottom). The scanner is `DataScannerViewController` for QR codes. With no camera permission the box shows the icon `qrCode` in `faint`. The typed form has the fields "Address" and "Code" and the button "Connect". Texts: a wrong code, "That code is not correct, or it is too old. Make a new code on the Mac."; `too_many_tries`, "Too many tries. Wait one minute."; no route, "Cannot reach <host>."; a plain HTTP address that is not private, "This address uses plain HTTP on a public network. Other people can read the traffic."

- [ ] **Step 1: Write the failing tests.**

```swift
@MainActor func testARevokedPhoneGoesToPairingWithTheAddressKeptAndNoOldRows() async {
    let m = model(scene: "revoked", cached: rows(1...60))            // whoami answers {"kind":"owner"}
    await m.start()
    XCTAssertEqual(m.phase, .pairing(address: "http://mini.tail1a2b.ts.net:3456"));  XCTAssertTrue(m.chat.rows.isEmpty)
    XCTAssertTrue(cache.tail(limit: 60).isEmpty)
}
@MainActor func testAnUnreachableMacKeepsTheCachedRows() async { /* the transport throws .timedOut: phase == .ready, chat.rows.count == 60 */ }
func testTypeTheAddressAndTheCode() {                               // PairingUITests, scene "pairing"
    let app = launch(scene: "pairing")
    XCTAssertTrue(app.staticTexts["Connect to your Mac"].waitForExistence(timeout: 5))
    app.buttons["Type the address"].tap()
    app.textFields["Address"].typeText("mini.tail1a2b.ts.net:3456");  app.textFields["Code"].typeText("ABCD-2345");  app.buttons["Connect"].tap()
    XCTAssertTrue(app.otherElements["chat-root"].waitForExistence(timeout: 5))
}
func testAWrongCodeSaysSo() { /* code ZZZZ-2222 in the scene answers 401 bad_code: the text "That code is not correct, or it is too old. Make a new code on the Mac." is on screen */ }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchTests/AppModelTests -only-testing:DispatchUITests/PairingUITests`.** Expected: FAIL.
- [ ] **Step 3: Write `AppModel`, the three pairing views and the scenes.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `pairing` and `screen-09.png`: the mark and its gradient; the title and the text; the four corner marks; the hint line; the link at the bottom.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): app model, pairing and first start"`

### Task 12: The status line and the Connection sheet (screen 10)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Net/DaemonRoute.swift`, `ConnectionStatus.swift`
- Create: `apps/ios/App/Connection/StatusLine.swift`, `ConnectionSheet.swift`, `VPNProbe.swift`
- Modify: `apps/ios/App/AppModel.swift`, `App/Chat/ChatScreen.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ConnectionStatusTests.swift`, `apps/ios/AppUITests/ConnectionUITests.swift`

**Interfaces:**
- Consumes: `AppModel`, `LinkState`, `DaemonFacts`, `DaemonAddress`, `DaemonClient.call` (Tasks 8, 9, 11); `Theme` (Task 6).
- Produces:

```swift
public enum RouteKind: String, Sendable { case direct, tailscale }
public protocol DaemonRoute: Sendable {
    var kind: RouteKind { get }
    func configuration() async throws -> URLSessionConfiguration        // for HTTP and for the socket
    func proxy() async -> ProxyConfiguration?                           // for the web view of Task 30; nil for a direct route
}
public struct DirectRoute: DaemonRoute { public init() }
public enum UnreachableReason: Sendable, Equatable { case noNetwork, vpnOff, noAnswer, notRunning, other(String) }
public func classify(_ code: URLError.Code, address: DaemonAddress, route: RouteKind, vpnUp: Bool) -> UnreachableReason
public enum ConnectionStatus: Sendable, Equatable {
    case connected(mac: String), connecting(mac: String), reconnecting(mac: String), unreachable(mac: String, UnreachableReason)
    public var line: String { get };  public var showsOpenTailscale: Bool { get }
}
```

`classify`: `.notConnectedToInternet` gives `.noNetwork`. `.cannotConnectToHost` with a VPN up, or with an address that is not a tailnet address, gives `.notRunning`. `.timedOut`, `.cannotFindHost`, `.cannotConnectToHost` and `.networkConnectionLost` on a direct route to a tailnet address with no VPN give `.vpnOff`. Each other case of those four gives `.noAnswer`. `line`: "Mac mini"; "Connecting to Mac mini"; "Reconnecting to Mac mini"; "No network"; "Tailscale is off"; "Mac mini does not answer"; "Dispatch is not running on Mac mini". The line always has text, and never a spinner alone. `VPNProbe` (app): a VPN is up when `getifaddrs` gives an interface whose name starts with `utun` and which has an IPv4 address.

Screen 10 (`screen-10.png`): the state tile (52, radius 16, `green` at 13% with the icon `checkCircleFill`), "Connected" (`statTitle`), "<Mac> · Dispatch <version>". Section "CONNECTION": "Route" ("Direct address" or "Built-in Tailscale"), "Response" (the time of the last `GET /api/whoami`, as "38 ms"), "Tailscale app" ("Not needed" on the built-in route; else "On" or "Off" from `VPNProbe`), "Notifications" ("On" or "Off"). Section "THIS IPHONE": "Signed in as" ("iPhone app"), and "Disconnect this iPhone" in `red`. That row asks one time ("Disconnect this iPhone from <Mac>?"), calls `DELETE /api/access/devices/<deviceId>`, then `AppModel.disconnect()`. When `facts.missing` is not empty, the sheet shows `updateText` under the title in `amber`. With `.vpnOff` the sheet and the status line show the button "Open Tailscale" (it opens `tailscale://`; when that fails it opens the App Store page of Tailscale).

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func eachStateHasALineWithText() {
    #expect(ConnectionStatus.connected(mac: "Mac mini").line == "Mac mini")
    #expect(ConnectionStatus.reconnecting(mac: "Mac mini").line == "Reconnecting to Mac mini")
    #expect(ConnectionStatus.unreachable(mac: "Mac mini", .vpnOff).line == "Tailscale is off")
    #expect(ConnectionStatus.unreachable(mac: "Mac mini", .notRunning).line == "Dispatch is not running on Mac mini")
    #expect(ConnectionStatus.unreachable(mac: "Mac mini", .vpnOff).showsOpenTailscale)
}
@Test func classifyRules() {
    let ts = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, lan = DaemonAddress("http://192.168.1.20:3456")!
    #expect(classify(.timedOut, address: ts, route: .direct, vpnUp: false) == .vpnOff)
    #expect(classify(.timedOut, address: ts, route: .direct, vpnUp: true) == .noAnswer)
    #expect(classify(.timedOut, address: ts, route: .tailscale, vpnUp: false) == .noAnswer)
    #expect(classify(.cannotConnectToHost, address: lan, route: .direct, vpnUp: false) == .notRunning)
    #expect(classify(.notConnectedToInternet, address: ts, route: .direct, vpnUp: false) == .noNetwork)
}
func testTheStatusLineOpensTheSheet() {                     // ConnectionUITests, scene "chat"
    let app = launch(scene: "chat");  app.buttons["status-line"].tap()
    for t in ["Connected", "Route", "Direct address", "Response", "Tailscale app", "Notifications", "Signed in as", "iPhone app", "Disconnect this iPhone"] { XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3), t) }
}
```

- [ ] **Step 2: Run `kit --filter ConnectionStatusTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files.** `AppModel` gets `var status: ConnectionStatus` (from `link`, the last `check()` and `VPNProbe`), `var route: DaemonRoute` (`DirectRoute` now), and makes `URLSessionTransport` and `URLSessionConnector` from `route.configuration()`.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `chat`, the sheet open, and `screen-10.png`: the tile and title; the four rows of "CONNECTION"; the two rows of "THIS IPHONE"; the red row.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): status line, Connection sheet and the direct route"`

---

# Group D: the conversation (transcript, stream, tool call rows)

The tool-call rules of this group are a port. The source of truth is the web code in `packages/web/src`: `components/endless/convItems.ts`, `timeline.tsx`, `spawn.ts`, `voiceBrief.ts`; `components/tabs/chat/timeline/activityFold.tsx`, `toolLook.ts`, `toolLookViews.tsx`, `renderTimeline.tsx`; `components/common/Marquee.tsx`; `components/tabs/ToolCall.tsx`; `components/tabs/toolViews/registry.tsx`, `diff.ts`, `tableParse.ts`; `lib/toolCallsMode.ts`. Each of these has a test file beside it. A port task reads the source file and its test file, writes each case that has no DOM part as a Swift test with the same input and the same expected text, and then writes the Swift code. The tests in this plan are the minimum; they hold the values that this plan read in the web tests on 2026-12-08.

### Task 13: Conversation items and the timeline

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/ConvItems.swift`, `Timeline.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ConvItemsTests.swift`, `TimelineTests.swift`

**Interfaces:**
- Consumes: `ChatRow`, `RowKind`, `TurnState` (Task 7).
- Produces:

```swift
public struct ToolResult: Sendable, Equatable { public var text: String; public var isError: Bool }
public struct ToolCall: Sendable, Equatable, Identifiable { public var id: String /* "chat:t<i>" */; public var i: Int; public var name: String
    public var input: String /* the JSON text */; public var result: ToolResult?; public var project: String? }
public struct UserItem: Sendable, Equatable { public var i: Int; public var text: String; public var projectName: String?; public var voice: Bool
    public var images: [String]; public var files: [String]; public var clientId: String? }
public struct StartedItem: Sendable, Equatable { public enum State: Sendable { case starting, started, failed }
    public var i: Int; public var state: State; public var agentId: String?; public var label: String; public var projectId: String?; public var projectName: String?; public var task: String? }
public struct WorkItem: Sendable, Equatable { public var i: Int; public var title: String; public var body: String; public var terminalId: String?; public var notice: Bool }
public enum ConvItem: Sendable, Equatable, Identifiable { case user(UserItem), reply(i: Int, text: String, media: [String]), tool(ToolCall), recalled(i: Int)
    case started(StartedItem), work(WorkItem), note(i: Int, text: String), loneResult(i: Int, ToolResult);  public var id: String { get } /* "e<i>" */ }
public enum ConvItems {
    public static func splitTool(_ text: String) -> (name: String, input: String)
    public static func pairEchoes(_ rows: [ChatRow]) -> [Int: ChatRow]            // the i of a tool row to its echo row
    public static func build(_ rows: [ChatRow]) -> [ConvItem]
    public static func displayName(media: String) -> String;  public static func isImage(media: String) -> Bool
}
public struct Fold: Sendable, Equatable, Identifiable { public var id: String /* "fold:<id of its first call>" */; public var calls: [ToolCall]; public var isTail: Bool }
public enum TimelineNode: Sendable, Equatable, Identifiable { case day(String), item(ConvItem), fold(Fold), live(text: String, thinking: String);  public var id: String { get } }
public enum Timeline { public static func build(_ items: [ConvItem], liveText: String, liveThinking: String, calendar: Calendar, now: Date, createdAt: (Int) -> Int64?) -> [TimelineNode] }
```

Rules to port from `convItems.ts`: echoes pair by `ref`; rows with no `ref` pair by position inside a run with no gap in `i`. A call that has no result, and that has a `user` or `unii` row after it, gets the stand-in result "(no output recorded)"; the newest call with nothing after it still runs. A tool whose text matches `^mcp__memory__zoom\s` is `.recalled`. A tool whose text matches `^mcp__memory__spawn_agent\s` is `.started` (the parse is in `spawn.ts`). A `work` row whose text matches `^\[(.+?)\] (report|notice): ?` is a card with that title, and `terminalId` is its `ref`; another `work` row has the title "Thread report (continued)". Rows of one split text join into one item. A `user` row with `ref == "voice"` has `voice: true` (the parse of its text is in `voiceBrief.ts`). `displayName` removes `^\d+-\d+-[0-9a-f]{8}-`. `isImage` is `\.(png|jpe?g|gif|webp)$` with any case.

Rules of `Timeline.build`: a run of `.tool` items with nothing between them is one `.fold`. Each other item closes the run (spec 5.4.1: text, images, questions and cards never fold). The app shows one row for each call (see "Spec gaps and calls", G6). `isTail` is true for a fold that is the last node. A `.day` node comes before the first item of each day: "TODAY", "YESTERDAY", else the date as `EEE d MMM`. A `.live` node is last when one of the live texts is not empty.

- [ ] **Step 1: Write the failing tests.** Port the cases of `convItems.test.ts`, `timeline.test.tsx` (the cases with no DOM part) and `voiceBrief.test.ts`. The minimum:

```swift
@Test func splitToolTakesTheNameBeforeTheFirstSpace() {
    #expect(ConvItems.splitTool(#"Read {"file_path":"/a"}"#).name == "Read");  #expect(ConvItems.splitTool(#"Read {"file_path":"/a"}"#).input == #"{"file_path":"/a"}"#)
    #expect(ConvItems.splitTool("Bash").input == "")
}
@Test func resultsInReverseOrderPairById() { /* tools i 1 (ref a), 2 (ref b); echoes i 3 (ref b), 4 (ref a): pairEchoes == [1: row 4, 2: row 3] */ }
@Test func anOldCallWithNoResultGetsTheStandIn() { /* tool 1, unii 2: the call has result.text == "(no output recorded)", isError false */ }
@Test func theNewestCallWithNothingAfterItStillRuns() { /* user 1, tool 2: result == nil */ }
@Test func aReportAndANoticeAreCardsWithTheThreadName() {
    #expect(items([work(5, "[Fix login] report: Done. 3 files.", ref: "t1")]) == [.work(.init(i: 5, title: "Fix login", body: "Done. 3 files.", terminalId: "t1", notice: false))])
    #expect(items([work(6, "[Fix login] notice: Build is done", ref: "t1")]) == [.work(.init(i: 6, title: "Fix login", body: "Build is done", terminalId: "t1", notice: true))])
    #expect(title(of: items([work(7, "and more text", ref: "t1")])) == "Thread report (continued)")
}
@Test func mediaNames() { #expect(ConvItems.displayName(media: "1733650000000-0-a1b2c3d4-q4-plan.pdf") == "q4-plan.pdf");  #expect(ConvItems.isImage(media: "shot.PNG"));  #expect(!ConvItems.isImage(media: "q4-plan.pdf")) }
@Test func aRunOfCallsBetweenTwoTextsIsOneFold() { /* user 1, tools 2 3 4 with echoes, unii 8: nodes == [day, item(user), fold(id "fold:chat:t2", 3 calls, isTail false), item(reply)] */ }
@Test func aCardClosesTheRun() { /* tool 2, work 3, tool 4: two folds of one call each */ }
@Test func theLiveNodeIsLast() { /* liveText "Hel": the last node is .live(text: "Hel", thinking: "") */ }
```

- [ ] **Step 2: Run `kit --filter ConvItemsTests` and `kit --filter TimelineTests`.** Expected: FAIL.
- [ ] **Step 3: Write the two files.**
- [ ] **Step 4: Run the two filters.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): conversation items and timeline, ported from the web client"`

### Task 14: The words and the figures of a tool call

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Tools/StepKind.swift`, `ToolLook.swift`, `CallView.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/StepKindTests.swift`, `ToolLookTests.swift`, `CallViewTests.swift`

**Interfaces:**
- Consumes: `ToolCall`, `ToolResult` (Task 13); `IconName` (Task 6).
- Produces:

```swift
public enum StepKind: String, Sendable, CaseIterable { case read, edit, run, search, web, agent, mcp, other }
public func stepKind(_ toolName: String) -> StepKind
public func stepPhrase(_ call: ToolCall, live: Bool) -> String
public struct McpParts: Sendable, Equatable { public var server: String; public var action: String }
public func mcpParts(_ toolName: String) -> McpParts?
public func friendlyServer(_ raw: String) -> String
public struct ArgPair: Sendable, Equatable { public var key: String; public var value: String }
public func argPairs(_ input: String) -> [ArgPair]                         // 3 at most; the order query, q, property, pattern, url, path, file_path, name, id comes first
public func resultSize(_ kind: StepKind, _ text: String) -> String?
public func exitCode(_ text: String) -> Int?
public func resultFailed(_ result: ToolResult) -> Bool
public enum QuietExit: String, Sendable { case noMatch = "no match", differs = "differs" }
public func quietExit(_ call: ToolCall) -> QuietExit?
public struct DiffStat: Sendable, Equatable { public var add: Int; public var del: Int }
public func editDiffStat(toolName: String, input: String) -> DiffStat?     // from ToolCall.tsx
public enum CallState: Sendable { case running, ok, error }
public enum ChipTone: Sendable { case muted, ok, err, add, del, warn }
public struct Chip: Sendable, Equatable { public var text: String; public var tone: ChipTone }
public struct CallView: Sendable, Equatable { public var kind: StepKind; public var icon: IconName; public var server: String?; public var title: String
    public var summary: String?; public var summaryIsMono: Bool; public var chips: [Chip]; public var state: CallState; public var error: String?; public var file: String? }
public func describeCall(_ call: ToolCall) -> CallView
```

The icon of a kind (`KIND_ICON`): read `fileText`, edit `pencilSimple`, run `terminalWindow`, search `magnifyingGlass`, web `globe`, agent `robot`, mcp `plugsConnected`, other `wrench`. The icon of a known MCP server is in the table `SERVER_ICONS` of `toolLookViews.tsx`.

- [ ] **Step 1: Write the failing tests.** Port the tables of `activityFold.test.tsx` ("the words and the counts") and of `toolLook.test.tsx` ("names and summaries in words", the failed-call cases, the "no match" case). `call(name, [key: value])` makes a `ToolCall` with JSON input and no result; `.with(text, error:)` adds a result. The minimum:

```swift
@Test(arguments: [("Bash", StepKind.run), ("Shell", .run), ("bash", .run), ("run_terminal_command", .run), ("run_command", .run), ("Read", .read), ("read_file", .read),
    ("Edit", .edit), ("ApplyPatch", .edit), ("Write", .edit), ("Grep", .search), ("ToolSearch", .search), ("WebSearch", .search),
    ("mcp__dispatch__read_thread", .mcp), ("mcp:dispatch/read_thread", .mcp)])
func kindOfATool(name: String, kind: StepKind) { #expect(stepKind(name) == kind) }

@Test func aCallInPlainWords() {
    #expect(stepPhrase(call("Read", ["file_path": "/a/b/leaves.tsx"]), live: true) == "Reading leaves.tsx")
    #expect(stepPhrase(call("Bash", ["command": "npx vitest run", "description": "Run the chat tests"]), live: false) == "Run the chat tests")
    #expect(stepPhrase(call("Shell", ["command": "cd /x && git status --short"]), live: true) == "Running git status --short")
    #expect(stepPhrase(call("mcp__dispatch__read_thread", ["id": "x"]), live: false) == "dispatch: read thread")
    #expect(stepPhrase(call("mcp:dispatch/read_thread", ["id": "x"]), live: false) == "dispatch: read thread")
    #expect(stepPhrase(call("Read", [:]), live: true) == "Reading a file")
    #expect(stepPhrase(call("Bash", ["command": "python3 - <<EOF\nprint(1)\nEOF"]), live: true) == "Running python3 - <<EOF")
    #expect(stepPhrase(call("Bash", ["command": "\n  ls -la\n"]), live: true) == "Running ls -la")
    let cmd = #"NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); echo "$NOW" > /tmp/stamp && git log --oneline -5"#
    #expect(stepPhrase(call("Bash", ["command": "cd /repo && \(cmd)"]), live: false) == "Ran \(cmd)")            // the whole first line, no ellipsis
    #expect(stepPhrase(call("Grep", ["pattern": "describeCall|stepPhrase"]), live: true) == "Searching for describeCall|stepPhrase")
}
@Test func brokenInputStillGivesAPhrase() {
    #expect(stepPhrase(ToolCall(id: "chat:t1", i: 1, name: "Read", input: #"{"file_path":"/a/b/lea"#, result: nil, project: nil), live: true) == "Reading a file")
    for input in ["", "not json", "[1,2]", String(repeating: "x", count: 1_000_000)] {
        let c = ToolCall(id: "chat:t1", i: 1, name: "Bash", input: input, result: nil, project: nil)
        #expect(!stepPhrase(c, live: false).isEmpty);  #expect(!describeCall(c).title.isEmpty);  #expect(argPairs(input).count <= 3)
    }
}
@Test func namesAndSizes() {
    #expect(mcpParts("mcp:GoogleTagManager/gtm_list_tags") == McpParts(server: "Google Tag Manager", action: "List tags"))
    #expect(mcpParts("mcp__plugin-previews__preview") == McpParts(server: "Inbox", action: "Send a card"))
    #expect(friendlyServer("claude_ai_Gmail") == "Gmail")
    #expect(argPairs(#"{"property":"properties/1","dateRanges":[{"startDate":"7daysAgo","endDate":"today"}]}"#) == [ArgPair(key: "Property", value: "properties/1"), ArgPair(key: "Date ranges", value: "7daysAgo to today")])
    #expect(resultSize(.mcp, #"{"rowCount":7,"rows":[]}"#) == "7 rows");  #expect(resultSize(.mcp, #"{"threads":[1,2,3]}"#) == "3 threads")
    #expect(resultSize(.search, "a\nb") == "2 matches");  #expect(resultSize(.run, "") == "No output")
}
@Test func aFailedCall() {
    let v = describeCall(call("Bash", ["command": "pnpm test", "description": "Run the tests"]).with("Exit code 2\nFAIL x", error: true))
    #expect(v.title == "Run the tests");  #expect(v.state == .error);  #expect(v.chips.map(\.text) == ["exit 2"]);  #expect(v.error == "FAIL x")
    let w = describeCall(call("Bash", ["command": "pnpm test"]).with("Exit code 1\nFAIL a\nFAIL b", error: false))               // a Chat result has no error flag
    #expect(w.state == .error);  #expect(w.chips.map(\.text) == ["exit 1"])
    let r = describeCall(call("Read", ["file_path": "/r/missing.ts"]).with("<tool_use_error>File does not exist.</tool_use_error>", error: false))
    #expect(r.state == .error);  #expect(r.chips.map(\.text) == ["Failed"]);  #expect(r.error == "File does not exist.")
    let ok = describeCall(call("Bash", ["command": "cat log"]).with("step one\nsaw Exit code 1 in the old run\nstep three", error: false))
    #expect(ok.state == .ok);  #expect(ok.chips.map(\.text) == ["3 lines out"])
}
@Test(arguments: ["grep -rn needle src", "rg needle", "cd /repo && rg -l needle src", "find . -name x | grep y", "[ -f x ]", "test -d build"])
func aSearchWithNoMatchIsNotAFailure(cmd: String) {
    let v = describeCall(call("Bash", ["command": cmd]).with("Exit code 1", error: true))
    #expect(v.state == .ok);  #expect(v.chips == [Chip(text: "no match", tone: .muted)])
}
@Test func differsAndRealFailures() {
    #expect(describeCall(call("Bash", ["command": "diff a.txt b.txt"]).with("Exit code 1\n1c1\n< a\n---\n> b", error: true)).chips.map(\.text) == ["differs"])
    #expect(describeCall(call("Bash", ["command": "grep -rn needle missing/"]).with("Exit code 2\ngrep: missing/: No such file or directory", error: true)).state == .error)
    #expect(describeCall(call("Bash", ["command": "grep -rn needle missing/"]).with("Exit code 1\ngrep: missing/: No such file or directory", error: true)).state == .error)
    #expect(describeCall(call("Bash", ["command": "pnpm test"]).with("Exit code 1", error: true)).state == .error)
}
@Test func theEditFigure() {
    #expect(editDiffStat(toolName: "Edit", input: #"{"file_path":"/x.ts","old_string":"a","new_string":"b\nc"}"#) == DiffStat(add: 2, del: 1))
    #expect(editDiffStat(toolName: "ApplyPatch", input: #"{"patch":"..."}"#) == nil)
}
```

- [ ] **Step 2: Run `kit --filter StepKindTests`, `ToolLookTests`, `CallViewTests`.** Expected: FAIL.
- [ ] **Step 3: Write the three files** as a port. Keep each regular expression of the web code as it is. Parse the input with `JSONSerialization`; an input that does not parse is an empty object.
- [ ] **Step 4: Run the three filters.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): tool call words and figures, ported with the web client's test tables"`

### Task 15: The fold figures, the seen clock, the open state and the rows

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Tools/FoldStats.swift`, `SeenClock.swift`, `OpenState.swift`, `RowNodes.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/FoldStatsTests.swift`, `OpenStateTests.swift`, `RowNodesTests.swift`

**Interfaces:**
- Consumes: `ToolCall`, `Fold`, `TimelineNode`, `ConvItem` (Task 13); `StepKind`, `stepKind`, `stepPhrase`, `describeCall`, `DiffStat`, `editDiffStat`, `CallState` (Task 14); `IconName` (Task 6).
- Produces:

```swift
public struct FoldStats: Sendable, Equatable { public var steps: Int; public var running: Int; public var filesRead: Int; public var filesEdited: Int
    public var diff: DiffStat? /* only when each edit gives a figure */; public var errors: Int /* "no match" and "differs" are not errors */; public var live: String? }
public func foldStats(_ calls: [ToolCall]) -> FoldStats
public func fmtSecs(_ seconds: Int) -> String                                   // "48s", "1m 04s"
public func settledLine(_ s: FoldStats, seconds: Int?) -> String                // "Worked 48s · 7 steps · 2 read · 2 edited"
public func liveMeta(_ s: FoldStats, seconds: Int?) -> String                   // "34s · 6 steps"; with no time: "6 steps"
public func failedBadge(_ s: FoldStats) -> String?                              // "1 failed"; nil for 0
public func diffText(_ d: DiffStat) -> (add: String, del: String)               // ("+16", "−4"), with U+2212
public func kindStack(_ calls: [ToolCall]) -> [IconName]                        // 5 at most, one for each server or kind, in the order of first use
public struct SeenClock: Sendable { public init()
    public mutating func observe(foldID: String, steps: Int, running: Bool, now: Date)
    public func seconds(foldID: String, now: Date) -> Int? }
public enum ToolCallsMode: String, Sendable { case hidden, shown }
public struct OpenState: Sendable, Equatable { public init(mode: ToolCallsMode = .hidden)
    public private(set) var mode: ToolCallsMode
    public mutating func setMode(_ mode: ToolCallsMode)
    public mutating func toggleFold(_ fold: Fold);  public mutating func toggleStep(_ callID: String)
    public func isFoldOpen(_ fold: Fold, focus: Int?) -> Bool;  public func isStepOpen(_ callID: String) -> Bool }
public enum RailPart: Sendable { case none, below, both, above }                // the segments that a step row draws
public enum RowNode: Sendable, Equatable, Identifiable { case day(String), item(ConvItem), fold(Fold, open: Bool), step(ToolCall, foldID: String, rail: RailPart)
    case shelf(callID: String, foldID: String, railThrough: Bool), live;  public var id: String { get } }
public func rowNodes(_ nodes: [TimelineNode], open: OpenState, focus: Int?) -> [RowNode]
```

Rules (from `activityFold.tsx` and `lib/toolCallsMode.ts`):
- `settledLine` has the time only when `seconds` is 1 or more. It has "1 step" for one step. It has "N read" and "N edited" only when N is more than 0.
- The clock of a fold starts only when the app first sees the fold with 1 step that runs. It stops when the fold has no step that runs and the turn does not run. A fold that the app first sees with 2 or more steps, or that came from history, has no time.
- A fold is open when the mode is `shown`; or the owner opened it; or one of its steps is open; or it holds the search focus (`focus` is the `i` of one of its calls). A tap on an open fold closes it, and it then stays closed. A step keeps its state by the id of its call, so it stays open while new calls arrive.
- `setMode` starts a new epoch. The folds and steps that the owner opened or closed in the old epoch do not apply. In `shown`, each fold is open and each shelf is closed.
- `rowNodes`: an open fold gives its `.fold` row, then one `.step` row for each call (`rail`: `none` for a fold of one call; else `below` for the first, `both` for the middle ones, `above` for the last), and one `.shelf` row after each open step. `railThrough` is true when the step is not the last one.

- [ ] **Step 1: Write the failing tests.** Port the clock cases, the "hold open" cases and the count cases of `activityFold.test.tsx`, the cases of `lib/toolCallsMode.test.tsx`, and the text cases of `foldRowPhone.test.tsx`. The minimum:

```swift
@Test func theSpecLines() {
    let s = FoldStats(steps: 7, running: 0, filesRead: 2, filesEdited: 2, diff: DiffStat(add: 16, del: 4), errors: 1, live: nil)
    #expect(settledLine(s, seconds: 48) == "Worked 48s · 7 steps · 2 read · 2 edited")
    #expect(liveMeta(FoldStats(steps: 6, running: 1, filesRead: 0, filesEdited: 0, diff: nil, errors: 0, live: "Reading SearchSelect.tsx"), seconds: 34) == "34s · 6 steps")
    #expect(failedBadge(s) == "1 failed");  #expect(diffText(s.diff!) == ("+16", "−4"))
    #expect(settledLine(FoldStats(steps: 1, running: 0, filesRead: 1, filesEdited: 0, diff: nil, errors: 0, live: nil), seconds: 6) == "Worked 6s · 1 step · 1 read")
}
@Test func theWebTestLines() {
    #expect(fmtSecs(48) == "48s");  #expect(fmtSecs(64) == "1m 04s");  #expect(fmtSecs(143) == "2m 23s");  #expect(fmtSecs(264) == "4m 24s")
    let a = call("Read", ["file_path": "/x.ts"]).with("ok", error: false), b = call("Edit", ["file_path": "/x.ts", "old_string": "a", "new_string": "b\nc"]).with("ok", error: false)
    let s = foldStats([a, b]);  #expect(settledLine(s, seconds: nil) == "2 steps · 1 read · 1 edited");  #expect(s.diff == DiffStat(add: 2, del: 1))
    #expect(foldStats([b, call("ApplyPatch", ["patch": "..."]).with("ok", error: false)]).diff == nil)                  // a partial figure is dropped
}
@Test func aSearchWithNoMatchIsNotCounted() { #expect(foldStats([call("Bash", ["command": "rg needle"]).with("Exit code 1", error: true)]).errors == 0) }
@Test func theClockStartsOnlyWhenTheAppSawTheFirstCall() {
    var c = SeenClock(), t0 = Date(timeIntervalSince1970: 1000)
    c.observe(foldID: "f1", steps: 1, running: true, now: t0);  #expect(c.seconds(foldID: "f1", now: t0 + 34) == 34)
    c.observe(foldID: "f1", steps: 7, running: false, now: t0 + 48);  #expect(c.seconds(foldID: "f1", now: t0 + 300) == 48)     // kept when it settles
    c.observe(foldID: "f2", steps: 3, running: true, now: t0);  #expect(c.seconds(foldID: "f2", now: t0 + 10) == nil)            // not seen from its start
}
@Test func upTo5KindIcons() { /* calls Read, Grep, Edit, Bash, WebFetch, Task, Read: kindStack == [.fileText, .magnifyingGlass, .pencilSimple, .terminalWindow, .globe] */ }
@Test func openStateRules() {
    var o = OpenState();  let f = fold(calls: 3)
    #expect(!o.isFoldOpen(f, focus: nil));  o.toggleFold(f);  #expect(o.isFoldOpen(f, focus: nil))
    o.toggleStep(f.calls[1].id);  o.toggleFold(f);  #expect(!o.isFoldOpen(f, focus: nil))                 // the owner closed it: it stays closed
    #expect(OpenState().isFoldOpen(f, focus: f.calls[2].i))                                                 // it holds the search focus
    var p = OpenState();  p.toggleStep(f.calls[0].id);  #expect(p.isFoldOpen(f, focus: nil))               // an open step keeps its fold open
    p.setMode(.shown);  #expect(p.isFoldOpen(f, focus: nil));  #expect(!p.isStepOpen(f.calls[0].id))       // a new epoch: shelves closed
}
@Test func theRowsOfAnOpenFold() {
    var o = OpenState();  let f = fold(calls: 3);  o.toggleFold(f);  o.toggleStep(f.calls[0].id)
    #expect(rowNodes([.fold(f)], open: o, focus: nil) == [.fold(f, open: true), .step(f.calls[0], foldID: f.id, rail: .below), .shelf(callID: f.calls[0].id, foldID: f.id, railThrough: true),
        .step(f.calls[1], foldID: f.id, rail: .both), .step(f.calls[2], foldID: f.id, rail: .above)])
    #expect(rowNodes([.fold(fold(calls: 1))], open: OpenState(mode: .shown), focus: nil).last == .step(fold(calls: 1).calls[0], foldID: "fold:chat:t1", rail: .none))
}
```

- [ ] **Step 2: Run `kit --filter FoldStatsTests`, `OpenStateTests`, `RowNodesTests`.** Expected: FAIL.
- [ ] **Step 3: Write the four files.**
- [ ] **Step 4: Run the three filters.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): fold figures, seen clock, open state and row nodes"`

### Task 16: The Marquee rules

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Tools/Marquee.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/MarqueeTests.swift`

**Interfaces:**
- Consumes: nothing.
- Produces:

```swift
public enum MarqueeTiming { public static let fade = 22.0, slop = 8.0, pointsPerSecond = 30.0; public static let delayMs = 3000, pauseMs = 2000, resumeMs = 1000, fadeMs = 400 }
public enum DragIntent: Sendable { case pending, drag, scroll }
public func dragIntent(dx: Double, dy: Double, slop: Double = MarqueeTiming.slop) -> DragIntent
public func clampOffset(_ x: Double, hidden: Double) -> Double                       // inside -hidden ... 0
public enum MarqueePhase: Sendable, Equatable { case rest, out, end, back }
public enum MarqueeDirection: Sendable { case out, back }
public func resumeFrom(offset: Double, direction: MarqueeDirection, hidden: Double, pointsPerSecond: Double = MarqueeTiming.pointsPerSecond) -> (phase: MarqueePhase, ms: Int)
public struct MarqueeEdges: Sendable, Equatable { public var left: Bool; public var right: Bool }
public struct MarqueeMachine: Sendable {
    public init(reduceMotion: Bool)
    public private(set) var phase: MarqueePhase, offset: Double, held: Bool
    public var edges: MarqueeEdges { get }                                            // the edges that fade
    public mutating func setText(hidden: Double)                                      // a new text starts the full delay again
    public mutating func next() -> (target: Double, ms: Int, waitMs: Int)?            // the next move; nil when the text fits, when held, or with reduceMotion
    public mutating func hold();  public mutating func drag(to x: Double);  public mutating func release() -> Int   // release gives the wait before the line continues: 1000
}
```

Rules (from `Marquee.tsx`, with the values of spec 5.4.1): a move with `|dx|` and `|dy|` under 8 is `pending` (a tap when the finger lifts). Past that, `|dx| > |dy|` is a `drag`, else a `scroll`. The cycle is `rest` (3 s), `out` (30 pt each second), `end` (2 s), `back`, `rest`. After a release the line waits 1 s and continues from its position, in the direction it had. `resumeFrom` gives the phase with 0 ms when less than 1 pt is left. Edges: at `rest` only the right edge fades; at `end` only the left edge; in a move, the two edges; held, the edge that has more text behind it. A drag swallows the tap that follows it. With `reduceMotion` the fade stays, `next()` gives nil, and the drag works.

- [ ] **Step 1: Write the failing tests.** Port the cases of `Marquee.test.tsx` for `dragIntent`, `clampOffset` and `resumeFrom`. The minimum:

```swift
@Test func theThreeDragRules() {
    #expect(dragIntent(dx: 5, dy: 3) == .pending);  #expect(dragIntent(dx: 7.9, dy: -7.9) == .pending)      // under 8 pt: a tap
    #expect(dragIntent(dx: -9, dy: 2) == .drag);    #expect(dragIntent(dx: 3, dy: 12) == .scroll)            // a vertical move is the scroll
    #expect(dragIntent(dx: 10, dy: 10) == .scroll)
    #expect(resumeFrom(offset: -100, direction: .out, hidden: 330) == (.out, 7667))                           // it continues from where the finger left it
    #expect(resumeFrom(offset: -100, direction: .back, hidden: 330) == (.back, 3333))
    #expect(resumeFrom(offset: -329.5, direction: .out, hidden: 330) == (.end, 0));  #expect(resumeFrom(offset: -0.5, direction: .back, hidden: 330) == (.rest, 0))
}
@Test func clamp() { #expect(clampOffset(-400, hidden: 330) == -330);  #expect(clampOffset(12, hidden: 330) == 0);  #expect(clampOffset(-120, hidden: 330) == -120) }
@Test func theCycle() {
    var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 330)
    #expect(m.edges == MarqueeEdges(left: false, right: true))
    let out = m.next()!;  #expect(out.waitMs == 3000);  #expect(out.target == -330);  #expect(out.ms == 11000)
    let back = m.next()!;  #expect(back.waitMs == 2000);  #expect(back.target == 0)
}
@Test func aTextThatFitsDoesNotMove() { var m = MarqueeMachine(reduceMotion: false);  m.setText(hidden: 0);  #expect(m.next() == nil);  #expect(m.edges == MarqueeEdges(left: false, right: false)) }
@Test func reduceMotionKeepsTheFadeAndTheDrag() {
    var m = MarqueeMachine(reduceMotion: true);  m.setText(hidden: 330);  #expect(m.next() == nil);  #expect(m.edges.right)
    m.hold();  m.drag(to: -200);  #expect(m.offset == -200);  #expect(m.release() == 1000);  #expect(m.next() == nil)
}
```

- [ ] **Step 2: Run `kit --filter MarqueeTests`.** Expected: FAIL.
- [ ] **Step 3: Write `Marquee.swift`.**
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): Marquee rules with the three drag rules"`

### Task 17: The transcript and each row kind (screens 1 and 2)

**Files:**
- Create: `apps/ios/App/Chat/TranscriptView.swift`, `TranscriptController.swift`, `MarkdownRenderer.swift`, `MediaLoader.swift`
- Create: `apps/ios/App/Chat/Cells/UserBubbleCell.swift`, `ReplyCell.swift`, `CodeBlockView.swift`, `TableBlockView.swift`, `CardCell.swift`, `DayLabelCell.swift`, `MediaStripView.swift`
- Create: `apps/ios/App/Perf/FrameMeter.swift`, `App/Perf/RowMeasurer.swift` (moved from `Spikes/Scroll/`)
- Modify: `apps/ios/App/Chat/ChatScreen.swift`
- Test: `apps/ios/AppTests/MarkdownRendererTests.swift`, `apps/ios/AppUITests/TranscriptUITests.swift`

**Interfaces:**
- Consumes: `ChatStore` (Task 10); `ConvItems.build`, `Timeline.build`, `ConvItem`, `ConvItems.displayName`, `ConvItems.isImage` (Task 13); `rowNodes`, `RowNode`, `OpenState` (Task 15); `Theme`, `IconView` (Task 6); `DaemonClient.request` and `call` (Task 8); `RESULTS.md` line `Decision: layout list|measured` (Tasks 3 and 4).
- Produces:

```swift
@MainActor final class TranscriptController: UIViewController {      // one UICollectionView, UICollectionViewDiffableDataSource<Int, String>
    init(model: AppModel)
    var open: OpenState                                              // Task 19 changes it
    func render()                                                    // rows from the store; applies a snapshot; a known id is reconfigured, not made again
    var isPinnedToBottom: Bool { get }
    func keepingRowInPlace(_ id: String, _ change: () -> Void)       // the row with that id has the same screen position after the change
}
struct TranscriptView: UIViewControllerRepresentable { let model: AppModel }
enum MarkdownBlock: Equatable { case text(NSAttributedString), code(language: String?, text: String), table(headers: [String], rows: [[String]]), rule }
enum MarkdownRenderer { static func blocks(_ markdown: String) -> [MarkdownBlock] }      // swift-markdown; never throws
actor MediaLoader { init(client: DaemonClient); func file(named: String) async throws -> URL }   // GET /api/endless/media/<name> into the Caches folder
```

Decisions:
- The layout is the one of the `Decision: layout` line. The item id is `RowNode.id`. This task registers the cells for `.day` and `.item`; Tasks 18 to 21 register the others. Until then, a row of another kind uses a plain cell of height 0.
- Row kinds. `user`: the bubble at the right (the bubble tokens of Task 6), with the project name over it when the row has one (`meta`, `dim`), the icon `waveformFill` for a voice message, image tiles and file chips. `reply`: Markdown blocks at full width. `started`: the thread card of screen 2 (glyph with `treeStructure` on `accentSoft`, the label, and the state line; a tap opens the Threads sheet of Task 30 at that thread). `work`: a card with the thread name as its title, the icon `treeStructure` (a notice: `bell`), and the body as Markdown. `note` and `recalled`: one quiet line (`foldMeta`, `dim`). `loneResult`: a step row with the title "Result" (Task 20 draws it).
- Markdown: paragraphs, bold (`text` colour, semibold), italics, links (open in Safari), inline code (`inlineCode` on `raised`, radius 6), ordered and bullet lists (the number in `listNumber`, `accent`, a column of 24), headings (semibold, sizes 22, 19 and 17), block quotes, code blocks (the header has the language in `codeHeader` and "Copy" with the icon `copy`; the text scrolls sideways; keywords in `syntaxKeyword` and strings in `syntaxString` only for `bash`, `sh`, `js`, `ts`, `tsx`, `swift`, `json`), and tables (a view that scrolls sideways, header row in `sec`).
- Text is in a `UITextView` that is not editable and does not scroll, so the owner can select it. A long press on a row gives a menu with "Copy" and "Share".
- A tap on an image or a file opens Quick Look (`QLPreviewController`) on the file that `MediaLoader` gave.
- Two quiet lines can show over the composer (`foldMeta`, `amber`): "Chat is unavailable" while `store.unavailable` is not nil, and "Chat's account is signed out. Sign in on the Mac." while `store.signedOut` has an entry with `signedOut == true`.

- [ ] **Step 1: Write the failing tests.**

```swift
func testBlocks() {
    let b = MarkdownRenderer.blocks("Make a **code**.\n\n```bash\n./bin/dispatch access --link\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |")
    XCTAssertEqual(b.count, 3)
    guard case .text(let s) = b[0], case .code(let lang, let code) = b[1], case .table(let h, let rows) = b[2] else { return XCTFail() }
    XCTAssertEqual(s.string, "Make a code.");  XCTAssertEqual(lang, "bash");  XCTAssertEqual(code, "./bin/dispatch access --link");  XCTAssertEqual(h, ["a", "b"]);  XCTAssertEqual(rows, [["1", "2"]])
    let bold = s.attributes(at: 7, effectiveRange: nil)
    XCTAssertEqual((bold[.foregroundColor] as? UIColor)?.hex, "#EFEFF2")
}
func testHalfWrittenMarkdownDoesNotBreak() {                      // the live bubble gives text that is cut at any place
    for cut in ["```bash\n./bin", "| a | b |\n|--", "**bo", "1. ", "[link](http://"] { XCTAssertFalse(MarkdownRenderer.blocks(cut).isEmpty, cut) }
}
func testTheRowsOfTheChatScene() {                                // TranscriptUITests, scene "chat"
    let app = launch(scene: "chat")
    XCTAssertTrue(app.staticTexts["Notify me when it is done."].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Release note 4.22.0"].exists)                  // the thread card
    app.buttons["Copy"].firstMatch.tap();  XCTAssertEqual(UIPasteboard.general.string, "./bin/dispatch access --link mini.tail1a2b.ts.net")
}
```

- [ ] **Step 2: Run `app test -only-testing:DispatchTests/MarkdownRendererTests -only-testing:DispatchUITests/TranscriptUITests`.** Expected: FAIL.
- [ ] **Step 3: Write the files.** Extend the scene `chat` so that it has the rows of `screen-02.png`.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `chat` and `screen-01.png`, `screen-02.png`: the bubble shape (the small corner is at the bottom trailing side); the reply text at full width in `body`; the thread card; the code block with its header; the row gap.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): transcript collection view, row kinds and Markdown"`

### Task 18: The stream, the scroll rules and older rows (screen 2)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/ScrollRule.swift`
- Modify: `DispatchKit/Sources/DispatchKit/Chat/ChatStore.swift` (`public private(set) var liveRevision: Int`, one more for each delta and for each clear)
- Create: `apps/ios/App/Chat/Cells/LiveBubbleCell.swift`, `App/Chat/FrameTicker.swift`
- Modify: `apps/ios/App/Chat/TranscriptController.swift`
- Create: `apps/ios/Fixtures/Scenes/streaming/`
- Test: `DispatchKit/Tests/DispatchKitTests/ScrollRuleTests.swift`, `apps/ios/AppTests/StreamingTests.swift`

**Interfaces:**
- Consumes: `ChatStore`, `TranscriptController`, `MarkdownRenderer`, `FrameMeter` (Tasks 10 and 17).
- Produces:

```swift
public enum ScrollRule {
    public static func isAtBottom(offsetY: Double, viewHeight: Double, contentHeight: Double, slack: Double = 40) -> Bool
    public static func offsetAfterPrepend(offsetY: Double, oldContentHeight: Double, newContentHeight: Double) -> Double
    public static func shouldLoadOlder(offsetY: Double, threshold: Double = 600) -> Bool
}
extension TranscriptController { var liveLayouts: Int { get }; func scrollToLatest(animated: Bool) }
```

Rules: `FrameTicker` is one `CADisplayLink`. At each tick the controller compares `store.liveRevision` with the last one that it drew. When they differ, it sets the text of the one live cell and asks for one layout of that cell: no snapshot, no reload. So deltas draw at most one time for each frame. If the list was at the bottom before the tick, it is at the bottom after it. If the owner moved it, it does not move, and a round button (42, the icon `caretDown`) shows over the composer; a tap calls `scrollToLatest`. The live bubble is the reply text with the caret (9 by 19, `accent`) after the last character; thinking text shows over it in `sec` italics. The `unii` row replaces the live cell in the same frame (one snapshot, no animation). Near the top (`shouldLoadOlder`) the controller calls `loadOlder()` and then sets the offset with `offsetAfterPrepend`, so the rows on screen do not move.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func scrollRules() {
    #expect(ScrollRule.isAtBottom(offsetY: 1160, viewHeight: 800, contentHeight: 2000));  #expect(!ScrollRule.isAtBottom(offsetY: 1100, viewHeight: 800, contentHeight: 2000))
    #expect(ScrollRule.offsetAfterPrepend(offsetY: 120, oldContentHeight: 2000, newContentHeight: 5400) == 3520)
    #expect(ScrollRule.shouldLoadOlder(offsetY: 599));  #expect(!ScrollRule.shouldLoadOlder(offsetY: 601))
}
@MainActor func testAtMostOneLayoutForEachFrameAndTheBottomIsKept() async {       // StreamingTests: the controller is in a window
    let (c, store, meter) = controllerInWindow(rows: rows(1...60));  meter.start()
    store.apply(.turn(.init(status: .running, error: nil)))
    for n in 0..<300 { store.apply(.delta(.text, "word\(n) "));  try? await Task.sleep(for: .milliseconds(10)) }
    meter.stop()
    XCTAssertLessThanOrEqual(c.liveLayouts, meter.total);  XCTAssertGreaterThan(c.liveLayouts, 20);  XCTAssertTrue(c.isPinnedToBottom)
}
@MainActor func testTheStreamDoesNotMoveAListThatTheOwnerMoved() async { /* scroll up 500 pt; 100 deltas; the content offset is the same; the caretDown button shows */ }
@MainActor func testOlderRowsDoNotMoveTheRowsOnScreen() async { /* rows 61...120, hasMore; scroll to the top; after loadOlder the first row that was on screen has the same frame in the window */ }
@MainActor func testTheReplyRowReplacesTheLiveBubbleWithNoJump() async { /* liveText "Hello"; .message(unii "Hello"): one cell with "Hello", the content height change is under 2 pt */ }
```

- [ ] **Step 2: Run `kit --filter ScrollRuleTests` and `app test -only-testing:DispatchTests/StreamingTests`.** Expected: FAIL.
- [ ] **Step 3: Write the code and the scene `streaming`** (a turn that runs, deltas with `_afterMs`, then the `unii` row).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `streaming`, in the middle of the reply, and `screen-02.png`: the caret after the last word; the Stop place in the composer is the work of Task 26.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): live bubble at one draw for each frame, bottom pin and older rows"`

### Task 19: The fold row and the line that a finger drags (screens 12, 13, 14)

**Files:**
- Create: `apps/ios/App/Tools/FoldRowCell.swift`, `App/Tools/MarqueeView.swift`, `App/Tools/SpinnerView.swift`
- Modify: `apps/ios/App/Chat/TranscriptController.swift`
- Create: `apps/ios/Fixtures/Scenes/fold-running/`, `Scenes/fold-done/`
- Test: `apps/ios/AppTests/MarqueeViewTests.swift`, `apps/ios/AppUITests/FoldRowUITests.swift`

**Interfaces:**
- Consumes: `Fold`, `RowNode.fold` (Tasks 13, 15); `foldStats`, `settledLine`, `liveMeta`, `failedBadge`, `diffText`, `kindStack`, `SeenClock`, `OpenState` (Task 15); `MarqueeMachine`, `MarqueeTiming`, `dragIntent`, `clampOffset` (Task 16); `TranscriptController.keepingRowInPlace` (Task 17); `Theme` (Task 6).
- Produces: `final class MarqueeView: UIView { var text: String; var font: UIFont; var textColor: UIColor; var onTap: (() -> Void)?; private(set) var machine: MarqueeMachine; var maskFadeWidth: CGFloat { get } }` and the fold cell. `TranscriptController` gets `var clock: SeenClock` and `func toggleFold(_ fold: Fold)`. The fold cell is a button with the accessibility identifier `fold-row`.

Decisions:
- The cell is drawn by its own views and layers. No web view.
- While the fold runs (it is the tail fold and `turn.status == .running`, or one call has no result): `SpinnerView` (17, ring 2, `accent`), the live step (`stepPhrase(…, live: true)` of the call that runs, in `foldLine` medium, `text`), and the meta line `liveMeta` (`foldMeta`, `dim`). The meta line gets a new text each second from one timer of the controller.
- When it is done: the icon `checkCircleFill` (19, `dim`), `settledLine` (`foldLine`, `sec`), and a second line: the badge `failedBadge` (text `amber` on `warnBg`; text `red` when this is the tail fold and `turn.status == .failed`), the figure of `diffText` (`+16` in `addText`, `−4` in `red`, `chip`), and the icons of `kindStack` (13, `dim`, gap 6).
- The layout is the stacked phone layout of `foldRowPhone.test.tsx`: the line has the first row alone; the badge, the time, the figure and the kinds are in the second row.
- The caret (12, `dim`) points right, and it points down when the fold is open.
- `MarqueeView` clips its label and has a gradient mask of 22 pt at each edge that `machine.edges` names. It runs `machine.next()` with a `UIViewPropertyAnimator`. Its pan recogniser begins only when `dragIntent` gives `.drag`; with `.scroll` it fails, so the list scrolls. A touch that ends as `.pending` calls `onTap`. A drag swallows the tap. With `UIAccessibility.isReduceMotionEnabled` the machine has `reduceMotion: true`.
- A tap toggles the fold through `keepingRowInPlace(foldRow.id)`, so the row under the finger does not move.
- VoiceOver: one element, a button. Label: `Working: <live step>, <meta>` while it runs, else the settled line plus the badge text. Value: "collapsed" or "expanded".

- [ ] **Step 1: Write the failing tests.**

```swift
@MainActor func testALongLineFadesAtTheRightAndMovesAfterTheDelay() {
    let v = MarqueeView(frame: CGRect(x: 0, y: 0, width: 280, height: 22));  v.font = Theme.Font.foldLine();  v.text = "Running pnpm vitest run src/components/common/SearchSelect.test.tsx src/components"
    v.layoutIfNeeded()
    XCTAssertEqual(v.machine.edges, MarqueeEdges(left: false, right: true));  XCTAssertEqual(v.machine.phase, .rest)
    XCTAssertEqual(v.maskFadeWidth, 22)
}
@MainActor func testAShortLineHasNoFade() { /* "Reading a.ts" in 280 pt: edges are (false, false) */ }
@MainActor func testADragMovesTheLineAndAVerticalMoveDoesNotBegin() {
    /* v.beginTouch(at: .zero); v.moveTouch(dx: -120, dy: 4): machine.offset == -120 and machine.held.  A second view: moveTouch(dx: 3, dy: 40): the pan recogniser state is .failed */
}
@MainActor func testASmallMoveIsATap() { /* moveTouch(dx: 5, dy: 3); endTouch(): onTap ran one time; offset == 0 */ }
func testTheDoneFoldOfScreen14() {                                  // FoldRowUITests, scene "fold-done"
    let app = launch(scene: "fold-done");  let row = app.buttons["fold-row"].firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(row.label.contains("7 steps · 2 read · 2 edited"));  XCTAssertTrue(row.label.contains("1 failed"));  XCTAssertEqual(row.value as? String, "collapsed")
    XCTAssertTrue(app.staticTexts["+16"].exists);  XCTAssertTrue(app.staticTexts["−4"].exists)
}
func testTheRunningFoldOfScreen12() { /* scene "fold-running": the row label starts with "Working: Running pnpm vitest run" and contains "6 steps" */ }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchTests/MarqueeViewTests -only-testing:DispatchUITests/FoldRowUITests`.** Expected: FAIL.
- [ ] **Step 3: Write the views and the two scenes** (the calls of `screen-14.png`: two reads, one search, two edits with the figures +12 −3 and +4 −1, and two runs of "Run the menu tests", the first with "Exit code 1").
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check.** Scene `fold-running` with `screen-12.png`: the spinner; the live line that fades at the right; the meta line. The same scene with the launch argument `-marqueeOffset -330` (a DEBUG argument that holds the line at that offset) with `screen-13.png`: the two edges fade. Scene `fold-done` with `screen-14.png`: the quiet line; the amber badge; the figure; four kind icons.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): fold row with the Marquee line"`

### Task 20: The steps on a rail (screen 15)

**Files:**
- Create: `apps/ios/App/Tools/StepRowCell.swift`, `App/Tools/RailLayer.swift`
- Modify: `apps/ios/App/Chat/TranscriptController.swift`
- Create: `apps/ios/Fixtures/Scenes/fold-open/`, `Scenes/fold-200/`
- Test: `apps/ios/AppTests/StepRowTests.swift`, `apps/ios/AppUITests/StepRowUITests.swift`

**Interfaces:**
- Consumes: `RowNode.step`, `RailPart`, `OpenState.toggleStep`, `rowNodes` (Task 15); `describeCall`, `CallView`, `Chip`, `ChipTone`, `argPairs` (Task 14); `SeenClock`, `fmtSecs` (Task 15); `keepingRowInPlace` (Task 17); `Theme`, `IconView` (Task 6).
- Produces: the step cell, and `TranscriptController.toggleStep(_ callID: String)`.

Decisions:
- Each step is its own collection view item of height 38, so a fold of 200 steps reuses cells.
- The row: the icon of `CallView.icon` (16, `sec`) in a box of 20 by 24; the title (`stepTitle`, `body`, 60% of the row at most; an MCP call has "<server> · <action>"); the summary (`stepArgs`, `dim`, cut at its tail; for a failed call the `error` text replaces it); and the chips at the right (`chip`, gap 8). Chip colours: `muted` is `dim`, `ok` is `sec`, `add` is `addText`, `del` is `red`, `warn` is `amber`, `err` is `red`. A call that runs shows the time that the app saw (`fmtSecs`), else "running".
- The rail: `RailLayer` draws a line at x 29.25, 1.5 wide, colour `rail`, from the top of the cell to 2 pt over the icon box (`RailPart.above` and `.both`) and from 2 pt under the icon box to the bottom of the cell (`.below` and `.both`). `RailPart.none` draws no line.
- An open step row has the background `openRow`. A tap toggles the step through `keepingRowInPlace`.
- VoiceOver: one button for each row. Label: the title, the summary and the chip texts. Value: "collapsed" or "expanded".

- [ ] **Step 1: Write the failing tests.**

```swift
@MainActor func testTheRailSegments() {
    XCTAssertEqual(RailLayer.segments(for: .none, height: 38).count, 0);   XCTAssertEqual(RailLayer.segments(for: .both, height: 38).count, 2)
    XCTAssertEqual(RailLayer.segments(for: .below, height: 38), [CGRect(x: 28.5, y: 33, width: 1.5, height: 5)])      // the icon box is 24 high and centred: 7 ... 31, plus the gap of 2
    XCTAssertEqual(RailLayer.segments(for: .above, height: 38), [CGRect(x: 28.5, y: 0, width: 1.5, height: 5)])
}
func testTheStepsOfScreen15() {                                     // StepRowUITests, scene "fold-open"
    let app = launch(scene: "fold-open");  app.buttons["fold-row"].firstMatch.tap()
    for t in ["Read SearchSelect.tsx", "Read NewThreadModal.tsx", "Searched for useUsageLimits", "Edited SearchSelect.tsx", "Run the menu tests"] { XCTAssertTrue(app.buttons.containing(.staticText, identifier: t).firstMatch.waitForExistence(timeout: 3), t) }
    for chip in ["229 lines", "14 matches", "+12", "−3", "exit 1", "62 lines out"] { XCTAssertTrue(app.staticTexts[chip].exists, chip) }
}
func testATapDoesNotMoveTheRowUnderTheFinger() { /* the frame of the fold row before the tap equals its frame after it; the same for a second tap that closes */ }
func testAFoldStaysOpenWhileNewCallsArrive() { /* scene "fold-running" plays 3 more tool frames after the fold is open: the fold is open and has 3 more step rows */ }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchTests/StepRowTests -only-testing:DispatchUITests/StepRowUITests`.** Expected: FAIL.
- [ ] **Step 3: Write the cell, the layer and the scenes.** The scene `fold-200` has one fold of 200 calls (Task 35 uses it).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `fold-open`, the fold open, and `screen-15.png`: seven rows; the line between each two icons and no line over the first icon or under the last; the title, the mono summary and the chip of each row; "exit 1" in amber.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): step rows on a rail"`

### Task 21: The shelf and the four views (screens 16 and 17)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Tools/ToolViews.swift`
- Create: `apps/ios/App/Tools/ShelfCell.swift`, `App/Tools/DiffBlockView.swift`, `TodoBlockView.swift`, `WebFactsView.swift`, `QueryBlockView.swift`, `App/Tools/FileSheet.swift`
- Modify: `apps/ios/App/Chat/TranscriptController.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ToolViewsTests.swift`, `apps/ios/AppUITests/ShelfUITests.swift`

**Interfaces:**
- Consumes: `ToolCall` (Task 13); `describeCall`, `CallView.file` (Task 14); `RowNode.shelf` (Task 15); `MarkdownRenderer`, `CodeBlockView`, `TableBlockView` (Task 17); `DaemonClient.get` (Task 8); `Theme` (Task 6).
- Produces:

```swift
public enum DiffLineKind: Sendable { case add, del, ctx }
public struct DiffLine: Sendable, Equatable { public var kind: DiffLineKind; public var text: String }
public func lineDiff(old: String, new: String) -> [DiffLine]                                   // a port of toolViews/diff.ts
public struct TodoEntry: Sendable, Equatable { public enum Status: String, Sendable { case completed, in_progress, pending };  public var text: String; public var status: Status }
public struct TableData: Sendable, Equatable { public var headers: [String]; public var rows: [[String]]; public var more: Int }   // 200 rows at most; a port of tableParse.ts
public enum ShelfContent: Sendable, Equatable {
    case diff(file: String?, lines: [DiffLine])                                   // Edit, MultiEdit, Write. One tab: "Changes"
    case todo([TodoEntry])                                                        // TodoWrite. "No items." for an empty list
    case web(url: String?, query: String?, prompt: String?, output: String)       // WebFetch, WebSearch
    case query(sql: String, table: TableData?, raw: String)                       // an input with a text field query, sql or statement
    case plain(input: String, output: String?)                                    // tabs "Input" and "Output"; "Output" first
}
public func shelfContent(for call: ToolCall) -> ShelfContent                      // the order of registry.tsx: diff, todo, web, query, plain
public func clipForShelf(_ text: String, limit: Int = 200_000) -> (text: String, more: Int)
```

Decisions:
- The shelf is one collection view item under its step, with the margins and the radius of Task 6 on `raised`, with a hair line of `hair2`. Its tabs are on `surface`. A shelf that is higher than 360 pt scrolls inside itself. Mono text does not wrap; it scrolls sideways. The rail runs through the shelf when `railThrough` is true (x 29.25).
- `diff`: the header is the base name of the file (`diffHeader`, `dim`); add lines on `diffAddBg` in `diffAddText` with "+"; del lines on `diffDelBg` in `diffDelText` with "−"; context lines in `body`. A `Write` shows its content as add lines.
- `todo`: one row for each entry with the icon `checkCircleFill` (`green`), `arrowClockwise` (`accent`) or `circle` (`dim`); the label "Updated plan".
- `web`: the URL, the query and the prompt as key and value rows, then the output as Markdown.
- `query`: the statement as a code block, then the table of `TableData`, and "+N more rows" when `more` is over 0.
- `plain`: the input is the JSON with 2 spaces of indent. A text over 200,000 characters shows its first 200,000 and the line "+N more characters".
- "View file" (`accent`, with the icon `fileText`) shows when `CallView.file` is not nil and the call has a `project`. It opens `FileSheet`, which calls `GET /api/sessions/<project>/files/read?path=<file>` (the answer is `{content, path, binary?}`) and shows the text in mono. An error answer shows its `error` text.
- A long press on the shelf gives "Copy": the whole text of the tab, not the clipped text.

- [ ] **Step 1: Write the failing tests.** Port the cases of `toolViews/diff.test.ts` and `tableParse.test.ts`. The minimum:

```swift
@Test func whichViewACallGets() {
    #expect(isDiff(shelfContent(for: call("Edit", ["file_path": "/a/SearchSelect.tsx", "old_string": "a", "new_string": "b"]))))
    #expect(isDiff(shelfContent(for: call("Write", ["file_path": "/a/x.ts", "content": "one\ntwo"]))))
    #expect(shelfContent(for: call("TodoWrite", ["todos": [["content": "Port the tests", "status": "in_progress"]]])) == .todo([TodoEntry(text: "Port the tests", status: .in_progress)]))
    #expect(isWeb(shelfContent(for: call("WebSearch", ["query": "swift markdown"]))))                       // a web call wins over the query view
    #expect(isQuery(shelfContent(for: call("mcp__db__run", ["sql": "select 1"]))))
    #expect(shelfContent(for: call("Bash", ["command": "ls"]).with("a\nb", error: false)) == .plain(input: "{\n  \"command\" : \"ls\"\n}", output: "a\nb"))
}
@Test func aWriteIsAllAddLines() { /* lines == [DiffLine(kind: .add, text: "one"), DiffLine(kind: .add, text: "two")] */ }
@Test func anEditKeepsItsContextLines() { #expect(lineDiff(old: "a\nb\nc", new: "a\nB\nc") == [DiffLine(kind: .ctx, text: "a"), DiffLine(kind: .del, text: "b"), DiffLine(kind: .add, text: "B"), DiffLine(kind: .ctx, text: "c")]) }
@Test func hugeOutputIsClipped() {
    let big = String(repeating: "x", count: 1_000_000);  let c = clipForShelf(big)
    #expect(c.text.count == 200_000);  #expect(c.more == 800_000);  #expect(clipForShelf("short").more == 0)
}
@Test func aTableHasAtMost200Rows() { /* a result of 250 rows: rows.count == 200, more == 50 */ }
func testTheShelfOfScreen16And17() {                                // ShelfUITests, scene "fold-open"
    let app = launch(scene: "fold-open");  app.buttons["fold-row"].firstMatch.tap()
    app.buttons.containing(.staticText, identifier: "Run the menu tests").firstMatch.tap()
    XCTAssertTrue(app.buttons["Output"].waitForExistence(timeout: 3));  XCTAssertTrue(app.buttons["Output"].isSelected);  XCTAssertTrue(app.buttons["Input"].exists)
    app.buttons.containing(.staticText, identifier: "Edited SearchSelect.tsx").firstMatch.tap()
    XCTAssertTrue(app.staticTexts["Changes"].waitForExistence(timeout: 3));  XCTAssertTrue(app.buttons["View file"].exists)
}
```

- [ ] **Step 2: Run `kit --filter ToolViewsTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `fold-open`: the run step open with `screen-16.png` (the tabs, "Output" on; the mono text; the rail through the shelf); the edit step open with `screen-17.png` (the tab "Changes"; "View file"; the red and green lines).
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): step shelf with the diff, plan, web and query views"`

### Task 22: The Chat menu, Hidden and Shown, and search

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/SearchSnippet.swift`
- Create: `apps/ios/App/Chat/ChatMenu.swift`, `App/Chat/SearchSheet.swift`
- Modify: `apps/ios/App/Chat/ChatScreen.swift`, `App/Chat/TranscriptController.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/SearchSnippetTests.swift`, `apps/ios/AppUITests/SearchUITests.swift`

**Interfaces:**
- Consumes: `ChatAPI.search`, `ChatStore.open(at:)`, `backToLatest()`, `focus`, `atTail` (Task 10); `OpenState.setMode`, `ToolCallsMode` (Task 15); `TranscriptController.render` (Task 17).
- Produces: `public enum SearchSnippet { public static func parts(_ snippet: String) -> [(text: String, hit: Bool)] }`.

Decisions:
- The top bar of Chat has the status line at the left and three round buttons (42) at the right: the Chat menu (`dotsThree`), Threads (`treeStructure`, with the count of threads that need the owner) and the Inbox (`tray`, with the unread count on `accent`). The mockups show the last two; the menu button is this plan's call (G16). Their accessibility identifiers are `chat-menu`, `threads-button` and `inbox-button`. Tasks 27 and 30 give the last two their sheets and counts.
- The Chat menu has: "Search", "Tool calls" with the choices "Hidden" and "Shown", and "Settings" (Task 33). The choice is in `UserDefaults` (key `chat.toolCalls`, default `hidden`). A change calls `open.setMode` and `render()`.
- Search: a sheet with a search field. It calls `GET /api/endless/search?q=<text>&limit=30` 300 ms after the last key. A result row has the snippet (the parts with `hit` on `accentSoft`), the kind and the date. A tap closes the sheet and calls `chat.open(at: i)`; the list scrolls to that row and marks it for 2 s (`accentSoft`). A fold that has the row is open (`OpenState.isFoldOpen(_:focus:)`). While `atTail` is false, a pill "Back to latest" shows over the composer; a tap calls `backToLatest()`.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func snippetParts() {
    let p = SearchSnippet.parts("run the \u{2}menu\u{3} tests")
    #expect(p.map(\.text) == ["run the ", "menu", " tests"]);  #expect(p.map(\.hit) == [false, true, false])
    #expect(SearchSnippet.parts("no mark").map(\.hit) == [false]);  #expect(SearchSnippet.parts("open \u{2}only").map(\.text).joined() == "open only")
}
func testSearchJumpsAndComesBack() {                                // SearchUITests, scene "chat" (its search route answers one hit at i 3)
    let app = launch(scene: "chat");  app.buttons["chat-menu"].tap();  app.buttons["Search"].tap()
    app.searchFields.firstMatch.typeText("pair");  app.cells.firstMatch.tap()
    XCTAssertTrue(app.buttons["Back to latest"].waitForExistence(timeout: 3));  app.buttons["Back to latest"].tap()
    XCTAssertFalse(app.buttons["Back to latest"].exists)
}
func testShownOpensEachFold() { /* scene "fold-done": menu, Tool calls, Shown: 7 step rows exist and no shelf; relaunch: still Shown */ }
```

- [ ] **Step 2: Run `kit --filter SearchSnippetTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): Chat menu, tool calls Hidden and Shown, and search"`

---

# Group E: the composer, the Inbox, voice and the Threads sheet

### Task 23: The composer, the draft, the project pick and the slash commands (screen 1)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/SlashCommand.swift`
- Create: `apps/ios/App/Composer/ComposerView.swift`, `ComposerModel.swift`, `GrowingTextView.swift`, `ProjectMenu.swift`
- Modify: `apps/ios/App/Chat/ChatScreen.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/SlashCommandTests.swift`, `apps/ios/AppTests/ComposerModelTests.swift`

**Interfaces:**
- Consumes: `ChatStore` (`turn`, `settings`), `ChatCache.value`/`set`, `ChatAPI.projects`, `ChatAPI.putSettings`, `ChatAPI.stop` (Task 10); `ProjectStatus` (Task 7); `Theme`, `IconView` (Task 6).
- Produces:

```swift
public enum SlashCommand: Sendable, Equatable { case model(String?), effort(String?), stop, other(name: String) }
public func parseSlash(_ text: String) -> SlashCommand?        // ^/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$ ; nil for a text that is not a command
@MainActor @Observable final class ComposerModel {
    var text: String;  var project: ProjectStatus?;  private(set) var projects: [ProjectStatus];  private(set) var notice: String?
    enum RightButton { case voice, send, stop }
    var rightButton: RightButton { get }       // stop: the turn runs and there is nothing to send. send: there is text or an attachment. Else voice
    init(model: AppModel);  func loadProjects() async;  func saveDraft()
    func submit() async                        // a slash command runs here; a message goes to the Outbox (Task 26 adds that call)
}
```

Decisions:
- The composer has the tokens of Task 6: a glass bar (`composer` with blur 30, radius 28) 12 pt from the sides and 30 from the bottom. The text field grows from 1 line to 6 lines and then scrolls. The placeholder is "Message". Under it: the plus button (36), the model pill (Task 25), the project chip when a project is picked, and the right button (36): voice is `waveformFill` in `accent` on `accentSoft`; send is `arrowUp` in `accentInk` on `accent`; stop is `stopFill` (15) in black on `text`.
- The draft is in the cache (`ChatCache.set("draft", text)`), written 300 ms after the last key and when the app goes to the background. It is back at the next launch.
- The project pick is a row "Project" in the plus menu (Task 24). It opens a menu with "No project" and the names of `GET /api/endless/projects`. The picked project shows as a chip with an `x`. The send body has its id in `project`, else `null`.
- `/model <name>` and `/effort <level>` call `putSettings`; with no argument they open the sheet of Task 25. `/stop` calls `stop()`. An unknown command is sent as a message, as the web client does. Port the cases of `packages/web/src/components/endless/ChatSlash.test.tsx` that test the parse and the error texts.
- Dictation is the keyboard's own. The app has no microphone button for text.
- Accessibility labels (tests of later tasks use them): the text view "Message", the plus button "Attach", and the right button "Talk to Chat", "Send" or "Stop".

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func slashParse() {
    #expect(parseSlash("/model opus") == .model("opus"));  #expect(parseSlash("/model") == .model(nil));  #expect(parseSlash("/effort  high ") == .effort("high"))
    #expect(parseSlash("/stop") == .stop);  #expect(parseSlash("/deploy now") == .other(name: "deploy"))
    #expect(parseSlash("hello /stop") == nil);  #expect(parseSlash("/ stop") == nil);  #expect(parseSlash("/1x") == nil)
}
@MainActor func testTheRightButton() {
    let m = composer(turn: .idle);  XCTAssertEqual(m.rightButton, .voice);  m.text = "hi";  XCTAssertEqual(m.rightButton, .send)
    let r = composer(turn: .running);  XCTAssertEqual(r.rightButton, .stop);  r.text = "one more";  XCTAssertEqual(r.rightButton, .send)
}
@MainActor func testTheDraftComesBack() { /* text = "half a thought"; saveDraft(); a new ComposerModel on the same cache has that text */ }
@MainActor func testSlashStopCallsStopAndSendsNothing() async { /* text = "/stop"; submit(): api.stopCalls == 1, api.sendCalls == 0, text == "" */ }
```

- [ ] **Step 2: Run `kit --filter SlashCommandTests` and `app test -only-testing:DispatchTests/ComposerModelTests`.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `chat` and `screen-01.png`: the composer bar, the placeholder, the plus button, the model pill, the voice button.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): composer with draft, project pick and slash commands"`

### Task 24: Attachments (screen 3)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/AttachmentRules.swift`
- Create: `apps/ios/App/Composer/AttachMenu.swift`, `AttachmentStrip.swift`, `ImageConverter.swift`, `Pickers.swift`
- Modify: `apps/ios/App/Composer/ComposerModel.swift`, `ComposerView.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/AttachmentRulesTests.swift`, `apps/ios/AppTests/ImageConverterTests.swift`

**Interfaces:**
- Consumes: `ComposerModel` (Task 23); `SendImage`, `SendFile` (Task 10); `Theme` (Task 6).
- Produces:

```swift
public enum AttachmentRules {
    public static let imageTypes = ["image/png", "image/jpeg", "image/gif", "image/webp"]
    public static let fileTypes = ["application/pdf", "text/plain", "text/markdown", "text/csv", "application/json"]
    public static let maxImageBytes = 10 * 1024 * 1024, maxFileBytes = 20 * 1024 * 1024, maxTotalBytes = 36 * 1024 * 1024
    public enum Verdict: Sendable, Equatable { case image, file, convertToJPEG, refused(String) }
    public static func check(mediaType: String, bytes: Int) -> Verdict
    public static func mediaType(forExtension ext: String) -> String?
    public static func sizeText(_ bytes: Int) -> String                       // "1.2 MB", "640 KB"
}
struct Attachment: Identifiable, Equatable { let id: UUID; var name: String; var mediaType: String; var data: Data; var isImage: Bool }
enum ImageConverter { static func jpeg(from data: Data, maxBytes: Int) -> Data? }      // quality 0.85, then 0.7, then half the pixel size, until it fits
// ComposerModel gets: private(set) var attachments: [Attachment]; func add(data: Data, name: String, mediaType: String); func remove(_ id: UUID)
```

Rules: an image type of the list is `.image`. Another `image/*` type (HEIC, TIFF, BMP) is `.convertToJPEG`. A file type of the list is `.file`. The refusal texts: "An image can be 10 MB at most.", "A file can be 20 MB at most.", "Chat takes PDF, TXT, MD, CSV and JSON files.", and "This file is empty." for 0 bytes. The sum of all attachments of one message is 36 MB at most ("Attachments can be 36 MB in total."), because the daemon's JSON body limit is 50 MiB and base64 adds one third. The check runs when the owner adds the item, before any upload. A converted image that is still over 10 MB is refused.

Screen 3 (`screen-03.png`): the plus button opens a menu (`menu`, width 236, radius 20) with "Photos" (`image`), "Camera" (`camera`), "Files" (`folder`) and "Project" (`tagSimple`). Photos uses `PhotosPicker`, the camera uses `UIImagePickerController`, Files uses the document picker with the types of the two lists. A paste of an image or a file in the text field adds it too. The strip over the text shows an image as a tile (58 by 58, radius 13) and a file as a chip (the icon `fileText`, the name, the size in `meta`), each with a remove badge (20, `x`).

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func verdicts() {
    #expect(AttachmentRules.check(mediaType: "image/png", bytes: 1) == .image)
    #expect(AttachmentRules.check(mediaType: "image/heic", bytes: 3_000_000) == .convertToJPEG)
    #expect(AttachmentRules.check(mediaType: "image/png", bytes: 10 * 1024 * 1024 + 1) == .refused("An image can be 10 MB at most."))
    #expect(AttachmentRules.check(mediaType: "application/pdf", bytes: 20 * 1024 * 1024) == .file)
    #expect(AttachmentRules.check(mediaType: "application/pdf", bytes: 20 * 1024 * 1024 + 1) == .refused("A file can be 20 MB at most."))
    #expect(AttachmentRules.check(mediaType: "application/zip", bytes: 10) == .refused("Chat takes PDF, TXT, MD, CSV and JSON files."))
    #expect(AttachmentRules.check(mediaType: "image/png", bytes: 0) == .refused("This file is empty."))
    #expect(AttachmentRules.mediaType(forExtension: "MD") == "text/markdown");  #expect(AttachmentRules.sizeText(1_258_291) == "1.2 MB")
}
func testAHEICImageBecomesAJPEGUnderTheLimit() { /* a 4000 by 3000 HEIC made in the test: the result starts with FF D8 and has count <= 10 * 1024 * 1024 */ }
@MainActor func testTheTotalLimit() { /* two files of 19 MB: the second add sets notice == "Attachments can be 36 MB in total." and attachments.count == 1 */ }
```

- [ ] **Step 2: Run `kit --filter AttachmentRulesTests` and `app test -only-testing:DispatchTests/ImageConverterTests`.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `chat`, the menu open and two attachments added through the launch argument `-attachDemo 1`, and `screen-03.png`: the three menu rows of the mockup with their icons at the right; the image tile; the file chip with "q4-plan.pdf" and "1.2 MB"; the send button in `accent`.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): attachments from Photos, the camera, Files and the clipboard"`

### Task 25: The model and account sheet (screen 4)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/ChatModelCatalog.swift`, `UsageText.swift`
- Create: `apps/ios/App/Composer/ModelSheet.swift`, `ModelPill.swift`
- Modify: `apps/ios/App/Composer/ComposerView.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ChatModelCatalogTests.swift`, `UsageTextTests.swift`, `apps/ios/AppUITests/ModelSheetUITests.swift`

**Interfaces:**
- Consumes: `ChatSettings`, `UsageSummary`, `UsageProvider`, `AccountsPage`, `PublicAccount` (Task 7); `ChatStore.settings`, `ChatAPI.putSettings`, `SettingsPatch` (Task 10); `DaemonClient.get` (Task 8); `Theme` (Task 6).
- Produces:

```swift
public struct ModelOption: Sendable, Equatable { public var id: String?; public var label: String }
public enum ChatModelCatalog {
    public static func models(harness: String, defaultModel: String) -> [ModelOption]     // the first is ModelOption(id: nil, label: "Default (<label of defaultModel>)")
    public static func efforts(harness: String) -> [String]
    public static func label(for id: String) -> String
}
public enum UsageTone: Sendable { case normal, warn, danger }
public struct UsageText: Sendable, Equatable { public var text: String; public var tone: UsageTone }
public func accountUsage(_ provider: UsageProvider?, signedOut: Bool, warnPercent: Double, now: Date) -> UsageText?
```

Facts: no route gives the Chat model list. The list is in `packages/core/src/providers/catalog.ts` (`HARNESSES`). Claude: `fable`, `opus`, `sonnet`, `haiku` with the labels "Fable", "Opus", "Sonnet", "Haiku". Codex: `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`; take the labels from the same file. Claude efforts: `low`, `medium`, `high`, `xhigh`, `max`. Codex efforts come from `GET /api/codex/model-efforts`; when that call fails, the sheet shows `low`, `medium`, `high`. A test reads `catalog.ts` and fails when an id of the Swift list is not in it, so a change of the daemon list is seen.

Usage text (the rule of `accountUsageMeta` in the plan `2026-12-08-grok-antigravity-accounts-and-menu-usage.md`): a signed-out account gives "sign in". Else the parts are `5h N%` (the window `five_hour`) and `wk N%` (the window `seven_day`), with N rounded; a window whose `resetsAt` is in the past is dropped. When `asOf` is older than 15 minutes, a part with the age follows ("16 min ago", "2 h ago", "3 d ago"). The parts join with " · ". The tone is `danger` when a part is 95 or more, `warn` when a part is `warnPercent` or more, else `normal`. The usage of a Claude account is the provider with `provider == "claude-code"` and the same `accountId` (`cli` for the CLI login).

Screen 4 (`screen-04.png`): a sheet (`sheet`, top radius 34) with a segmented control for the harness (only when `harnesses` has more than one), the section "MODEL" (a list; the picked row has `check` in `accent`), the section "ACCOUNT" (Claude only; each row has the usage text in `usage`: `sec`, `amber` for `warn`, `red` for `danger`), the section "EFFORT" (a segmented control with the levels of the harness; the mockup shows three, and Claude has five), and the row "Fast mode" (the icon `lightningFill`, a switch; when `fastAvailable` is false the switch is off and the row shows `fastReason`). Each change calls `putSettings` at once. The model pill of the composer shows the label of the model in use and `caretDown`.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func theSwiftCatalogIsInTheDaemonCatalog() throws {
    let ts = try String(contentsOf: repoRoot(from: #filePath).appending(path: "packages/core/src/providers/catalog.ts"), encoding: .utf8)
    for h in ["claude", "codex"] { for m in ChatModelCatalog.models(harness: h, defaultModel: "opus").compactMap(\.id) { #expect(ts.contains("'\(m)'"), "\(m)") } }
    #expect(ChatModelCatalog.models(harness: "claude", defaultModel: "opus").map(\.label) == ["Default (Opus)", "Fable", "Opus", "Sonnet", "Haiku"])
    #expect(ChatModelCatalog.efforts(harness: "claude") == ["low", "medium", "high", "xhigh", "max"])
}
@Test func usageTexts() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    #expect(accountUsage(provider(five: 41, week: 59, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 41% · wk 59%", tone: .normal))
    #expect(accountUsage(provider(five: 96, week: 71, asOf: now), signedOut: false, warnPercent: 80, now: now) == UsageText(text: "5h 96% · wk 71%", tone: .danger))
    #expect(accountUsage(provider(five: 82, week: 22, asOf: now), signedOut: false, warnPercent: 80, now: now)?.tone == .warn)
    #expect(accountUsage(provider(five: 41, week: 59, asOf: now - 16 * 60), signedOut: false, warnPercent: 80, now: now)?.text == "5h 41% · wk 59% · 16 min ago")
    #expect(accountUsage(provider(five: 41, week: 59, fiveResetsAt: now - 60, asOf: now), signedOut: false, warnPercent: 80, now: now)?.text == "wk 59%")
    #expect(accountUsage(nil, signedOut: true, warnPercent: 80, now: now)?.text == "sign in");  #expect(accountUsage(nil, signedOut: false, warnPercent: 80, now: now) == nil)
}
func testAPickCallsThePut() { /* ModelSheetUITests, scene "chat": tap the pill, tap "Sonnet": the scene's request log has PUT /api/endless/settings with {"model":"sonnet"}; the pill shows "Sonnet" */ }
```

- [ ] **Step 2: Run `kit --filter ChatModelCatalogTests`, `kit --filter UsageTextTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files.** `FixtureTransport` writes each request line to `<scene>/requests.log` in a DEBUG build, for tests like the last one.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `chat`, the sheet open, and `screen-04.png`: the segmented control; the three sections; the usage text at the right of each account, one in red; the Fast mode row.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): model, account, effort and fast mode sheet with usage text"`

### Task 26: Send with a client id, Retry, Stop and haptics (screen 2)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Chat/Outbox.swift`, `HapticRule.swift`
- Modify: `apps/ios/App/AppModel.swift` (it owns the `Outbox` and sets `chat.onUserRows = outbox.confirm`)
- Create: `apps/ios/App/Chat/Cells/PendingBubbleCell.swift`, `TurnErrorCell.swift`, `App/Composer/Haptics.swift`
- Modify: `apps/ios/App/Composer/ComposerModel.swift`, `App/Chat/TranscriptController.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/OutboxTests.swift`, `HapticRuleTests.swift`, `apps/ios/AppTests/SendBudgetTests.swift`

**Interfaces:**
- Consumes: `ChatAPI.send`, `retry`, `stop`, `SendBody`, `SendAnswer`, `ChatStore.onUserRows` (Task 10); `DaemonError` (Task 8); `DaemonFacts.has(.chatClientId)` (Task 8); `Attachment` (Task 24); `ComposerModel.submit` (Task 23).
- Produces:

```swift
public struct PendingSend: Sendable, Equatable, Identifiable, Codable {
    public enum State: Sendable, Equatable, Codable { case sending, failed(String), unknownResult }
    public var clientId: String; public var body: SendBody; public var state: State; public var createdAt: Date; public var id: String { clientId } }
@MainActor @Observable public final class Outbox {
    public private(set) var pending: [PendingSend]
    public init(api: ChatAPI, folder: URL, hasClientId: @escaping () -> Bool, newId: @escaping () -> String = { UUID().uuidString })
    @discardableResult public func enqueue(_ body: SendBody) -> PendingSend      // no await: the row is in `pending` when this returns
    public func deliver(_ clientId: String) async                                // the POST; sets the state
    public func retry(_ clientId: String) async                                  // the same clientId
    public func discard(_ clientId: String)
    public func confirm(_ rows: [ChatRow])                                       // a user row with a known clientId removes that send
}
public enum Haptic: Sendable { case send, turnEnded, error }
public func haptic(from old: TurnStatus, to new: TurnStatus) -> Haptic?          // running to idle: .turnEnded. Any to failed: .error. Else nil
// app, DEBUG: the count of display frames from the call of submit() to the first layout that has a cell whose id starts with the prefix
extension TranscriptController { func framesUntilVisible(idPrefix: String) -> Int }
```

The controller adds its own items after the rows of `rowNodes`: one item for each pending send (id `pending:<clientId>`, before the live row), and one item `turn-error` after a turn that failed.

Rules:
- A `clientId` is a UUID text (36 characters of `[A-Za-z0-9-]`). `enqueue` puts it in the body when the daemon has `chat-client-id`.
- Each pending send is one file `<folder>/<clientId>.json` (in Application Support, not in a backup). It goes when the send is confirmed or discarded. At launch the files load as `.failed("Not sent")`.
- `deliver`: `202` and `200 duplicate` keep `.sending`, and the row waits for its `user` row. A `400` gives `.failed(<the error text>)`. A `503` gives `.failed("Chat is unavailable")`. A network error gives `.unknownResult`.
- The row of a send that failed, or with an unknown result, shows "Not sent" in `red`, with "Retry" and "Discard". The app never sends it again by itself.
- With `chat-client-id`, a Retry is safe: the daemon answers `duplicate` for a message that it has. With no `chat-client-id`, a Retry of `.unknownResult` asks first: "This message may be sent already. Send again?"; and `confirm` then removes the oldest pending send when a `user` row with the same text arrives.
- Stop: the stop button calls `POST /api/endless/stop`; a `409` is not an error. After a turn with the status `failed`, a row under the last message shows `turn.error` and "Retry", which calls `POST /api/endless/retry`. A turn with `interrupted` shows no such row.
- Haptics: `.send` is a light impact at the tap; `.turnEnded` is the success notification; `.error` is the error notification (also for a send that failed).

- [ ] **Step 1: Write the failing tests.**

```swift
@Test @MainActor func theRowIsThereBeforeAnyNetwork() { let o = outbox(api: NeverAPI());  let p = o.enqueue(body("hi"));  #expect(o.pending == [p]);  #expect(p.body.clientId == p.clientId);  #expect(p.clientId.wholeMatch(of: /[A-Za-z0-9_-]{1,64}/) != nil) }
@Test @MainActor func retryKeepsTheClientId() async {
    let api = FakeAPI(send: [.failure(URLError(.networkConnectionLost)), .success(.duplicate)]);  let o = outbox(api: api)
    let p = o.enqueue(body("hi"));  await o.deliver(p.clientId);  #expect(o.pending[0].state == .unknownResult)
    await o.retry(p.clientId)
    #expect(api.sent.map(\.clientId) == [p.clientId, p.clientId]);  #expect(o.pending[0].state == .sending)        // the daemon had it: no second turn
}
@Test @MainActor func lateEchoConfirmsAFailedRow() async {
    let o = outbox(api: FakeAPI(send: [.failure(URLError(.timedOut))]));  let p = o.enqueue(body("hi"));  await o.deliver(p.clientId)
    o.confirm([row(9, .user, "hi", clientId: p.clientId)]);  #expect(o.pending.isEmpty)
}
@Test @MainActor func aRefusedMessageSaysWhy() async { /* send throws .http(400, "unsupported image type: image/tiff"): state == .failed("unsupported image type: image/tiff") */ }
@Test @MainActor func aPendingSendIsBackAfterARestart() async { /* enqueue; a new Outbox on the same folder has one pending send with .failed("Not sent"); discard removes the file */ }
@Test @MainActor func withNoCapabilityTheBodyHasNoClientId() { /* hasClientId false: enqueue(body).body.clientId == nil; confirm([user row "hi"]) removes the oldest send with the text "hi" */ }
@Test func hapticRules() { #expect(haptic(from: .running, to: .idle) == .turnEnded);  #expect(haptic(from: .running, to: .failed) == .error);  #expect(haptic(from: .idle, to: .running) == nil);  #expect(haptic(from: .running, to: .interrupted) == nil) }
@MainActor func testTheRowIsOnScreenInOneFrame() async {                         // SendBudgetTests
    let (c, composer, meter) = chatInWindow();  composer.text = "hello";  meter.reset();  meter.start()
    await composer.submit();  let framesAtCell = c.framesUntilVisible(idPrefix: "pending:")
    XCTAssertLessThanOrEqual(framesAtCell, 1)
}
```

- [ ] **Step 2: Run `kit --filter OutboxTests`, `kit --filter HapticRuleTests` and `app test -only-testing:DispatchTests/SendBudgetTests`.** Expected: FAIL.
- [ ] **Step 3: Write the code.** `ComposerModel.submit` calls `enqueue` and `render()` in the same run of the main actor, clears the text and the attachments, and then awaits `deliver`.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `streaming` and `screen-02.png`: the stop button (white, a black square) while the turn runs.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): optimistic send with a client id, Retry, Stop and haptics"`

### Task 27: The Inbox list (screen 5)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Inbox/InboxStore.swift`, `InboxPreview.swift`
- Create: `apps/ios/App/Inbox/InboxScreen.swift`, `InboxRow.swift`
- Create: `apps/ios/Fixtures/Scenes/inbox/`
- Modify: `apps/ios/App/Chat/ChatScreen.swift`, `App/AppModel.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/InboxStoreTests.swift`, `InboxPreviewTests.swift`, `apps/ios/AppUITests/InboxUITests.swift`

**Interfaces:**
- Consumes: `InboxDrop`, `InboxPage`, `InboxUnread`, `InboxKind`, `ServerEvent.pluginData` (Task 7); `DaemonClient` (Task 8); `IconName`, `Theme` (Task 6); `DaemonFacts.has(.inbox)` (Task 8).
- Produces:

```swift
public protocol InboxAPI: Sendable {
    func inbox(unreadOnly: Bool, limit: Int, before: String?) async throws -> InboxPage        // GET /api/inbox?unread=1&limit=&before=<createdAt>
    func unread() async throws -> InboxUnread;  func drop(_ id: String) async throws -> InboxDrop
    func markRead(_ id: String) async throws -> InboxDrop;  func markAllRead() async throws;  func delete(_ id: String) async throws
    func secret(_ id: String) async throws -> String                                             // GET …/secret gives {value}; 410 when it is expired
}
extension DaemonClient: InboxAPI {}
@MainActor @Observable public final class InboxStore {
    public enum Filter: Sendable { case all, unread }
    public private(set) var drops: [InboxDrop], unread: Int, hasMore: Bool;  public var filter: Filter
    public init(api: InboxAPI);  public func load() async;  public func loadMore() async
    public func apply(_ event: ServerEvent) async            // plugin:data with id "previews" and key "preview:<dropId>"
    public func open(_ id: String) async;  public func markAllRead() async;  public func delete(_ id: String) async
}
public enum InboxPreview { public static func line(_ d: InboxDrop) -> String; public static func icon(_ k: InboxKind) -> IconName; public static func time(_ iso: String, now: Date, calendar: Calendar) -> String }
```

Rules: a `plugin:data` event for a drop makes the store read that drop again (`GET /api/inbox/drops/<id>`) and the unread count; with `deleted` it removes the row. `open` marks the drop as read (`POST /api/inbox/drops/<id>/read`) when it is not read. `InboxPreview.line`: a secret always gives "A secret. Open it to see it" (never its note). Else the note when there is one. Else by kind: "N commands"; the host and path of a link, joined with " › "; "N images"; "N files"; the first line of the text. `time`: today "9:38"; in the last 7 days "Mon"; else "7 Dec". Icons: command `terminal`, link `link`, code `fileText`, secret `key`, steps `listNumbers`, diff `gitDiff`, table `table`, doc `fileText`, text `textAlignLeft`, images `image`, files `files`, card `cards`, unknown `tray`.

Screen 5 (`screen-05.png`): the back link "Chat" (`caretLeft`, `accent`), a search button (it filters the loaded rows by title and note), the title "Inbox" (`bigTitle`), the chips "All" and "Unread N" (the picked chip is black text on `text`), the rows (the kind tile 44: `accentSoft` and `accent` for an unread row, `raised` and `sec` for a read row; the title; the preview line; the meta line "<project> · <thread>"; the time; the unread dot 9 in `accent`), and the button "Send a secret" (`lock`, height 54) at the bottom. A swipe to the left gives "Delete". A menu button (`dotsThree`) beside the search button has "Mark all read". The Inbox opens from the round button `tray` of Chat, which has the unread count. The button is off, with the text `updateText`, when the daemon has no `inbox-v1`.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func previewLines() {
    #expect(InboxPreview.line(drop(.secret, note: "the prod key")) == "A secret. Open it to see it")
    #expect(InboxPreview.line(drop(.command, note: "Two commands, in order", commands: ["a", "b"])) == "Two commands, in order")
    #expect(InboxPreview.line(drop(.command, commands: ["a", "b"])) == "2 commands")
    #expect(InboxPreview.line(drop(.link, url: "https://github.com/releases/v4.21.0")) == "github.com › releases › v4.21.0")
    #expect(InboxPreview.icon(.diff) == .gitDiff);  #expect(InboxPreview.icon(.unknown) == .tray)
}
@Test @MainActor func aPluginEventReadsThatDropAgain() async { /* apply(.pluginData(id: "previews", key: "preview:d1", deleted: false)): api.dropCalls == ["d1"]; the row d1 is new at the top; unread was read again */ }
@Test @MainActor func aDeletedEventRemovesTheRow() async { /* deleted: true: drops has no d1; no call to drop() */ }
@Test @MainActor func openMarksRead() async { /* open("d1") on an unread drop: api.markReadCalls == ["d1"], unread goes from 3 to 2; a second open makes no call */ }
@Test @MainActor func otherPluginEventsAreIgnored() async { /* id "analytics": no call */ }
func testTheListOfScreen5() {                                       // InboxUITests, scene "inbox"
    let app = launch(scene: "inbox");  app.buttons["inbox-button"].tap()
    for t in ["Inbox", "All", "Unread 3", "Install the app on your iPhone", "A secret. Open it to see it", "Send a secret"] { XCTAssertTrue(app.staticTexts[t].waitForExistence(timeout: 3) || app.buttons[t].exists, t) }
}
```

- [ ] **Step 2: Run `kit --filter InboxStoreTests`, `kit --filter InboxPreviewTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files and the scene `inbox`** (the six rows of the mockup).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `inbox` and `screen-05.png`: the title; the two chips; a row that is unread and a row that is read; the dot; the bottom button.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): Inbox list, live by plugin events"`

### Task 28: An Inbox item of each kind, and Send a secret (screen 6)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Inbox/SecretRequest.swift`
- Create: `apps/ios/App/Inbox/InboxDetailScreen.swift`, `App/Inbox/Kinds/CommandKindView.swift`, `LinkKindView.swift`, `CodeKindView.swift`, `SecretKindView.swift`, `StepsKindView.swift`, `DiffKindView.swift`, `TableKindView.swift`, `DocKindView.swift`, `TextKindView.swift`, `ImagesKindView.swift`, `FilesKindView.swift`, `CardKindView.swift`, `App/Inbox/CopyPill.swift`, `App/Inbox/SendSecretSheet.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/SecretRequestTests.swift`, `apps/ios/AppUITests/InboxDetailUITests.swift`

**Interfaces:**
- Consumes: `InboxStore`, `InboxAPI` (Task 27); `InboxDrop`, `InboxKind`, `ProjectsPage`, `PaneThread` (Task 7); `MarkdownRenderer`, `CodeBlockView`, `TableBlockView`, `MediaLoader` pattern (Task 17); `DiffBlockView`, `TableData` (Task 21); `DaemonClient.send`, `DaemonError` (Task 8); `Theme` (Task 6).
- Produces:

```swift
public struct SecretRequest: Encodable, Sendable, Equatable { public var name: String; public var value: String; public var sessionId: String?; public var terminalId: String?
    public static func make(name: String, value: String, projectId: String?, threadId: String?) -> Result<SecretRequest, SecretRequestError> }
public enum SecretRequestError: Error, Equatable { case nameMissing, nameTooLong, valueMissing, valueTooLarge, targetMissing;  public var text: String { get } }
public struct SecretRecord: Decodable, Sendable { public var id: String; public var name: String; public var expiresAt: String; public var state: String }
```

Facts: `POST /api/plugins/previews/secrets` takes `{name (100 characters at most), value (64 KB at most), sessionId or terminalId}` and answers `201` with a record whose `id` has 6 characters. It refuses a body with no project and no thread (`400`). The spec says "name and value"; the code needs one more field, so the sheet has a pick "For" (a project, and then a thread of it or "The whole project").

The detail screen (`screen-06.png`): the back link "Inbox", a menu (`dotsThree`: "Delete", "Share"), the from line (the kind icon, "<project> · <thread> · <time>" in `fromLine`), the title (`detailTitle`), the note (`note`), then the view of the kind:

| Kind | View |
|---|---|
| `command` | The folder (`cwd`), then one card for each command (mono, `accent`) with a Copy pill. After a tap the pill shows `check` and "Copied" on `accentSoft` for 2 s. |
| `link` | The URL in a card, "Open" (Safari) and a Copy pill. |
| `code` | A code block with its language and Copy. |
| `secret` | A locked card with "Show". A tap asks for Face ID (`LAContext`, device owner authentication), then calls `GET …/secret`. The value shows in mono with a Copy pill (the pasteboard item is local only and ends after 60 s). The value goes from the screen when the view closes or the app goes to the background. `410`, or `secret.expired`, shows "expired" and no button. |
| `steps` | A numbered list; a step with a command has its Copy pill. |
| `diff` | The text as diff lines (a line that starts with `+` or `-`) in `DiffBlockView`. |
| `table` | The text through `TableData` in `TableBlockView`. |
| `doc` | Markdown. |
| `text` | Plain text that the owner can select. |
| `images` | A grid; a tap opens Quick Look, where the owner can zoom. The files load from `url` with the cookie. |
| `files` | A list with name and size; a tap opens Quick Look; "Share" opens the share sheet. |
| `card` | The title, the note, the text and a button for the URL. |
| unknown | The title, the note, the text, and the line "This kind needs a newer app." |

Send a secret: a sheet with "Name", "Value" (a `SecureField`) and "For". "Send" posts the request. Then the sheet shows the 6-character ID in large mono with a Copy pill and the line "Give this ID to the thread." The value is never in the cache, a log or a scene. The field is empty after the sheet closes.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func secretRequestRules() {
    #expect(SecretRequest.make(name: " Stripe key ", value: "sk_x", projectId: "p1", threadId: nil) == .success(SecretRequest(name: "Stripe key", value: "sk_x", sessionId: "p1", terminalId: nil)))
    #expect(SecretRequest.make(name: "k", value: "v", projectId: "p1", threadId: "t1") == .success(SecretRequest(name: "k", value: "v", sessionId: nil, terminalId: "t1")))
    #expect(SecretRequest.make(name: "", value: "v", projectId: "p1", threadId: nil) == .failure(.nameMissing))
    #expect(SecretRequest.make(name: String(repeating: "n", count: 101), value: "v", projectId: "p1", threadId: nil) == .failure(.nameTooLong))
    #expect(SecretRequest.make(name: "k", value: String(repeating: "v", count: 64 * 1024 + 1), projectId: "p1", threadId: nil) == .failure(.valueTooLarge))
    #expect(SecretRequest.make(name: "k", value: "v", projectId: nil, threadId: nil) == .failure(.targetMissing))
}
func testCopyOnACommand() {                                         // InboxDetailUITests, scene "inbox"
    let app = launch(scene: "inbox");  app.buttons["inbox-button"].tap();  app.staticTexts["Install the app on your iPhone"].tap()
    app.buttons["Copy"].firstMatch.tap();  XCTAssertTrue(app.staticTexts["Copied"].waitForExistence(timeout: 2));  XCTAssertEqual(UIPasteboard.general.string, "./scripts/setup.sh")
}
func testEachKindOpens() { /* for each row of the scene (one for each of the 12 kinds): tap, the title is on screen, go back */ }
func testAnExpiredSecretSaysExpired() { /* the scene's secret route answers 410: "expired" is on screen and no "Show" button */ }
func testSendASecretShowsTheID() { /* fill Name and Value, pick the project, Send: the scene answers id "7KQ2MX"; that text and a Copy pill are on screen */ }
```

- [ ] **Step 2: Run `kit --filter SecretRequestTests` and the UI tests.** Expected: FAIL.
- [ ] **Step 3: Write the files.** In a scene, Face ID is skipped (the simulator has no enrolled face by default).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `inbox`, the first item open, and `screen-06.png`: the from line; the title; the folder line; the two command cards; "Copied" on the first after a tap.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): Inbox item views for each kind, and Send a secret"`

### Task 29: Voice (screen 7)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Voice/VoiceSession.swift`
- Create: `apps/ios/App/Voice/VoiceScreen.swift`, `OrbView.swift`, `WebRTCVoiceMedia.swift`, `AudioRoute.swift`
- Modify: `apps/ios/App/Composer/ComposerModel.swift`, `App/Connection/StatusLine.swift`
- Create: `apps/ios/Fixtures/Scenes/voice/`
- Test: `DispatchKit/Tests/DispatchKitTests/VoiceSessionTests.swift`, `apps/ios/AppUITests/VoiceUITests.swift`

**Interfaces:**
- Consumes: `VoiceStatus`, `VoiceProvider`, `VoiceAnswer`, `VoiceState`, `VoiceCard`, `ServerEvent.voiceState`, `.voiceSend` (Task 7); `DaemonClient` (Task 8); `RESULTS.md` line `Decision: webrtc …` and `OfferMaker` (Task 2); `Theme` (Task 6).
- Produces:

```swift
public protocol VoiceMedia: Sendable { func makeOffer() async throws -> String; func setAnswer(_ sdp: String) async throws; func setMuted(_ muted: Bool); func close() }
public protocol VoiceAPI: Sendable {
    func voiceStatus() async throws -> VoiceStatus
    func startVoice(sdp: String, project: String?) async throws -> VoiceAnswer          // POST /api/voice/session {sdp, target: {kind: "chat", project}}; 201
    func pingVoice(_ id: String) async throws;  func interruptVoice(_ id: String) async throws;  func endVoice(_ id: String) async throws
}
extension DaemonClient: VoiceAPI {}
public enum VoiceAvailability: Sendable, Equatable { case ready, needsRealtimeProvider, needsKey, off(String) }
public func voiceAvailability(_ status: VoiceStatus) -> VoiceAvailability
@MainActor @Observable public final class VoiceSession {
    public static let pingEvery: Duration = .seconds(15), pingMisses = 3, iceWait: Duration = .seconds(2)
    public private(set) var id: String?, state: VoiceState?, startedAt: Date?, cards: [VoiceCard], muted: Bool, ended: String?
    public init(api: VoiceAPI, media: VoiceMedia, sleep: @escaping @Sendable (Duration) async -> Void)
    public func start(project: String?) async;  public func apply(_ event: ServerEvent);  public func toggleMute();  public func interrupt() async;  public func end() async
}
```

Rules (the web client's `useVoiceSession.ts` and `routes/voice.ts`): the offer has one microphone track and a data channel with the name `oai-events`. The client waits 2 s at most for ICE gathering, posts the local SDP, and sets the answer. It sends a ping each 15 s; after 3 pings that fail it ends the call with the text "The connection was lost". `voice:state` with the id of the session sets `state`; `ended` ends the call and closes the media. `voice:send` adds a card. One session at a time, to Chat. `voiceAvailability`: read the name of the picked provider field in `packages/core/src/voice/types.ts` and in the fixture `voice-status.json`; a provider with `kind == "pipeline"` gives `.needsRealtimeProvider`; a provider that needs a key with no key gives `.needsKey`.

App: with `.needsRealtimeProvider` a tap on the voice button shows "Voice in the app needs a realtime provider for now. Pick OpenAI Realtime or GPT-Live in Settings > Voice on the Mac." `WebRTCVoiceMedia` uses the package of the Task 2 decision behind `VoiceMedia`. `AudioRoute` sets `AVAudioSession` to `.playAndRecord` with the mode `.voiceChat` and Bluetooth allowed; the call continues with the screen locked (the `audio` background mode of Task 5). Screen 7 (`screen-07.png`): a background with a radial gradient of `accent` at 13% over `bg`; a close button (`caretDown`) that goes back to Chat while the call continues (the status line then shows "Voice · 0:42"); the orb (176) with three rings; the state word (`voiceState`: "Connecting", "Listening", "Thinking", "Speaking", "Confirm"); under it the title of the newest card (`voiceSub`, `sec`); the meta line "CHAT · 0:42"; and three controls: mute (`microphoneSlash`), end (`phoneDisconnectFill` on `red`, 78), speaker (`speakerHigh`; a tap switches between the speaker and the default route, and a long press shows the system route picker). A tap on the orb while Chat speaks calls `interrupt()`. With Reduce Motion the rings do not move.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test @MainActor func startPostsTheOfferAndSetsTheAnswer() async {
    let media = FakeMedia(offer: "v=0 offer"), api = FakeVoiceAPI(answer: .init(id: "v1", sdp: "v=0 answer", provider: "realtime", model: "gpt-realtime"))
    let s = VoiceSession(api: api, media: media, sleep: { _ in });  await s.start(project: nil)
    #expect(api.started == ["v=0 offer"]);  #expect(media.answers == ["v=0 answer"]);  #expect(s.id == "v1")
}
@Test @MainActor func stateEventsOfAnotherSessionAreIgnored() async { /* apply(.voiceState(id: "other", state: .speaking, …)): state does not change */ }
@Test @MainActor func endedClosesTheMedia() async { /* apply(.voiceState(id: "v1", state: .ended, reason: "idle", error: nil)): media.closed, ended != nil, id == nil */ }
@Test @MainActor func threePingsThatFailEndTheCall() async { /* api.ping throws 3 times: ended == "The connection was lost"; api.pingCalls == 3; the sleeps were 15 s each */ }
@Test func aPipelineProviderNeedsARealtimeOne() { /* a status whose picked provider has kind "pipeline": .needsRealtimeProvider; kind "webrtc" with a key: .ready */ }
func testTheVoiceScreen() { /* VoiceUITests, scene "voice" (a FakeMedia in scenes): tap the voice button: "Listening" and the three controls exist; tap end: Chat is back */ }
```

- [ ] **Step 2: Run `kit --filter VoiceSessionTests` and the UI test.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `voice` and `screen-07.png`: the orb and the rings; the state word; the meta line; the three controls, the middle one red and larger.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): voice to Chat over WebRTC"`

A real call is in Task 37 (OWNER STEP).

### Task 30: The Threads sheet and the thread page (screen 8)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Threads/ThreadsStore.swift`, `ThreadGroups.swift`
- Create: `apps/ios/App/Threads/ThreadsSheet.swift`, `ThreadRow.swift`, `ThreadWebScreen.swift`
- Create: `apps/ios/Fixtures/Scenes/threads/`
- Modify: `apps/ios/App/Chat/ChatScreen.swift`, `App/AppModel.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/ThreadGroupsTests.swift`, `ThreadsStoreTests.swift`, `apps/ios/AppTests/ThreadWebTests.swift`, `apps/ios/AppUITests/ThreadsUITests.swift`

**Interfaces:**
- Consumes: `PaneThread`, `PaneState`, `ProjectsPage`, `ServerEvent.terminal` (Task 7); `ChatAPI.projects` (Task 10); `DaemonClient.get`, `call`, `DaemonAddress` (Task 8); `CredentialStore.read` (Task 8); `DaemonRoute.proxy` (Task 12); `Theme` (Task 6).
- Produces:

```swift
public struct ThreadGroup: Sendable, Equatable { public var title: String; public var threads: [PaneThread] }
public enum ThreadGroups {
    public static func build(_ threads: [PaneThread], bells: Set<String>) -> [ThreadGroup]
    public static func subline(_ t: PaneThread, now: Date) -> String
    public static func pageURL(address: DaemonAddress, sessionId: String, terminalId: String) -> URL       // <address>/p/<sessionId>/t/<terminalId>
}
@MainActor @Observable public final class ThreadsStore {
    public private(set) var groups: [ThreadGroup], bells: Set<String>, needsYou: Int
    public init(api: ThreadsAPI, sleep: @escaping @Sendable (Duration) async -> Void)
    public func load() async;  public func apply(_ event: ServerEvent)           // a terminal event asks for a reload 600 ms after the last one, 3 s at most after the first
    public func setBell(_ id: String, on: Bool) async;  public func archive(_ id: String) async
}
public protocol ThreadsAPI: Sendable { func projects() async throws -> ProjectsPage; func bell(_ id: String) async throws -> Bool /* GET /api/terminals/<id>, config.alertsEnabled */
    func setBell(_ id: String, on: Bool) async throws /* PATCH /api/terminals/<id>/alerts {enabled} */; func archive(_ id: String) async throws /* DELETE /api/terminals/<id> */ }
```

Rules: the sheet shows a thread when `startedBy == "chat"`, or when its bell is on. The store reads the bell of each listed thread (60 at most, in parallel, kept by id). Groups, in this order, and only when not empty: "Needs you" (`needs_you`), "Running" (`working`), "Queued" (`queued`), "Finished" (`done`, `idle`, `error`). `subline`: the question of a thread that needs the owner; "<harness> · 2 min" for a thread that runs (the age since `startedAt`); "Queued"; "Finished 9:12" (the time of `lastActivityAt`); "Stopped with an error" for `error`.

Screen 8 (`screen-08.png`): a sheet with the title "Threads" (`sheetTitle`); the section labels ("NEEDS YOU" in `amber`); rows with a glyph (38, radius 11: `question` in `amber` on `warnBg`; `treeStructure` in `accent` on `accentSoft`; `check` in `sec` on `raised2`), the title, the sub line (the question in `amber`), and the bell (20: `bellFill` in `accent` when on, `bell` in `faint` when off). A tap on the bell calls `setBell`. A swipe gives "Archive", which asks one time. A tap on the row opens the thread page.

The thread page is the one web view of the app. `ThreadWebScreen` has a `WKWebView` with a `WKWebsiteDataStore.nonPersistent()`. Before the load it puts one cookie in the store: name `dispatch_access`, the value of the credential, the domain of the address host, path `/`, secure for `https`. It sets `proxyConfigurations` of the data store to `[route.proxy()]` when that is not nil. It loads `ThreadGroups.pageURL`. A navigation to a different host is refused and opens in Safari. The screen has a close button and the status line.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func groupsAndFilter() {
    let ts = [thread("a", .needs_you, by: "chat", question: "Which Grok account do I sign in?"), thread("b", .working, by: "chat"), thread("c", .working, by: "user"), thread("d", .done, by: "user"), thread("e", .error, by: "chat")]
    let g = ThreadGroups.build(ts, bells: ["d"])
    #expect(g.map(\.title) == ["Needs you", "Running", "Finished"]);  #expect(g[1].threads.map(\.id) == ["b"]);  #expect(g[2].threads.map(\.id) == ["d", "e"])
    #expect(ThreadGroups.subline(ts[0], now: .now) == "Which Grok account do I sign in?");  #expect(ThreadGroups.subline(ts[4], now: .now) == "Stopped with an error")
}
@Test func thePageURL() { #expect(ThreadGroups.pageURL(address: DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, sessionId: "s1", terminalId: "t1").absoluteString == "http://mini.tail1a2b.ts.net:3456/p/s1/t1") }
@Test @MainActor func aBurstOfTerminalEventsGivesOneReload() async { /* 5 events with no sleep between: api.projectsCalls goes up by 1; the recorded sleep is 600 ms */ }
@Test @MainActor func theBellCallsThePatch() async { /* setBell("b", on: true): api.bellSets == [("b", true)]; bells has "b" */ }
@MainActor func testTheWebViewHasOneCookieForTheMacOnly() async {     // ThreadWebTests
    let s = ThreadWebScreen.makeWebView(address: A, credential: "v2.dev-1.sig", proxy: nil)
    let cookies = await s.configuration.websiteDataStore.httpCookieStore.allCookies()
    XCTAssertEqual(cookies.map(\.name), ["dispatch_access"]);  XCTAssertEqual(cookies[0].domain, "mini.tail1a2b.ts.net");  XCTAssertFalse(s.configuration.websiteDataStore.isPersistent)
}
@MainActor func testAnotherHostIsRefused() { XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "https://example.com/x")!, address: A), .openInSafari);  XCTAssertEqual(ThreadWebScreen.policy(for: URL(string: "http://mini.tail1a2b.ts.net:3456/p/s1/t1")!, address: A), .allow) }
func testTheSheetOfScreen8() { /* ThreadsUITests, scene "threads": tap the Threads button: "Threads", "NEEDS YOU", "Grok account test", "Which Grok account do I sign in?", "RUNNING", "FINISHED" exist */ }
```

- [ ] **Step 2: Run `kit --filter ThreadGroupsTests`, `kit --filter ThreadsStoreTests` and the app tests.** Expected: FAIL.
- [ ] **Step 3: Write the files and the scene `threads`** (the five rows of the mockup).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Screen check** with the scene `threads`, the sheet open, and `screen-08.png`: the three groups; the amber question; the bell on and off; the three glyph kinds.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): Threads sheet and the thread page in a web view"`

---

# Group F: notifications in the app, built-in Tailscale, and the close

Points for the security review of this group and of the merged branch (spec section 8): the Keychain item and its access class (Task 8); the one cookie of the web view and its host rule (Task 30); the token route and the `403 device_required` answer (Task 31); the Reply action that sends in the background (Task 31); and this fact: over a tailnet the gate admits the owner's devices with no cookie, so the app with built-in Tailscale is such a device. The app sends its cookie on each request all the same, and it uses `whoami` with `deviceId` to see a revoke.

### Task 31: Notifications (screen 11)

**Files:**
- Create: `DispatchKit/Sources/DispatchKit/Push/PushPayload.swift`, `PresenceReporter.swift`, `PushRegistrar.swift`
- Create: `apps/ios/App/Push/AppDelegate.swift`, `NotificationCenterDelegate.swift`, `PermissionSheet.swift`, `ReplyHandler.swift`
- Create: `apps/ios/Fixtures/Push/chat.apns`, `notify.apns`, `thread.apns`, `inbox.apns`, `account.apns`, `plugin.apns`, `share.apns`, `role.apns`
- Modify: `apps/ios/App/DispatchApp.swift`, `App/AppModel.swift`, `Config/Base.xcconfig` (`APS_ENVIRONMENT = development`), `App/Dispatch.entitlements` (`aps-environment` = `$(APS_ENVIRONMENT)`), `project.yml` (the Info key `DispatchAPSEnvironment` = `$(APS_ENVIRONMENT)`)
- Test: `DispatchKit/Tests/DispatchKitTests/PushPayloadTests.swift`, `PresenceReporterTests.swift`, `PushRegistrarTests.swift`, `apps/ios/AppTests/ReplyHandlerTests.swift`, `apps/ios/AppUITests/PushUITests.swift`

**Interfaces:**
- Consumes: `DaemonClient.send`, `call`, `DaemonError`, `DaemonFacts.has(.apns)` (Task 8); `ChatAPI.send`, `SendBody` (Task 10); `ChatCache.value`/`set` for the key `draft` (Tasks 10, 23); `ChatStore.open(at:)` (Task 10); `InboxStore.unread`, `open` (Task 27); `ThreadsStore` (Task 30); `AppModel` (Task 11).
- Produces:

```swift
public enum PushKind: String, Sendable { case chat, notify, thread, inbox, account, plugin, share, role, unknown }
public struct PushPayload: Sendable, Equatable { public var kind: PushKind; public var i: Int?; public var terminalId: String?; public var sessionId: String?; public var dropId: String?; public var url: String?
    public init(userInfo: [AnyHashable: Any]) }                                    // reads the "dispatch" object; anything else is .unknown
public enum PushDestination: Sendable, Equatable { case chat(i: Int?), threads(terminalId: String?), inboxItem(String), inbox }
public func destination(for p: PushPayload) -> PushDestination
public enum APSEnvironment: String, Sendable { case sandbox, production;  public init(entitlement: String) }     // "development" is sandbox; else production
public protocol PushAPI: Sendable { func registerDevice(token: String, environment: APSEnvironment) async throws -> String /* the deviceId */
    func presence(deviceId: String, foreground: Bool, chat: Bool) async throws }
extension DaemonClient: PushAPI {}
public actor PushRegistrar { public init(api: PushAPI, store: KeyValueStore);  public func register(token: Data, environment: APSEnvironment, hasCapability: Bool) async;  public var deviceId: String? { get } }
public actor PresenceReporter { public init(api: PushAPI, deviceId: @escaping @Sendable () async -> String?, sleep: @escaping @Sendable (Duration) async -> Void)
    public func set(foreground: Bool, chatOnScreen: Bool) async }                  // sends at each change, and each 60 s while foreground is true
public protocol KeyValueStore: Sendable { func string(_ key: String) -> String?; func set(_ key: String, _ value: String?) }
```

Rules:
- Permission: after the first pairing, a sheet with the line "Dispatch can tell you when Chat replies, when a thread is done, and when the Inbox has a new item." and the buttons "Turn on notifications" and "Not now". "Turn on" asks the system for alert, sound and badge.
- Token: with permission, the app calls `registerForRemoteNotifications` at each launch. `register` sends the token as lower-case hex to `POST /api/push/apns/devices` at each launch and when the token changes, and keeps the `deviceId` of the answer (key `push.deviceId`). With no `apns-v1` it sends nothing. `403 device_required` and `400 bad_token` are logged with no token in the log line.
- Category: `CHAT_REPLY` with one `UNTextInputNotificationAction` (identifier `REPLY`, title "Reply", button "Send", placeholder "Message").
- The Reply action: `ReplyHandler` sends `POST /api/endless/send {text, project: null, images: [], files: [], clientId}` in the time that the system gives. If the send fails, it adds the text to the draft (after the text that is there, on a new line) and shows a local notification: title "Not sent", body "Your reply is in the draft."
- A tap: `destination(for:)`. `chat` and `notify` open Chat at the row `i` (`chat.open(at:)`; with no `i`, the latest). `thread`, `role` and `share` open the Threads sheet at `terminalId`. `inbox` opens the item `dropId`, or the list when there is none. `account`, `plugin` and `unknown` open Chat.
- While the app is in the foreground: a `chat` notification shows no banner when Chat is on screen; each other one shows a banner and plays its sound.
- Presence: Chat is on screen when the app is active and no full cover (the Inbox, voice, the thread page) is over Chat. `set` posts `{deviceId, foreground, view: "chat"}` (with no `view` key when Chat is not on screen). An entry is good for 90 s at the daemon, so the app sends it again each 60 s. When the app goes to the background it posts `foreground: false`. With no `deviceId` it posts nothing.
- The badge of the app icon is the Inbox unread count (`UNUserNotificationCenter.setBadgeCount`), set when `InboxStore.unread` changes.

- [ ] **Step 1: Write the failing tests.**

```swift
@Test func whereATapGoes() {
    #expect(destination(for: payload(#"{"kind":"chat","i":412}"#)) == .chat(i: 412));        #expect(destination(for: payload(#"{"kind":"notify","i":413,"terminalId":"t1"}"#)) == .chat(i: 413))
    #expect(destination(for: payload(#"{"kind":"thread","terminalId":"t1","sessionId":"s1"}"#)) == .threads(terminalId: "t1"))
    #expect(destination(for: payload(#"{"kind":"inbox","dropId":"d1"}"#)) == .inboxItem("d1")); #expect(destination(for: payload(#"{"kind":"inbox"}"#)) == .inbox)
    #expect(destination(for: payload(#"{"kind":"role","terminalId":"t2"}"#)) == .threads(terminalId: "t2"))
    for k in ["account", "plugin", "hologram"] { #expect(destination(for: payload(#"{"kind":"\#(k)"}"#)) == .chat(i: nil)) }
    #expect(PushPayload(userInfo: ["aps": ["alert": "x"]]).kind == .unknown)
}
@Test func theTokenIsLowerCaseHexAndGoesOneTimeForEachLaunch() async { /* register(token: Data([0xA1, 0xB2]), …): api.registered == [("a1b2", .sandbox)]; deviceId == "dev-1"; with hasCapability false: no call */ }
@Test func environmentFromTheEntitlement() { #expect(APSEnvironment(entitlement: "development") == .sandbox);  #expect(APSEnvironment(entitlement: "production") == .production) }
@Test func presenceBodies() async { /* set(true, true): body {"deviceId":"dev-1","foreground":true,"view":"chat"}; set(true, false): no "view" key; after the 60 s sleep the same body goes again; set(false, false): foreground false and no more sends */ }
@Test func noDeviceIdNoPresence() async { /* deviceId nil: no call */ }
@MainActor func testFailedReplyGoesToTheDraft() async {                          // ReplyHandlerTests
    let cache = try! ChatCache(url: tmp());  cache.set("draft", "half a thought")
    let h = ReplyHandler(api: FakeAPI(send: [.failure(URLError(.timedOut))]), cache: cache, notify: recorder)
    await h.reply("Ship it")
    XCTAssertEqual(cache.value("draft"), "half a thought\nShip it");  XCTAssertEqual(recorder.shown, [.init(title: "Not sent", body: "Your reply is in the draft.")])
}
@MainActor func testAReplyThatWorksLeavesTheDraft() async { /* send gives .accepted: the draft is "half a thought"; the body had a clientId; nothing shown */ }
func testATapOnEachKind() { /* PushUITests: for each file of Fixtures/Push, launch the scene "inbox" with -openPush <file> (a DEBUG argument that gives the payload to the same handler): chat opens Chat, thread opens "Threads", inbox opens the item title */ }
```

- [ ] **Step 2: Run `kit --filter PushPayloadTests`, `PresenceReporterTests`, `PushRegistrarTests`, and the app tests.** Expected: FAIL.
- [ ] **Step 3: Write the code and the eight payload files.** Each file is the payload of the contract with `"Simulator Target Bundle": "com.example.dispatch"`. `chat.apns` has `"category": "CHAT_REPLY"`.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Send each kind to the simulator.** With the app installed and the permission given: `for k in chat notify thread inbox account plugin share role; do xcrun simctl push booted com.example.dispatch $IOS/Fixtures/Push/$k.apns; done`. Expected: each command prints `Notification sent to 'com.example.dispatch'`. Take one screenshot of the lock screen and compare it with `screen-11.png`: the title line ("Chat", "Inbox", "<project> · <thread>") and the body of each.
- [ ] **Step 6: Commit.** `git commit -m "feat(ios): notifications: permission, token, reply action, taps, presence and badge"`

### Task 32: The built-in Tailscale route (only with `Decision: tailscale ship`)

Read `apps/ios/Spikes/RESULTS.md` first. If the line of Task 4 is not `Decision: tailscale ship`, do not build this task: the app ships with the direct route of Task 12, and Task 36 writes the "VPN On Demand" guide.

**Files:**
- Create: `apps/ios/Tailscale.yml`, `apps/ios/App/Connection/TailscaleRoute.swift`, `App/Connection/TailscaleSignInView.swift`
- Create: `DispatchKit/Sources/DispatchKit/Net/RouteChoice.swift`
- Modify: `apps/ios/App/AppModel.swift`, `App/Connection/ConnectionSheet.swift`
- Test: `DispatchKit/Tests/DispatchKitTests/RouteChoiceTests.swift`

**Interfaces:**
- Consumes: `DaemonRoute` (`kind`, `configuration()`, `proxy()`), `RouteKind`, `DirectRoute` (Task 12); `DaemonAddress.isTailnet` (Task 8); `scripts/build-tailscale.sh`, which puts `Frameworks/TailscaleKit.xcframework` in place (Task 1); the `include` line of `project.yml` (Task 5). The TailscaleKit API: `Configuration(hostName:path:authKey:controlURL:ephemeral:)`, `kDefaultControlURL`, `actor TailscaleNode` (`init(config:logger:) throws`, `up() async throws`, `loopback() throws -> LoopbackConfig` with `ip`, `port`, `proxyCredential`), `URLSessionConfiguration.tailscaleSession(_:) async throws -> (URLSessionConfiguration, TailscaleNode.LoopbackConfig)`, and `LocalAPIClient.watchIPNBus` for the field `browseToURL`. `Spikes/Tailscale/SpikeTailscaleApp.swift` has working code for each of these.
- Produces:

```swift
public func chooseRoute(wanted: Bool, frameworkInBuild: Bool, signedIn: Bool, address: DaemonAddress) -> RouteKind
// app, inside #if canImport(TailscaleKit)
actor TailscaleRoute: DaemonRoute {
    init(stateFolder: URL)                                   // hostName "dispatch-iphone"; the folder is in Application Support and not in a backup
    func start() async throws                                // node.up(); it starts beside the cache draw, not before it
    var loginURL: AsyncStream<URL> { get }                   // from browseToURL
    var signedIn: Bool { get }
}
```

Rules: `chooseRoute` gives `.tailscale` only when all four are true: the owner wants it (the Settings switch of Task 33; on by default when the framework is in the build), the framework is in the build, the node is signed in, and the address is a tailnet address. Else `.direct`. `Tailscale.yml` adds `Frameworks/TailscaleKit.xcframework` to the app target (embed and sign). `gen` sets `DISPATCH_TAILSCALE=true` only when the framework and this file exist. `TailscaleRoute.configuration()` is `URLSessionConfiguration.tailscaleSession(node)`; `proxy()` is the same SOCKS5 configuration with the user name `tsnet`. `TailscaleSignInView` shows the login URL in a Safari sheet; the owner signs in one time. The Connection sheet then shows "Route: Built-in Tailscale" and "Tailscale app: Not needed". When the route fails two times in a row, `AppModel` tries the direct route to the same address, and then the fallback address of Task 33.

- [ ] **Step 1: Write the failing test.**

```swift
@Test func routeChoice() {
    let ts = DaemonAddress("http://mini.tail1a2b.ts.net:3456")!, lan = DaemonAddress("http://192.168.1.20:3456")!
    #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: true, address: ts) == .tailscale)
    #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: true, address: lan) == .direct)
    #expect(chooseRoute(wanted: true, frameworkInBuild: false, signedIn: true, address: ts) == .direct)
    #expect(chooseRoute(wanted: true, frameworkInBuild: true, signedIn: false, address: ts) == .direct)
    #expect(chooseRoute(wanted: false, frameworkInBuild: true, signedIn: true, address: ts) == .direct)
}
```

- [ ] **Step 2: Run `kit --filter RouteChoiceTests`.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the test, then build two times.** `kit --filter RouteChoiceTests`; then `gen && app build` with the framework; then move `Frameworks/` away, `gen && app build`, and move it back. Expected: `exit 0` each time. The app builds with and without the framework.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): built-in Tailscale route, optional at build time"`

The check on the iPhone is in Task 37 (OWNER STEP).

### Task 33: Settings

**Files:**
- Create: `apps/ios/App/Settings/SettingsScreen.swift`, `SettingsModel.swift`, `LicensesView.swift`
- Modify: `apps/ios/App/AppModel.swift` (the Mac name override, the fallback address)
- Test: `apps/ios/AppTests/SettingsModelTests.swift`, `apps/ios/AppUITests/SettingsUITests.swift`

**Interfaces:**
- Consumes: `AppModel`, `DaemonFacts`, `updateText`, `DaemonAddress`, `DaemonClient.get`/`send` (Tasks 8, 11); `ToolCallsMode` (Task 15); `chooseRoute` (Task 32, when built); `PushRegistrar` (Task 31).
- Produces: `@MainActor @Observable final class SettingsModel { var macName: String; var fallbackAddress: String; var showText: Bool; func load() async; func setShowText(_ on: Bool) async }`.

The screen opens from the Chat menu. It uses the sheet and list tokens. Sections and rows:
- "MAC": "Name" (a text field; empty means the name that the daemon gave), "Address" (read only), "Fallback address" (optional; `AppModel` tries it when the first address is unreachable two times in a row; it must pass `DaemonAddress.init`).
- "CONNECTION": "Built-in Tailscale" (a switch and "Sign in" when the framework is in the build; else the text "This build has no built-in Tailscale.").
- "NOTIFICATIONS": the state ("On", "Off", `updateText` when the daemon has no `apns-v1`, or "The Mac has no APNs key. Add it in Settings > Notifications on the Mac." when `GET /api/push/apns` answers `configured: false`); "Open iOS Settings" when the permission is denied; "Show message text" (a switch; it reads and writes `notificationText` of `GET`/`PUT /api/settings/usage-limits`; the `PUT` body is `{"notificationText": <bool>}`); and the text "If the web page of Dispatch is also installed on this iPhone with notifications on, each notification comes two times. Remove the row of the web page in Settings > Notifications on the Mac."
- "CHAT": "Tool calls" ("Hidden" or "Shown").
- "ABOUT": the app version, the Dispatch version of the Mac, "Licences" (Phosphor Icons, MIT; WebRTC, BSD; swift-markdown, Apache 2.0; libtailscale, BSD 3-Clause, only when it is in the build), "Open Dispatch in Safari" (the address of the Mac, for the parts that the app does not have: projects, files, the Settings pages), and "Disconnect this iPhone".

- [ ] **Step 1: Write the failing tests.**

```swift
@MainActor func testShowTextWritesOneField() async { /* setShowText(false): the transport saw PUT /api/settings/usage-limits with the body {"notificationText":false}; showText == false */ }
@MainActor func testABadFallbackAddressIsRefused() { /* fallbackAddress = "   ": the model keeps the old value and has an error text */ }
@MainActor func testTheNameOverride() { /* macName = "Studio": model.status.line == "Studio"; macName = "": the line is the daemon's name */ }
func testTheRows() { /* SettingsUITests, scene "chat": Chat menu, Settings: "Name", "Address", "Fallback address", "Show message text", "Tool calls", "Licences", "Disconnect this iPhone" exist */ }
```

- [ ] **Step 2: Run the two test classes.** Expected: FAIL.
- [ ] **Step 3: Write the files.**
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): settings"`

### Task 34: Accessibility

**Files:**
- Modify: the views of Tasks 11, 12, 17 to 31 where a test of this task fails
- Create: `apps/ios/App/Theme/Motion.swift`
- Test: `apps/ios/AppUITests/AccessibilityUITests.swift`

**Interfaces:**
- Consumes: the scenes `pairing`, `chat`, `fold-open`, `inbox`, `threads`, `voice`; `Theme.Font` (Task 6); `MarqueeMachine(reduceMotion:)` (Task 16).
- Produces: `enum Motion { static var reduce: Bool { get }; static func animation(_ a: Animation) -> Animation? }` (nil with Reduce Motion).

Rules:
- Dynamic Type: each text uses a `Theme.Font` function, so it scales. At the accessibility sizes, a row grows: the step row height is `max(38, the scaled line height + 16)`; the fold row puts each part of its second line on its own line when they do not fit; a chip that does not fit goes under the title. No text is cut but the mono summary of a step.
- VoiceOver: each round button has a label ("Chat menu", "Threads, 2 need you", "Inbox, 3 unread", "Attach", "Send", "Stop", "Talk to Chat", "Mute", "End the call", "Speaker"). The status line is a button with the label of its line and the hint "Connection details". A user bubble reads "You: <text>". A reply reads as its text. A code block reads "Code, <language>" and has the action "Copy". The fold row and the step row have the labels of Tasks 19 and 20. The live bubble posts no announcement for each delta; it posts one announcement ("Chat replied") when the turn ends. An Inbox row reads "<Unread, >kind, title, preview, time".
- Reduce Motion: the Marquee does not move by itself; the orb rings and the spinner fade in place of a turn; a sheet and a fold open with no spring.
- Each control has a hit area of 44 by 44 or more, also when it draws at 36.

- [ ] **Step 1: Write the failing test.**

```swift
func audit(_ scene: String, open: (XCUIApplication) -> Void = { _ in }) throws {
    let app = XCUIApplication();  app.launchArguments = ["-scene", scene, "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"];  app.launch();  open(app)
    try app.performAccessibilityAudit(for: [.dynamicType, .hitRegion, .sufficientElementDescription, .contrast])
}
func testPairing() throws { try audit("pairing") }
func testChat() throws { try audit("chat") }
func testOpenFold() throws { try audit("fold-open") { $0.buttons["fold-row"].firstMatch.tap() } }
func testInbox() throws { try audit("inbox") { $0.buttons["inbox-button"].tap() } }
func testThreads() throws { try audit("threads") { $0.buttons["threads-button"].tap() } }
func testVoice() throws { try audit("voice") { $0.buttons["Talk to Chat"].tap() } }
func testTheFoldRowReadsItsSummary() { /* scene "fold-done": the fold button label is "Worked 48s · 7 steps · 2 read · 2 edited, 1 failed" (the time part can be absent) and its value is "collapsed" */ }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchUITests/AccessibilityUITests`.** Expected: FAIL, with the list of audit issues in `$OUT/app.txt`.
- [ ] **Step 3: Fix each issue in its view.** An issue that is wrong (for example a contrast report on the `dim` meta text that is 12 pt mono by design) is filtered in the audit's issue handler, with one line that says why.
- [ ] **Step 4: Run it again.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(ios): Dynamic Type, VoiceOver labels and Reduce Motion"`

### Task 35: The budgets as measured tests

**Files:**
- Create: `apps/ios/App/Perf/LaunchClock.swift`, `App/Perf/PerfOverlay.swift`
- Create: `apps/ios/Fixtures/Scenes/chat-2000/` (made by `scripts/make-scene-2000.sh`), `apps/ios/scripts/make-scene-2000.sh`
- Test: `apps/ios/AppUITests/BudgetUITests.swift`

**Interfaces:**
- Consumes: `FrameMeter` (Task 17); `TranscriptController.liveLayouts` (Task 18); the scenes `streaming`, `fold-200` (Tasks 18, 20); `SendBudgetTests` (Task 26).
- Produces: with the launch argument `-perf 1`, a label with the identifier `perf` that shows `launchMs=<n> long=<n> total=<n> worst=<ms> liveLayouts=<n>`.

`LaunchClock` takes the start time of the process (`sysctl` with `KERN_PROC_PID`, the field `p_starttime`) and the time of the first layout of the transcript that has rows; `launchMs` is the difference. The limits of spec section 8 are for a release build on the iPhone. The environment variable `PERF_STRICT=1` (Task 37) uses those limits. With no variable, on the simulator, the limits are: launch 800 ms, 2 long frames.

- [ ] **Step 1: Write the failing tests.**

```swift
let strict = ProcessInfo.processInfo.environment["PERF_STRICT"] == "1"
func testColdStartToTheCachedConversation() {                       // the first launch fills the cache; the next five are measured
    _ = launchAndRead(scene: "chat-2000")
    let ms = (0..<5).map { _ in launchAndRead(scene: "chat-2000", offline: true).launchMs }.sorted()[2]
    XCTAssertLessThanOrEqual(ms, strict ? 400 : 800)
}
func testScroll2000Rows() {
    let app = launch(scene: "chat-2000", perf: true);  let list = app.collectionViews.firstMatch
    for _ in 0..<30 { list.swipeDown(velocity: .fast) };  for _ in 0..<30 { list.swipeUp(velocity: .fast) }
    let p = read(app);  XCTAssertGreaterThan(p.total, 600);  XCTAssertLessThanOrEqual(p.long, strict ? 0 : 2)
}
func testAnOpenFoldOf200Steps() { /* scene "fold-200": open the fold, 10 fast swipes each way: long <= (strict ? 0 : 2) */ }
func testTheStream() { /* scene "streaming" with -perf 1: when the turn is idle, liveLayouts <= total, long <= (strict ? 0 : 2), and the last row is on screen */ }
```

- [ ] **Step 2: Run `app test -only-testing:DispatchUITests/BudgetUITests -configuration Release`.** Expected: FAIL (no `perf` label).
- [ ] **Step 3: Write `LaunchClock`, `PerfOverlay` and the script.** The script writes 2,000 rows with a fixed seed as `messages` answers: 40% `unii` rows of 1 to 12 lines of Markdown, 20% `user` rows, 25% runs of `tool` and `echo` rows, 10% `unii` rows with a code block of 3 to 30 lines, 5% `work` rows. The scene serves them in pages by `before`. The argument `-offline 1` makes each route fail, so only the cache draws.
- [ ] **Step 4: Run it again.** Expected: PASS. If a limit fails, fix the cause in the cell or the layout; do not raise the limit.
- [ ] **Step 5: Commit.** `git commit -m "test(ios): the budgets of the design as measured tests"`

### Task 36: End to end on the simulator, the guides and the install script

**Files:**
- Create: `apps/ios/scripts/e2e.sh`, `apps/ios/AppUITests/EndToEndUITests.swift`
- Create: `apps/ios/scripts/install.sh`, `apps/ios/README.md`, `docs/ios-app.md`
- Modify: `apps/ios/DispatchKit/Tests/DispatchKitTests/Fixtures/` (a new recording)

**Interfaces:**
- Consumes: the isolated daemon and `fake-claude-fixture.mjs` (Task 7); `record-fixtures.sh` (Task 7); all screens; `Fixtures/Push/*.apns` (Task 31).
- Produces: `scripts/e2e.sh` (exit 0 when the flow passed); `scripts/install.sh [--release]`.

`e2e.sh` builds the worktree, starts the isolated daemon with the stand-in `claude`, makes one project (`POST /api/sessions` with a temporary folder) and a pairing code, adds one PNG to the simulator's photos (`xcrun simctl addmedia booted <file>`), and runs `EndToEndUITests` with the environment `E2E_ADDRESS=http://127.0.0.1:$PORT` and `E2E_CODE=<code>`. It stops the daemon at the end, also after a failure. It never prints the code or the cookie.

- [ ] **Step 1: Write the UI test.**

```swift
func testTheWholeFlow() throws {
    let env = ProcessInfo.processInfo.environment;  let app = XCUIApplication();  app.launchArguments = ["-resetState", "1"]
    app.launchEnvironment = ["E2E_ADDRESS": try XCTUnwrap(env["E2E_ADDRESS"]), "E2E_CODE": try XCTUnwrap(env["E2E_CODE"])];  app.launch()
    app.buttons["Type the address"].tap();  app.textFields["Address"].typeText(env["E2E_ADDRESS"]!);  app.textFields["Code"].typeText(env["E2E_CODE"]!);  app.buttons["Connect"].tap()
    XCTAssertTrue(app.otherElements["chat-root"].waitForExistence(timeout: 10))                                  // pair and load
    XCTAssertTrue(app.buttons["status-line"].label.count > 0)
    app.textViews["Message"].tap();  app.typeText("Read the hosts file");  app.buttons["Send"].tap()            // send
    XCTAssertTrue(app.staticTexts["Read the hosts file"].waitForExistence(timeout: 2))
    XCTAssertTrue(app.buttons["fold-row"].firstMatch.waitForExistence(timeout: 20))                              // the stream and the tool call of the stand-in
    XCTAssertTrue(app.buttons["Talk to Chat"].waitForExistence(timeout: 20))                                     // the turn ended
    app.buttons["Attach"].tap();  app.buttons["Photos"].tap();  app.scrollViews.images.firstMatch.tap();  app.buttons["Add"].tap()   // attach
    app.typeText("With a picture");  app.buttons["Send"].tap();  XCTAssertTrue(app.staticTexts["With a picture"].waitForExistence(timeout: 5))
    app.buttons["inbox-button"].tap();  XCTAssertTrue(app.staticTexts["Inbox"].waitForExistence(timeout: 5))     // the Inbox loads
    app.buttons["Send a secret"].tap()                                                                            // fill the sheet, Send: an ID of 6 characters is on screen
}
```

- [ ] **Step 2: Write `e2e.sh` and run it.** `$IOS/scripts/e2e.sh > $OUT/e2e.txt 2>&1; echo "exit $?"`. Expected: `exit 0`. Then, with the app still installed: `for k in chat notify thread inbox account plugin share role; do xcrun simctl push booted com.example.dispatch $IOS/Fixtures/Push/$k.apns; done`. Expected: eight lines `Notification sent to 'com.example.dispatch'`.
- [ ] **Step 3: Record the fixtures again** with `scripts/record-fixtures.sh`, now that the daemon of the worktree has the 4.22.0 work. Check `MANIFEST.json`: the `user` row has a recorded `clientId`; `whoami.json` has `deviceId`. Run `kit` with no filter. Expected: `exit 0`.
- [ ] **Step 4: Write `scripts/install.sh`.** It needs `Config/Local.xcconfig` (else it prints "Run scripts/setup.sh first." and exits 2). It runs `xcodegen generate`, builds for `generic/platform=iOS` with `-allowProvisioningUpdates` (the configuration is Debug, or Release with `--release`), and installs the app on the connected iPhone with `xcrun devicectl device install app`.
- [ ] **Step 5: Write `apps/ios/README.md`.** Sections: what the app is; what a builder needs (a Mac with Xcode 27, XcodeGen, an Apple ID; the paid Apple Developer Program for notifications; Go only for built-in Tailscale); "Build and install" (`scripts/setup.sh`, `scripts/install.sh`, enrol the iPhone and Developer Mode); "Pair"; "Notifications" (make an APNs key, paste it in Settings > Notifications > iPhone app on the Mac, "Send a test"; remove the web page's row so that a notification does not come two times); "Reach the Mac away from home" (built-in Tailscale and `scripts/build-tailscale.sh`; or the Tailscale app with "VPN On Demand", with the steps); "Tests" (`swift test`, the `xcodebuild` commands, `scripts/e2e.sh`); "What is not in git" (`Config/Local.xcconfig`, the project file, the framework); licences. Write `docs/ios-app.md` as the owner's setup guide: the same notification and Tailscale steps in short form, the facts of the daemon plan's appendix "For the owner", and a link to `apps/ios/README.md`.
- [ ] **Step 6: Run all tests one time.** `kit`, then `app test`. Expected: `exit 0` two times. Then `git -C $W grep -nE "DEVELOPMENT_TEAM = [A-Z0-9]{10}" -- apps/ios | grep -v example; git -C $W ls-files apps/ios | grep -E "Local.xcconfig$|\.p8$|xcodeproj"`. Expected: no line.
- [ ] **Step 7: Commit.** `git commit -m "test(ios): end to end on the simulator; docs: README, setup guide and install script"`

### Task 37: OWNER STEP, the app on the iPhone

**Files:**
- Modify: `apps/ios/Spikes/RESULTS.md` (a section "Device acceptance")

**Interfaces:**
- Consumes: `scripts/setup.sh`, `scripts/install.sh --release` (Tasks 5, 36); a 4.22.0 daemon with the daemon plan built.
- Produces: the acceptance record. Release 4.22.0 is cut when each line passes (spec, the target release line).

- [ ] **Step 1: Install and pair.** `scripts/setup.sh`, then `scripts/install.sh --release`. Scan the code of Settings > Devices > Add a device. Pass: Chat shows, and the Mac lists the phone as "iPhone app".
- [ ] **Step 2: A real notification from each rule,** with the phone locked and no Chat open on another device: a Chat reply (title "Chat"); a Chat turn that fails; a thread with the bell on that ends; a thread that calls `notify` (title "<project> · <thread>"); a new Inbox item (title "Inbox"); "Send a test". Then: a tap on each one opens the right place; the Reply action sends a message; a reply that the owner reads in Chat on the Mac does not ring the phone.
- [ ] **Step 3: Voice.** Talk to Chat with a realtime provider. Lock the screen during the call. Use a Bluetooth headset. End the call. Pass: the call continues in each case, and the cards show.
- [ ] **Step 4: Built-in Tailscale** (when Task 32 was built). Turn the Tailscale app off. Open the app on mobile data. Pass: Chat, the events socket and a thread page work; the Connection sheet says "Built-in Tailscale".
- [ ] **Step 5: The budgets.** Run `PERF_STRICT=1` with `BudgetUITests` on the iPhone (`-destination 'platform=iOS,name=<the phone>' -configuration Release`). Pass: launch 400 ms or less; no long frame in the three scroll tests; `SendBudgetTests` passes.
- [ ] **Step 6: Remove the web page's row** in Settings > Notifications on the Mac, when the installed web page is on the same iPhone.
- [ ] **Step 7: Write the results** in `RESULTS.md` with no token, no team id and no host name, and commit.

---

## Spec gaps and calls

Each line is a thing that the spec left open, or a spec line that the code contradicts. "Call" marks a decision of this plan. The owner can change each one.

**The code contradicts the spec**

- **G1. "The app refuses a daemon that lacks the capabilities" (5.2) against "the app must work against a daemon that lacks them" (the brief of this plan).** Call: the app does not refuse. It turns the feature off and shows the spec's text "Update Dispatch on the Mac to 4.22.0 or later" (Tasks 8, 12, 26, 27, 33).
- **G2. `GET /api/whoami` did not name the device at 4.21.0.** The daemon plan adds `deviceId` (its decision D3). The app treats an owner answer with no `deviceId` as "pair again" (Task 8).
- **G3. No route gives the name of the Mac.** Call: the `hostname` of `GET /api/state/tailscale`, else the first label of the address, and a name field in Settings (Tasks 8, 33).
- **G4. No route gives the Chat model list.** Call: a list in the app that mirrors `providers/catalog.ts`, with a test that fails when the two differ (Task 25). A daemon field is better; it is not in this release.
- **G5. Screen 4 shows three effort levels.** The code has five for Claude (`low, medium, high, xhigh, max`). The app shows the levels of the code. The model labels are those of the catalog ("Fable"), not the mockup's ("Fable 5.2").
- **G6. The web client folds two or more calls of the same tool in a row into one group row ("Read 2 files").** The spec text and screen 15 show one row for each call. Call: one row for each call, no group row.
- **G7. The web Chat never draws a red "failed" badge** (it has no result item with an error). Call: the app draws red on the tail fold when `turn.status` is `failed`, as the spec says (Task 19).
- **G8. Send a secret needs a project or a thread** (`POST /api/plugins/previews/secrets` refuses a body with none). The spec says name and value. The sheet has a pick "For" (Task 28).
- **G9. `GET /api/endless/projects` lists each agent thread with recent work, and has no bell field.** The spec wants the threads that Chat started and each thread with the bell on. Call: the app filters by `startedBy == "chat"` and reads the bell of each listed thread from `GET /api/terminals/<id>`. A thread with the bell on that the route does not list (no recent work) is not in the sheet (Task 30).
- **G10. The Inbox answer has no `fields` for a `card`.** The card view shows the title, the note, the text and the URL (Task 28). The daemon can add `fields` later.
- **G11. The fade in the mockup CSS is 26 px.** The spec and `Marquee.tsx` have 22. The app uses 22.
- **G12. Screen 17 shows "SearchSelect.tsx · line 208".** An edit call has no line number in its input. The header shows the file name only (Task 21).
- **G13. Screen 7 shows the words that the owner said.** No verified source gives that text to a client. Call: the line shows the title of the newest `voice:send` card (Task 29).
- **G14. The spec names `Config/Local.example.xcconfig`.** The brief names `Config/Local.xcconfig.example`. The plan uses the name of the brief.

**The spec left it open**

- **G15. Light mode.** The spec allows dark and light; the mockups give dark values only. Call: version 1.0 is dark only.
- **G16. Where the Chat menu, search and Settings open.** Call: a third round button (`dotsThree`) in the top bar of Chat (Task 22). The mockups show two buttons.
- **G17. Where the project pick is.** Call: a row "Project" in the plus menu, and a chip in the composer (Tasks 23, 24).
- **G18. Icons.** Plan's call: SVG files of `phosphor-icons/core` v2.0.8 in an asset catalog, not the package `phosphor-icons/swift` (Task 6).
- **G19. The cache.** Call: the system SQLite3 with no package; it keeps the newest 2,000 rows; a revoke wipes it (Tasks 10, 11).
- **G20. A message that failed, after the app closed.** Call: it stays as a file and shows again as "Not sent" at the next launch (Task 26).
- **G21. The total size of attachments.** Call: 36 MB for one message, from the daemon's 50 MiB JSON limit (Task 24).
- **G22. The size of shelf text.** Call: the first 200,000 characters show; Copy takes all (Task 21).
- **G23. A tap on a notification of the kinds `account`, `plugin`, `share`, `role`.** Call: `share` and `role` open the Threads sheet at the thread; `account` and `plugin` open Chat (Task 31).
- **G24. "Chat on screen" for presence.** Call: the app is active and no full cover is over Chat (Task 31).
- **G25. The APNs environment of a build.** Call: it comes from the entitlement value (`development` gives `sandbox`), not from the build configuration (Task 31).
- **G26. A VPN is "up".** Call: an interface `utun*` with an IPv4 address (Task 12).
- **G27. The simulator limits of the budgets.** Call: 2 long frames and 800 ms on the simulator; the spec's limits on the iPhone (Task 35).
- **G28. `docs/ios-app.md`.** The daemon plan leaves it out. Task 36 writes it. It is the one file of this plan outside `apps/ios/`.

**Not verified by this plan** (a task says what to do in each case)

- That an isolated daemon with a fake `HOME` starts a Chat turn with a stand-in `claude` on the `PATH` (Task 7). If it does not, the rows of a turn are added by hand and named so in `MANIFEST.json`.
- That `INBOX_CAPTURE` gives each of the 12 Inbox kinds (Task 7 has the same rule).
- The name of the picked-provider field in the voice settings (Task 29 reads it in the code).
- That `tailscale://` opens the Tailscale app (Task 12 has a fallback).
- That `up()` of TailscaleKit returns before the sign-in, and that a `WKWebView` and a `URLSessionWebSocketTask` work through its SOCKS5 proxy. Tasks 1 and 4 test these.
- A version of the fallback WebRTC package (`livekit/webrtc-xcframework`).
- That XcodeGen 2.45.3 takes the key `enable` on an `include` entry (Task 5). Step 4 of Task 5 shows it. If `gen` fails on that line, keep two spec files (`project.yml`, and `project-tailscale.yml` that includes it and adds the framework) and let `gen` pick one with `--spec`.
- The full SHA of the `libtailscale` commit (the plan has its first 12 characters).
- That 10 MB and 20 MB in the daemon are binary megabytes (the app uses `10 * 1024 * 1024`; a recorded `400` in Task 36 shows a difference).
