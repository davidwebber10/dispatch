# Dispatch for iPhone: Chat as a native app (design)

Date: 2026-12-08. Status: design, waits for the owner's approval. Target release: 4.22.0 for the
daemon parts; the app has its own version (1.0).

Base: `origin/main` at 4.21.0 (`cafee333`), branch `release/4.22.0`.

## 1. Intent

The owner uses Chat on an iPhone through the web page (the installed PWA). He wants a native app
that is "lightning fast, super quick, intuitive, pleasing", with "all the mobile benefits of a
native build". The app is Chat only: the conversation, the composer, the Inbox and voice. It
connects to the Dispatch daemon as a headless client. It does not show a web page.

Three things the owner named as pain today, and this design removes:

- The web page is slower and less pleasant than a native app.
- He must toggle Tailscale when he is away, and he does not know if it is connected.
- A notification must reach the phone when Chat or a thread has something for him ("a coding
  thread sends me a push when it is done", "basically notify chat").

The first user is the owner, on his own iPhone. Other people must be able to build the app from
this repo and use it with their own Dispatch.

## 2. Goals, non-goals, anti-goals

**Goals**

1. Chat in full: read, send, stream, attach, stop, retry, search, model and account controls.
2. The Inbox in full: every kind of item, copy, read, delete, Send a secret.
3. Voice: talk to Chat, with both audio transports that the daemon has.
4. Notifications through APNs, sent by the owner's own daemon.
5. The app opens with content from its own disk cache, before the network answers.
6. The app reaches the Mac with no VPN toggle, and always shows its connection state.
7. A person with a Mac, Xcode and an Apple ID can build and use the app. Nothing in the repo
   belongs to one person (no team ID, no bundle ID, no key).

**Non-goals for this version**

- Projects, coding threads as full transcripts, terminals, files, automations, plugin pages and
  the Settings pages of Dispatch. The app links out to the web page for these.
- iPad layout, Mac Catalyst, Apple Watch, widgets, Live Activities, a share extension, CarPlay.
- TestFlight and the App Store.
- More than one Dispatch daemon in one app.
- A hosted (business profile) box. That profile refuses Chat (`docs/headless-api.md` section 9).

**Anti-goals** (the app fails if it does these, although it works)

- A web view for any main screen.
- A visible wait on open, or a scroll that stutters while Chat streams.
- A second sign-in system beside the paired devices that Dispatch has.
- A server that the owner must operate for other people's notifications.
- A key, a token or a team ID in git.

## 3. What exists today (measured in the code on 2026-12-08)

- **Chat is one conversation** ("Endless Chat"). There is no list of chats. History and commands
  are HTTP under `/api/endless/*` (`routes/endless.ts`). Live output is on the shared socket
  `WS /api/events`: `endless:message` (one whole row), `endless:delta` (`text` or `thinking`),
  `endless:turn`, `endless:settings`, `endless:signed-out`. Deltas are not replayed: after a
  reconnect a client reloads the tail, the state and the settings.
- **Row kinds**: `user`, `unii` (Chat's reply), `tool`, `echo` (tool result), `work` (a thread
  report or a daemon line), `note`. Media names load from `/api/endless/media/:name`.
- **Send** is `POST /api/endless/send` with `{text, project, images[], files[]}`; attachments are
  base64 in the JSON body. Images: png, jpeg, gif, webp, to 10 MB. Files: pdf, txt, md, csv, json,
  to 20 MB.
- **The Inbox has routes for a client outside the web page**: `/api/inbox*` (`routes/inbox.ts`,
  capability `inbox-v1`, `docs/headless-api.md` section 11). Send a secret is
  `/api/plugins/previews/secrets`.
- **Voice** is `POST /api/voice/session`. A realtime provider takes an SDP offer and returns the
  answer (WebRTC, audio goes from the client to the provider). A pipeline provider returns
  `{transport: 'ws', audio: {sampleRate, format: 'pcm16'}}` and the audio goes over
  `/api/voice/session/<id>/audio` as PCM16 24 kHz. State is `voice:state` on the events socket.
- **Sign-in**: a paired device. `POST /api/access/pair-code` makes a code (8 characters, 5
  minutes, one use). `POST /api/access/login {code}` answers with the cookie `dispatch_access`
  (`v2.<deviceId>.<HMAC>`, 400 days). The gate reads the same cookie on HTTP and on socket
  upgrades. A request with no `Origin` header passes the origin rule, and a request with the
  cookie passes the owner-strict rule. The owner can revoke one device.
- **Push** is Web Push only (`push/service.ts`). Senders: a thread with the bell on that settles
  (`push/notify.ts`, `config.alertsEnabled`), the usage warning, roles, a plugin, sharing. There
  is no APNs code. Chat sends no push. A thread has no tool to notify the owner.
- **There is no native code in the repo.**

## 4. Approaches

| Approach | For | Against |
| --- | --- | --- |
| A. Native Swift, SwiftUI, own network layer (picked) | Meets every goal. Full control of scroll, cache and audio | The largest build. A second client to keep in step with the web client |
| B. The web app in a shell (WKWebView, Capacitor) | Small build, one UI | It is the web page. Fails the intent and the first anti-goal |
| C. React Native | Shares types with the web client | A second toolchain, a bridge under the transcript, less native feel |

The owner picked A (2026-12-08): "super slick super fast native implementation".

Notifications:

| Approach | For | Against |
| --- | --- | --- |
| A. The daemon sends to APNs with the owner's own key (picked) | No relay. Works for any person who builds the app | The owner makes one APNs key |
| B. A relay that the project operates | One key for all installs | A server to run, and other people's notifications pass through it. Needed only for an App Store app |

The owner picked "my iPhone" (2026-12-08), which makes A enough.

## 5. The design

### 5.1 Where the code goes

- `apps/ios/`: new top-level folder, outside the pnpm workspace.
  - `project.yml` for XcodeGen. The `.xcodeproj` is generated and is in `.gitignore`.
  - `Config/Local.xcconfig` (in `.gitignore`) holds `DEVELOPMENT_TEAM` and
    `PRODUCT_BUNDLE_IDENTIFIER`. `Config/Local.example.xcconfig` is in git.
  - `DispatchKit/`: a Swift package with no UI. The wire types, the HTTP client, the events
    socket, the cache, the stores. It builds and tests on the Mac with `swift test`.
  - `App/`: the SwiftUI app target.
  - `scripts/`: `setup.sh` (asks for the team and bundle ID, generates the project),
    `install.sh` (build and install on a connected iPhone), `build-tailscale.sh`.
- Swift 6 with strict concurrency. Deployment target: iOS 26.0.
- Packages: TailscaleKit (section 5.3), one WebRTC binary package (section 5.7), and one Markdown
  parser if the builder wants one. No other package without a reason in the plan.

### 5.2 Pairing and the credential

- First run shows one screen: scan a QR code, or type the address and the code.
- The QR code is the pairing link that Settings > Devices shows today (`<address>/#code=XXXX-XXXX`).
- The app calls `POST /api/access/login {code}`, takes `dispatch_access` from `Set-Cookie`, and
  keeps it in the Keychain (this device only, readable after first unlock, so a notification
  action can send in the background).
- Each request and each socket upgrade sends `Cookie: dispatch_access=<value>`. The app sends no
  `Origin` header. No change to the gate.
- The app sends `User-Agent: Dispatch-iOS/<version> (iPhone)`. `push/label.ts` and the device
  list name such a device "iPhone app".
- A 401 at any time shows the pairing screen again, with the address kept.
- The app reads `GET /api/version` and refuses a daemon that lacks the capabilities of section 6,
  with the text "Update Dispatch on the Mac to 4.22.0 or later".

### 5.3 The connection

- The app keeps one address. A second (fallback) address is optional.
- **Built-in Tailscale** (owner: "can the app have vpn / tailscale control built in?"). iOS does
  not let an app switch the VPN of another app. So the app embeds Tailscale's own Swift package,
  TailscaleKit (`tailscale/libtailscale`, folder `swift`). The app joins the tailnet as its own
  device. The owner signs in one time in the app (the package gives a login URL). All daemon
  traffic then uses `URLSessionConfiguration.tailscaleSession`. The system VPN is not used.
- **This part is behind a test first** (a spike, before the plan commits to it). It passes when,
  on a real iPhone with the Tailscale app off: an HTTP request, the events socket and the
  pipeline voice socket all work; the first byte arrives within 2 seconds of a cold start; and
  the app returns from the background without a new sign-in.
- **If the test does not pass**, the app ships with a direct address only. It then detects "no
  route to the Mac while no VPN interface is up" and says so, with a button that opens the
  Tailscale app. The setup guide explains Tailscale's "VPN On Demand" setting.
- The package is optional at build time (`scripts/build-tailscale.sh` builds the framework; it
  needs Go). Without it the app builds with the direct address only.
- **The status line is always there**, at the top of Chat: connected (with the name of the Mac),
  reconnecting, or the reason it cannot connect. It never shows a spinner alone.
- The app allows plain HTTP (`NSAllowsArbitraryLoads`), because a tailnet or LAN address is plain
  HTTP. The pairing screen warns when the address is plain HTTP and is not a private or tailnet
  address.

### 5.4 The conversation

- **Open**: the app draws the last rows from its cache (SQLite in the app container), then loads
  the tail (`GET /api/endless/messages?limit=60`), the state and the settings together, and
  reconciles by the row number `i`.
- **Live**: one events socket with reconnect (the web client's rules: 8 s connect timeout,
  backoff 500 ms to 5 s, text `ping`). Deltas draw into one live bubble. The `unii` row replaces
  it. Deltas are applied at most one time for each screen frame.
- **Older rows**: `before=<i>` when the scroll nears the top. The scroll position does not move.
- **Search**: `GET /api/endless/search`, a tap jumps with `around=<i>`, and "Back to latest".
- **Rows**: Markdown with tables and code blocks (copy, sideways scroll); a tool call and its
  result as one compact row that opens; a thread report with the thread's name; images and files
  that open in Quick Look. Text is selectable. A long press gives Copy and Share.
- **The transcript is a UIKit collection view inside SwiftUI.** That is the builder's to refine,
  but the budget is fixed (section 8).
- **Chat threads**: a sheet lists the threads that Chat started, in the web client's groups
  (needs you, running, queued, finished), from `GET /api/endless/projects` and the
  `terminal:*` events. A row shows the state and the last line. Actions: the bell, archive, and
  "Open in Dispatch" (the web page). A full thread transcript is not in this version.

### 5.5 The composer

- A text field that grows, with the draft kept across launches.
- Attach from Photos, the camera, Files and the clipboard. The app converts HEIC and other
  formats to JPEG, because the daemon takes png, jpeg, gif and webp only. It refuses a file past
  the daemon's limit before upload, with the limit in the message.
- Send is optimistic: the row shows at once and is confirmed by its `endless:message`. If the
  send fails, the row shows the error and a Retry.
- Stop while a turn runs (`POST /api/endless/stop`); Retry after a failed turn.
- The project pick, as in the web composer.
- A menu for the harness, model, effort, account and fast mode (`GET`/`PUT /api/endless/settings`),
  with the usage text beside each account, as the web Chat menu shows it.
- The slash commands `/model`, `/effort`, `/stop`.
- Dictation is the keyboard's own. The app does not call `/api/transcribe`.
- The Talk button starts voice.
- Haptics on send, on the end of a turn, and on an error.

### 5.6 The Inbox

- A tab with the unread count as its badge (`GET /api/inbox`, `/api/inbox/unread`), kept live by
  `plugin:data` events.
- A detail view for each kind: `command` (one Copy for each line), `link`, `code`, `secret`
  (shown after Face ID; `410` shows "expired"), `steps`, `diff`, `table`, `doc`, `text`, `images`
  (zoom), `files` (Quick Look, Share), `card`.
- Mark read on open; swipe to delete; "Mark all read".
- Send a secret: name and value, `POST /api/plugins/previews/secrets`, then the 6-character ID
  with Copy. The value field is a secure field and is never written to the cache or a log.

### 5.7 Voice

- The app reads `GET /api/voice/status` and uses the transport of the picked provider.
- Realtime provider: WebRTC with a binary package of Google's WebRTC. The app makes the offer,
  posts it, sets the answer.
- Pipeline provider: `AVAudioEngine` with voice processing (echo cancel), PCM16 24 kHz both ways
  on the audio socket, and the `clear` and `played` notes.
- Both: a ping each 15 s, state from `voice:state`, the cards of `voice:send`, interrupt, end.
- The call continues with the screen locked (the audio background mode). The route (speaker,
  earpiece, Bluetooth) follows the system picker.
- One voice session, to Chat. A call to a thread (4.21.0) is not in this version.

### 5.8 Notifications in the app

- The app asks for permission after pairing, with one line that says why.
- It registers its APNs token (section 6.1) at each launch and when the token changes.
- It reports presence (`POST /api/push/presence`) with `view: 'chat'` while Chat is on screen, so
  the daemon does not notify about a reply that the owner is reading.
- A tap opens the right place: a Chat reply or a thread notice opens Chat at that row; a bell
  opens the Chat threads sheet; an Inbox item opens that item.
- A Chat notification has a Reply action (text input). The app sends it in the background.
- The app icon badge is the Inbox unread count.

## 6. Daemon changes (in 4.22.0)

### 6.1 An APNs sender

- `push/apns.ts`: HTTP/2 to `api.push.apple.com` or `api.sandbox.push.apple.com`, with a
  provider token (ES256, the key ID and the team ID), renewed before 50 minutes. Node's own
  `http2` and `crypto`; no new package.
- The key: `PUT /api/push/apns` (owner-strict) with `{keyId, teamId, bundleId, key}` writes
  `<dataDir>/apns.json` (0600). `GET /api/push/apns` answers `{configured, keyId, teamId,
  bundleId}` and never the key. `DELETE` removes it. Settings > Notifications gets an "iPhone
  app" card for this, with a Test button.
- Devices: `POST /api/push/apns/devices` with `{deviceId, token, environment: 'sandbox' |
  'production'}`. They are stored beside the Web Push subscriptions, show in the same list, and
  the same revoke removes them. Apple's `410` and `BadDeviceToken` remove the row. Other errors
  log Apple's reason.
- `PushService.fanOut` sends each notification to Web Push subscriptions and to APNs devices.
  The presence rule is the same for both.
- The payload: `aps.alert {title, body}`, `sound`, `thread-id` (a group for each source), and
  `dispatch: {kind, i?, terminalId?, dropId?}`. A tag becomes `apns-collapse-id`.
- Capability `apns-v1`.

### 6.2 What sends a notification

1. **Chat replied.** When a turn ends (`running` to `idle` or `failed`) and no device reports
   Chat in the foreground: title "Chat", body the first 140 characters of the reply, or
   "Chat stopped with an error".
2. **A thread with the bell on settled.** As today; it now also reaches the app.
3. **A thread notifies the owner: a new tool, `notify`,** in the thread tools
   (`overseer/agency-mcp.ts`), with `{text}` (1 to 500 characters). It does two things:
   - It logs a `work` row in Chat: `[<thread label>] notice: <text>`, with the thread as `ref`.
     The row starts no Chat turn. Chat reads it at its next turn, as it reads a report.
   - It sends a notification. The title is always `<project> · <thread label>`, set by the
     daemon. The body is the text.
   - Limit: 6 for one thread in one hour, then the tool answers with an error that says so.
   - The tool description tells the thread to use it only when the owner asked to be told.
   - Capability `notify-v1`.
4. **A new Inbox item**: title "Inbox", body the item's title. A `secret` item never puts its
   title's value or note in the body.
5. The senders that exist (usage warning, roles, plugins, sharing) reach the app with no change.

"Notify chat" for a thread that Chat started needs nothing new: the thread's report starts a Chat
turn, and the reply notifies through rule 1.

### 6.3 Small changes

- `push/label.ts` and the device list know the app's user agent.
- `POST /api/push/presence` takes `view: 'chat'`.
- `docs/headless-api.md` gets the new routes; a new `docs/ios-app.md` is the setup guide.

## 7. Calls I made (the owner did not decide these; correct any of them)

1. **A notification shows text.** A Chat reply shows its first 140 characters, and a `notify`
   shows the thread's text. Until now a push held only a template ("Completed its task"). The
   text passes through Apple's servers. A switch in Settings > Notifications turns the text off
   ("Chat replied"). Default: on.
2. **`notify` is available to every thread, with a rate limit**, and its title cannot be set by
   the thread. A thread that reads hostile content can then not send a notification that looks
   like it came from Chat or from Dispatch.
3. **A thread's notice goes into Chat's log.** That is my reading of "basically notify chat".
4. **Chat threads are a list, not transcripts**, in this version.
5. **A new Inbox item sends a notification.**
6. **No call to a thread by voice** in this version; voice talks to Chat.
7. **The keyboard's dictation** replaces Dispatch's own dictation in the app.
8. **Plain HTTP is allowed.**
9. **The minimum is iOS 26.**
10. **The app's folder is `apps/ios`**, and XcodeGen makes the project.

## 8. Budgets and tests

**Budgets** (measured on the owner's iPhone, release build)

- Cold start to the cached conversation on screen: 400 ms or less.
- Scroll through 2,000 rows with no frame longer than 2 refresh intervals.
- While Chat streams: at most one layout for each frame, and the scroll stays at the bottom
  unless the owner moved it.
- Tap on Send to the row on screen: one frame.

**Tests**

- `DispatchKit`: `swift test`. Decoders against fixtures recorded from a real daemon (each row
  kind, each event, each Inbox kind); the socket's reconnect; the cache reconcile; the send
  queue.
- Daemon: vitest for the APNs sender (a fake HTTP/2 server), the routes, each rule of 6.2, the
  `notify` limit and title, and that no route returns the key.
- End to end on the simulator against an isolated daemon (a fake `HOME`, its own port; never the
  real `~/.dispatch`): pair, load, send, stream, attach, the Inbox, `xcrun simctl push` for each
  notification kind.
- On the owner's iPhone (the owner's step): a real notification from each rule; voice with each
  transport; the Tailscale test of 5.3; the budgets above.
- A security review by a second reviewer of the design and of the merged branch before the
  release: the APNs key routes, the device token route, `notify`, and the app's Keychain use.

## 9. What the owner must do

- Enrol the iPhone for development: connect it to the Mac, trust it, turn on Developer Mode.
- Make one APNs key in the Apple developer account and give it to Dispatch in Settings >
  Notifications. (The paid Apple Developer Program is needed for notifications.)
- Sign in to Tailscale one time in the app, if the built-in connection ships.

## 10. Left to the builder

- The Markdown renderer, the cache library, the exact view structure, and the visual design
  within the system look (Dynamic Type, dark and light, the system materials).
- Which WebRTC binary package.
- The order of work, as long as the Tailscale test of 5.3 and one real APNs send happen early.
- Names of Swift types and files.
