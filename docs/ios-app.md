# Dispatch for iPhone: set up

This guide takes you from zero to a paired iPhone with notifications. Do the steps in order. Each
step says what you see when it worked. All the details are in
[apps/ios/README.md](../apps/ios/README.md).

Run each command in Terminal on the Mac, in the folder `apps/ios` of your Dispatch checkout:

```bash
cd ~/Sites/dispatch/apps/ios
```

## 1. What you need

- The Mac that runs Dispatch 4.22.0 or later. To see the version, open Dispatch in a browser on the Mac
  (for example `http://localhost:3456`): **Settings › About & updates** shows it in the row **Version**.
- Xcode 27 or later (App Store), opened one time.
- XcodeGen: `brew install xcodegen`.
- An Apple ID. Notifications need the paid Apple Developer Program. A free Apple account gives the
  app with no notifications, and the app stops after 7 days until you install it again.
- An iPhone with iOS 26 or later, and its USB cable.
- Go, only for built-in Tailscale: `brew install go`.

## 2. Xcode, the Apple account and the setup script

1. Open **Xcode › Settings › Accounts**.
2. Click **+**, select **Apple Account**, and sign in with your Apple ID. Your team shows in the list.
3. Find your team id (10 characters):
   - Paid programme: <https://developer.apple.com/account> › **Membership details** › **Team ID**.
   - Free account: see step 2 of "Build and install" in [apps/ios/README.md](../apps/ios/README.md).
4. Run the setup script:

   ```bash
   scripts/setup.sh
   ```

5. Answer the three questions: the team id; a bundle id with your own name (for example
   `com.yourname.dispatch`); `Y` for the paid programme or `n` for a free account.
6. You see `Wrote Config/Local.xcconfig (notifications: YES).` and
   `Generated Dispatch.xcodeproj (built-in Tailscale: false).`

The script writes your values only in `Config/Local.xcconfig`. Git ignores that file.

## 3. The iPhone

1. Connect the iPhone to the Mac with the cable.
2. Unlock the iPhone. Tap **Trust** when it asks "Trust This Computer?", and type the passcode.
3. On the iPhone, open **Settings › Privacy & Security › Developer Mode**. Turn it on.
4. The iPhone restarts. Unlock it, tap **Turn On**, and type the passcode.

If the **Developer Mode** row is not there, open Xcode on the Mac with the iPhone connected, then
look again.

## 4. Install the app

1. Run:

   ```bash
   scripts/install.sh
   ```

2. Wait for the build. The first build takes some minutes.
3. You see `Installed Dispatch on "<your iPhone>".` and
   `Next: Open Dispatch on the iPhone. Type the address and the code.`
4. Free account only: the first launch says "Untrusted Developer". Open
   **Settings › General › VPN & Device Management** on the iPhone, tap your Apple ID, and tap
   **Trust**.

If the script stops, it says why and what to do (the table "The messages of `scripts/install.sh`"
in [apps/ios/README.md](../apps/ios/README.md)). The script makes a Release build. Use
`scripts/install.sh --debug` for a Debug build (for development).

## 5. Pair

1. On the Mac, open Dispatch in the browser.
2. Open **Settings › Devices & access**.
3. Check the field **Address the phone will use**. When `tailscale serve` gives Dispatch an https
   address, the field holds it (`https://<mac>.<tailnet>.ts.net`), or a **Use the Tailscale https
   address** button offers it. Use built-in Tailscale (section 7, after the
   first pairing) or an https address. Plain http works on a home network that you trust, with the limits below. A plain
   `http` address is your Tailscale address `http://<mac>.<tailnet>.ts.net:3456`, a Wi-Fi address
   `http://192.168…`, or a `.local` name.
4. Click **Make a code**. A code `XXXX-XXXX` and a QR code show. The code works one time, for
   5 minutes.
5. On the iPhone, open Dispatch. "Connect to your Mac" shows.
6. Point the camera at the QR code. Or tap **Type the address**, type the address and the code, and
   tap **Connect**.
7. Chat opens. The top line shows the name of the Mac with a green dot.

The app does not need the Tailscale switch in **Settings › Devices & access › Tailscale**. The
switch starts off. The app signs in with the pairing code, and it sends its own sign-in on each
request. So it works over Tailscale with the switch off. The switch lets each program on your
Tailscale devices in with no sign-in, not only a browser. See [network-access.md](network-access.md).

The first pairing cannot use built-in Tailscale: the node starts only after a pairing. Do the first
pairing at home, or with an `https` address. Away from home, turn on the Tailscale app's VPN for the
first pairing (its traffic is encrypted). After the pairing, turn on **Built-in Tailscale** in the
app (section 7). Then the Tailscale app's VPN is not necessary. The first pairing
has no proof, because the iPhone has no secret yet. On plain `http`, the pairing code goes in clear
to the machine that answers at the address. On a network that you do not trust, that machine can use
the code on your Mac within 5 minutes. It then becomes a device of the owner on your Mac. It can
also act as your Mac to the iPhone. Did you pair on plain `http` on a network that you do not trust?
Open **Settings › Devices & access** on the Mac. Revoke each device that you do not know. The pairing
screen shows "Not encrypted. Pair only on a network that you trust." under a plain `http` address.

On plain `http`, the app sends its sign-in only after the address proved that it is your Mac. The
Mac proves it with a secret that only your Mac and this iPhone know. So on another network, a
machine with the same address gets no sign-in, and the app opens no thread page from it. The app
asks for a new proof at each return to the foreground, at each change of the network, and after a
connection error. "Each change of the network" means a change of interface, gateway or status that
iOS reports. After a good proof, the app sends the sign-in with no new check for up to 10 minutes.

An open thread page does not reload after 10 minutes. The app proves again at minute 9. The page
reloads at a return from the background, at a change of the network, and when a proof fails. In the
background, the app closes the thread page and forgets the proof. Before the page gets the sign-in,
its own web view asks the address for a proof.

The proof does not encrypt the traffic. On plain `http`, a machine can relay the proof to your Mac
and then get the conversation and the sign-in. This machine can be any machine that can see the
traffic. It can also be any machine that sits at the Mac's address and can reach the Mac's port: on
the same Wi-Fi, on a shared tailnet, or behind a public name. Only `https` or built-in Tailscale
stops this.

If a machine cannot make the proof, the Connection sheet says "A machine answered at this address,
but it is not your Mac. Dispatch sent no sign-in to it." Tap **Try again** on a network that you
trust. **Pair again** ends the pairing on this iPhone (also after a revoke of this iPhone on the Mac:
on plain `http` it looks the same).

### What a paired iPhone can do

A paired iPhone has your full rights on Dispatch on the Mac, the same as a browser that is signed
in. It is not limited to Chat.

If you lose the iPhone:

1. In Dispatch on the Mac, open **Settings › Devices & access** and revoke the iPhone.
2. In the Tailscale admin console, remove `dispatch-iphone`.
3. If the iPhone had no passcode, also run `./bin/dispatch access rotate` on the Mac. It signs out
   every device.

"Disconnect this iPhone", **Pair again** and a revoke delete on the iPhone: the sign-in, the
conversation cache, the Outbox, the pictures and files of Chat, the Inbox files, and the keys of the
built-in Tailscale node. A revoke takes effect the next time that the app reaches the Mac.

### More than one server

The app can be paired with more than one Dispatch server (each Mac or Linux box that runs the
daemon). Tap the line at the top of Chat: the sheet starts with **Servers**.

- Tap a server to use it. The app stops the old server's connection and shows the new server's
  conversation from its cache at once, then connects.
- **Add a server** opens the pairing screen. The server that you use now keeps running until the
  new pairing succeeds. Then the app asks for a name ("Name this server"). Names are unique.
- The **⋯** button of a row has **Rename** and **Disconnect**.
- An address that is in the list already is refused before any sign-in.
- Each server keeps its own sign-in, cache, Outbox, pictures and Inbox files. A Disconnect deletes
  those of that server only. If the server does not answer, the app asks **Remove anyway** or
  **Keep**: its notifications can continue until you remove the iPhone on that server.
- The built-in Tailscale node and the notification registration stay while another server needs
  them. Remove `dispatch-iphone` in the Tailscale admin console to end the node's access to a server
  that you removed.
- A notification names its server with a tag that only that pairing can make (capability
  `apns-from-v1` of the daemon). A tap opens that server. A Reply goes to that server
  only. With two servers and an older daemon, a tap opens the app and a Reply is not sent: the app
  shows the text with **Send to** each server and **Discard**.
- If the app cannot read its list of servers, the Servers section and the pairing screen show
  "Dispatch could not read the list of servers." with **Restore the servers**. The action reads the
  list again, or makes it again from the servers on the iPhone. It removes nothing. A server with no
  sign-in comes back as "Not paired". If the app cannot read its settings at all in that session, it
  writes nothing and asks you to close the app and open it again.
- Limits: a new notification token reaches only the server in use until the next switch. To add a
  server that is reachable only through the built-in Tailscale node, the Tailscale app must be on,
  or the server must have an https address, for the pairing. Each server that you add is a machine
  that the app trusts on its network: on plain http it can pass on another server's proof of address.
  Add only servers that you control.

### Dictate a message

The Chat composer has a microphone button ("Dictate") at the left of the right button. Tap it to
record. The row shows the time, Cancel and Done. Tap Done: the app sends the audio to your Mac, and
the Mac's dictation provider writes the text. The text goes into the box at the caret, and the app
does not send the message. Dictation uses the setup of **Settings › Dictation** on the Mac. A
recording stops after 30 minutes. If the transcription fails, the row keeps the recording and shows
**Try again** and **Discard**. A voice call and a dictation cannot use the microphone at the same time.

### Open Dispatch with the Camera Control

On an iPhone with the Camera Control (iPhone 16 and later), a press of that button can open Dispatch.

1. On the iPhone, open **Settings › Camera › Camera Control**.
2. Under **Launch Camera**, select **Dispatch**.

What a press does:

- The iPhone is unlocked: Dispatch opens on Chat, as at a normal launch. No camera opens.
- The iPhone is locked: a dark screen shows "Unlock to open Dispatch", and iOS asks for Face ID.
  After Face ID, Dispatch opens on Chat. If you cancel Face ID, the screen stays. Tap
  **Open Dispatch** to try again.

The locked screen shows nothing of your Mac. It makes no network request and reads no sign-in. It
takes no photo.

The same "Open Dispatch" control can also go in Control Center, on the Lock Screen and on the
Action button (**Settings › Action Button › Controls**).

## 6. Notifications (paid programme only)

1. Open <https://developer.apple.com/account> › **Certificates, Identifiers & Profiles** › **Keys**.
2. Click **+**. Type the name "Dispatch push". Select **Apple Push Notifications service (APNs)**.
   If a **Configure** button shows, select **Sandbox & Production** and save.
3. Click **Continue**, then **Register**.
4. Click **Download**. Keep the file `AuthKey_<Key ID>.p8` in a safe place: Apple gives it one
   time only.
5. Write down the **Key ID** (on that page) and the **Team ID** (**Membership details**).
   Make the key narrow: if Apple offers **Team Scoped** or **Topic Specific**, select
   **Topic Specific** and the bundle id of your build. Use a personal team, not a company team with
   other apps.
6. On the Mac, in Dispatch in the browser, open **Settings › Notifications**. Find **iPhone app**.
7. Type the **Key ID**, the **Team ID** and the **Bundle ID** (the one that you gave
   `scripts/setup.sh`).
8. Open the `.p8` file in TextEdit. Copy all its text and paste it in the big field.
9. Click **Save key**. The row shows **Saved**.
10. On the iPhone, the app asks for notifications after the first pairing. Tap
    **Turn on notifications**, then **Allow**.
11. On the Mac, click **Send a test**. The iPhone shows "Dispatch · Test notification".
12. If the Dispatch web page is also on this iPhone with notifications on, remove its row in
    **Settings › Notifications** on the Mac. Else each notification comes two times.

Dispatch keeps the key in its data folder on the Mac, where each agent with a shell on the Mac can
read it. With the key, a person can send notifications to the apps of that team. If you think that
someone has it, revoke it: **Certificates, Identifiers & Profiles › Keys**, select the key, click
**Revoke**. Then make a new key.

The environment: a build from Xcode or `scripts/install.sh` uses Apple's sandbox. A TestFlight
build would use production. The app tells the Mac which one. You set nothing.

What rings the iPhone: a Chat reply (title "Chat"), a Chat turn that failed, a thread with the bell
on that ends, a thread's `notify` (title "<project> · <thread>"), a new Inbox item (title "Inbox"),
and the usage warnings, roles, plugins and share requests. A Chat reply does not ring while Chat is
open on a screen (the iPhone or a browser). A new Chat notification replaces the one before it.

When a thread that Chat started reports, Chat replies, and that reply rings too (the default). To turn
those off, open **Settings › Notifications** on the Mac and turn off **Alert me when Chat replies to a
thread report**. The iPhone then rings for such a reply only when Chat needs you. It still rings when
Chat answers your own message, when a turn fails, and when Chat continues after a usage limit. The switch
**Chat replies in browser notifications** beside it is for browsers only and does not change the iPhone
app.

## 7. Built-in Tailscale (optional)

With built-in Tailscale the app joins your tailnet by itself. The Tailscale app is not necessary.
Turn it on after the first pairing (section 5). The node starts only after a pairing.

1. Run `scripts/build-tailscale.sh`. It takes about one minute. It ends with exit 0.
2. Run `scripts/install.sh`. It prints `Generate the project (built-in Tailscale: true).`
3. In the app, tap the status line at the top of Chat. The Connection sheet opens.
4. Turn on **Built-in Tailscale**. Tap **Sign in to Tailscale** and sign in.
5. The state says "Connected to <tailnet> as <address>". The **Route** row says
   "Built-in Tailscale".
6. The iPhone is a device named `dispatch-iphone` in your tailnet.

To remove it: open <https://login.tailscale.com/admin/machines>, find `dispatch-iphone`, and select
**Remove**. In the app, **Sign out of Tailscale** in the Connection sheet signs it out.
"Disconnect this iPhone", **Pair again** and a revoke sign it out too, when no other server of the app
needs it. If Tailscale's control server
does not answer in 5 s, the pairing screen says "Remove dispatch-iphone in the Tailscale admin
console."

The built-in node talks to Tailscale's control server, and to Tailscale's relay servers (DERP) when
the iPhone and the Mac have no direct path. The relay servers carry encrypted traffic only.

The fallback rule: when the built-in route gives no answer two times in a row, the app uses the
address directly, and tries the built-in route again after 30 s, 60 s, then each 120 s, and at each
return to the foreground.

Without built-in Tailscale: use the Tailscale app, and turn on **VPN On Demand** in its settings.

## 8. A thread can notify you

A thread has the tool `notify`. It sends you one short notification: the title is
"<project> · <thread>", the body is the thread's text, and a tap opens Chat at the line of the notice.

- The text: 1 to 500 characters, on one line.
- At most 6 notices for one thread in one hour.
- A thread can notify only for itself.

Say this to a thread, for example:

> When the build is done, use the notify tool to tell me if it passed.

## 9. Checks on the real iPhone

The simulator cannot do these. Do each list one time on the iPhone.

**Notifications (7 steps).**

1. Lock the iPhone. Close Chat on all other screens.
2. Send Chat a message from the Mac. The iPhone shows a "Chat" notification with the start of the reply.
3. Tap it. Chat opens at the reply.
4. Press and hold a "Chat" notification, type a reply, and tap **Send**. The message shows in Chat.
5. Ask a thread with the bell on to `notify` you. The notification has the title "<project> · <thread>".
6. Make a new Inbox item (ask a thread to put something in your Inbox). The notification has the
   title "Inbox". A tap opens the item.
7. Open Chat on the Mac and send a message. The iPhone does not ring for that reply.

**Dictation (1 step).** Dictate a message with the microphone button.

**The Camera Control (7 steps).** An iPhone with the Camera Control only.

1. Open **Settings › Camera › Camera Control**. **Dispatch** is in the list under **Launch Camera**.
   Select it.
2. Unlock the iPhone and go to the Home Screen. Press the Camera Control. Dispatch opens on Chat. No
   camera shows.
3. Open the Inbox in Dispatch. Lock the iPhone.
4. Press the Camera Control. A dark screen shows "Dispatch" and "Unlock to open Dispatch", and iOS
   asks for Face ID.
5. Look at the iPhone. Dispatch opens on Chat (the Inbox is closed).
6. Lock the iPhone again and press the Camera Control. Cancel Face ID (look away and tap
   **Cancel**). The dark screen stays with a short red line. Tap **Open Dispatch**. iOS asks for
   Face ID again.
7. Lock the iPhone, press the Camera Control, and wait 10 seconds without Face ID. Write down what
   happens (the screen stays, or it closes).

**One voice call (10 steps).** The Mac needs a voice key (**Settings › Voice** on the Mac).

1. In Chat, tap the round button with the waveform ("Talk to Chat").
2. Allow the microphone when iOS asks.
3. The state line under the orb shows "Listening".
4. Say a short question. The state line shows "Hearing you", "Thinking", then "Speaking".
5. Hear the answer.
6. Lock the iPhone during the call. The call continues.
7. Unlock the iPhone. The voice screen is still there.
8. Connect a Bluetooth headset. The sound goes to the headset, and the call continues.
9. Ask Chat for something that makes a card. The card shows under the orb.
10. Tap the red button to end the call. The state line shows "Ended".

**Tailscale sign-in and route (9 steps).**

1. Install a build with built-in Tailscale (step 7).
2. Turn off the Tailscale app on the iPhone (its VPN switch off).
3. Open the Connection sheet. Turn on **Built-in Tailscale**.
4. Tap **Sign in to Tailscale** and sign in.
5. The state says "Connected to <tailnet> as <address>".
6. Turn off Wi-Fi. Use mobile data.
7. Chat loads, and a new message gets its reply (the events socket works).
8. Open a thread from the Threads sheet. The thread page loads.
9. Close the app, wait one minute, and open it again. Chat connects with no new sign-in, and the
   **Route** row says "Built-in Tailscale".

**Thread page and built-in Tailscale (5 steps).**

1. Turn the Tailscale app's VPN off and turn Wi-Fi off. Use built-in Tailscale with the Mac's
   Tailscale address. Open a thread. It must load and show live output.
2. During step 1, run `sudo tcpdump -ni any tcp port 3456` on the Mac. Each packet from the phone
   must come from the node's 100.x address.
3. Turn the Built-in Tailscale switch off while the thread is open. The page must show "Cannot reach
   your Mac".
4. On plain http at home, open a thread and turn Wi-Fi off. The page must show the error state. Turn
   Wi-Fi on. The page must load again.
5. Leave the app for 1 minute, change the network (Wi-Fi off), and answer a notification with Reply.
   The reply must arrive.

**More than one server (4 steps).** Pair two Macs (tap the line at the top of Chat, then **Add a server**).

1. Make the first Mac the active server. Close the app (swipe it up in the app switcher). Send a
   notification from the second Mac, and tap it. The app opens on the second Mac, at the item of the
   notification.
2. After an update of the app (the launch now goes through a scene delegate), do the Camera Control
   steps 2, 4 and 5 again. Dispatch opens on Chat each time.
3. Restart the iPhone and do not open the app. Answer a notification with **Reply** (iOS asks for
   Face ID or the passcode first: this is the first unlock). Then open the app. This step checks a
   Reply after a restart, before you opened the app. The reply is in the chat of its Mac, or the app
   shows it as a Reply that was not sent, with **Send to** and **Discard**.
4. Restart the iPhone. Wait one minute. Unlock it and open the app. The Servers section shows the two
   servers, and it does NOT show the line "Dispatch could not read the list of servers."

iOS can keep the scene configuration of an earlier build until it discards the scene session. If step 2
fails after an update, close the app in the app switcher and try again before you report it.

**The scroll budget.** With the iPhone connected and unlocked, from `apps/ios`:

```bash
TEST_RUNNER_PERF_STRICT=1 xcodebuild -project Dispatch.xcodeproj -scheme Dispatch \
  -destination 'platform=iOS,name=<your iPhone>' -configuration Release \
  SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG EXCLUDED_SOURCE_FILE_NAMES= ENABLE_TESTABILITY=YES \
  -allowProvisioningUpdates \
  -only-testing:DispatchUITests/BudgetUITests -only-testing:DispatchTests/SendBudgetTests test
```

The three settings keep the optimized code of a Release build and add what the tests need: the
`DEBUG` code of the test scenes, the folders `Scenes` and `Push` that a Release build leaves out, and
the import of the app by the unit tests. Without them the build of the tests fails.

It passes when the launch takes 400 ms or less, the three scroll tests have no long frame, and
`SendBudgetTests` passes. (`BudgetUITests` comes with the speed work of release 4.22.0.)

## 10. Update the app after a new release

1. Update Dispatch on the Mac: in the root folder of your Dispatch checkout (`cd ~/Sites/dispatch`, not
   `apps/ios`), run `./bin/dispatch update`.
2. In `apps/ios`, run `scripts/install.sh` (a Release build).
3. The app keeps its pairing and its cache. You do not pair again.

With a free Apple account, do step 2 at least each 7 days. Else the app stops opening.

If you changed `project.yml` or the files of the app folder, `scripts/install.sh` generates the
project again by itself.
