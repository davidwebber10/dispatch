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
- The Go log shows `logpolicy: using UserCacheDir` and a `BackendLogID`: the node uses
  Tailscale's normal log policy (logs upload to Tailscale's log server). Task 32 may want to
  say so in Settings, or turn it off if the package offers a switch (not checked).

### How to embed

- XcodeGen: `dependencies: [{ framework: ../Frameworks/TailscaleKit.xcframework, embed: true, codeSign: true }]`.
  The framework is not signed when built; "Embed & Sign" signs it with the app. Nothing else
  (no extra linker flag, no bridging header) was needed.
- The node's state folder must exist before `TailscaleNode(config:)`; the spike makes
  `Application Support/tailscale`. With `ephemeral: false` the machine key persists there.

## Spike B: WebRTC (Task 2)

(pending)

## Spike C: scroll budget (Task 3)

(pending)
