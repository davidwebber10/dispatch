# Dispatch for iPhone

Dispatch for iPhone is a native app for the Chat of Dispatch. Dispatch runs on your Mac. The app
connects to it over your network, over Tailscale, or over an `https` address. The app shows the
conversation, the composer, the Inbox, voice, the Threads sheet and notifications.

The app is open source. You build it with your own Apple account. Git holds no team id, no bundle
id of a person and no key.

The owner's short setup guide is [docs/ios-app.md](../../docs/ios-app.md). This file has all the
details.

## What you need

- A Mac with Xcode 27 or later. Install it from the App Store and open it one time.
- XcodeGen. Install it with `brew install xcodegen`.
- An Apple ID. A free Apple account is enough for the app. Notifications need the paid Apple
  Developer Program (see "Free or paid Apple account" below).
- An iPhone with iOS 26 or later, and a USB cable.
- Dispatch 4.22.0 or later on the Mac. The app does not pair with an older Dispatch: it says
  "Update Dispatch on the Mac to 4.22.0 or later".
- Go, only for built-in Tailscale. Install it with `brew install go`.

## Free or paid Apple account

| | Free Apple account | Paid Apple Developer Program |
|---|---|---|
| The app works | Yes | Yes |
| Notifications | No | Yes |
| How long the app works | 7 days. Then install it again with `scripts/install.sh`. | One year (the profile renews when you install again) |
| The first launch | Trust the developer one time on the iPhone (step 5 of "Build and install") | No extra step |

A free account cannot sign an app that has notifications (the `aps-environment` entitlement). Use
the switch `DISPATCH_PUSH = NO` for a free account (see "The two build switches").

## The two build switches

| Switch | Where | What it does | When to use it |
|---|---|---|---|
| `DISPATCH_PUSH` | `Config/Local.xcconfig` (`scripts/setup.sh` asks), or `scripts/install.sh --no-push` for one build | `YES`: the app has notifications. `NO`: the app is signed with no notification entitlement and never asks for notifications. All else works. | `NO` with a free Apple account. `YES` with the paid programme. |
| `DISPATCH_TAILSCALE` | Set by `scripts/setup.sh` and `scripts/install.sh` from the files on disk, or `scripts/install.sh --no-tailscale` for one build. By hand: `DISPATCH_TAILSCALE=true xcodegen generate` (after `scripts/build-tailscale.sh`). A plain `xcodegen generate` makes a project with no built-in Tailscale, and it does not say so. | `true`: the app has built-in Tailscale (it joins your tailnet by itself; the Tailscale app is not necessary). `false`: the app uses the address that you type, directly. | `true` only when `Frameworks/TailscaleKit.xcframework` exists (made by `scripts/build-tailscale.sh`, which needs Go). Without the framework the app builds with the direct address only. The scripts print `Built with built-in Tailscale` or `Built without built-in Tailscale: …`. |

The flags `--no-push` and `--no-tailscale` of `scripts/install.sh` change only that build. They do
not change `Config/Local.xcconfig`.

## Build and install

1. Add your Apple ID to Xcode. Open **Xcode › Settings › Accounts**, click **+**, select
   **Apple Account**, and sign in. Your team shows in the list. A free account shows as
   "(Personal Team)".
2. Find your team id (10 characters, letters and digits):
   - Paid programme: open <https://developer.apple.com/account>, then **Membership details**. The
     value is **Team ID**.
   - Free account: in **Xcode › Settings › Accounts**, select your team and click
     **Manage Certificates…**. If the list has no **Apple Development** certificate, click **+** and
     select **Apple Development**. Then open the app **Keychain Access** on the Mac, find the
     certificate "Apple Development: <your name>", and open it. The **Organizational Unit** is
     your team id.
3. Run the setup script in this folder (`apps/ios`):

   ```bash
   scripts/setup.sh
   ```

   It asks three questions: the team id, a bundle id (for example `com.yourname.dispatch`; it must
   be unique for Apple, so use your own name), and "Is your Apple team a paid Apple Developer
   Program team? [Y/n]". It writes `Config/Local.xcconfig` and generates `Dispatch.xcodeproj`.
   When it worked, you see `Wrote Config/Local.xcconfig (notifications: YES).` (or `NO`) and
   `Generated Dispatch.xcodeproj (built-in Tailscale: false).` (or `true`).
   You can also give the values on the command line:
   `scripts/setup.sh --team <your team id> --bundle com.yourname.dispatch --no-push`.
4. Prepare the iPhone:
   1. Connect the iPhone to the Mac with the cable.
   2. Unlock the iPhone. When the iPhone asks "Trust This Computer?", tap **Trust** and type the
      passcode.
   3. On the iPhone, open **Settings › Privacy & Security › Developer Mode** and turn it on. The
      iPhone restarts. After the restart, tap **Turn On** and type the passcode.
      (The **Developer Mode** row shows only after the Mac connected to the iPhone one time. If it
      is not there, open Xcode with the iPhone connected, and look again.)
5. Build and install:

   ```bash
   scripts/install.sh
   ```

   The first build takes some minutes. When it worked, the last lines are
   `Installed Dispatch on "<your iPhone>".` and
   `Next: Open Dispatch on the iPhone. Type the address and the code.`
   - The script makes a Release build. `--debug` makes a Debug build (the test scenes and the debug tools,
     for development).
   - `--device "<name or id>"` picks one iPhone when more than one is connected.
   - `--no-push` and `--no-tailscale` change the two switches for this build only.
6. Free account only: the first launch shows "Untrusted Developer". On the iPhone, open
   **Settings › General › VPN & Device Management**, tap your Apple ID under
   **Developer App**, and tap **Trust "<your Apple ID>"**. Then open Dispatch again.

The messages of `scripts/install.sh`, and what to do:

| Message | What to do |
|---|---|
| `Run scripts/setup.sh first.` | Do step 3. |
| `Config/Local.xcconfig has no team id. Run scripts/setup.sh again.` | Do step 3 again. |
| `XcodeGen is not installed. …` | Run `brew install xcodegen`. |
| `Xcode is not installed. …` or `The active developer folder is not Xcode. …` | Install Xcode, then run `sudo xcode-select -s /Applications/Xcode.app`. |
| `No iPhone is connected. …` | Connect the cable, unlock the iPhone, and tap **Trust**. |
| `More than one iPhone is connected. Pick one with --device:` | Run one of the lines that the script prints. |
| `Developer Mode is off on "<name>". …` | Do step 4.3. |
| `"<name>" is locked. …` | Unlock the iPhone. |
| `A free Apple account cannot sign notifications. …` | Run `scripts/install.sh --no-push`, or `scripts/setup.sh --no-push` for each later build. |
| `Xcode is not signed in to the Apple account of this team, …` | Open **Xcode › Settings › Accounts** and sign in (step 1). |
| `Xcode could not register "<name>" with your Apple team …` | Connect the iPhone with the cable and unlock it. The script registers a new iPhone with your team by itself. |
| `The provisioning profile of the build does not include "<name>". …` | Open **Xcode › Settings › Accounts** and sign in, connect the iPhone and unlock it, and run the script again. |
| `"<name>" refused the install. …` | Connect the iPhone, unlock it, and tap **Trust** if it asks. |

## Pair

1. On the Mac, open Dispatch in a browser (for example `http://localhost:3456`).
2. Open **Settings › Devices & access**.
3. In **Address the phone will use**, check the address. Use the address that the iPhone will use
   (see "Addresses").
4. Click **Make a code**. Dispatch shows a code (`XXXX-XXXX`) and a QR code. The code works one
   time, for 5 minutes.
5. On the iPhone, open Dispatch. The screen "Connect to your Mac" shows.
6. Point the camera at the QR code. Or tap **Type the address**, type the address and the code,
   and tap **Connect**.
7. Chat opens. The line at the top shows the name of the Mac with a green dot.
8. On the Mac, **Settings › Devices & access** now lists the iPhone.

## Addresses

Use built-in Tailscale (after the first pairing) or an https address. Plain http works on a home
network that you trust, with the limits below.

The app sends its sign-in (a cookie) with its requests. On plain `http`, the app first asks the
address to prove that it is your Mac. The Mac proves it with a secret that only your Mac and this
iPhone know, and the app checks the proof. Before a good proof, the app sends no sign-in to the
address and opens no thread page from it. The app asks again at each return to the foreground, at
each change of the network, and after each connection error. "Each change of the network" means a
change of interface, gateway or status that iOS reports. After a good proof, the app sends the
sign-in with no new check for up to 10 minutes.

An open thread page does not reload after 10 minutes. The app proves again at minute 9. The page
reloads at a return from the background, at a change of the network, and when a proof fails. In the
background, the app closes the thread page and forgets the proof. Before the page gets the sign-in,
its own web view asks the address for a proof.

| Address | Example | What protects the sign-in | What the app does |
|---|---|---|---|
| Built-in Tailscale | the Tailscale address of the Mac, with **Built-in Tailscale** on | Tailscale encrypts the traffic and checks both devices. | Sends the sign-in with no proof. |
| `https` | `https://dispatch.example.com` | The certificate of the Mac. | Sends the sign-in with no proof. |
| Plain `http`: a Tailscale address, a Wi-Fi address, a `.local` name | `http://mini.tail1a2b.ts.net:3456`, `http://100.101.102.103:3456`, `http://192.168.1.20:3456`, `http://mini.local:3456` | The proof. On another network, another machine can have the same address: it cannot make the proof, so it gets no sign-in. | Pairs with no question. Proves the address before it sends the sign-in. |
| Plain `http` on a public address | `http://203.0.113.7:3456` | The proof, but other people can read the traffic. | Shows "This address uses plain HTTP on a public network. Other people can read the traffic." and asks "This address is not encrypted and is not on your tailnet or your Wi-Fi network. The code and your messages could be read on the way. Pair anyway?" **Cancel** is the default. |

What the proof does not stop:

- The proof does not encrypt the traffic. On plain `http`, a machine can relay the proof to your
  Mac and then get the conversation and the sign-in. This machine can be any machine that can see
  the traffic. It can also be any machine that sits at the Mac's address and can reach the Mac's
  port: on the same Wi-Fi, on a shared tailnet, or behind a public name. Only `https` or built-in
  Tailscale stops this.
- The first pairing has no proof, because the iPhone has no secret yet. On plain `http`, the
  pairing code goes in clear to the machine that answers at the address. On a network that you do
  not trust, that machine can use the code on your Mac within 5 minutes. It then becomes a device
  of the owner on your Mac. It can also act as your Mac to the iPhone.

So:

1. The first pairing cannot use built-in Tailscale: the node starts only after a pairing. Do the
   first pairing at home, or with an `https` address. Away from home, turn on the Tailscale app's
   VPN for the first pairing (its traffic is encrypted). After the pairing, turn on **Built-in
   Tailscale** in the app. Then the Tailscale app's VPN is not necessary.
2. Did you pair on plain `http` on a network that you do not trust? Open **Settings › Devices &
   access** on the Mac. Revoke each device that you do not know.
3. The pairing screen shows "Not encrypted. Pair only on a network that you trust." under a plain
   `http` address.

If a machine answers at the address but cannot make the proof, the Connection sheet says "A machine
answered at this address, but it is not your Mac. Dispatch sent no sign-in to it." Tap
**Try again** on a network that you trust. **Pair again** ends the pairing on this iPhone.

**Settings › Fallback address** (in the app) takes only an `https` or a Tailscale address. The app
tries it when the first address gives no answer two times in a row. A plain `http` fallback (a
Tailscale address) gets no sign-in before it proved that it is your Mac, and its answer never ends
the pairing.

## Notifications

Notifications need the paid Apple Developer Program and `DISPATCH_PUSH = YES`.

1. Make an APNs key:
   1. Open <https://developer.apple.com/account> and select **Certificates, Identifiers & Profiles**.
   2. Select **Keys**, then **+**.
   3. Type a name (for example "Dispatch push"), and select **Apple Push Notifications service (APNs)**.
      If a **Configure** button shows, select the environment **Sandbox & Production**, and save.
   4. Click **Continue**, then **Register**.
   5. Click **Download**. You get a file `AuthKey_<Key ID>.p8`. Apple lets you download it one
      time only: keep it in a safe place.
   6. Write down the **Key ID** (10 characters, on the same page) and your **Team ID**
      (**Membership details**).
2. Give the key to Dispatch on the Mac:
   1. In the browser on the Mac, open **Settings › Notifications**. Find the group **iPhone app**.
   2. Type the **Key ID**, the **Team ID** and the **Bundle ID** (the bundle id of your build, the
      one in `Config/Local.xcconfig`).
   3. Open the `.p8` file in TextEdit, copy all its text (with the `-----BEGIN PRIVATE KEY-----`
      line), and paste it into the big field.
   4. Click **Save key**. The row shows **Saved**, with the key id, the team id and the bundle id.
3. On the iPhone, after the first pairing, the app asks "Dispatch can tell you when Chat replies,
   when a thread is done, and when the Inbox has a new item." Tap **Turn on notifications**, then
   **Allow**. (Later: the app's **Settings › Notifications**.)
4. Send a test. On the Mac: **Settings › Notifications › iPhone app › Send a test**. Or in the
   app: **Settings › Send a test notification**. The iPhone shows "Dispatch · Test notification".
5. If the web page of Dispatch is also on this iPhone (added to the Home Screen) with
   notifications on, each notification comes two times. On the Mac, open
   **Settings › Notifications** and remove the row of the web page.

Make the key as narrow as Apple permits:

- If Apple offers a choice of key configuration (**Team Scoped** or **Topic Specific**), select
  **Topic Specific** and the bundle id of your build. The key then works for this app only.
- Make the key in a personal team, not in a company team with other apps.

Dispatch keeps the key in its data folder on the Mac. Each agent that runs on the Mac with a shell
can read that file. A person who has the key can send notifications to the apps of that team (all
of them, if the key is team scoped). If you think that someone has the key, revoke it at Apple:
**Certificates, Identifiers & Profiles › Keys**, select the key, and click **Revoke**. Then make a
new key and save it on the Mac again.

The APNs environment: a build that Xcode or `scripts/install.sh` signs uses Apple's sandbox. A
TestFlight or App Store build uses production. The app reads its own signature and tells the Mac
which one to use. You do not set it.

**Settings › Show message text** (in the app) turns the text of Chat replies and thread notices off
in notifications. The text then does not pass through Apple's servers.

## Reach the Mac away from home

There are two ways.

**Built-in Tailscale (the app is its own device on your tailnet).** Turn it on after the first
pairing. The node starts only after a pairing.

1. Install Go: `brew install go`.
2. In this folder, run `scripts/build-tailscale.sh`. It takes about one minute. It ends with exit 0
   and `Frameworks/TailscaleKit.xcframework` exists. Exit 3 means that Go is not installed.
3. Run `scripts/install.sh` again. It prints `Generate the project (built-in Tailscale: true).`
4. In the app, tap the status line at the top of Chat. The Connection sheet opens.
5. Turn on **Built-in Tailscale** and tap **Sign in to Tailscale**. Sign in to Tailscale in the page
   that opens.
6. The state line says "Connected to <your tailnet> as <address>". The **Route** row says
   "Built-in Tailscale".
7. The iPhone shows in the Tailscale admin console as `dispatch-iphone`. To remove it, open
   <https://login.tailscale.com/admin/machines>, find `dispatch-iphone`, and select
   **Remove** in its menu.

When the built-in route gives no answer two times in a row, the app uses the direct address, and
tries the built-in route again after 30 s, 60 s, then each 120 s, and at each return to the
foreground. **Sign out of Tailscale** in the Connection sheet signs the iPhone out of the tailnet.
"Disconnect this iPhone", a revoke on the Mac, and **Pair again** sign it out too, when no other
server of the app has a pairing: the app logs the
node out at Tailscale's control server (5 s at most) and deletes the node's keys on the iPhone. If
the control server did not answer, the pairing screen says "Remove dispatch-iphone in the Tailscale
admin console." Then remove it there.

**The Tailscale app with VPN On Demand (no Go, no extra build).**

1. Install the Tailscale app from the App Store and sign in.
2. In the Tailscale app, open **Settings › VPN On Demand** and turn it on. The iPhone then starts
   the tailnet when an app needs it.
3. Pair Dispatch with the Tailscale address of the Mac (`http://<mac>.<tailnet>.ts.net:3456`).
4. When the Tailscale app is off, the status line says "Tailscale off" and shows
   **Open Tailscale**.

## Limits

- A daemon behind `DISPATCH_BASE_PATH` (an address with a path) is not supported. The pairing
  screen says "Use the address only, with no path."
- iOS 26 or later, and an iPhone only (no iPad layout).
- More than one server: tap the line at the top of Chat, then **Servers › Add a server**. Only the
  server in use connects. A notification of a daemon older than `apns-from-v1` cannot name its
  server: with two or more servers a tap of it opens the app only, and its Reply is not sent.
- A reply in progress does not stream again after a reconnect in the middle of it. It shows when it
  ends.
- Voice needs a voice key on the Mac (**Settings › Voice** in Dispatch on the Mac).
- A free Apple account: no notifications, and the app stops after 7 days until you install it
  again.

## What a paired iPhone can do

A paired iPhone has your full rights on Dispatch on the Mac, the same as a browser that is signed
in. It is not limited to Chat: it can start threads, read their output, and change settings.

If you lose the iPhone:

1. In Dispatch on the Mac, open **Settings › Devices & access** and revoke the iPhone.
2. In the Tailscale admin console (<https://login.tailscale.com/admin/machines>), remove
   `dispatch-iphone`.
3. If the iPhone had no passcode, also run `./bin/dispatch access rotate` on the Mac. It makes a new
   access token and signs out every device.

## Privacy and security

- **The credential.** The sign-in cookie is in the iPhone's Keychain, on this device only, readable
  after the first unlock (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). It is never in a
  file, a log or a backup.
- **The conversation cache.** The last 2,000 rows of Chat are in a SQLite file in the app's own
  folder (Application Support, not in a backup), with iOS file protection.
- **What a Disconnect deletes.** "Disconnect this iPhone", **Pair again**, and a revoke on the Mac
  delete on the iPhone: the sign-in, the conversation cache, the messages that wait to be sent (the
  Outbox), the pictures and files of Chat (Caches/media), the Inbox files and their previews, and
  the keys of the built-in Tailscale node. The address stays. A revoke on the Mac takes effect on
  the iPhone the next time that the app reaches the Mac. On a plain `http` address the app cannot
  tell a revoke from another machine: it shows "Another machine answers at this address", and you
  tap **Pair again**.
- **No analytics.** The app sends nothing to a third party. It talks only to your Mac, plus Apple's
  push service when notifications are on, plus Tailscale's control server and Tailscale's relay
  servers (DERP) when built-in Tailscale is on. The relay servers carry encrypted traffic when the
  two devices have no direct path.
- **Plain http.** The app allows plain http to any address (`NSAllowsArbitraryLoads`), because you can
  type a tailnet name, a Wi-Fi address or another name of your network, and a narrower setting does not
  cover all of them. The app sends no sign-in on plain http before the address proved that it is your
  Mac (see "Addresses").
- **Tailscale logs.** `scripts/build-tailscale.sh` builds the library with the log upload left out
  (the build tag `ts_omit_logtail`), and checks the device library for the name of Tailscale's log
  server. The app's Settings say so.
- **Photos.** The app writes a new image before it sends a photo: the location data (GPS) and the
  maker notes of the photo do not go to the Mac.
- **Keyboards.** The app refuses keyboards of other companies in the whole app, so that no other
  company's keyboard sees a secret or a message.
- **Secrets.** A secret of the Inbox shows only after Face ID or the passcode. It is never in the
  cache, a log or the pasteboard history (a copy leaves the clipboard after 60 seconds, and stays
  on this iPhone).

## Troubleshooting

The pairing screen:

| Text | Cause | What to do |
|---|---|---|
| `Type the address of the Mac, for example mini.tail1a2b.ts.net:3456.` | The address field is empty or is not an address. | Type the address. |
| `The port must be a number from 1 to 65535.` | The port is not correct. | Use the port of Dispatch (3456 by default). |
| `Use the address only, with no path.` | The address has a path (`/x`) or a query. | Remove the path. A daemon behind `DISPATCH_BASE_PATH` is not supported. |
| `That code is not correct, or it is too old. Make a new code on the Mac.` | A typing error, a used code, or a code older than 5 minutes. | Make a new code (**Settings › Devices & access › Make a code**). |
| `Too many tries. Wait one minute.` | Too many wrong codes. | Wait one minute. |
| `<host> does not answer like Dispatch. Check the address.` | Another program answers at that address and port. | Check the address and the port. |
| `Cannot reach <host>.` | No answer: the Mac is off, Dispatch does not run, or the phone is on another network. | Check that `./bin/dispatch status` on the Mac says HTTP reachable, and that the phone can reach the Mac. |
| `The Mac's address sent the app to another address.` | The address answers with a redirect (often a proxy or a sign-in page). | Use the address of Dispatch itself. |
| `Update Dispatch on the Mac to 4.22.0 or later` | Dispatch on the Mac is older than 4.22.0: it does not name the device. | In the root folder of your Dispatch checkout on the Mac, run `./bin/dispatch update`. |
| `The Mac did not answer. Remove this iPhone on the Mac: Dispatch › Settings › Devices & access.` | "Disconnect this iPhone" got no answer from the Mac. | Remove the iPhone in that list on the Mac. |

The status line and the Connection sheet (tap the status line). The status line is one short line; the sheet says more:

| Text | Cause | What to do |
|---|---|---|
| `Connecting to <Mac>` / `Reconnecting to <Mac>` | The app opens the link. | Wait a few seconds. |
| `No network` | The iPhone has no network. | Turn on Wi-Fi or mobile data. |
| `Tailscale off` | The address is a Tailscale address, and no VPN is up. | Tap **Open Tailscale** and turn it on, or use built-in Tailscale. |
| `<Mac> does not answer` | The Mac is asleep, off, or not on this network. | Wake the Mac. Check the network. |
| `Dispatch is not running` | The Mac answers, but nothing listens on the port. | On the Mac: `./bin/dispatch status`, then `./bin/dispatch restart`. |
| `Unreadable answer` | A proxy or another program answers. | Check the address. |
| `Certificate not trusted` | The `https` certificate is not valid for the iPhone. | Fix the certificate, or use a Tailscale address. |
| `Not your Mac` | A machine answered on plain `http`, but it could not prove that it is your Mac. The app sent no sign-in to it. The Mac gives the same answer after a revoke of this iPhone or a reset of the access. | Go to a network that you trust, and tap **Try again**. If you revoked this iPhone or reset the access, tap **Pair again**. |
| `Update Dispatch` | The address has no proof route: Dispatch on the Mac is older than 4.22.0 (or another program answers). The sheet says "If this is your Mac, update Dispatch on the Mac to 4.22.0 or later." | Run `./bin/dispatch update` on the Mac. |
| `Pair again` | The iPhone was paired with a Dispatch older than 4.22.0. Its sign-in cannot be proven. | Tap **Pair again**, and pair with a new code. |

Built-in Tailscale (the state line in the Connection sheet):

| Text | What to do |
|---|---|
| `Off. Not signed in to Tailscale.` | Turn on the switch and sign in. |
| `Waiting for you to sign in to Tailscale` | Finish the sign-in in the page. |
| `Signed in. The admin of your tailnet must approve this iPhone.` | Approve `dispatch-iphone` in the Tailscale admin console. |
| `The sign-in address was not Tailscale's.` | The app refused a sign-in page that is not on `login.tailscale.com` or `controlplane.tailscale.com`. Try again. |
| `The Tailscale node stopped. Turn the switch off and on to start it again.` | Do that. |

## The targets

`project.yml` has these targets:

| Target | Folder | What it is | Bundle id |
|---|---|---|---|
| `Dispatch` | `App/`, `Shared/` | The app. | Yours, from `Config/Local.xcconfig` |
| `CaptureExtension` | `CaptureExtension/`, `Shared/` | The capture extension of the Camera Control (an ExtensionKit extension at `com.apple.securecapture`, in `Dispatch.app/Extensions/`). On a locked iPhone it shows "Unlock to open Dispatch" and asks iOS to open the app after Face ID. No camera, no network, no credential, no package. | The app's id plus `.capture` |
| `ControlsExtension` | `ControlsExtension/`, `Shared/` | The "Open Dispatch" control (a WidgetKit extension, in `Dispatch.app/PlugIns/`). The Camera Control runs it, and it can go in Control Center, on the Lock Screen and on the Action button. | The app's id plus `.controls` |
| `DispatchTests` | `AppTests/` | The unit tests. | |
| `DispatchUITests` | `AppUITests/` | The UI tests. | |

`Shared/OpenDispatchIntent.swift` is the `CameraCaptureIntent` of the Camera Control. Apple requires
it in the app and in both extensions, so all three targets compile it. The two extensions sign with
the app's automatic signing and have no entitlements: they get no notification and no Tailscale
entitlement, also with `DISPATCH_PUSH = NO`. Automatic signing makes three App IDs (the app and the two
extensions). A free Apple account can make only a small number of App IDs each week. How to use the Camera Control: [docs/ios-app.md](../../docs/ios-app.md),
"Open Dispatch with the Camera Control".

## Tests

From this folder (`apps/ios`):

```bash
(cd DispatchKit && swift test)                                    # the package, on the Mac
DISPATCH_TAILSCALE=true xcodegen generate                         # once, or after a change to project.yml (after scripts/build-tailscale.sh;
                                                                  # a plain `xcodegen generate` gives a build with no built-in Tailscale)
xcodebuild -project Dispatch.xcodeproj -scheme Dispatch \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test   # the app's unit and UI tests
scripts/e2e.sh --simulator "iPhone 17 Pro"                        # the whole flow against a real, isolated daemon
```

- `swift test` needs no simulator and no Apple account.
- A simulator build needs no Apple account: Xcode signs it for local use.
- `scripts/e2e.sh` builds Dispatch of this checkout, starts an isolated daemon (a temporary home
  folder, a free port, and a stand-in `claude`: no model runs and no account is used), pairs the app
  on the simulator with a real pairing code, and runs `EndToEndUITests`. It never touches
  `~/.dispatch` or a daemon on port 3456. It exits 0 when the flow passed. Add
  `--skip-daemon-build` when the daemon is built already. Without `scripts/e2e.sh`,
  `EndToEndUITests` is skipped.
- `scripts/record-fixtures.sh` records the wire fixtures of `DispatchKit` from an isolated daemon.

## What is not in git

- `Config/Local.xcconfig`: your team id, your bundle id and the push switch (`scripts/setup.sh`).
- `Dispatch.xcodeproj`: XcodeGen makes it from `project.yml`.
- `Frameworks/TailscaleKit.xcframework`: `scripts/build-tailscale.sh` makes it.
- `.build/`: the builds of the scripts.

Never add a team id, a `.p8` key, a device token or a host name of a person to git.

## Licences

The app's own code has the licence of Dispatch. The app shows the licences of the parts that it
includes in **Settings › Licences** (`App/Resources/Licenses.txt`, and
`Licenses-libtailscale.txt` for built-in Tailscale): `stasel/WebRTC`, `swiftlang/swift-markdown`,
`tailscale/libtailscale`, and the Phosphor icons (`App/Resources/PHOSPHOR-LICENSE`).
