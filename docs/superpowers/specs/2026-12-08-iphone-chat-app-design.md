# Dispatch for iPhone: Chat as a native app (design)

Date: 2026-12-08. Status: approved by the owner on 2026-12-08 ("all one release. looks good").
Target release: 4.22.0, one release: the daemon parts, the accounts work of the second design,
and the app (which has its own version, 1.0). 4.22.0 is cut when the app works on the owner's
iPhone.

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
3. Voice: talk to Chat, with the realtime (WebRTC) providers.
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
- The app sends `User-Agent: Dispatch-iOS/<version> (iPhone)`. The two functions that name a
  device (`push/label.ts`, `auth/devices.ts`) name such a device "iPhone app".
- At each launch and each reconnect the app calls `GET /api/whoami`. If the answer does not name
  the app's own device, the app shows the pairing screen again, with the address kept. (Over a
  tailnet the gate admits the owner's devices with no cookie, so a revoked app gets a 401 only on
  a write. The app must not wait for that.)
- The app reads the capabilities from `GET /api/host-context` and the version from
  `GET /api/state/update` (`currentVersion`). It refuses a daemon that lacks the capabilities of
  section 6, with the text "Update Dispatch on the Mac to 4.22.0 or later".

### 5.3 The connection

- The app keeps one address. A second (fallback) address is optional.
- **Built-in Tailscale** (owner: "can the app have vpn / tailscale control built in?"). iOS does
  not let an app switch the VPN of another app. So the app embeds Tailscale's own Swift package,
  TailscaleKit (`tailscale/libtailscale`, folder `swift`). The app joins the tailnet as its own
  device. The owner signs in one time in the app (the package gives a login URL). All daemon
  traffic then uses `URLSessionConfiguration.tailscaleSession`. The system VPN is not used.
- **This part is behind a test first** (a spike, before the plan commits to it). It passes when,
  on a real iPhone with the Tailscale app off: an HTTP request, the events socket and a web view
  through the same connection (section 5.4) all work; the first byte arrives within 2 seconds of a cold start; and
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
- **Rows**: Markdown with tables and code blocks (copy, sideways scroll); tool calls in the
  Pretty design (section 5.4.1); a thread report with the thread's name; images and files that
  open in Quick Look. Text is selectable. A long press gives Copy and Share.
- **The transcript is a UIKit collection view inside SwiftUI.** That is the builder's to refine,
  but the budget is fixed (section 8).
- **Threads**: a sheet lists the threads that Chat started, and any other thread with the bell
  on, in the web client's groups (needs you, running, queued, finished), from
  `GET /api/endless/projects` and the `terminal:*` events. A row shows the state, and the
  question when the thread waits for an answer. Actions: the bell, archive, and Open.
- **Open shows the thread's page of the web client in a web view inside the app.** The web view
  uses the app's own connection and credential, so it works with the Tailscale app off. This is
  the one web view in the app, it is a secondary screen, and it is a stopgap until threads are
  native. The owner can also ask Chat to answer a thread; Chat has the tools for that.

### 5.4.1 Tool calls: the Pretty design, kept

The owner said on 2026-12-08: "i like the tool call work we've done in pretty. please retain
that." The app draws tool calls as the web client's Pretty views draw them today (look `G`,
the phone layout). It does not invent a new design. The mockups are screens 12 to 17 in
`mockups/ios-chat/`. The source of truth is the web code, and the builder ports its rules:
`packages/web/src/components/tabs/chat/timeline/activityFold.tsx`, `toolLook.ts`,
`toolLookViews.tsx`, `components/common/Marquee.tsx`, `components/tabs/ToolCall.tsx`,
`components/tabs/toolViews/registry.tsx` and `lib/toolCallsMode.ts`.

- **The fold row.** A run of tool calls between two pieces of text folds under one row. Text,
  images, questions and cards never fold.
  - While it runs: a spinner, the live step in words ("Reading SearchSelect.tsx", or the command
    of a shell call), and a small second line with the time and the count ("34s · 6 steps").
    The time is the time that the app saw. A run that the app did not see start shows no time.
  - When it is done: one quiet line, "Worked 48s · 7 steps · 2 read · 2 edited", and a second
    line with the "1 failed" badge (amber; red only when the turn ended in error), the edit
    figure (+16 −4, only when each edit gives one) and up to 5 small icons for the kinds of
    work.
- **The line moves left and right, and a finger drags it.** A line that does not fit is not cut
  with an ellipsis. It fades at its cut edge (22 pt). After 3 s it moves slowly (30 pt each
  second) to its end, waits 2 s, and moves back. A finger holds the line and drags it sideways;
  1 s after the finger lifts, the line continues from that position. A move of less than 8 pt is
  a tap. A vertical move stays the scroll of the transcript. Reduce Motion: the fade stays, the
  line never moves by itself, and the drag still works.
- **A tap on the fold row opens the steps** under it: one compact row for each call, on a rail.
  A row has the icon of its kind (read, edit, run, search, web, helper agent, tool server), its
  title in words, its arguments in small mono text, and a figure at the right: lines, matches,
  `+12 −3`, `exit 1`, or the time while it runs. A thin line joins each icon to the next icon.
  An MCP call shows its server and its action in words ("Google Analytics · Run report"). The
  words come from the same rules as the web client (`stepKind`, `stepPhrase`, `describeCall`,
  `quietExit`): a search with no match is "no match", not a failure.
- **A tap on a step opens its details** in a shelf under the row: tabs Input and Output with
  mono text (the shelf scrolls inside itself above 360 pt, and code scrolls sideways), and
  "View file" when the call names a file. The four views that the web client has are kept: an
  edit shows its diff, the plan tool shows its list, a web call shows its page facts, and a
  query shows its rows. A long press on the shelf gives Copy.
- **State.** The open state of a fold and of a step is kept by the id of the call, so a row
  stays open while new calls arrive and after the list draws again. A step that the owner opened
  keeps its fold open. A second tap closes. An open or a close must not move the row under the
  finger.
- **Hidden and Shown.** The Chat menu keeps the web client's choice: Hidden (the default, the
  fold) or Shown (each fold open, each call as its row). The choice is stored in the app.
- **Budget.** The rail and the rows are drawn by the cell itself (no web view). An open fold of
  200 steps must scroll inside the budget of section 8.

### 5.5 The composer

- A text field that grows, with the draft kept across launches.
- Attach from Photos, the camera, Files and the clipboard. The app converts HEIC and other
  formats to JPEG, because the daemon takes png, jpeg, gif and webp only. It refuses a file past
  the daemon's limit before upload, with the limit in the message.
- Send is optimistic: the row shows at once and is confirmed by its `endless:message`, matched
  by a client id (section 6.3). If the send fails, the row stays with the error and a Retry. The
  Retry sends the same client id, so a message that the daemon did accept cannot start a second
  turn. The app does not send a message later by itself: a message written offline waits for the
  owner's tap.
- Stop while a turn runs (`POST /api/endless/stop`); Retry after a failed turn.
- The project pick, as in the web composer.
- A menu for the harness, model, effort, account and fast mode (`GET`/`PUT /api/endless/settings`),
  with a short usage text beside each account (`5h 41% · wk 59%`), which the app makes from
  `GET /api/usage-limits/summary`.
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

- The app reads `GET /api/voice/status`. Voice works with a realtime provider (OpenAI Realtime,
  the default, or GPT-Live): WebRTC with a binary package of Google's WebRTC. The app makes the
  offer, posts it to `POST /api/voice/session`, and sets the answer. The audio goes from the
  phone to the provider.
- When the picked provider is a pipeline provider (Cartesia, ElevenLabs, Deepgram), the Talk
  button says that voice in the app needs a realtime provider for now. The pipeline transport
  (PCM on the daemon's audio socket) is not in this version: no pipeline provider has run from
  end to end yet (`docs/voice-mode.md`).
- A ping each 15 s, state from `voice:state`, the cards of `voice:send`, interrupt, end.
- The call continues with the screen locked (the audio background mode). The route (speaker,
  earpiece, Bluetooth) follows the system picker.
- One voice session, to Chat. A call to a thread (4.21.0) is not in this version.

### 5.8 Notifications in the app

- The app asks for permission after pairing, with one line that says why.
- It registers its APNs token (section 6.1) at each launch and when the token changes.
- It reports presence (`POST /api/push/presence`) with `view: 'chat'` while Chat is on screen
  (section 6.2 has the rule).
- A tap opens the right place: a Chat reply or a thread notice opens Chat at that row; a bell
  opens the Threads sheet at that thread; an Inbox item opens that item.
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
- Devices: `POST /api/push/apns/devices` with `{token, environment: 'sandbox' | 'production'}`.
  The route needs the cookie of a signed-in device; a request that the gate admitted with no
  credential is refused. The device id is the id in that cookie, never a value in the body. One
  signed-in device has at most one token.
- The token shows in Settings > Notifications with the other subscriptions, and can be removed
  there. A revoke of the signed-in device (Settings > Devices) removes its token too, and so
  does "end every device" and `dispatch access rotate`. So a phone that the owner revoked gets
  no more text.
- Apple's `410` and `BadDeviceToken` remove the row. Other errors log Apple's reason.
- `PushService.fanOut` sends each notification to Web Push subscriptions and to APNs devices.
  The presence rule is the same for both.
- The payload: `aps.alert {title, body}`, `sound`, `thread-id` (a group for each source), and
  `dispatch: {kind, i?, terminalId?, dropId?}`. A tag becomes `apns-collapse-id`.
- Capability `apns-v1`.

### 6.2 What sends a notification

1. **Chat replied.** When a turn ends with a reply or with a failure: title "Chat", body the
   first 140 characters of the reply, or "Chat stopped with an error". A turn that the owner
   stopped sends nothing. The presence rule for this sender is for all devices together: if any
   device reported Chat in the foreground in the last 90 seconds, no device is notified. So a
   reply that the owner reads on the Mac does not ring the phone.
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

Each sender goes to Web Push subscriptions and to APNs devices. An iPhone that has the installed
web page with notifications on, and also the app, gets each one two times. The setup guide tells
the owner to remove the web page's subscription in Settings > Notifications.

"Notify chat" for a thread that Chat started needs nothing new: the thread's report starts a Chat
turn, and the reply notifies through rule 1.

### 6.3 Small changes

- The two device-name functions know the app's user agent.
- `POST /api/push/presence` takes `view: 'chat'`. The web client reports it too, for each browser
  (today it reports presence only when notifications are on in that browser, and never Chat). It
  reports the foreground only while the page is visible and the owner used it in the last 3
  minutes, so an open tab on a Mac that nobody uses does not silence the phone.
- `POST /api/endless/send` takes an optional `clientId` (to 64 characters). The first `user` row
  of that message carries it in its `endless:message`. A second send with the same `clientId`
  inside 10 minutes starts no turn and answers `200 {ok: true, duplicate: true}`.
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
4. **Threads are a list, and a thread opens in a web view inside the app**, in this version.
5. **A new Inbox item sends a notification.**
6. **Voice talks to Chat, with a realtime provider only.** No call to a thread, and no pipeline
   provider, in this version.
7. **The keyboard's dictation** replaces Dispatch's own dictation in the app.
8. **Plain HTTP is allowed.**
9. **The minimum is iOS 26.**
10. **The app's folder is `apps/ios`**, and XcodeGen makes the project.
11. **A reply that the owner reads on any device rings no device** (the rule of 6.2).
12. **A message written offline is not sent later by itself.**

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
  with a client id and its Retry.
- Tool calls (5.4.1): the words of a call and of a fold are tested against the web client's own
  cases. Port the tables of `activityFold.test.tsx`, `toolLook.test.tsx` and
  `foldRowPhone.test.tsx` (kind, phrase, figure, "no match", the failed count) to `swift test`,
  so the two clients give the same line for the same call. The drag has unit tests for its
  three rules (8 pt before a drag, a vertical move is a scroll, the line continues from where
  the finger left it).
- Daemon: vitest for the APNs sender (a fake HTTP/2 server), the routes, each rule of 6.2, the
  `notify` limit and title, and that no route returns the key.
- End to end on the simulator against an isolated daemon (a fake `HOME`, its own port; never the
  real `~/.dispatch`): pair, load, send, stream, attach, the Inbox, `xcrun simctl push` for each
  notification kind.
- On the owner's iPhone (the owner's step): a real notification from each rule; voice with a realtime
  provider; the Tailscale test of 5.3; the budgets above.
- A security review by a second reviewer of the design and of the merged branch before the
  release: the APNs key routes, the device token route, `notify`, the app's Keychain use, the
  web view's credential, and this fact: over a tailnet the gate admits the owner's devices with
  no cookie, so the app with built-in Tailscale is such a device.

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
