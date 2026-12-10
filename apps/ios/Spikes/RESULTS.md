# Spike results

Each spike writes its result under its own heading, with one line `Decision: <text>`. Later
tasks read that line. Measured on 2026-12-08/09 on a Mac with Xcode 27.0 (Swift 6.4) and the
"iPhone 17 Pro" simulator (iOS 26.3).

## Spike A: TailscaleKit (Task 1)

Decision: tailscale-builds yes

- Source: `https://github.com/tailscale/libtailscale` at commit
  `6e39932dde8ba75d13a79281cb0792d78e74e79f` (HEAD on 2026-12-08, no release tags). Pinned in
  `scripts/build-tailscale.sh` (`LIBTAILSCALE_COMMIT`). It embeds `tailscale.com v1.106.3`
  (node reports `IPNVersion 1.106.3-dev20261208-g6e39932dd`).
- Go: `go1.27.4 darwin/arm64` from Homebrew (`brew install go`). `go.mod` needs exactly 1.27.4,
  so no toolchain download was necessary. The script sets `GOTOOLCHAIN=auto` anyway.
- `scripts/build-tailscale.sh`: exit 0 in about 47 s from a fresh clone (Go module downloads
  included). `make -C swift ios-fat` gave `** BUILD SUCCEEDED **` two times (device, simulator).
- Slices: `ios-arm64` and `ios-arm64_x86_64-simulator`. The framework's deployment target is
  iOS 18.1. The framework is built with `-enable-library-evolution -language-mode 6`, so it has a
  `.swiftinterface` and works with plain `import TailscaleKit` in Swift 6 strict mode: **no
  `@preconcurrency import` needed**, and the spike compiled with zero concurrency warnings.
- Sizes: `TailscaleKit.xcframework` 71 MB on disk (device slice 23 MB, simulator slice 48 MB).
  The device binary is 22 MB; the unsigned Debug device app `SpikeTailscale.app` is 22 MB in
  total (nearly all of it the framework).
- Step 5: `xcodebuild … -scheme SpikeTailscale -destination "$SIM" test` exit 0
  (`testLoginURLAppears` passed in 4.2 s). `-destination 'generic/platform=iOS'
  CODE_SIGNING_ALLOWED=NO build` exit 0.
- Login URL: appears 772 to 956 ms after launch on the simulator (two runs), state `NeedsLogin`.
  The node reached `controlplane.tailscale.com` with no problem from the simulator.
- **`up()` does not return before the sign-in.** It blocks until the node is authorized
  (the source says so: "up() is locking pending successful login", and the spike shows
  "up() not returned" while in `NeedsLogin`). So the app must start
  `LocalAPIClient.watchIPNBus` **before** it calls `up()`, and call `up()` in a separate task.
  The node's initializer starts the backend, which is all the LocalAPI needs.
- Not verified on the simulator (Task 4 does it on the iPhone, after a sign-in): the three
  probes (`probe-http`, `probe-socket`, `probe-web`), the cold-start time to the first byte,
  the return from the background, and the APNs token (`probe-token`).

### TailscaleKit API as seen in the built `.swiftinterface` (differences from the plan's Facts)

- `Configuration(hostName: String, path: String, authKey: String?, controlURL: String, ephemeral: Bool = false)` — as planned. `kDefaultControlURL` is a global `let`.
- `actor TailscaleNode`: `init(config: Configuration, logger: (any LogSink)?) throws`,
  `up() async throws`, `addrs() async throws -> IPAddresses` (`(ip4: String?, ip6: String?)`),
  `statusJSON() async throws -> Data`, and **two** `close` overloads: `close() async throws` and
  `close() throws`.
- `loopback() throws -> TailscaleNode.LoopbackConfig`. **`LoopbackConfig` differs from the plan:**
  its stored fields are `address: String`, `proxyCredential: String`, `localAPIKey: String`;
  `ip: String?` and `port: Int?` are computed and optional.
- `URLSessionConfiguration.tailscaleSession(_ node:) async throws -> (URLSessionConfiguration, TailscaleNode.LoopbackConfig)`
  (it uses `.default`), plus the instance method
  `URLSessionConfiguration.proxyVia(_ node:) async throws -> LoopbackConfig` (`@discardableResult`),
  which adds the proxy to a configuration that you already have. It sets
  `proxyConfigurations = [ProxyConfiguration(socksv5Proxy: .hostPort(ip, port))]` with
  `applyCredential(username: "tsnet", password: proxyCredential)` — as planned.
- The login URL: `actor LocalAPIClient(localNode: TailscaleNode, logger: (any LogSink)?)`,
  `watchIPNBus(mask: Ipn.NotifyWatchOpt, consumer: any MessageConsumer) async throws -> MessageProcessor`.
  `MessageConsumer` is an `Actor` protocol with `func notify(_ notify: Ipn.Notify) async` and
  `func error(_ error: any Error)`. The field is `Ipn.Notify.BrowseToURL` (capital B, Go-style
  names), with `State: Ipn.State?` (`NeedsLogin`, `Running`, …), `LoginFinished`, `ErrMessage`.
  Mask used: `[.initialState, .prefs]`. `MessageProcessor.cancel() async` stops the watch.
  Other `LocalAPIClient` calls: `startLoginInteractive()`, `resetAuth()`, `backendStatus()`,
  `getPrefs()`, `editPrefs(mask:)`, `profiles()`, `currentProfile()`.
- `protocol LogSink: Sendable { var logFileHandle: Int32? { get }; func log(_:) }`. Go writes
  its whole log to `logFileHandle` (the spike writes it to
  `Application Support/tailscale-go.log`; read that file first when a login URL does not appear).
- The spike's library (a plain build) showed `logpolicy: using UserCacheDir` and a `BackendLogID`:
  that build uses Tailscale's normal log policy (logs upload to Tailscale's log server).
  The app's own build of the library leaves the log upload out: `scripts/build-tailscale.sh` builds
  with the Go tag `ts_omit_logtail` and checks that the library does not name `log.tailscale`.
  Checked on 2026-12-09 with `TailscaleNodeLiveTests` on the simulator: the node started, the login
  URL came in 0.7 s, `stop()` ended cleanly in 5 s, and the node's state folder held only
  `tailscaled.state` (no log buffer files; no Tailscale file elsewhere in the app container).

### How to embed

- XcodeGen: `dependencies: [{ framework: ../Frameworks/TailscaleKit.xcframework, embed: true, codeSign: true }]`.
  The framework is not signed when built; "Embed & Sign" signs it with the app. Nothing else
  (no extra linker flag, no bridging header) was needed.
- The node's state folder must exist before `TailscaleNode(config:)`; the spike makes
  `Application Support/tailscale`. With `ephemeral: false` the machine key persists there.

## Spike B: WebRTC (Task 2)

Decision: webrtc stasel

- Package: `https://github.com/stasel/WebRTC.git`, `exactVersion: 158.0.0`, resolved revision
  `3b7fca3bf68209386d7c9818235bd178281f90af`. `Package.swift` (tools 5.3) is one
  `binaryTarget` from `https://github.com/stasel/WebRTC/releases/download/158.0.0/WebRTC-M158.xcframework.zip`,
  checksum `dd26ba28fb9c8dbc82f4be3085e8d112a4e2a4e654e1786a9977a748c24c4912`.
- Slices in the xcframework: `ios-arm64`, `ios-x86_64_arm64-simulator`,
  `ios-x86_64_arm64-maccatalyst`, `macos-x86_64_arm64` (the plan said only iOS arm64 and the
  arm64 simulator; there are more). Module `WebRTC`, an Objective-C framework (headers only, no
  Swift interface), class names with the prefix `RTC`.
- Step 3: the test failed with `cannot find 'OfferMaker' in scope` (as expected).
- Step 5: `xcodebuild … -scheme SpikeWebRTC -destination "$SIM" test` exit 0
  (`testOfferHasAudioAndTheEventsChannel` passed in 0.026 s). `generic/platform=iOS
  CODE_SIGNING_ALLOWED=NO build` exit 0. Both in Swift 6 mode (`-swift-version 6`,
  `SWIFT_STRICT_CONCURRENCY = complete`) with zero warnings.
- Size: `WebRTC.framework` in the built (Debug, device) app is 12 MB (the binary is all of it);
  the whole `SpikeWebRTC.app` is 12 MB.
- The fallback (livekit) was not needed and not tried.

### Concurrency facts for Task 29

- **`@preconcurrency import WebRTC` is required.** The headers have no Sendable marks. With a
  plain `import WebRTC`, Swift 6 gives an error on a `static let` of type
  `RTCPeerConnectionFactory` ("not concurrency-safe because non-'Sendable' type …") and itself
  suggests `@preconcurrency`. With `@preconcurrency` the same code compiles with no warning.
- The completion-handler methods import as `async` in Swift, and they work in a nonisolated
  `async` method of a non-Sendable `final class`:
  `try await pc.offer(for: RTCMediaConstraints) -> RTCSessionDescription`,
  `try await pc.setLocalDescription(RTCSessionDescription)`.
- Swift names seen: `RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())`,
  `factory.peerConnection(with: RTCConfiguration, constraints:, delegate: nil) -> RTCPeerConnection?`,
  `factory.audioSource(with: constraints)`, `factory.audioTrack(with: source, trackId:)`,
  `pc.add(track, streamIds: [String]) -> RTCRtpSender?`,
  `pc.dataChannel(forLabel: "oai-events", configuration: RTCDataChannelConfiguration()) -> RTCDataChannel?`,
  `RTCConfiguration.sdpSemantics = .unifiedPlan` (the default is already unified plan),
  `RTCInitializeSSL()` once before the factory.
- An offer with an audio track and no microphone permission works on the simulator: creating a
  track does not open the microphone. Not verified: the audio session and a real call
  (Task 4 / Task 29 on the iPhone).

## Spike C: scroll budget (Task 3)

Decision: layout measured
Open: scroll budget not met on the simulator (not a clear pass: run 1 failed both layouts; run 2 passed `measured` exactly at the limit)

Command: `xcodebuild -project Spikes.xcodeproj -scheme SpikeScroll -configuration Release -destination "$SIM" test`
(the scheme's test action also uses Release). Simulator "iPhone 17 Pro", iOS 26.3. Limit: `long <= 2`, `total > 600`.

| Run | `list` | `measured` |
|---|---|---|
| 1 | `long=4 total=9144 worst=41.2` — FAIL | `long=4 total=9049 worst=42.4` — FAIL |
| 2 | `long=3 total=9132 worst=44.4` — FAIL | `long=2 total=9145 worst=46.5` — pass |

- Each test takes about 165 s (60 fast swipes). Both runs exit 65 (`** TEST FAILED **`).
- The two layouts give nearly the same figures: 2 to 4 long frames in about 9,100 counted frames,
  worst gap about 41 to 47 ms. The difference between them is inside the run-to-run noise, so
  the simulator does not show that one layout is better. By the rule of Step 5,
  `testListLayout` did not pass in either run and `testMeasuredLayout` passed in one run, so the
  decision is `measured`. Task 4 Step 3 on the iPhone (limit `long=0`) gives the true figure and
  may replace the line.
- Not found out (no time inside the limit): where the few long frames come from. Because both
  layouts show the same count, they may come from the test harness (XCUITest reads the app's
  accessibility tree between swipes, on the app's main thread, possibly while a scroll still
  decelerates) or from the open folds (one cell of 7,600 pt with 200 labels). A later check:
  count long frames with a manual scroll in Instruments, or log the row index at each long frame.
- Device build: `-configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build`
  exit 0.

### What the spike measures (Task 17 reuses `FrameMeter` and `RowMeasurer`)

- `FrameMeter` (`@MainActor`, a `CADisplayLink` on the main run loop in `.common` mode) counts
  frames only while the list moves: `start()` on `scrollViewWillBeginDragging`, `stop()` on
  `scrollViewDidEndDecelerating` (or `didEndDragging` with no deceleration). `start()` does not
  reset and forgets the previous timestamp, so a pause between swipes is not a long frame.
  `worst` is the largest gap in ms. The label `frame-meter` updates on `stop()` and every 60 frames.
- Swift 6 fact: the display-link target must be a `@MainActor` `NSObject` proxy (it keeps the
  meter weakly). A nonisolated proxy that calls `MainActor.assumeIsolated { meter?.tick(link) }`
  fails to compile ("sending 'link' risks causing data races").
- `RowMeasurer` (`final class …: Sendable`) builds its own `NSTextStorage`/`NSLayoutManager`/
  `NSTextContainer` (line fragment padding 0) per call, so it is safe on any thread. The measured
  layout measures all 2,000 rows in one `Task.detached`, keeps heights in a dictionary by
  `(row id, width, UIContentSizeCategory)`, then applies the snapshot on the main actor.
  `SpikeRow` holds an immutable `NSAttributedString` and is `@unchecked Sendable` for that.
- `MeasuredLayout` (`UICollectionViewLayout`) builds all frames once per height set or width,
  answers `layoutAttributesForElements(in:)` with a binary search, and invalidates only when the
  width changes. The cell skips `preferredLayoutAttributesFitting` in this mode.
- The `list` layout: self-sizing Auto Layout cells with an estimated height of 80.
  **Difference from the plan:** `UICollectionViewCompositionalLayout.list(using:)` does not let
  the estimate be set, so the spike builds the same one-column list from
  `NSCollectionLayoutSection` with `.estimated(80)`.
- Rows (`SpikeRows`, SplitMix64, seed 42): every row with `id % 10 == 5` is an open fold with
  200 step rows of 38 pt (one cell, labels laid out by hand on a rail). The other rows follow
  the mix 40% reply (1 to 12 lines), 20% user, 25% closed fold (two lines), 10% code (3 to 30
  lines), 5% card, so the true share of each kind is 90% of those figures.
